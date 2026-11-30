import { one, q } from '../lib/db.js';
import { env } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import type { Contact, Message } from '../domain/types.js';

/**
 * Respostas prontas: para as perguntas de sempre (cumprimento, catalogo) a resposta sai do banco, sem o modelo grande.
 * Cada pergunta tem VARIAS versoes, aprendidas das respostas reais da equipe; a versao e sorteada (peso = quantas
 * vezes a equipe usou) e nunca repete a ultima mandada para o mesmo cliente. Escolhe pelo perfil do cliente.
 */
export type Intent = 'saudacao_pergunta' | 'saudacao_simples' | 'catalogo';
type Periodo = 'manha' | 'tarde' | 'noite';

const norm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const words = (t: string) => norm(t).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);

const SAUDACAO = new Set(['oi', 'oii', 'oiii', 'ola', 'opa', 'eai', 'e', 'ai', 'bom', 'boa', 'dia', 'tarde', 'noite', 'tudo', 'bem', 'certo', 'joia',
  'tranquilo', 'como', 'vai', 'voce', 'vc', 'td', 'tdb', 'blz', 'beleza', 'pessoal', 'gente', 'tudobem', 'com', 'ta', 'esta', 'otimo']);
const PERGUNTA = /\b(tudo (bem|certo|joia|tranquilo|bom)|td bem|tdb|como (vai|esta|ta)|tudo bem)\b/;
const PEDIDO_CATALOGO = new Set(['me', 'manda', 'mandar', 'mande', 'envia', 'enviar', 'envie', 'poderia', 'pode', 'podia', 'consegue', 'por', 'favor', 'fsvor',
  'favo', 'pf', 'pfv', 'pfvr', 'porfavor', 'o', 'a', 'seu', 'sua', 'de', 'do', 'da', 'dos', 'das', 'vcs', 'voces', 'tem', 'catalogo', 'catalago', 'catalgo',
  'link', 'qual', 'quero', 'queria', 'gostaria', 'ver', 'receber', 'atualizado', 'completo', 'produtos', 'ai', 'la', 'aqui', 'pra', 'para', 'mim', 'um', 'uma',
  'vcs', 'tem', 'site', 'e', 'o', 'oi', 'ola', 'bom', 'boa', 'dia', 'tarde', 'noite', 'tudo', 'bem', 'certo', 'blz', 'obrigado', 'obrigada', 'agradeco', 'ja']);

/** Classifica o bloco do cliente; so devolve quando o bloco inteiro e SO isso (sem outro pedido junto). */
export function intentOf(text: string): Intent | undefined {
  const t = text.trim();
  if (!t || t.length > 120 || /\[(imagem|audio|áudio|video|vídeo|documento|figurinha)/i.test(t)) return undefined;
  const w = words(t);
  if (!w.length) return undefined;
  if (/cat[aá]l[oa]?go/i.test(norm(t)) && w.every((x) => PEDIDO_CATALOGO.has(x))) return 'catalogo';
  if (t.length <= 60 && w.every((x) => SAUDACAO.has(x))) return PERGUNTA.test(norm(t)) ? 'saudacao_pergunta' : 'saudacao_simples';
  return undefined;
}

const periodoDoTexto = (t: string): Periodo | undefined => {
  const n = norm(t);
  return /bom dia/.test(n) ? 'manha' : /boa tarde/.test(n) ? 'tarde' : /boa noite/.test(n) ? 'noite' : undefined;
};
const periodoAgora = (): Periodo => {
  const h = Number(new Date().toLocaleString('en-US', { timeZone: env.TIMEZONE || 'America/Sao_Paulo', hour: 'numeric', hour12: false })) % 24;
  return h >= 5 && h < 12 ? 'manha' : h >= 12 && h < 18 ? 'tarde' : 'noite';
};

// ------------------------------------------------------------------ perfil do cliente
export type Perfil = { tipo: 'novo' | 'recorrente'; tom: 'informal' | 'formal' | 'neutro'; mensagens: number; atualizado: string };
const INFORMAL = /\b(vc|vcs|blz|mano|mana|kkk+|rs+|tmj|vlw|pq|tb|cara|parceiro|parca|primo|prima|irmao|brother|bro|fechou|suave|show)\b/;
const FORMAL = /\b(senhor|senhora|prezad[oa]s?|grat[oa]|cordialmente|atenciosamente|gentileza|poderiam)\b/;

/** Identifica e salva o perfil do cliente (novo ou recorrente; jeito de falar). Recalcula no maximo 1 vez por dia. */
export async function perfilDoContato(contact: Contact & { perfil?: Partial<Perfil> }): Promise<Perfil> {
  const salvo = contact.perfil as Perfil | undefined;
  if (salvo?.atualizado && Date.now() - Date.parse(salvo.atualizado) < 24 * 3600_000) return salvo;
  const r = await one<{ n: number; primeira: Date | null; textos: string | null }>(
    `SELECT count(*)::int n, min(m.created_at) primeira, string_agg(left(m.content, 200), ' ' ORDER BY m.created_at DESC) FILTER (WHERE m.created_at > now() - interval '60 days') textos
       FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.contact_id = $1 AND m.direction = 'INBOUND'`, [contact.id],
  );
  const antigo = !!r?.primeira && Date.now() - new Date(r.primeira).getTime() > 7 * 86400_000;
  const comprou = !!(contact as any).logins?.girakids || !!(contact as any).logins?.primeplush || contact.role === 'CLIENTE';
  const txt = norm(r?.textos ?? '').slice(0, 6000);
  const perfil: Perfil = {
    tipo: antigo || comprou ? 'recorrente' : 'novo',
    tom: INFORMAL.test(txt) ? 'informal' : FORMAL.test(txt) ? 'formal' : 'neutro',
    mensagens: r?.n ?? 0,
    atualizado: new Date().toISOString(),
  };
  await q(`UPDATE contacts SET perfil = $2::jsonb WHERE id = $1`, [contact.id, JSON.stringify(perfil)]).catch(() => undefined);
  return perfil;
}

// ------------------------------------------------------------------ escolher a resposta
type Linha = { id: string; text: string; vezes_equipe: number; perfil: string; periodo: string; source: string };

/** Resposta pronta para o bloco do cliente, ou undefined (aí segue o caminho normal, com a IA). */
export async function respostaPronta(o: { instance: string; contact: Contact; block: Message[]; recent: Message[] }):
  Promise<{ text: string; intent: Intent; ids: string[]; perfil: Perfil } | undefined> {
  if (!o.block.length || o.block.some((m) => m.direction !== 'INBOUND' || (m.media?.length ?? 0) > 0)) return undefined;
  const blockText = o.block.map((m) => m.content).join(' ');
  // cumprimento + catalogo juntos ("boa tarde, me manda o catalogo"): manda os dois
  const intent = intentOf(blockText);
  if (!intent) return undefined;
  const ultimaNossa = [...o.recent].reverse().find((m) => m.direction === 'OUTBOUND');
  // cumprimento so abre conversa: no meio do papo, a IA responde com contexto
  if (intent !== 'catalogo' && ultimaNossa && Date.now() - new Date(ultimaNossa.created_at).getTime() < 3 * 3600_000) return undefined;
  const perfil = await perfilDoContato(o.contact as any);
  const periodo = periodoDoTexto(blockText) ?? periodoAgora();
  const recentes = new Set(o.recent.filter((m) => m.direction === 'OUTBOUND').map((m) => norm(m.content).trim()));

  const escolher = async (it: Intent): Promise<Linha | undefined> => {
    const rows = await q<Linha>(
      `SELECT id, text, vezes_equipe, perfil, periodo, source FROM quick_replies
        WHERE active AND instance = $1 AND intent = $2 AND periodo IN ($3, 'qualquer')`, [o.instance, it, periodo],
    );
    // perfil do cliente primeiro; se nao tiver versoes suficientes dele, usa as de todos
    const doPerfil = rows.filter((r) => r.perfil === perfil.tipo);
    const pool = (doPerfil.length >= 2 ? doPerfil : rows).filter((r) => !recentes.has(norm(r.text).trim()));
    // uma versao so fica com cara de robo: precisa de pelo menos 2 da equipe
    // texto fixo cadastrado pela equipe (ex.: boas-vindas do suporte) vale mesmo sozinho
    if ((rows.length < 2 && !rows.some((r) => r.source === 'manual')) || !pool.length) return undefined;
    const total = pool.reduce((s, r) => s + Math.min(r.vezes_equipe, 10), 0);
    let x = Math.random() * total;
    for (const r of pool) { x -= Math.min(r.vezes_equipe, 10); if (x <= 0) return r; }
    return pool[pool.length - 1];
  };

  const partes: Linha[] = [];
  if (intent === 'catalogo') {
    const temSaudacao = words(blockText).some((w) => ['oi', 'ola', 'bom', 'boa'].includes(w)) && !(ultimaNossa && Date.now() - new Date(ultimaNossa.created_at).getTime() < 3 * 3600_000);
    if (temSaudacao) {
      const s = await escolher(PERGUNTA.test(norm(blockText)) ? 'saudacao_pergunta' : 'saudacao_simples');
      if (s) partes.push(s);
    }
  }
  const principal = await escolher(intent);
  if (!principal) return undefined;
  partes.push(principal);
  await q(`UPDATE quick_replies SET usos = usos + 1, last_used_at = now() WHERE id = ANY($1::uuid[])`, [partes.map((p) => p.id)]).catch(() => undefined);
  return { text: partes.map((p) => p.text).join('\n\n'), intent, ids: partes.map((p) => p.id), perfil };
}

// ------------------------------------------------------------------ aprender com a equipe
const CUMPRIMENTO_OK = new Set([...SAUDACAO, 'sim', 'e', 'o', 'a', 'em', 'que', 'posso', 'podemos', 'pode', 'ajudar', 'ajudo', 'te', 'lhe', 'otimo', 'otima',
  'obrigado', 'obrigada', 'prazer', 'aqui', 'por', 'seja', 'bem', 'vindo', 'vinda', 'tambem', 'tb', 'gracas', 'deus', 'na', 'paz', 'ok', 'show', 'maravilha']);
const CATALOGO_OK = new Set(['segue', 'sigue', 'nosso', 'nossa', 'catalogo', 'o', 'a', 'link', 'aqui', 'esta', 'ta', 'todos', 'os', 'produtos', 'atualizado',
  'confira', 'da', 'do', 'gira', 'kids', 'girakids', 'site', 'loja', 'completo', 'universal', 'e', 'so', 'clicar', 'acessar', 'no', 'pelo', 'ai']);
const VOCATIVO = /\b(primo|prima|irmao|irma|mano|mana|querid[oa]|amig[oa]|chefe|patrao|meu rei|minha rainha|sr|sra|senhor|senhora|dona|seu)\b/;

/**
 * Le as conversas e guarda, para cada pergunta de sempre, as respostas que a EQUIPE mandou (texto exato, ate 3 bolhas
 * seguidas). So entra resposta generica: sem nome do cliente, sem apelido, sem valor; catalogo so com o link completo do site.
 */
export async function aprenderRespostasProntas(dias = 120): Promise<number> {
  const rows = await q<{ thread_id: string; instance: string; contact_id: string; nome: string | null; direction: string; sender: string | null; content: string; created_at: Date }>(
    `SELECT m.thread_id, t.instance, t.contact_id, c.name nome, m.direction, m.sender, m.content, m.created_at
       FROM messages m JOIN threads t ON t.id = m.thread_id JOIN contacts c ON c.id = t.contact_id
      WHERE m.created_at > now() - make_interval(days => $1) AND t.channel = 'WHATSAPP' AND c.role <> 'PESSOAL' AND length(m.content) < 400
      ORDER BY m.thread_id, m.created_at`, [dias],
  );
  // perfil de quem fez a pergunta (novo ou recorrente), calculado e salvo no contato
  const ids = [...new Set(rows.filter((m) => m.direction === 'INBOUND' && intentOf(m.content)).map((m) => m.contact_id))];
  const tipos = new Map<string, string>();
  for (const id of ids) {
    const c = await one<Contact & { perfil?: Partial<Perfil> }>(`SELECT * FROM contacts WHERE id = $1`, [id]);
    if (c) tipos.set(id, (await perfilDoContato(c).catch(() => undefined))?.tipo ?? 'todos');
  }
  // 1) pares pergunta -> resposta da equipe
  type Cand = { instance: string; intent: Intent; contact: string; nome: string | null; bolhas: string[] };
  const cands: Cand[] = [];
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (m.direction !== 'INBOUND') continue;
    const intent = intentOf(m.content);
    if (!intent) continue;
    // respostas da equipe logo depois (antes da proxima mensagem do cliente, ate 15 min, no maximo 3 bolhas)
    const bolhas: string[] = [];
    for (let j = i + 1; j < rows.length && rows[j].thread_id === m.thread_id && bolhas.length < 3; j++) {
      const r = rows[j];
      if (r.direction === 'INBOUND') break;
      if (new Date(r.created_at).getTime() - new Date(m.created_at).getTime() > 15 * 60_000) break;
      if (r.sender !== 'HUMAN' || /^\[mensagem\/m[ií]dia/i.test(r.content)) break;
      bolhas.push(r.content.trim());
    }
    if (bolhas.length) cands.push({ instance: m.instance, intent, contact: m.contact_id, nome: m.nome, bolhas });
  }
  // 2) palavras que a equipe repete no cumprimento para clientes diferentes (ex.: "Cliente Agarra Mais") tambem valem
  const freq = new Map<string, Set<string>>();
  for (const c of cands) for (const w of new Set(c.bolhas.flatMap(words))) {
    const k = `${c.instance}|${w}`;
    freq.set(k, (freq.get(k) ?? new Set()).add(c.contact));
  }
  const cumprimentoSo = (instance: string, t: string) => {
    const ws = words(t);
    return ws.length > 0 && ws.every((w) => CUMPRIMENTO_OK.has(w) || (freq.get(`${instance}|${w}`)?.size ?? 0) >= 3);
  };
  const ehSaudacao = (t: string) => /\b(oi|ola|bom dia|boa tarde|boa noite|tudo (bem|sim|otimo|certo|joia)|opa)\b/.test(norm(t));

  // 3) filtra e conta
  const conta = new Map<string, { instance: string; intent: Intent; periodo: string; perfil: string; text: string; n: number }>();
  for (const c of cands) {
    let bolhas = c.bolhas;
    const nome = words(c.nome ?? '').filter((w) => w.length >= 3);
    const pessoal = (t: string) => { const n = norm(t); return nome.some((w) => new RegExp(`\b${w}\b`).test(n)) || VOCATIVO.test(n); };
    if (bolhas.some(pessoal)) continue; // nome ou apelido do cliente: pessoal demais para reusar
    if (c.intent === 'catalogo') {
      // o cumprimento sai separado (so quando o cliente cumprimentou): aqui fica so o catalogo
      bolhas = bolhas.filter((b) => !(cumprimentoSo(c.instance, b) && !/https?:/.test(b)));
      const text = bolhas.join('\n\n');
      const links = text.match(/https?:\/\/\S+/g) ?? [];
      // pedido de catalogo generico: so o link do site inteiro (categoria especifica fica para a IA)
      if (!links.length || !links.every((l) => /^https:\/\/(www\.)?girakids\.com\/?$/.test(l.replace(/[.,;)]+$/, '')))) continue;
      if (/\bR\$|\d{4,}/.test(text.replace(/https?:\/\/\S+/g, ''))) continue;
      // texto junto do link: so frase de catalogo ("segue nosso catalogo"); nome ou outro assunto fica de fora
      if (bolhas.some((b) => !/https?:/.test(b) && !words(b).every((w) => CATALOGO_OK.has(w) || CUMPRIMENTO_OK.has(w) || (freq.get(`${c.instance}|${w}`)?.size ?? 0) >= 3))) continue;
    } else {
      // cumprimento: so palavras de cumprimento (sem "estou aguardando os correios...", sem pergunta do assunto)
      if (bolhas.length > 2 || bolhas.join(' ').length > 160 || !bolhas.every((b) => cumprimentoSo(c.instance, b)) || !ehSaudacao(bolhas.join(' '))) continue;
      // cumprimento simples ("oi", "boa tarde") pede resposta com cumprimento de verdade, nao so "tudo otimo"
      if (c.intent === 'saudacao_simples' && !/\b(oi|ola|opa|bom dia|boa tarde|boa noite)\b/.test(norm(bolhas.join(' ')))) continue;
    }
    const text = bolhas.join('\n\n');
    const periodo = c.intent === 'catalogo' ? 'qualquer' : (periodoDoTexto(text) ?? 'qualquer');
    const perfil = tipos.get(c.contact) ?? 'todos';
    const key = [c.instance, c.intent, periodo, perfil, text].join('|');
    const cur = conta.get(key) ?? { instance: c.instance, intent: c.intent, periodo, perfil, text, n: 0 };
    cur.n++;
    conta.set(key, cur);
  }
  let novos = 0;
  for (const v of conta.values()) {
    const r = await q(
      `INSERT INTO quick_replies (instance, intent, periodo, perfil, text, vezes_equipe) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (instance, intent, periodo, perfil, text) DO UPDATE SET vezes_equipe = GREATEST(quick_replies.vezes_equipe, EXCLUDED.vezes_equipe), updated_at = now()
       RETURNING (xmax = 0) AS novo`, [v.instance, v.intent, v.periodo, v.perfil, v.text, v.n],
    );
    if ((r[0] as any)?.novo) novos++;
  }
  logger.info({ pares: conta.size, novos }, 'respostas prontas aprendidas');
  return conta.size;
}
