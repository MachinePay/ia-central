import * as cp from './plataformas/compactPayService.js';
import * as mc from './plataformas/machineCoinService.js';
import * as mp from './plataformas/machinePayService.js';
import { enviarCredito, listarMaquinas, listarMaquinasDoCliente, statusMaquina, type Maquina, type Plataforma } from './maquinas.js';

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

// ------------------------------------------------------------------ diagnostico para o cliente MachinePay (Gustavo)
/**
 * Horario que o cliente disse ("15:30", "3h", "3 e meia", "umas 3") no momento mais recente que ja passou:
 * "3 e meia" de tarde e 15:30, nao 03:30 (teste real de 15/12).
 */
export function horarioDito(h?: string, agora = Date.now()): number | undefined {
  if (!h) return undefined;
  const t = norm(h);
  const m = t.match(/(\d{1,2})\s*(?:[:h]\s*(\d{2})?|e\s+meia|horas?)?/);
  if (!m) return undefined;
  const hora = Number(m[1]); const min = /e\s+meia/.test(t) ? 30 : Number(m[2] ?? 0);
  if (hora > 23 || min > 59) return undefined;
  const candidatos: number[] = [];
  const tarde = /tarde|noite/.test(t); const manha = /manha|madrugada/.test(t);
  const horas = hora >= 12 ? [hora] : tarde ? [hora + 12] : manha ? [hora] : [hora, hora + 12];
  const diaBr = (off: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date(agora + off * 86400_000));
  for (const hh of horas) {
    for (const dia of [0, -1]) {
      const d = new Date(`${diaBr(dia)}T${String(hh).padStart(2, '0')}:${String(min).padStart(2, '0')}:00-03:00`).getTime();
      if (d <= agora + 10 * 60_000) candidatos.push(d);
    }
  }
  return candidatos.length ? Math.max(...candidatos) : undefined;
}
const formaBate = (dita: string | undefined, forma: string) => !dita || (/pix/i.test(dita) ? /pix/i.test(forma) : /cart|cr[eé]d|d[eé]b/i.test(dita) ? /cart|cr[eé]d|d[eé]b/i.test(forma) : true);
const nrmTxt = (t: string) => norm(t).replace(/[^a-z0-9]+/g, ' ').trim();
const junto = (t: string) => nrmTxt(t).replace(/ /g, '');

/** Distancia de edicao (Levenshtein). */
function distancia(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let ant = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, ant + (a[i - 1] === b[j - 1] ? 0 : 1));
      ant = t;
    }
  }
  return d[b.length];
}
/** 0..1: quanto as duas palavras se parecem (1 = iguais; uma comecando com a outra conta como bem parecida). */
function parecido(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) return 0.9;
  return 1 - distancia(a, b) / Math.max(a.length, b.length);
}

/**
 * Nota 0..1 de quanto o que o cliente escreveu bate com um nome do sistema, com arredondamento: ignora acento, espaco
 * e pontuacao ("AgarraMais" = "Agarra Mais"), aceita erro pequeno de digitacao e vale se cada palavra dita estiver no nome.
 */
export function notaNome(dito: string, nome: string): number {
  const dj = junto(dito); const nj = junto(nome);
  if (!dj || !nj) return 0;
  if (dj === nj) return 1;
  if (dj.length >= 4 && nj.includes(dj)) return 0.95;
  const inteiro = parecido(dj, nj);
  const palavras = nrmTxt(dito).split(' ').filter((w) => w.length >= 2 && !/^(do|da|de|dos|das|o|a|em|no|na|ponto|caixa|maquina|maquininha|conta|loja|shopping|shop|pegar|bichinho|bichinhos|pelucia|pelucias|urso|ursinho|brinquedo|brinquedos|premio|jogo|jogar|garra|perto|la|ali|frente|lado|praca|alimentacao|entrada|pequena)$/.test(w));
  const doNome = nrmTxt(nome).split(' ');
  const porPalavra = palavras.length ? palavras.reduce((s, w) => s + Math.max(...doNome.map((n) => parecido(w, n)), nj.includes(w) && w.length >= 3 ? 0.9 : 0), 0) / palavras.length : 0;
  return Math.max(inteiro, porPalavra);
}

/** Os de nota mais alta, se passarem do corte (empates e quase-empates ficam juntos). */
export function maisParecidos<T>(itens: T[], nota: (t: T) => number, corte = 0.75): T[] {
  const n = itens.map((t) => ({ t, v: nota(t) })).filter((x) => x.v >= corte);
  if (!n.length) return [];
  const top = Math.max(...n.map((x) => x.v));
  return n.filter((x) => (top === 1 ? x.v === 1 : x.v >= top - 0.05)).map((x) => x.t);
}

/** O ponto (= caixa) que o cliente disse, entre as maquinas da conta, com arredondamento. Sem ponto: todas. */
export function acharPonto<T extends { nome: string }>(maquinas: T[], ponto?: string): T[] {
  if (!ponto?.trim()) return maquinas;
  return maisParecidos(maquinas, (m) => notaNome(ponto, m.nome));
}

/**
 * Pagamento que nao chega na maquina do cliente MachinePay (15/12, Gabriel): acha a maquina pela CONTA do cliente e
 * pelo PONTO (o nome do caixa; o cliente quase sempre chama de "ponto") e junta o que da para ver no sistema: online
 * ou offline, internet oscilando (pagamento que expirou com a maquina sem internet), ultimo pagamento e se o pulso
 * chegou, e o ultimo pulso que chegou. O resumo vai para o Gabriel.
 */
export async function diagnosticoMaquina(o: { conta?: string; ponto?: string; local?: string; horario?: string; valor?: number; forma?: string }) {
  let doPonto: Maquina[];
  let contaTxt: string;
  const conta = o.conta?.trim() ?? '';
  if (conta.length >= 3) {
    // dono do ponto (operador): conta + ponto
    const filtro = { source: `aprox:${junto(conta)}`, test: (nome: string) => notaNome(conta, nome) >= 0.75 };
    const candidatas = (await listarMaquinasDoCliente(filtro).catch(() => [] as Maquina[]))
      .filter((m) => !/teste|machinepaynew|confrapag/i.test(m.nome));
    // a conta mais parecida (e as quase iguais a ela)
    const contas = maisParecidos([...new Set(candidatas.map((m) => m.cliente ?? ''))], (c) => notaNome(conta, c));
    const daConta = candidatas.filter((m) => contas.includes(m.cliente ?? ''));
    if (!daConta.length) return { achou: false, motivo: `Não achei a conta "${conta}" na MachinePay.` };
    doPonto = acharPonto(daConta, o.ponto ?? o.local);
    contaTxt = contas.join(' / ');
    if (!doPonto.length) return { achou: false, motivo: `Achei a conta ${contaTxt}, mas nenhum ponto parecido com "${o.ponto ?? o.local}".` };
  } else {
    // quem joga: nao sabe conta nem ponto; acha pelo local e pela maquina que descreveu, entre todas
    let onde = [o.local, o.ponto].filter(Boolean).join(' ').trim();
    // "maquina de pegar bichinho", "pelucia", "garra" = grua
    if (/bichinho|pelucia|garra|pegar|urso|grua/i.test(norm(onde)) && !/\bgrua\b/i.test(norm(onde))) onde += ' grua';
    onde = onde.replace(/\bgrande\b/gi, 'gigante'); // "grua grande" = "Grua Gigante"
    if (onde.length < 3) return { erro: 'Falta onde fica a máquina (shopping, cidade, local) e qual máquina é.' };
    const chaves = chavesDoLocal(onde);
    const todas = (await Promise.all((['machinepay', 'machinecoin', 'compactpay'] as Plataforma[]).map((p) => listarMaquinas(p).catch(() => [] as Maquina[])))).flat()
      .filter((m) => !/teste|machinepaynew|confrapag/i.test(m.nome));
    doPonto = maisParecidos(todas, (m) => Math.max(notaNome(onde, m.nome), chaves.length ? notaNome([...chaves, onde].join(' '), m.nome) : 0));
    contaTxt = [...new Set(doPonto.map((m) => m.cliente ?? '?'))].join(' / ');
    if (!doPonto.length) return { achou: false, motivo: `Não achei máquina parecida com "${onde}".` };
  }
  if (doPonto.length > 8 && !o.horario && !o.valor) return { achou: false, motivo: `Achei ${doPonto.length} máquinas parecidas: preciso de mais detalhe (qual máquina, horário e valor do pagamento).` };
  doPonto = doPonto.slice(0, 8);
  const um = async (m: Maquina) => {
  const [st, pags, desde] = await Promise.all([
    statusMaquina(m).catch(() => undefined),
    pagamentosDaMaquina(m).catch(() => [] as Pagamento[]),
    offlineDesde(`${m.plataforma}:${m.id}`),
  ]);
  const online = (st as any)?.online ?? m.online;
  const reais = pags.filter((p) => p.situacao !== 'teste');
  const expirados = reais.filter((p) => p.situacao === 'expirado');
  const ultimoPulso = reais.find((p) => p.situacao === 'liberada' || p.situacao === 'ficha_registrada');
  const ultimo = reais[0];
  const alvo = horarioDito(o.horario);
  // ate 1 h de diferenca do horario que o cliente disse (com 2 h, "umas 2 da tarde" achava o pagamento das 12h59)
  const doCliente = reais.find((p) => (alvo === undefined || Math.abs(p.ts - alvo) <= 3600_000) && (!o.valor || Math.abs(p.valor - o.valor) < 0.01) && formaBate(o.forma, p.forma));
  const linha = (p?: Pagamento) => (p ? `${p.quando} · R$ ${p.valor.toFixed(2).replace('.', ',')} · ${p.forma} · ${SIGNIFICA[p.situacao] ?? p.situacao}` : 'nenhum hoje nem ontem');
  const internet = !online ? `OFFLINE${desde ? ` desde ${horaBr(new Date(desde))}` : ''}`
    : expirados.length ? `online agora, mas OSCILANDO (${expirados.length} pagamento(s) expirado(s) por falta de internet, o último às ${expirados[0].quando})` : 'online';
  const wifi = (st as any)?.wifi ? ` · sinal wifi ${(st as any).wifi}` : '';
  const resumo = [
    `Ponto ${m.nome} (${m.plataforma === 'machinepay' ? 'MachinePay' : m.plataforma === 'compactpay' ? 'CompactPay' : 'Machine Coin'} ${m.id})`,
    `Internet: ${internet}${wifi}`,
    `Último pagamento: ${linha(ultimo)}`,
    `Último pulso que chegou: ${ultimoPulso ? `${ultimoPulso.quando} · R$ ${ultimoPulso.valor.toFixed(2).replace('.', ',')}` : 'nenhum hoje nem ontem'}`,
    ...(o.horario || o.valor ? [`Pagamento que o cliente citou (${[o.horario, o.valor ? `R$ ${o.valor}` : ''].filter(Boolean).join(', ')}): ${doCliente ? linha(doCliente) : 'não achei no sistema'}`] : []),
  ].join('\n');
  return { ponto: m.nome, online, oscilando: online && expirados.length > 0, resumo, achou_pagamento_citado: doCliente ? linha(doCliente) : undefined };
  };
  let maquinas = await Promise.all(doPonto.map(um));
  if (maquinas.length > 1 && (o.horario || o.valor)) {
    const comPagamento = maquinas.filter((x) => x.achou_pagamento_citado);
    if (comPagamento.length) maquinas = comPagamento;
  }
  return {
    achou: true,
    conta: contaTxt,
    maquinas: maquinas.map(({ resumo, ...r }) => ({ ...r, resumo })),
    resumo: [`Conta ${contaTxt}${o.ponto || o.local ? ` · cliente disse "${[o.ponto, o.local].filter(Boolean).join(', ')}"` : ''}`, ...maquinas.map((x) => x.resumo)].join('\n\n'),
  };
}
