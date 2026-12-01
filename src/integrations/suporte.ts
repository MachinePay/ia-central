import * as cp from './plataformas/compactPayService.js';
import * as mc from './plataformas/machineCoinService.js';
import * as mp from './plataformas/machinePayService.js';
import { enviarCredito, listarMaquinasDoCliente, statusMaquina, type Maquina, type Plataforma } from './maquinas.js';

/**
 * Suporte da AgarraMais: acha a maquina que o cliente usou e confere NO SISTEMA (MachinePay, Machine Coin ou CompactPay)
 * se o pagamento entrou e se a jogada foi liberada. So olha as maquinas da AgarraMais (as outras sao de outros operadores).
 */
import { redis } from '../lib/redis.js';

/** hash plataforma:id -> ms em que a vigia viu a maquina offline pela 1a vez (src/workers/machine-watch.ts) */
export const OFFLINE_KEY = 'maq-offline-desde';
export async function offlineDesde(id: string): Promise<number | undefined> {
  const v = await redis.hget(OFFLINE_KEY, id).catch(() => null);
  return v ? Number(v) : undefined;
}

const CLIENTE = () => new RegExp(process.env.SUPORTE_CLIENTE || 'agarra', 'i');
const norm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** "aeroporto", "Guarulhos", "terminal 2" -> chaves que aparecem no nome das maquinas */
function chavesDoLocal(local: string): string[] {
  const n = norm(local);
  const k: string[] = [];
  if (/aeroporto|guarulhos|\bgru\b|cumbica/.test(n)) k.push('gru');
  if (/tatuape|metro tatuape|boulevard tatuape/.test(n)) k.push('tatuape');
  if (/aricanduva/.test(n)) k.push('aricanduva');
  if (/olimpia/.test(n)) k.push('olimpia');
  if (/interlagos/.test(n)) k.push('interlagos');
  if (/internacional/.test(n)) k.push('internacional');
  if (/boulevard/.test(n) && !k.includes('tatuape')) k.push('boulevard');
  if (/uniao/.test(n)) k.push('uniao');
  return k;
}

export async function maquinasAgarraMais(fresh = false): Promise<Maquina[]> {
  const all = await listarMaquinasDoCliente(CLIENTE(), fresh);
  return all.filter((m) => CLIENTE().test(m.cliente ?? '') && !/teste|machinepaynew|confrapag/i.test(m.nome));
}

/** Maquinas da AgarraMais naquele local (para a IA achar a certa pelo que o cliente descreveu). */
export async function maquinasDoLocal(local: string) {
  const chaves = chavesDoLocal(local);
  if (chaves.includes('uniao')) return { outraCentral: true, maquinas: [] as Array<Record<string, unknown>> };
  const todas = await maquinasAgarraMais();
  const doLocal = chaves.length ? todas.filter((m) => chaves.some((c) => norm(m.nome).includes(c) || (c === 'tatuape' && /shop\.? tatuape/.test(norm(m.nome))))) : todas;
  return {
    outraCentral: false,
    maquinas: await Promise.all((doLocal.length ? doLocal : todas).map(async (m) => {
      const desde = m.online ? undefined : await offlineDesde(`${m.plataforma}:${m.id}`);
      return { maquina_id: `${m.plataforma}:${m.id}`, nome: m.nome, online: m.online, offline_desde: desde ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).format(new Date(desde)) : undefined, ultima_venda: m.ultimaVenda ?? undefined };
    })),
    obs: doLocal.length ? undefined : 'Não achei máquinas com esse local no nome: esta é a lista de todas. Pergunte o local de novo se não bater.',
  };
}

export async function maquinaPorId(maquinaId: string): Promise<Maquina | undefined> {
  const [p, id] = maquinaId.includes(':') ? maquinaId.split(':') as [Plataforma, string] : [undefined, maquinaId];
  return (await maquinasAgarraMais()).find((m) => m.id === id && (!p || m.plataforma === p));
}

const hojeBr = (offset = 0) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.now() + offset * 86400_000));
const horaBr = (d: Date) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }).format(d);

type Pagamento = { quando: string; ts: number; valor: number; forma: string; situacao: string; explicacao: string };

/**
 * Pagamentos da maquina (hoje e ontem) com o que aconteceu com a jogada:
 * liberada (a maquina recebeu o credito), nao_liberada, expirado (maquina offline: nao cobrou ou estorno automatico),
 * devolvido, ficha_registrada (a maquina contou a ficha/moeda), teste.
 */
export async function pagamentosDaMaquina(m: Maquina): Promise<Pagamento[]> {
  const out: Pagamento[] = [];
  if (m.plataforma === 'compactpay') {
    const r: any = await cp.consultarTransacoesCompactPay({ compactPayId: m.id, inicio: hojeBr(-1), fim: hojeBr() });
    for (const t of r.transacoes ?? []) {
      const d = new Date(t.data);
      const ps = String(t.pulsoStatus || '').toLowerCase();
      const situacao = t.isTeste ? 'teste' : t.jaDevolvido ? 'devolvido' : ps === 'fisico' ? 'ficha_registrada' : /confirm/.test(ps) ? 'liberada' : /expir/.test(ps) ? 'expirado' : 'nao_liberada';
      out.push({ quando: horaBr(d), ts: d.getTime(), valor: Number(t.valor || 0), forma: t.forma || t.tipo, situacao, explicacao: t.descricao || ps });
    }
  } else {
    const svc: any = m.plataforma === 'machinepay' ? mp : mc;
    const r: any = await svc.consultarTransacoesMachinePay({ posId: m.id, inicio: `${hojeBr(-1)}T00:00`, fim: `${hojeBr()}T23:59` });
    for (const t of r.transacoes ?? []) {
      // o extrato vem em UTC (conferido: venda de 18:02Z aparece no painel como "hoje 15:02")
      const d = new Date(t.data);
      const st = String(t.status || ''); const ps = String(t.pulsoStatus || '');
      const manual = /manual/i.test(t.tipo || '') || /teste/i.test(st);
      const situacao = manual ? 'teste' : t.jaDevolvido || /devolv/i.test(st) ? 'devolvido' : /expir/i.test(ps) ? 'expirado' : /aprova/i.test(st) && t.pulsoConsultado ? 'liberada' : 'nao_liberada';
      out.push({ quando: horaBr(d), ts: d.getTime(), valor: Number(t.valor || 0), forma: String(t.tipo || '').replace(/^[^\wÀ-ú]+/, '').trim(), situacao, explicacao: `${st} · pulso ${ps || '-'}` });
    }
  }
  return out.sort((a, b) => b.ts - a.ts);
}

const SIGNIFICA: Record<string, string> = {
  liberada: 'o pagamento entrou e a máquina RECEBEU o crédito (jogada liberada no sistema)',
  nao_liberada: 'o pagamento entrou mas a máquina NÃO recebeu o crédito',
  expirado: 'a máquina estava sem internet e não pegou o pagamento: não foi cobrado ou o estorno é automático',
  devolvido: 'o valor já foi devolvido ao cliente',
  ficha_registrada: 'a máquina contou a ficha ou moeda (entrou crédito)',
  teste: 'crédito manual ou de teste da equipe',
};

/** Confere a maquina: online? e os pagamentos perto do horario e do valor que o cliente disse. */
export async function conferirMaquina(maquinaId: string, o: { horario?: string; valor?: number }) {
  const m = await maquinaPorId(maquinaId);
  if (!m) return { erro: 'Máquina não encontrada entre as da AgarraMais. Use maquinas_do_local de novo.' };
  const st = await statusMaquina(m).catch(() => undefined);
  const pags = await pagamentosDaMaquina(m).catch((e) => { throw new Error(`não consegui ler o sistema (${String(e.message ?? e).slice(0, 80)})`); });
  // perto do horario que o cliente disse (2 h para cada lado); sem horario, as ultimas
  let alvo: number | undefined;
  const hm = o.horario?.match(/(\d{1,2})\s*[:h]\s*(\d{2})?/);
  if (hm) {
    const d = new Date(`${hojeBr()}T${hm[1].padStart(2, '0')}:${(hm[2] ?? '00')}:00-03:00`);
    alvo = d.getTime() > Date.now() + 10 * 60_000 ? d.getTime() - 86400_000 : d.getTime();
  }
  const perto = pags.filter((p) => (alvo === undefined || Math.abs(p.ts - alvo) < 2 * 3600_000) && (!o.valor || p.valor === 0 || Math.abs(p.valor - o.valor) < 0.01));
  const lista = (perto.length ? perto : pags).slice(0, 8).map((p) => ({ quando: p.quando, valor: p.valor, forma: p.forma, situacao: p.situacao, significa: SIGNIFICA[p.situacao] }));
  return {
    maquina: m.nome, maquina_id: `${m.plataforma}:${m.id}`, sistema: m.plataforma === 'compactpay' ? 'CompactPay' : m.plataforma === 'machinepay' ? 'MachinePay' : 'Machine Coin',
    online: st?.online ?? m.online,
    pagamentos: lista,
    achou_o_pagamento_do_cliente: perto.length > 0,
    como_usar: 'Compare com o que o cliente disse (horário, valor, forma). nao_liberada = pagou e não recebeu a jogada: peça liberar com maquina_liberar_jogada. '
      + 'liberada = o sistema mandou a jogada: se a máquina não jogou ou travou, peça para desligar e ligar de novo (botão vermelho atrás da máquina). '
      + 'expirado ou máquina offline = sem internet: diga que o estorno é automático (pode levar de 30 min a alguns dias, conforme o banco) e avise a equipe. '
      + 'Nada encontrado = peça o print do comprovante e confira o horário; não prometa nada.',
  };
}

/** Libera a jogada (credito remoto em R$). So roda depois da aprovacao da equipe. */
export async function liberarJogada(maquinaId: string, valor: number) {
  const m = await maquinaPorId(maquinaId);
  if (!m) throw new Error('máquina não encontrada');
  return { maquina: m.nome, ...(await enviarCredito(m, valor)) };
}
