import { q } from '../lib/db.js';
import type { MediaItem } from '../domain/types.js';

/**
 * Regra do suporte (02/12): ficha, credito ou jogada so e liberado com o comprovante do cliente na conversa.
 * Comprovante = print/foto ou PDF que o cliente mandou (Pix, cartao, compra das fichas no totem).
 * A imagem ja chega descrita em texto (src/media.ts): se a descricao nao parecer comprovante, o pedido
 * ainda vai para a equipe, mas com o aviso, e a equipe decide olhando a conversa.
 * Desde 04/12 o valor e o horario do comprovante sao cruzados com os pagamentos da maquina no sistema.
 */
const PARECE = /comprovante|pix|transa[cç][aã]o|pagamento|pago|aprovad|cart[aã]o|d[eé]bito|cr[eé]dito|recibo|R\$\s*\d|autentica[cç][aã]o|nsu|valor/i;

export type Comprovante = { descricao: string; parece: boolean; quando: Date };

/** De uma lista de midias (a mais recente primeiro), o melhor candidato a comprovante. */
export function escolherComprovante(msgs: Array<{ media: MediaItem[]; created_at: Date }>): Comprovante | undefined {
  let primeiro: Comprovante | undefined;
  for (const m of msgs) {
    for (const it of m.media ?? []) {
      if (it.kind !== 'image' && it.kind !== 'pdf') continue;
      const c = { descricao: (it.description ?? '').slice(0, 400), parece: PARECE.test(it.description ?? ''), quando: m.created_at };
      if (c.parece) return c;
      primeiro ??= c;
    }
  }
  return primeiro;
}

/** Comprovante que o cliente mandou nesta conversa nas ultimas 48 h. */
export async function comprovanteDoCliente(threadId: string): Promise<Comprovante | undefined> {
  const rows = await q<{ media: MediaItem[]; created_at: Date }>(
    `SELECT media, created_at FROM messages
      WHERE thread_id = $1 AND direction = 'INBOUND' AND created_at > now() - interval '48 hours'
        AND (media @> '[{"kind":"image"}]' OR media @> '[{"kind":"pdf"}]')
      ORDER BY created_at DESC LIMIT 10`,
    [threadId],
  );
  return escolherComprovante(rows);
}

// ------------------------------------------------------------------ leitura do comprovante
const MESES: Record<string, number> = { jan: 1, fev: 2, mar: 3, abr: 4, mai: 5, jun: 6, jul: 7, ago: 8, set: 9, out: 10, nov: 11, dez: 12 };
const dm = (d: number, m: number) => `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;

/** 4 ultimos digitos do cartao escritos no comprovante ("**** 1234", "final 1234", "terminado em 1234", "xxxx1234"). */
export function finaisDoCartao(texto: string): string[] {
  const r = [...texto.matchAll(/(?:\*{2,}|•{2,}|x{2,}|final(?:\s+do\s+cart[aã]o)?|terminad[oa]\s+em|cart[aã]o\s*:?)\s*:?\s*(\d{4})\b/gi)].map((m) => m[1]);
  return [...new Set(r)];
}

/** Valores (R$), horarios (minutos do dia) e datas (DD/MM) escritos na descricao do comprovante. */
export function lerComprovante(texto: string): { valores: number[]; horas: number[]; datas: string[] } {
  const valores = [...texto.matchAll(/R\$\s*(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/gi)]
    .map((m) => {
      const s = m[1];
      // "1.234,56" / "10,00" / "10" / "10.00"
      const n = s.includes(',') ? Number(s.replace(/\./g, '').replace(',', '.')) : Number(s);
      return n;
    })
    .filter((n) => Number.isFinite(n) && n > 0);
  const horas = [...texto.matchAll(/\b([01]?\d|2[0-3])\s*[:h]\s*([0-5]\d)(?::[0-5]\d)?\b/g)].map((m) => Number(m[1]) * 60 + Number(m[2]));
  const datas = [
    ...[...texto.matchAll(/\b([0-3]?\d)\/([01]?\d)(?:\/\d{2,4})?\b/g)].map((m) => dm(Number(m[1]), Number(m[2]))),
    ...[...texto.matchAll(/\b([0-3]?\d)\s*(?:de\s*)?(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]*\.?/gi)].map((m) => dm(Number(m[1]), MESES[m[2].toLowerCase()])),
  ];
  return { valores: [...new Set(valores)], horas: [...new Set(horas)], datas: [...new Set(datas)] };
}

export type PagamentoSistema = { ts: number; valor: number; forma: string; situacao: string };
export type Cruzamento = {
  resultado: 'confere' | 'so_valor' | 'nao_confere' | 'ilegivel';
  linha: string;
  /** pagamento do sistema que bateu (para nao liberar duas vezes o mesmo pagamento) */
  ref?: string;
  pagamento?: PagamentoSistema & { hora: string; data: string };
};

const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',')}`;
const partesBr = (ts: number) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { data: `${p.day}/${p.month}`, min: Number(p.hour) * 60 + Number(p.minute), hora: `${p.hour}:${p.minute}` };
};
const SITUACAO: Record<string, string> = { liberada: 'já liberada no sistema', nao_liberada: 'máquina não recebeu', expirado: 'expirado (máquina offline)', devolvido: 'já devolvido', ficha_registrada: 'ficha registrada', teste: 'teste' };
const TOLERANCIA_MIN = 10;

/** Cruza o que esta escrito no comprovante com os pagamentos da maquina (hoje e ontem). */
export function cruzarComprovante(descricao: string, pagamentos: PagamentoSistema[]): Cruzamento {
  const c = lerComprovante(descricao);
  if (!c.valores.length) return { resultado: 'ilegivel', linha: '⚠️ não consegui ler o valor no comprovante: confira o print na conversa' };
  const mesmoValor = pagamentos.filter((p) => c.valores.some((v) => Math.abs(p.valor - v) < 0.01));
  let melhor: { p: PagamentoSistema; diff: number } | undefined;
  for (const p of mesmoValor) {
    const b = partesBr(p.ts);
    if (c.datas.length && !c.datas.includes(b.data)) continue;
    for (const h of c.horas) {
      const diff = Math.abs(b.min - h);
      if (diff <= TOLERANCIA_MIN && (!melhor || diff < melhor.diff)) melhor = { p, diff };
    }
  }
  if (melhor) {
    const b = partesBr(melhor.p.ts);
    const sit = SITUACAO[melhor.p.situacao] ?? melhor.p.situacao;
    const alerta = /^(liberada|devolvido|teste)$/.test(melhor.p.situacao) ? ' ⚠️' : '';
    return {
      resultado: 'confere',
      linha: `✅ confere com o sistema: ${melhor.p.forma || 'pagamento'} ${brl(melhor.p.valor)} às ${b.hora} de ${b.data} (${sit})${alerta}`,
      ref: `${melhor.p.ts}:${melhor.p.valor}`,
      pagamento: { ...melhor.p, hora: b.hora, data: b.data },
    };
  }
  const valorTxt = c.valores.map(brl).join(' / ');
  if (!c.horas.length && mesmoValor.length) {
    return { resultado: 'so_valor', linha: `🟡 o valor ${valorTxt} existe no sistema (${mesmoValor.length}x hoje/ontem), mas não li o horário no comprovante: confira o print` };
  }
  const horaTxt = c.horas.map((m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`).join(' / ');
  return {
    resultado: 'nao_confere',
    linha: `❌ NÃO confere: não achei no sistema pagamento de ${valorTxt}${horaTxt ? ` perto de ${horaTxt}` : ''}${c.datas.length ? ` em ${c.datas.join(' / ')}` : ''} nesta máquina (hoje/ontem)`,
  };
}

/** Liberacao automatica (comprovante confere): fica registrada como aprovacao ja aprovada, para o historico
 * e para o mesmo pagamento nunca ser liberado duas vezes. */
export async function registrarLiberacaoAutomatica(o: { threadId: string; agent: string; payload: Record<string, unknown>; reply: string }): Promise<string> {
  // gravado ANTES de mandar o credito: se a mesma conversa (ou outra) tentar o mesmo pagamento, ja aparece como usado
  const r = await q<{ id: string }>(
    `INSERT INTO pending_approvals (thread_id, requested_by, action, payload, draft_reply, status, decided_at, decision_note)
     VALUES ($1, $2, 'MACHINE_CREDIT', $3, $4, 'APPROVED', now(), 'automático: comprovante confere com o sistema') RETURNING id`,
    [o.threadId, o.agent, JSON.stringify(o.payload), o.reply],
  );
  return r[0].id;
}

/** A maquina nao aceitou o credito: libera o pagamento para uma nova tentativa (pela equipe). */
export async function falhouLiberacaoAutomatica(id: string, detalhe: string) {
  await q(`UPDATE pending_approvals SET status = 'REJECTED', decision_note = $2 WHERE id = $1`, [id, `automático: a máquina não aceitou o crédito (${detalhe.slice(0, 200)})`]);
}

/** Esse mesmo pagamento ja foi usado em outro pedido de liberacao (nao recusado)? Devolve o codigo. */
export async function pagamentoJaUsado(maquinaId: string, ref: string): Promise<string | undefined> {
  const r = await q<{ code: string }>(
    `SELECT code FROM pending_approvals WHERE action = 'MACHINE_CREDIT' AND status <> 'REJECTED'
       AND payload->>'maquina_id' = $1 AND payload->>'pagamento_ref' = $2 LIMIT 1`,
    [maquinaId, ref],
  ).catch(() => []);
  return r[0]?.code;
}
