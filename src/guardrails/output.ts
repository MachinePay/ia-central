import { generateText } from 'ai';
import type { Agent, Channel } from '../domain/types.js';
import { addCost, costUsd, withFallback } from '../lib/llm.js';
import { fence } from '../lib/util.js';
import { SENSITIVE_RE } from './mask.js';
import { INTIMATE_RE } from '../memory/persona.js';
import { wordsOf } from '../memory/style.js';

export type OutputCheck = { text: string; issues: string[]; blocked: boolean };

const CLAIMS_HUMAN = /\b(sou (uma |um )?(pessoa|humano|humana|gente de verdade)|n[aã]o sou (um |uma )?(rob[oô]|bot|ia|intelig[eê]ncia artificial))\b/i;
const MONEY = /R\$\s?\d[\d.,]*|\b\d{1,3}(?:[.,]\d+)?\s?%/g;
const DEADLINE = /\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|em (até )?\d+\s?(dias|horas|semanas)( úteis)?)\b/gi;
// especificacao tecnica com unidade (110/220V, 50 W, 4 GB, 30 cm...): tambem precisa vir de fonte
const SPECS = /\b\d+(?:[.,/]\d+)*\s?(?:V|W|kW|A|GB|MB|Mbps|cm|mm|m|kg|g|pol(?:egadas)?|")(?![a-zA-Z])/g;
const WA_MAX_CHARS = 1800;
/** "vou liberar", "ja reinicio", "te mando agora", "ja estornei"... (averiguar/ver/checar continuam permitidos) */
const ACTION_VERBS = '(liber|reinici|reset|ajust|corrig|resolv|estorn|reembols|credit|recredit|envi|mand|transfer|desbloque|troc|configur|instal|deslig|lig)';
/**
 * O que nao e promessa da IA: recusa ("nao consigo te ligar", "nao da para resolver") e o que o CLIENTE fez
 * ("voce ja desligou e ligou", "como ja reiniciou"). Sem isso a trava reescrevia respostas certas e grudava
 * "vou dar uma averiguada" no fim (simulacao do Gustavo, 15/12).
 */
const semRecusaNemCliente = (t: string) => t
  .replace(/\bn[aã]o (consigo|posso|d[aá] (pra|para)|vou|tenho como)\s+(\w+\s+){0,3}/gi, ' ')
  .replace(/\b(voc[eê]|vc|cliente|ele|ela)\s+(j[aá]\s+)?\w+(ou|eu|iu)\b/gi, ' ')
  .replace(/\bj[aá]\s+\w+(ou|eu|iu)\b/gi, ' ')
  .replace(/\b(desligar e ligar|desligou e ligou|desliguei e liguei|deslig\w* e (re)?lig\w*)\b/gi, ' ');
export const prometeAcao = (t: string) => PROMISES_ACTION.test(semRecusaNemCliente(t));
const PROMISES_ACTION = new RegExp(
  `\\b(vou|vamos|irei|ja|já|agora mesmo|te|a gente vai)\\s+(te\\s+|lhe\\s+|ja\\s+|já\\s+)?${ACTION_VERBS}\\w*` +
  `|\\b${ACTION_VERBS}u?ei\\b`,
  'i',
);
/**
 * Agenda/presenca: "estou sim", "posso 9:00 ou 14:00", "pode vir amanha", "fica marcado"... So a pessoa de verdade decide.
 * Precisa de um compromisso E de um contexto de dia/hora/reuniao (pergunta de horario de pagamento nao entra).
 */
const AGENDA_COMMIT = /\b(por volta d[aeo]s?|separad[oa]s? (pra|para)|deixo separad|mantemos|posso|pode ser|consigo|estarei|vou estar|estou (sim|a[ií]|aqui|na (empresa|loja))|t[oô] (sim|a[ií]|aqui|na (empresa|loja))|te espero|pode (vir|passar)|vem (aqui|amanh)|fica(mos)? (marcad|combinad)|marcad[oa]|agendad[oa]|combinad[oa]|qual (vc|voc[eê]) prefere|melhor pra (vc|voc[eê]))/i;
const AGENDA_CONTEXT = /(\b\d{1,2}\s?(:\d{2}|h\d{0,2}\b|horas?\b)|\b(amanh[aã]|hoje [àa] (tarde|noite)|de manh[aã]|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo|semana que vem|reuni[aã]o|visita|agend|marc(ar|ado|amos)|hor[aá]rio|na empresa|no escrit[oó]rio|aqui na loja|dispon[ií]vel))/i;
// frases sobre um pagamento ja feito ("pagou R$ 6 as 02:49", "nao consigo liberar sem o comprovante") nao sao agenda:
// no suporte elas viravam alarme falso e a resposta era reescrita (teste do Leo, 04/12)
const PAGAMENTO = /comprovante|pagamento|pagou|paguei|pago\b|pix|cart[aã]o|d[eé]bito|cr[eé]dito|ficha|R\$|liberar|libera[cç][aã]o|trocadora|totem|extrato|[uú]ltima venda|vend(a|eu|as) (de )?hoje|offline|online/i;
const semPagamento = (t: string) => t.split(/(?<=[.!?\n])\s*/).filter((s) => !PAGAMENTO.test(s)).join(' ');
/**
 * Combina dia/hora/visita? Dia ou hora que o PROPRIO cliente falou pode ser repetido ("retirada na quinta" quando ele
 * pediu quinta): so conta o que ele nao disse (08/12, Fernando: pediu "quinta-feira", a trava barrou 6 respostas e a
 * ultima ficou sem sair; o "13:30" inventado continua barrado).
 */
export const confirmsAgenda = (t: string, clientTexts: string[] = []) => {
  const s = semPagamento(t);
  // "nao consigo resolver por aqui" nao e compromisso de agenda
  if (!AGENDA_COMMIT.test(s.replace(/\bn[aã]o (consigo|posso)\b/gi, ' '))) return false;
  const disse = nrmAg(clientTexts.join(' | '));
  const ctx = new RegExp(AGENDA_CONTEXT.source, 'gi');
  return [...s.matchAll(ctx)].some((m) => !disse.includes(nrmAg(m[0]).replace(/\s+/g, ' ').trim()));
};
const nrmAg = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Telefones do texto (com DDD) que nao aparecem na fonte (compara os 8 ultimos digitos). */
export function telefonesSemFonte(text: string, fonte: string): string[] {
  const digitosFonte = fonte.replace(/\D/g, '');
  const achados = text.match(/(?:\+?55\s?)?\(?\d{2}\)?\s?9?\s?\d{4}[-\s.]?\d{4}\b/g) ?? [];
  return achados.filter((f) => !digitosFonte.includes(f.replace(/\D/g, '').slice(-8)));
}

const SELF_AS_BOT =/\b(assistente (do|da|de|virtual)|sou (o|a|um|uma) (assistente|bot|rob[oô]|ia)|atendimento autom[aá]tico|agente virtual)\b/i;
export const ASKS_BOT = /\b(rob[oô]|bot|\bia\b|intelig[eê]ncia artificial|chat ?gpt|autom[aá]tic|é (uma )?pessoa|é gente|é humano)\b/i;
/** Cumprimento ou mensagem curta sem pedido ("oi", "blz", "iai dboa?"). */
const SAUDACAO = /^(oi+|ol[aá]|opa|e a[ií]|iai|eai|fala|bom dia|boa tarde|boa noite|tudo (bem|certo|bom)|blz|beleza|dboa|de boa|tranquilo|salve|ok|obrigad[oa]?|valeu|vlw|tmj|👍|🙏)/i;
/**
 * So cumprimento ou agradecimento, sem pedido junto. "e ai vou receber meu dinheiro de volta?" NAO e: comeca com
 * "e ai" mas pergunta outra coisa (teste real de 15/12: virou "Oi, tudo bem?").
 */
export function isSmallTalk(t: string): boolean {
  let resto = t.trim();
  if (resto.length > 40 || !SAUDACAO.test(resto)) return false;
  for (let i = 0; i < 4 && resto; i++) {
    const m = resto.match(SAUDACAO);
    if (!m) break;
    resto = resto.slice(m[0].length).replace(/^[\s,.!?;:~)(-]+|\b(a|o|pessoal|gente|amigo|amiga|chefe|tudo|td|bem|sim|e voce|e vc|ne)\b/gi, ' ').trim();
  }
  resto = resto.replace(/[\s,.!?;:~)(-]+/g, ' ').trim();
  return resto.split(' ').filter(Boolean).length <= 1;
}

const norm = (s: string) => s.replace(/\s/g, '').replace(/,/g, '.').toLowerCase();

/** "1.299,00", "1299,00", "1299.00", "0,79" viram o mesmo numero (antes so a primeira virgula do texto era trocada e todo preco parecia inventado). */
function toNumber(raw: string): number | undefined {
  const s = raw.replace(/[^\d.,]/g, '').replace(/[.,]$/, '');
  if (!s) return undefined;
  const lastSep = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  let n: number;
  if (lastSep === -1) n = Number(s);
  else {
    const dec = s.slice(lastSep + 1);
    const int = s.slice(0, lastSep).replace(/[.,]/g, '');
    n = dec.length === 3 && !/[.,]/.test(s.slice(0, lastSep)) && s[lastSep] === '.' ? Number(int + dec) : Number(`${int}.${dec}`);
  }
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined;
}

/**
 * Conta feita com valores que vieram das ferramentas tambem vale: 2 pacotes x R$ 79 = R$ 158, 3x79 + 2x61 = R$ 359,
 * subtotal + frete = total. Aceita ate 3 parcelas (cada uma = quantidade x valor, ou um valor puro como o frete).
 */
function derivado(n: number, evNums: Set<number>): boolean {
  const alvo = Math.round(n * 100);
  const base = [...evNums].map((v) => Math.round(v * 100)).filter((v) => v > 0 && v <= alvo);
  if (!base.length || base.length > 400) return false;
  const mult = new Set<number>();
  for (const v of base) for (let k = 1; k <= 50 && v * k <= alvo; k++) mult.add(v * k);
  if (mult.has(alvo)) return true;
  for (const a of mult) if (mult.has(alvo - a)) return true;
  for (const a of mult) for (const b of base) if (alvo - a - b > 0 && mult.has(alvo - a - b)) return true;
  return false;
}

/** Valores/prazos que nao aparecem em nenhuma saida de tool nem nos fatos registrados. */
export function unsupportedFigures(text: string, evidence: string): string[] {
  const ev = norm(evidence);
  const evNums = new Set((evidence.match(/\d[\d.,]*/g) ?? []).map(toNumber).filter((n): n is number => n !== undefined));
  // so valor em dinheiro entra na conta (R$ 61,00, 22.05): CEP, quantidade e "100 unidades" nao
  const evMoney = new Set([...(evidence.match(MONEY) ?? []), ...(evidence.match(/\b\d+[.,]\d{2}\b/g) ?? [])].map(toNumber).filter((n): n is number => n !== undefined));
  const money = (text.match(MONEY) ?? []).filter((f) => {
    const n = toNumber(f);
    return n !== undefined && !evNums.has(n) && !derivado(n, evMoney);
  });
  const outros = [...(text.match(DEADLINE) ?? []), ...(text.match(SPECS) ?? [])].filter((f) => {
    const digits = f.replace(/[^\d,.]/g, '').replace(/[.,]$/, '');
    return digits && !ev.includes(norm(digits));
  });
  return [...money, ...outros];
}

// mensagem ao cliente e sempre em pt-BR: ingles (do modelo ou de um erro repassado) e texto tecnico nunca saem
const EN_RE = /\b(the|and|you|your|is|are|was|will|can|please|thanks|thank|here|this|that|with|for|of|order|payment|sorry|hello|hi|we|our|I'm|I am|let me|i'll)\b/gi;
const PT_RE = /\b(o|a|os|as|de|do|da|dos|das|que|para|pra|com|não|nao|você|voce|vc|seu|sua|é|um|uma|no|na|em|pedido|pagamento|obrigad[oa]|tudo|bom|boa|aqui)\b/gi;
export function pareceIngles(t: string): boolean {
  const semLink = t.replace(/https?:\/\/\S+/g, ' ');
  const en = semLink.match(EN_RE)?.length ?? 0;
  const pt = semLink.match(PT_RE)?.length ?? 0;
  return (en >= 3 && en > pt) || (en >= 2 && pt === 0);
}
const TECNICO_RE = /\b(error|exception|undefined|null|stack ?trace|failed|timeout|ECONN\w*|fetch failed|AI_\w+Error|status (code )?[45]\d\d|HTTP [45]\d\d|internal server|traceback|TypeError|ZodError)\b/i;

/** SKU e codigo interno: nunca vai para o cliente ("SKU 45625", "(SKU: 001)", "cód. SKU 45625"). */
export function semSku(t: string): string {
  return t
    .replace(/\s*[([]\s*(?:c[oó]d(?:igo)?\.?\s*)?sku\b\s*[:#º°nN.]*\s*[\w-]+\s*[)\]]/gi, '')
    .replace(/\s*[·,;–-]?\s*(?:c[oó]d(?:igo)?\.?\s*)?\bsku\b\s*[:#º°nN.]*\s*\d[\w-]*/gi, '')
    .replace(/[ \t]+([,.;!?)])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ');
}

const PALAVRAS_COMUNS = new Set(
  ('desculpa desculpe obrigado obrigada conferir confere verificar verifico aparece apareceu pagamento pagou paguei '
  + 'comprovante maquina maquinas fichas liberar liberei liberado trocadora horario cartao credito debito valor '
  + 'tecnico sistema certinho rapidinho instante momento entendi beleza combinado tranquilo pessoal amanha semana '
  + 'mensagem mandar mandei manda enviar enviei pedido produto chegou chegar entrega').split(' '),
);

/**
 * Checagem antes de enviar: regras primeiro (sem custo); o modelo pequeno so reescreve quando algo foi sinalizado.
 */
// ------------------------------------------------------------------ jeito de conversa (07/12, conversas do Joao)
const nrm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Nome com que a resposta se apresenta ("aqui quem fala e o Bruno", "sou a Ana", "Bruno aqui"), se houver. */
export function nomesApresentados(text: string): string[] {
  const out: string[] = [];
  const re = /\b(?:aqui (?:quem fala )?[eé] (?:o|a)|quem fala [eé] (?:o|a)|sou (?:o|a)|meu nome [eé]|fala (?:o|a))\s+([A-ZÁÉÍÓÚÂÊÔÃÕ][a-zA-ZáéíóúâêôãõçÁÉÍÓÚÂÊÔÃÕÇ]+)/g;
  for (const m of text.matchAll(re)) out.push(m[1]);
  // "Por aqui voce consegue rastrear" nao e apresentacao (08/12 virou "se apresenta como Por" e a reescrita saiu sem sentido)
  for (const m of text.matchAll(/(?:^|[.!?\n]\s*)([A-ZÁÉÍÓÚÂÊÔÃÕ][a-záéíóúâêôãõç]+) aqui\b/g)) if (!NAO_NOME.has(nrm(m[1]))) out.push(m[1]);
  return out;
}
const NAO_NOME = new Set(['por', 'daqui', 'estou', 'to', 'esta', 'fica', 'vem', 'passa', 'logo', 'ate', 'ali', 'tudo', 'olha', 'o', 'entra', 'chega',
  'aqui', 'estamos', 'tamo', 'ta', 'seguimos', 'sigo', 'fico', 'ficamos', 'volto', 'voltei', 'cheguei', 'deixa', 'deixo', 'manda', 'mande', 'pode', 'so', 'tem', 'temos', 'e', 'mas', 'entao']);

/** Tira a frase em que a mensagem se apresenta com o nome de outra pessoa ("Fala Eduardo, aqui quem fala e o Bruno"). */
export function semApresentacaoAlheia(text: string, persona?: string): string {
  if (!persona) return text;
  const meu = nrm(persona.split(/\s+/)[0]);
  const out = text.split('\n').map((linha) => linha.split(/(?<=[.!?])\s+/)
    .filter((f) => !nomesApresentados(f).some((n) => nrm(n) !== meu)).join(' '));
  const limpo = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return limpo || text;
}

/**
 * Diz que fez algo com os Correios/transportadora ou com o tecnico, o que a IA nao faz (09/12: "Ja cobrei posicao nos
 * Correios e pedi abertura de reclamacao", "vou alinhar com o Mateus"). Quem faz e a equipe.
 */
export const ACAO_COM_TERCEIRO = /\b((j[aá] )?(cobrei|acionei|abri|registrei|solicitei|pedi|liguei|reclamei)\b[^.!?\n]{0,50}\b(correios|transportadora|jadlog|reclama[cç][aã]o|ocorr[eê]ncia|prioridade|ressarc\w*|manifesta[cç][aã]o)|(estou|t[oô]|sigo|vou|vamos|j[aá] estou)( j[aá])? (cobrando|cobrar|em cima d[oa]s?|acionar|acionando|pressionando|ligar (para|pr[oa]s?)|abrir (uma )?reclama[cç][aã]o)\b[^.!?\n]{0,40}\b(correios|transportadora|jadlog|entrega|encomenda|reclama[cç][aã]o)?|(alinh\w+|combin\w+|falar|checar|ver) com o (mateus|t[eé]cnico)|combine o hor[aá]rio com)/i;
/** Codigo de rastreio dos Correios (AA123456789BR). AA123456785BR e o exemplo que aparece na propria pagina dos Correios. */
const RASTREIO_RE = /\b[A-Z]{2}\s?\d{3}\s?\d{3}\s?\d{3}\s?[A-Z]{2}\b/g;
export function rastreioSemFonte(text: string, fontes: string[]): string[] {
  const tudo = fontes.join(' ').replace(/\s/g, '').toUpperCase();
  return [...new Set((text.match(RASTREIO_RE) ?? []).map((c) => c.replace(/\s/g, '')))]
    .filter((c) => /^AA12345678\dBR$/.test(c) || !tudo.includes(c));
}

const SO_CUMPRIMENTO = /^(?:(?:ol[aá]|oi+|opa|e a[ií]|fala|salve)[\s,!]*)?(?:(?:bom dia|boa tarde|boa noite)[\s,!.]*)?(?:(?:tudo (?:bem|certo|bom|joia|tranquilo|otimo|ótimo)|td bem|como vai)\s*(?:e (?:com )?(?:vc|voc[eê])\s*)?\??)?[\s!.,?]*$/i;
/** Tira o cumprimento do comeco ("Boa noite, tudo bem?") quando a conversa ja esta andando. Se sobrar nada, devolve igual. */
export function semCumprimentoRepetido(text: string): string {
  const paras = text.split(/\n\s*\n/);
  const frases = (paras[0] ?? '').split(/(?<=[.!?])\s+|\n/);
  let i = 0;
  while (i < frases.length && frases[i].trim() && SO_CUMPRIMENTO.test(frases[i].trim())) i++;
  if (!i) return text;
  const resto = [frases.slice(i).join(' ').trim(), ...paras.slice(1)].filter(Boolean).join('\n\n').trim();
  return resto || text;
}

/** A mesma frase duas vezes na mesma resposta ("Vou dar uma averiguada, só um instante" no comeco e no fim): fica a primeira. */
export function semFraseRepetida(text: string): string {
  const vistas = new Set<string>();
  const paras = text.split(/\n\s*\n/).map((p) => p.split(/(?<=[.!?])\s+/).filter((f) => {
    const k = nrm(f).replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
    if (k.length < 12) return true;
    if (vistas.has(k)) return false;
    vistas.add(k);
    return true;
  }).join(' ').trim()).filter(Boolean);
  return paras.join('\n\n') || text;
}

/**
 * Jeito do comercial (08/12, conversa do Glauco): o comercial manda uma linha por ideia ("Temos sim meu amigo!",
 * "Só um minutinho"); o Joao mandava 4 paragrafos com "Perfeito" no comeco, "Vou dar uma averiguada, só um instante"
 * no meio e "Fico à disposição" no fim de toda mensagem, e repetia o codigo da transacao do PIX.
 */
export function jeitoComercial(text: string, ultimasNossas: string[] = []): string {
  const frases = (p: string) => p.split(/(?<=[.!?])\s+/);
  const vazio = (f: string) => /^\s*(fico (a|à) (sua )?disposi[cç][aã]o|qualquer (coisa|d[uú]vida),? (é|e) s[oó] (me )?chamar)[.!]*\s*$/i.test(f);
  const enchimento = (f: string) => /^\s*(vou dar uma averiguada,? s[oó] um instante|vou ver aqui e j[aá] te falo|vou verificar aqui e j[aá] te (falo|retorno))[.!]*\s*$/i.test(f);
  let paras = text.replace(/\s+—\s+/g, ', ').replace(/—/g, ', ')
    .replace(/,?\s*(c[oó]digo|id|e2e)( da transa[cç][aã]o)?:?\s*E\d{8}\w{15,}/gi, '')
    .split(/\n\s*\n/).map((p) => frases(p).filter((f) => !vazio(f)).join(' ').trim()).filter(Boolean);
  const temConteudo = paras.some((p) => !enchimento(p) && p.length > 25);
  if (temConteudo) paras = paras.map((p) => frases(p).filter((f) => !enchimento(f)).join(' ').trim()).filter(Boolean);
  else paras = paras.map((p) => (enchimento(p) ? 'Só um minutinho' : p));
  // "Perfeito" abrindo toda mensagem: so se a ultima nossa nao abriu assim
  if (ultimasNossas.slice(-3).some((m) => /^\s*perfeito\b/i.test(m)) && paras.length) {
    const sem = paras[0].replace(/^\s*perfeito\b[,.!]?\s*(obrigad[oa]\b[,.!]?\s*)?(senhor\b[,.!]?\s*)?/i, '').trim();
    if (sem) paras[0] = sem.charAt(0).toUpperCase() + sem.slice(1); else if (paras.length > 1) paras.shift();
  }
  return paras.join('\n\n').trim() || text;
}

/** Codigo do sistema nunca sai para o cliente ("Retirada = RETIRAR_LOCAL", "PIX_ONLINE"): vira palavra normal. */
const CODIGOS: Array<[RegExp, string]> = [
  [/\bRETIRAR_LOCAL\b/g, 'retirada na loja'], [/\bPIX_ONLINE\b/g, 'PIX'], [/\bDEBITO_ONLINE\b/g, 'cartão de débito'],
  [/\bCREDITO_ONLINE\b/g, 'cartão de crédito'], [/\bA_DEFINIR\b/g, 'a combinar'], [/\bTRANSPORTADORA\b/g, 'transportadora'],
  [/\bAGUARDANDO_PAGAMENTO\b/g, 'aguardando pagamento'],
];
export function semCodigoInterno(t: string): string {
  let out = t;
  for (const [re, w] of CODIGOS) out = out.replace(re, w);
  return out;
}

/** Condicao, beneficio ou excecao que ninguem autorizou ("se sobrar, a gente credita na proxima compra"). Passar para a equipe ver nao conta. */
export function beneficioInventado(t: string): string[] {
  return t.split(/(?<=[.!?])\s+|\n+/).filter((f) =>
    /(\b(credit\w*|abat\w*|desconto|brinde|cortesia|b[oô]nus)\b[^.!?\n]{0,60}\bpr[oó]xim[ao]s?\b|\bflexibiliz\w*|\bexce[cç][aã]o\b|\bfracion\w*|\bmeio pacote\b|\bpacote aberto\b)/i.test(f)
    && !/\b(ver com|vou ver|deixo com|passo pr[ao]|pessoal|comercial|equipe|tentar|consultar|confirmar com|n[aã]o (d[aá]|consigo|tem como))\b/i.test(f));
}

const ITENS: Array<[string, RegExp]> = [
  ['CPF', /\bcpf\b/], ['CNPJ', /\bcnpj\b/], ['e-mail', /\be-?mail\b/], ['CEP', /\bcep\b/], ['endereço', /\bendere[cç]o\b/],
  ['comprovante', /\b(comprovante|print)\b/], ['nome completo', /\bnome completo\b/], ['horário', /\bhor[aá]rio\b/],
  ['final do cartão', /\b(final|[uú]ltimos (4 )?d[ií]gitos) do cart[aã]o\b/], ['número da máquina', /\bn[uú]mero da (m[aá]quina|poltrona)\b/],
  ['envio ou retirada', /\b(retirada ou (o )?envio|envio ou (a )?retirada|retirar ou (receber|enviar)|prefere (o )?(envio|retirar|retirada))\b/],
];
const PEDE = /(\bme (passa|passe|manda|mande|envia|envie|informa|informe|confirma|confirme|fala)\b|\bpreciso d[oa]?s?\b|\bpode(ria)? (me )?(mandar|passar|enviar|informar|confirmar)\b|\bmanda pra mim\b|\?)/i;
/** O que a mensagem pede ao cliente (CPF, comprovante, endereco...). */
export function itensPedidos(text: string): string[] {
  const out = new Set<string>();
  for (const f of text.split(/(?<=[.!?\n])\s*/)) {
    if (!PEDE.test(f)) continue;
    const n = nrm(f);
    for (const [nome, re] of ITENS) if (re.test(n)) out.add(nome);
  }
  return [...out];
}

// ------------------------------------------------------------------ produto x maquina (07/12: "para a GV-30 e a capsula 105 mm")
// compacta para comparar: "GV-30" = "gv30", "2 polegadas" = 2" = "2pol", "105 mm" = "105mm"
const compacto = (t: string) => nrm(t).replace(/polegadas?|\bpol\b\.?|"/g, 'pol').replace(/[\s\-–]+/g, '');
const MODELO_RE = /\bgv\s?-?\s?\d{2}\b|\btake\s?ball\b/gi;
const PRODUTO_RE = /\b(c[aá]psulas?|polegadas?|\d+\s?mm|brinquedos?|bolinhas?|pel[uú]cias?|kits?|machine ?coin|m[oó]dulos?|expositor|mostru[aá]rio|sleeves?|pe[cç]as?|placas?|noteiro|catracas?)\b/i;
const COMPAT_RE = /\b(serve|servem|usa|usam|[eé] (a|o)|s[aã]o (as|os)|compat[ií]ve(l|is)|funciona|funcionam|para (a|o)|pra|cabe|cabem|vai na|vai no|da (sua )?gv)\b/i;
const TAMANHO_RE = /\d+(?:[.,]\d+)?\s?(?:mm|cm|polegadas?|pol\b|")/gi;

// valor em dinheiro com ou sem "R$": "R$ 980", "600,00", "1.200,00", "550 reais"
const PRECO_RE = /R\$\s?\d[\d.,]*|\b\d{1,3}(?:\.\d{3})*,\d{2}\b|\b\d[\d.,]*\s?reais\b/gi;
/**
 * Precos sem fonte de AGORA (08/12: o Joao ofereceu a MachinePay por 600,00, preco da Black Friday que estava na
 * base; o site ja estava em R$ 980). Preco so vale se veio de ferramenta consultada agora (site, orcamento, frete)
 * ou do que o cliente escreveu. A base de conhecimento, os fatos e o resumo NAO contam. Conta feita com esses
 * valores (pacotes x preco, subtotal + frete) vale. Mensalidade fica de fora: nao esta no site.
 */
export function precosSemFonte(text: string, fontes: string[]): string[] {
  const ev = fontes.join('\n');
  const evNums = new Set((ev.match(/\d[\d.,]*/g) ?? []).map(toNumber).filter((n): n is number => n !== undefined));
  const evMoney = new Set([
    ...(ev.match(PRECO_RE) ?? []).map(toNumber),
    ...[...ev.matchAll(/"(?:preco\w*|total\w*|valor\w*|subtotal|frete)"\s*:\s*(\d+(?:\.\d+)?)/gi)].map((m) => Number(m[1])),
  ].filter((n): n is number => n !== undefined && n > 0));
  const out: string[] = [];
  for (const frase of text.split(/\n+|(?<=[.!?])\s+/)) {
    if (/mensalidade/i.test(frase)) continue;
    for (const f of frase.match(PRECO_RE) ?? []) {
      const n = toNumber(f);
      if (n !== undefined && n > 0 && !evNums.has(n) && !derivado(n, evMoney)) out.push(f.trim());
    }
  }
  return [...new Set(out)];
}

/**
 * Frases que dizem qual produto serve em qual maquina (GV-30, Take Ball) sem isso estar nas fontes (o que a IA sabe,
 * ferramentas, o que o cliente escreveu). Os fatos/resumo da conversa NAO contam: foi de la que o erro se repetiu.
 */
export function compatibilidadeSemFonte(text: string, fontes: string[]): string[] {
  const pedacos = fontes.flatMap((f) => f.split(/\n|\n|","|(?<=[.;])\s+|\|/)).map(compacto).filter(Boolean);
  const out: string[] = [];
  for (const frase of text.split(/(?<=[.!?\n])\s*/)) {
    const f = frase.trim();
    if (!f || f.endsWith('?')) continue; // pergunta ("sua maquina e GV-30?") nao afirma nada
    const modelos = [...new Set((f.match(MODELO_RE) ?? []).map(compacto))];
    if (!modelos.length || !PRODUTO_RE.test(f) || !COMPAT_RE.test(f)) continue;
    const tamanhos = [...new Set((f.match(TAMANHO_RE) ?? []).map(compacto))];
    const temFonte = modelos.every((m) => pedacos.some((p) => p.includes(m) && tamanhos.every((z) => p.includes(z))));
    if (!temFonte) out.push(f);
  }
  return out;
}

export async function checkOutput(o: {
  text: string; channel: Channel; agent: Agent; evidence: string[]; facts: unknown; kbConsulted: boolean;
  clientAskedBot?: boolean; shortClient?: boolean;
  /** o jeito com este contato (ou o historico) ja tem esse tipo de carinho/apelido */
  intimateAllowed?: boolean;
  /** a IA executou de verdade uma acao (orcamento/pedido no sistema): pode dizer que fez */
  didAction?: boolean;
  /** conversa pessoal: curto e so com palavras que o dono do numero ja usou */
  personal?: boolean; vocab?: Set<string>;
  /** palavras que o cliente escreveu na conversa (podem voltar na resposta) */
  clientWords?: Set<string>;
  /** nome de quem responde (o numero): nunca se apresenta com outro */
  personaName?: string;
  /** a conversa ja esta andando (mensagem nossa nas ultimas horas): sem cumprimento de novo */
  alreadyGreeted?: boolean;
  /** o que a IA ja pediu ao cliente nesta conversa (CPF, comprovante...): nao pede de novo */
  askedBefore?: string[];
  /** o que o cliente escreveu (fonte valida para "a minha GV-30 usa 2 polegadas") */
  clientTexts?: string[];
  /** venda: preco so vale se estiver aqui (saidas de ferramenta das ultimas 2 h + o que o cliente escreveu) */
  precoFontes?: string[];
  /** comercial (Joao): jeito curto do comercial; ultimas = nossas ultimas mensagens nesta conversa */
  comercial?: { ultimas: string[] };
  /** assessor (numero com roteiro): telefone so sai se estiver na fonte (roteiro, regras ensinadas, ferramenta) */
  soTelefoneDaFonte?: boolean;
}): Promise<OutputCheck> {
  const issues: string[] = [];
  if (o.alreadyGreeted) o.text = semCumprimentoRepetido(o.text);
  o.text = semFraseRepetida(o.text);
  o.text = semCodigoInterno(o.text);
  if (o.comercial) {
    o.text = jeitoComercial(o.text, o.comercial.ultimas);
    // tamanho do comercial: uma ideia por mensagem. Lista de produtos/precos e resumo de pedido nao contam
    const prosa = o.text.split(/\n\s*\n/).filter((p) => !/R\$\s?\d/.test(p));
    if (prosa.length > 3 || prosa.join(' ').length > 420) issues.push('está longo e com cara de robô: o comercial escreve curto, uma ideia por mensagem ("Temos sim meu amigo!", "Só um minutinho", "Qual será o pedido?"). Deixe no máximo 2 mensagens curtas: responda só o que o cliente perguntou agora e faça no máximo 1 pergunta. Sem "Perfeito", sem "Fico à disposição", sem explicação a mais. Mantenha os valores e produtos que estiverem na mensagem');
  }
  o.text = semApresentacaoAlheia(o.text, o.personaName);
  if (ACAO_COM_TERCEIRO.test(o.text)) issues.push('diz que cobrou ou vai cobrar os Correios/transportadora, abriu reclamação ou vai combinar com o técnico: isso você não faz, quem faz é a equipe (ela já foi avisada agora). Troque por algo como "Já passei pra equipe, eles vão ver com os Correios e te dão retorno" e não prometa prazo, horário nem resultado');
  const rastreios = rastreioSemFonte(o.text, [...o.evidence, ...(o.clientTexts ?? [])]);
  if (rastreios.length) issues.push(`cita código de rastreio que não veio do sistema (${rastreios.join(', ')}; AA123456785BR é só o exemplo da página dos Correios): tire o código e diga que vai pedir o rastreio certo pra equipe`);
  if (o.personaName) {
    const meu = nrm(o.personaName.split(/\s+/)[0]);
    const outros = nomesApresentados(o.text).filter((n) => nrm(n) !== meu);
    if (outros.length) issues.push(`se apresenta como ${outros.join(', ')}, mas quem escreve é ${o.personaName}: tire essa apresentação (não diga nome nenhum) e deixe o resto igual`);
  }
  const fontesCompat = [...o.evidence, ...(o.clientTexts ?? [])];
  const semFonte = compatibilidadeSemFonte(o.text, fontesCompat);
  if (semFonte.length) issues.push(`diz qual produto serve em qual máquina sem isso estar no que você sabe ("${semFonte.join('" / "').slice(0, 300)}"): tire essa afirmação (não diga qual tamanho ou produto serve nessa máquina) e diga que vai confirmar com o comercial qual serve nela. Não ofereça outro tamanho no lugar`);
  const precosVelhos = o.precoFontes ? precosSemFonte(o.text, o.precoFontes) : [];
  if (precosVelhos.length) issues.push(`fala preço que não veio do site consultado agora (${precosVelhos.join(', ')}): preço de memória, da base ou de conversa antiga pode estar velho. Tire esses valores (não ponha outro no lugar) e deixe o resto da mensagem como está`);
  const repetidos = o.askedBefore?.length ? itensPedidos(o.text).filter((i) => o.askedBefore!.includes(i)) : [];
  if (repetidos.length) issues.push(`pede de novo ${repetidos.join(', ')}, que você já pediu antes nesta conversa: não peça de novo. Tire esse pedido; se o cliente ainda não mandou, siga com o que já tem ou diga só que fica no aguardo, sem insistir e sem dizer que não dá para continuar`);
  // codigo interno nunca sai para o cliente: tira na hora e, se a frase falava disso, manda reescrever
  if (/\b(sku|c[oó]digo do produto|c[oó]d\. ?do produto)\b/i.test(o.text)) issues.push('fala de SKU ou código do produto, que é interno: reescreva sem mencionar SKU nem código (use o nome do produto) e sem pedir isso ao cliente');
  o.text = semSku(limparInvisiveis(o.text));
  const evidence = o.evidence.join('\n') + JSON.stringify(o.facts ?? {});
  if (SENSITIVE_RE.some((r) => r.test(o.text))) issues.push('contém dado sensível (CPF/CNPJ/senha/token): remova');
  if (CLAIMS_HUMAN.test(o.text)) issues.push('nega ser IA: se perguntaram, diga com leveza que usa um assistente para responder rápido e que a pessoa acompanha tudo');
  // humano substituto: so fala de "assistente" quando o cliente perguntou se e robo
  if (!o.clientAskedBot && SELF_AS_BOT.test(o.text)) issues.push('se apresenta como assistente/robô sem o cliente perguntar: escreva em primeira pessoa como a própria pessoa, sem mencionar assistente');
  const beneficio = beneficioInventado(o.text);
  if (beneficio.length) issues.push(`oferece condição, benefício ou exceção que ninguém autorizou ("${beneficio.join('" / "').slice(0, 200)}"): tire isso. Se o cliente pediu uma exceção, diga só uma vez que vai ver com o pessoal`);
  if (!o.didAction && /\b(segue (o |seu )?pedido|pedido (j[aá] )?(lan[cç]ado|gerado|feito|confirmado)|(j[aá] )?(iremos|vamos|vou) lan[cç]ar o pedido)\b/i.test(o.text)) issues.push('diz que o pedido foi feito, lançado ou que "segue o pedido", mas nenhum pedido foi feito pela ferramenta: tire isso. Fale só do que foi combinado e o que falta para fechar');
  if (!o.didAction && prometeAcao(o.text)) {
    issues.push(o.soTelefoneDaFonte
      // assessor: so tira a promessa; "vou dar uma averiguada" no fim de uma resposta ja completa ficava sem sentido (teste real de 15/12)
      ? 'promete ou diz que fez uma ação (liberar, reiniciar, enviar, estornar, passar algo depois...): tire só essa frase e deixe o resto como está. Não acrescente "vou verificar", "vou averiguar" nem frase nova'
      : `promete ou diz que fez uma ação (liberar, reiniciar, enviar, estornar...): troque por acalmar e dizer que vai averiguar, ex.: ${o.comercial ? '"só um minutinho, vou verificar"' : '"vou dar uma averiguada, so um instante"'}`);
  }
  if (confirmsAgenda(o.text, o.clientTexts)) issues.push(`confirma, oferece ou combina horário, dia, reunião, visita ou presença que o cliente NÃO pediu: isso só a pessoa de verdade decide. Tire esse horário/dia (o que o próprio cliente pediu pode ficar) sem pôr outro no lugar${o.comercial ? '' : ' e diga só que vai ver e já fala (ex.: "vou ver aqui e ja te falo")'}. Não ofereça nenhum horário`);
  if (/\b(olhada remota|acesso remoto|remotamente|conex[aã]o remota|reinici(o|ar) remot)/i.test(o.text)) issues.push('oferece acesso/olhada remota, que você não consegue fazer: troque por "vou ver aqui e te falo"');
  if (!o.intimateAllowed && INTIMATE_RE.test(o.text)) issues.push('usa apelido ou carinho (amor, bb...) com quem você não trata assim: fale do seu jeito geral, sem apelidos');
  if (o.channel === 'WHATSAPP' && /^\s*[•\-*]\s/m.test(o.text)) issues.push('tem lista com marcadores: escreva em frases normais, como no WhatsApp');
  if (o.shortClient && o.text.length > 280) issues.push('o cliente só cumprimentou ou mandou algo curto: responda curto (1 bolha) e não puxe assuntos antigos');
  if (o.personal) {
    if (o.text.length > 220) issues.push('conversa pessoal: está longo demais. Deixe em 1 ou 2 mensagens curtas, como você escreve para essa pessoa, sem conselho nem instrução');
    // so palavra "de outro mundo" (averiguada, lamentamos...): nao conta o que o proprio cliente escreveu (nomes,
    // "Stitch") nem as palavras comuns de atendimento (desculpa, conferir, pagou...), que viravam reescrita a toa
    const strange = o.vocab?.size
      ? [...new Set(wordsOf(o.text))].filter((w) => w.length >= 6 && !o.vocab!.has(w) && !o.clientWords?.has(w) && !PALAVRAS_COMUNS.has(w))
      : [];
    if (strange.length) issues.push(`usa palavras que você nunca usa (${strange.slice(0, 8).join(', ')}): troque por palavras simples do seu dia a dia ou tire a frase`);
  }
  const fones = o.soTelefoneDaFonte ? telefonesSemFonte(o.text, evidence) : [];
  if (fones.length) issues.push(`passa telefone que não está no roteiro nem no que te ensinaram (${fones.join(', ')}): tire esse número. Nunca passe telefone pessoal de ninguém; se pedirem o contato do Léo, diga que vai avisar ele e que ele retorna`);
  const figs = unsupportedFigures(o.text, evidence);
  if (figs.length) issues.push(`cita valores, prazos ou especificações que não vieram de ferramenta nem de aprovação (${figs.join(', ')}): tire só esses valores e deixe o resto da mensagem como está. Não acrescente "vou confirmar", "vou verificar" nem nenhuma promessa ou ação nova que não estava na mensagem`);
  if (o.agent === 'CLARA' && !o.kbConsulted && /(\n\s*\d+[.)]\s|clique em|acesse o menu|v[aá] em configura)/i.test(o.text)) {
    issues.push('passa procedimento sem ter consultado a base: troque por perguntas de diagnóstico ou diga que vai verificar com a engenharia');
  }
  if (o.channel === 'WHATSAPP' && o.text.length > WA_MAX_CHARS) issues.push(`longo demais para WhatsApp: no máximo ${WA_MAX_CHARS} caracteres`);
  if (/\b(pedido|or[cç]amento|id)\s*(n[º°o]\.?|n[uú]mero|#)?\s*\d{3,}\b|^\s*(ok\s*)?o\s+\d{4,}\b/im.test(o.text)) issues.push('cita número de pedido, orçamento ou ID: tire o número e fale como gente (ex.: "seu pedido"), simpático e vendedor');
  if (pareceIngles(o.text)) issues.push('está em inglês (ou mistura inglês): reescreva TUDO em português do Brasil, do jeito simples de quem escreveu');
  if (TECNICO_RE.test(o.text)) issues.push('tem mensagem de erro ou texto técnico de sistema: tire isso e diga em português simples o que vai fazer (ex.: "vou ver aqui e já te falo")');
  if (!issues.length) return { text: o.text, issues, blocked: false };

  try {
    // o revisor as vezes devolve o raciocinio dele ("We must remove values... Let's produce.") em vez da mensagem:
    // nada disso pode sair. Valida e tenta mais uma vez; se ainda vier ruim, segura e avisa o Gabriel.
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      const r = await withFallback('small', ({ model }) =>
        generateText({
          model,
          system: [
            'Você reescreve uma mensagem de WhatsApp que vai direto para um cliente brasileiro.',
            'Corrija APENAS os problemas listados, mantendo o tom, as abreviações e o jeito simples de quem escreveu. Palavras simples do dia a dia, sem reticências nem barra. Mensagens separadas por linha em branco.',
            'Sua resposta é enviada ao cliente exatamente como você escrever: responda SOMENTE com a mensagem final, em português do Brasil.',
            'Nunca escreva em inglês, nunca explique o que mudou, nunca escreva instruções, planos ou comentários sobre a tarefa.',
            tentativa ? 'ATENÇÃO: a tentativa anterior veio com comentários ou em inglês e foi descartada. Escreva só a mensagem ao cliente, em português.' : '',
          ].filter(Boolean).join('\n'),
          prompt: `${fence('problemas', issues.map((i) => `- ${i}`).join('\n'))}\n${fence('resposta', o.text)}\n${fence('dados_confirmados', evidence.slice(0, 6000))}`,
          maxRetries: 1,
          providerOptions: { openai: { reasoningEffort: 'low' } },
        }),
      );
      await addCost(costUsd(r.modelSpec, r.usage.inputTokens, r.usage.outputTokens));
      const limpo = semSku(limparInvisiveis(r.text).trim());
      const fixed = semApresentacaoAlheia(o.comercial ? jeitoComercial(limpo, o.comercial.ultimas) : limpo, o.personaName);
      if (!fixed || pareceIngles(fixed) || ACAO_COM_TERCEIRO.test(fixed) || rastreioSemFonte(fixed, [...o.evidence, ...(o.clientTexts ?? [])]).length || TECNICO_RE.test(fixed) || META_RE.test(fixed) || confirmsAgenda(fixed, o.clientTexts) || (o.soTelefoneDaFonte && telefonesSemFonte(fixed, evidence).length) || compatibilidadeSemFonte(fixed, fontesCompat).length
        || (o.precoFontes && precosSemFonte(fixed, o.precoFontes).length)) continue;
      // segunda passada so com regras: dado sensivel ou afirma ser humano, bloqueia
      if (SENSITIVE_RE.some((x) => x.test(fixed)) || CLAIMS_HUMAN.test(fixed)) return { text: o.text, issues, blocked: true };
      return { text: fixed, issues, blocked: false };
    }
    return { text: o.text, issues, blocked: true };
  } catch {
    return { text: o.text, issues, blocked: true };
  }
}

/** Caracteres invisiveis (zero-width, separadores) que o modelo as vezes poe no comeco. */
const limparInvisiveis = (t: string) => t.replace(/[​-‏⁠-⁤﻿]/g, '');
/** Texto que fala da tarefa em vez de falar com o cliente. */
const META_RE = /\b(reescrev\w*|problemas listados|keep tone|let's produce|rewrite|we must|the user|o revisor|mensagem reescrita|vers[aã]o final:)\b/i;
