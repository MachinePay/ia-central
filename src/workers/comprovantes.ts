import { notifyInstanceOwner } from '../delivery.js';
import { girakids, girakidsLogado, pedidosEmAndamento } from '../integrations/girakids.js';
import { pareceComprovante } from '../integrations/pagou.js';
import { q } from '../lib/db.js';
import { instanceRoles, personaFor } from '../lib/env.js';
import { logger } from '../lib/logger.js';

/**
 * Comprovante de pagamento no WhatsApp da Girakids -> pedido.
 * O cliente muitas vezes paga por fora (PIX direto, transferencia) e so manda o comprovante: o sistema da Girakids
 * nao fica sabendo que foi pago. Aqui:
 *  - a cada 5 min: todo comprovante novo e registrado com o pedido a que se refere (pelo link de pagamento mandado
 *    na conversa, pelos pedidos feitos pelo Joao na conversa ou pelos pedidos em andamento do cadastro do cliente,
 *    escolhendo o de valor igual ao do comprovante);
 *  - todo dia as 10h: o Joao manda para a equipe a lista dos pagos que ainda nao foram para a expedicao
 *    (os do comprovante e os que o sistema ja marcou como pagos).
 */

/** Valor do comprovante ("R$ 1.200", "R$ 887,71"). */
export function valorDoComprovante(t: string): number | undefined {
  const m = t.match(/R\$\s?(\d+(?:\.\d{3})*)(?:,(\d{2}))?/);
  if (!m) return undefined;
  const n = Number(m[1].replace(/\./g, '')) + (m[2] ? Number(m[2]) / 100 : 0);
  return n > 0 ? n : undefined;
}

/** Pedido pelo link de pagamento da Girakids (girakids.com/pagamento/<id do pedido>). */
export const pedidoDoLink = (t: string) => t.match(/girakids\.com(?:\.br)?\/pagamento\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1];

/** CPF/CNPJ e e-mail que o cliente escreveu na conversa (para achar os pedidos dele). */
export function contaNaConversa(textos: string[]): { documento?: string; email?: string } {
  const tudo = textos.join(' \n ');
  const email = tudo.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0]?.toLowerCase();
  const doc = tudo.match(/\b(\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}|\d{3}\.?\d{3}\.?\d{3}-?\d{2})\b/)?.[0]?.replace(/\D/g, '');
  return { documento: doc && (doc.length === 11 || doc.length === 14) ? doc : undefined, email };
}

/** Entre os pedidos do cliente, o do comprovante: valor igual (diferenca ate R$ 1); senao, se so tem um, esse. */
export function escolherPedido<T extends { total: number }>(pedidos: T[], valor?: number): T | undefined {
  if (valor) {
    const iguais = pedidos.filter((p) => Math.abs(Number(p.total) - valor) <= 1);
    if (iguais.length) return iguais[0];
  }
  return pedidos.length === 1 ? pedidos[0] : undefined;
}

type Msg = { id: string; thread_id: string; contact_id: string | null; instance: string; content: string; created_at: Date; logins: any; facts: any; nome?: string | null };

/** Numeros do comercial da Girakids (persona Joao): tudo o que chega neles conta, quem quer que esteja atendendo. */
const numerosComercial = () => [...instanceRoles().keys()].filter((i) => /^jo[aã]o/i.test(personaFor(i).name));

export async function registrarComprovantes(): Promise<number> {
  const novos = await q<Msg>(
    `SELECT m.id, m.thread_id, t.contact_id, t.instance, m.content, m.created_at, c.logins, t.facts, c.name nome
       FROM messages m JOIN threads t ON t.id = m.thread_id LEFT JOIN contacts c ON c.id = t.contact_id
      WHERE m.direction = 'INBOUND' AND t.channel = 'WHATSAPP' AND m.created_at > now() - interval '3 days'
        AND (t.instance = ANY($1::text[]) OR t.company_slug = 'girakids' OR t.facts ? 'pedidos_girakids')
        AND coalesce(c.role::text, '') <> 'PESSOAL'
        AND m.content ~* '(comprovante|pag|pix|transfer)'
        AND NOT EXISTS (SELECT 1 FROM comprovantes x WHERE x.message_id = m.id)
      ORDER BY m.created_at LIMIT 50`,
    [numerosComercial()],
  );
  let n = 0;
  for (const m of novos) {
    if (!pareceComprovante(m.content)) continue;
    // "o pix ja foi feito" logo depois da foto do comprovante e o mesmo pagamento: nao conta duas vezes
    if (!/^\[(imagem|pdf)/i.test(m.content)) {
      const ja = await q(`SELECT 1 FROM comprovantes WHERE thread_id = $1 AND abs(extract(epoch FROM recebido_em - $2::timestamptz)) < 86400 LIMIT 1`, [m.thread_id, m.created_at]);
      if (ja.length) { await q(`INSERT INTO comprovantes (message_id, thread_id, instance, como, recebido_em, fechado_em, fechado_por) VALUES ($1, $2, $3, 'repetido', $4, now(), 'repetido') ON CONFLICT DO NOTHING`, [m.id, m.thread_id, m.instance, m.created_at]); continue; }
    }
    const valor = valorDoComprovante(m.content);
    const achado = await acharPedido(m, valor).catch((e) => { logger.warn({ err: String(e), msg: m.id }, 'pedido do comprovante nao achado'); return undefined; });
    await q(
      `INSERT INTO comprovantes (message_id, thread_id, contact_id, instance, valor, pedido_id, pedido_numero, pedido_total, como, recebido_em)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (message_id) DO NOTHING`,
      [m.id, m.thread_id, m.contact_id, m.instance, valor ?? null, achado?.id ?? null, achado?.numero ?? null, achado?.total ?? null, achado?.como ?? 'nao_achou', m.created_at],
    );
    n++;
  }
  // pedido lancado depois do comprovante (a equipe recebe e so entao lanca): tenta de novo os nao achados, 1x por hora
  if (new Date().getMinutes() < 5) await tentarDeNovo().catch((e) => logger.warn({ err: String(e) }, 'nova busca de comprovantes falhou'));
  return n;
}

/** Comprovantes ainda sem pedido (ate 3 dias): procura de novo. */
export async function tentarDeNovo(): Promise<number> {
  // achado so pelo valor, mas o mesmo pedido esta ligado a comprovante de outra conversa (por link/cadastro): desfaz
  await q(`UPDATE comprovantes x SET pedido_id = NULL, pedido_numero = NULL, pedido_total = NULL, como = 'nao_achou'
            WHERE x.como = 'valor' AND x.fechado_em IS NULL AND EXISTS (SELECT 1 FROM comprovantes y WHERE y.pedido_id = x.pedido_id AND y.thread_id <> x.thread_id AND y.como <> 'valor')`);
  const rows = await q<Msg & { cid: string; valor: string | null }>(
    `SELECT x.id cid, x.valor, m.id, m.thread_id, t.contact_id, t.instance, m.content, m.created_at, c.logins, t.facts, c.name nome
       FROM comprovantes x JOIN messages m ON m.id = x.message_id JOIN threads t ON t.id = m.thread_id LEFT JOIN contacts c ON c.id = t.contact_id
      WHERE x.como = 'nao_achou' AND x.fechado_em IS NULL AND x.recebido_em > now() - interval '3 days' LIMIT 30`,
  );
  let n = 0;
  for (const r of rows) {
    const achado = await acharPedido(r, r.valor ? Number(r.valor) : undefined).catch(() => undefined);
    if (!achado) continue;
    await q(`UPDATE comprovantes SET pedido_id = $2, pedido_numero = $3, pedido_total = $4, como = $5 WHERE id = $1`, [r.cid, achado.id, achado.numero, achado.total, achado.como]);
    n++;
  }
  return n;
}

/** Pedidos dos ultimos 20 dias (cache de 5 min): para achar o pedido pelo valor exato do comprovante. */
let recentes: { at: number; itens: any[] } | undefined;
async function pedidosRecentes(): Promise<any[]> {
  if (recentes && Date.now() - recentes.at < 5 * 60_000) return recentes.itens;
  const inicio = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10);
  const r = await girakids<{ itens: any[] }>(`/pedidos?inicio=${inicio}&limite=500`);
  recentes = { at: Date.now(), itens: (r?.itens ?? []).filter((p) => p.statusVendas !== 'CANCELADO') };
  return recentes.itens;
}

/** Pelo valor exato (centavos): so se for um pedido so; empate desfeito pelo nome do cliente. */
export function pedidoPeloValor<T extends { total: number | string; clienteNome?: string }>(pedidos: T[], valor: number, nome?: string | null): T | undefined {
  const iguais = pedidos.filter((p) => Math.round(Number(p.total) * 100) === Math.round(valor * 100));
  const palavras = (t?: string | null) => new Set((t ?? '').toLowerCase().normalize('NFD').replace(/[^a-z\s]/g, '').split(/\s+/).filter((w) => w.length >= 3));
  const meu = palavras(nome);
  const comNome = iguais.filter((p) => [...palavras(p.clienteNome)].some((w) => meu.has(w)));
  // valor redondo (R$ 450,00) se repete entre clientes (09/12: Caetano caiu no pedido da Lariza): so com o nome batendo
  if (Math.round(valor * 100) % 100 === 0) return comNome.length === 1 ? comNome[0] : undefined;
  if (iguais.length <= 1) return iguais[0];
  return comNome.length === 1 ? comNome[0] : undefined;
}

async function acharPedido(m: Msg, valor?: number): Promise<{ id: string; numero: string; total: number; como: string } | undefined> {
  if (!girakidsLogado()) return undefined;
  const pedido = async (id: string, como: string) => {
    const p: any = await girakids(`/pedidos/${id}`).catch(() => undefined);
    if (!p || p.statusVendas === 'CANCELADO') return undefined;
    return { id: String(p.id), numero: String(p.numeroFormatado ?? p.numero), total: Number(p.total), como };
  };
  // 1) link de pagamento mandado na conversa (pela equipe ou pelo sistema) nos 7 dias antes do comprovante
  const links = await q<{ content: string }>(
    `SELECT content FROM messages WHERE thread_id = $1 AND direction = 'OUTBOUND' AND content ~* 'girakids\\.com(\\.br)?/pagamento/'
        AND created_at <= $2 AND created_at > $2::timestamptz - interval '7 days' ORDER BY created_at DESC LIMIT 5`,
    [m.thread_id, m.created_at],
  );
  const candidatos: { id: string; numero: string; total: number; como: string }[] = [];
  for (const l of links) {
    const id = pedidoDoLink(l.content);
    const p = id ? await pedido(id, 'link') : undefined;
    if (p) candidatos.push(p);
  }
  // 2) pedidos que o Joao fez nesta conversa
  for (const f of ((m.facts?.pedidos_girakids as any[]) ?? []).slice().reverse()) {
    if (f?.cancelado || candidatos.some((c) => c.id === f?.id)) continue;
    const p = f?.id ? await pedido(String(f.id), 'conversa') : undefined;
    if (p) candidatos.push(p);
  }
  const pelaConversa = escolherPedido(candidatos, valor) ?? (candidatos.length && !valor ? candidatos[0] : undefined);
  if (pelaConversa) return pelaConversa;
  // 3) pedidos em andamento do cadastro (login confirmado ou CPF/CNPJ/e-mail que ele escreveu)
  const login = m.logins?.girakids ?? {};
  let conta: { documento?: string; email?: string } = { documento: login.documento ?? undefined, email: login.email ?? undefined };
  if (!conta.documento && !conta.email) {
    const textos = await q<{ content: string }>(`SELECT content FROM messages WHERE thread_id = $1 AND direction = 'INBOUND' ORDER BY created_at DESC LIMIT 200`, [m.thread_id]);
    conta = contaNaConversa(textos.map((t) => t.content));
  }
  if (conta.documento || conta.email) {
    const abertos = await pedidosEmAndamento({ documento: conta.documento ?? null, email: conta.email ?? null }, 30);
    const p = escolherPedido(abertos, valor);
    if (p) return { id: p.id, numero: p.numero, total: p.total, como: 'cadastro' };
  }
  // 4) pelo valor exato entre os pedidos recentes (R$ 1.681,18 quase nunca se repete)
  if (valor) {
    // pedido ja ligado ao comprovante de outra conversa nao serve
    const usados = new Set((await q<{ pedido_id: string }>(`SELECT pedido_id FROM comprovantes WHERE pedido_id IS NOT NULL AND thread_id <> $1`, [m.thread_id])).map((r) => r.pedido_id));
    const p = pedidoPeloValor((await pedidosRecentes().catch(() => [])).filter((x) => !usados.has(String(x.id))), valor, m.nome);
    if (p && p.statusExpedicao !== 'EXPEDIDO') return { id: String(p.id), numero: String(p.numeroFormatado ?? p.numero), total: Number(p.total), como: 'valor' };
  }
  return candidatos[0];
}

const brl = (n: number) => `R$ ${Number(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dia = (d: Date) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const FIN: Record<string, string> = { PAGO: 'já está pago', AGUARDANDO_PAGAMENTO: 'ainda aguardando pagamento ⚠️', PARCIAL: 'pago em parte ⚠️' };

/** 10h: pedidos pagos (comprovante ou sistema) que ainda nao foram para a expedicao, para a equipe do numero. */
export async function relatorioPagosSemExpedicao(): Promise<string | undefined> {
  await registrarComprovantes().catch(() => 0);
  const abertos = await q<{ id: string; instance: string; valor: string | null; pedido_id: string | null; pedido_numero: string | null; recebido_em: Date; nome: string | null; phone: string | null }>(
    `SELECT x.id, x.instance, x.valor, x.pedido_id, x.pedido_numero, x.recebido_em, c.name nome, c.phone
       FROM comprovantes x LEFT JOIN contacts c ON c.id = x.contact_id
      WHERE x.fechado_em IS NULL ORDER BY x.recebido_em`,
  );
  const porInstancia = new Map<string, string[]>();
  const linha = (inst: string, l: string) => porInstancia.set(inst, [...(porInstancia.get(inst) ?? []), l]);
  const vistos = new Set<string>();
  for (const r of abertos) {
    const quem = `${r.nome ?? 'cliente'}${r.phone ? ` (${r.phone})` : ''}`;
    const fechar = (por: string) => q(`UPDATE comprovantes SET fechado_em = now(), fechado_por = $2 WHERE id = $1`, [r.id, por]);
    if (!r.pedido_id) {
      // comprovante sem pedido achado: aparece por 3 dias para alguem ligar ao pedido
      if (Date.now() - new Date(r.recebido_em).getTime() > 3 * 86_400_000) { await fechar('vencido'); continue; }
      linha(r.instance, `• ${quem}: comprovante de ${r.valor ? brl(Number(r.valor)) : 'valor não lido'} em ${dia(r.recebido_em)}, não achei o pedido. Confiram na conversa.`);
      continue;
    }
    const p: any = await girakids(`/pedidos/${r.pedido_id}`).catch(() => undefined);
    if (!p) { linha(r.instance, `• Pedido ${r.pedido_numero} · ${quem}: comprovante de ${r.valor ? brl(Number(r.valor)) : '?'} em ${dia(r.recebido_em)} (não consegui ver o pedido no sistema agora)`); continue; }
    if (p.statusExpedicao === 'EXPEDIDO') { await fechar('expedido'); continue; }
    if (p.statusVendas === 'CANCELADO') { await fechar('cancelado'); continue; }
    if (Date.now() - new Date(r.recebido_em).getTime() > 30 * 86_400_000) { await fechar('vencido'); continue; }
    vistos.add(String(p.id));
    const fin = FIN[p.statusFinanceiroEfetivo ?? p.statusFinanceiro] ?? String(p.statusFinanceiro ?? '').toLowerCase();
    const difere = r.valor && Math.abs(Number(r.valor) - Number(p.total)) > 1 ? ` (pedido é de ${brl(Number(p.total))})` : '';
    linha(r.instance, `• Pedido ${p.numeroFormatado ?? p.numero} · ${quem} · comprovante de ${r.valor ? brl(Number(r.valor)) : '?'}${difere} em ${dia(r.recebido_em)} · no sistema: ${fin}${p.statusExpedicao === 'MONTAGEM' ? ' · em montagem' : ''}`);
  }
  // os que o sistema ja sabe que foram pagos e ainda nao sairam (sem comprovante na conversa)
  const sistema: any[] = await girakids<{ itens: any[] }>(`/pedidos?financeiro=PAGO&expedicao=NAO_INICIADO,MONTAGEM&limite=100&inicio=${new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10)}`)
    .then((x) => (x?.itens ?? []).filter((p) => p.statusVendas !== 'CANCELADO' && !vistos.has(String(p.id)))).catch(() => []);
  const instancias = [...new Set([...porInstancia.keys(), ...abertos.map((a) => a.instance)])];
  const principal = numerosComercial()[0] ?? instancias[0] ?? 'joao';
  const enviados: string[] = [];
  for (const inst of new Set([...porInstancia.keys(), ...(sistema.length ? [principal] : [])])) {
    const comp = porInstancia.get(inst) ?? [];
    const sis = inst === principal ? sistema.map((p) => `• Pedido ${p.numeroFormatado ?? p.numero} · ${p.clienteNome ?? 'cliente'} · ${brl(Number(p.total))} · pago em ${p.pagoEm ? dia(p.pagoEm) : '?'}${p.statusExpedicao === 'MONTAGEM' ? ' · em montagem' : ''}`) : [];
    if (!comp.length && !sis.length) continue;
    const texto = [
      `📦 Bom dia! Pedidos pagos que ainda não foram para a expedição:`,
      comp.length ? `\nCom comprovante no WhatsApp (o cliente pagou e mandou o comprovante; se o sistema estiver "aguardando pagamento", deem baixa):\n${comp.join('\n')}` : '',
      sis.length ? `\nPagos no sistema:\n${sis.join('\n')}` : '',
    ].filter(Boolean).join('\n');
    await notifyInstanceOwner(inst, texto).catch((e) => logger.warn({ err: String(e), inst }, 'relatorio de pagos nao enviado'));
    enviados.push(texto);
  }
  return enviados.join('\n\n---\n\n') || undefined;
}
