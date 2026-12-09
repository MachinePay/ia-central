import { q } from '../lib/db.js';
import { instanceRole } from '../lib/env.js';
import { searchKnowledge } from './kb.js';
import { getPersonaProfile, HUMAN_TEXT_FILTER, NOT_INTIMATE_SQL } from './persona.js';

/**
 * "Como essa pessoa escreve" (vale para todos os numeros, cada um com o seu):
 *  - jeito geral do dono do numero (guia gerado das mensagens dele)
 *  - exemplos reais equilibrados: no maximo 3 por contato e sem carinho/apelido (isso e de cada contato)
 *  - nos numeros de atendimento, as anotacoes de estilo que o aprendiz fez daquele numero
 * O jeito com o contato especifico entra a parte (contactTreatment), junto do historico com ele.
 * Cache de 10 min por numero.
 */
const cache = new Map<string, { at: number; text: string }>();
export const clearStyleCache = () => cache.clear();

export async function styleFor(instance: string, company: string | null): Promise<string> {
  const key = `${instance}|${company ?? ''}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.text;
  const personal = instanceRole(instance) === 'GABRIEL';
  const [profile, examples] = await Promise.all([
    getPersonaProfile(instance),
    q<{ content: string }>(
      `SELECT content FROM (
         SELECT m.content, m.created_at, row_number() OVER (PARTITION BY t.contact_id ORDER BY m.created_at DESC) AS rn
           FROM messages m JOIN threads t ON t.id = m.thread_id
          WHERE m.sender = 'HUMAN' AND t.instance = $1 AND ${HUMAN_TEXT_FILTER} AND ${NOT_INTIMATE_SQL}) x
        WHERE rn <= 3 ORDER BY created_at DESC LIMIT $2`,
      [instance, personal ? 40 : 30],
    ),
  ]);
  const notes = personal ? [] : await q<{ content: string }>(
    `SELECT content FROM knowledge_chunks WHERE active AND kind = 'estilo' AND instance = $2
        AND ($1::text IS NULL OR company_slug IS NULL OR company_slug = $1)
        AND content !~* '(assistente|rob[oô]|\\mia\\M|quem fala [eé])'
      ORDER BY updated_at DESC LIMIT 6`,
    [company, instance],
  );
  const text = [
    profile ? `Seu jeito geral de escrever (siga à risca):\n${profile.content}` : '',
    examples.length ? `Mensagens reais que você mandou para pessoas diferentes (copie o jeito, não o conteúdo):\n${examples.reverse().flatMap((e) => e.content.replace(/⁣/g, '').split(/\n+/).map((l) => l.trim()).filter(Boolean).map((l) => `- ${l.slice(0, 220)}`)).join('\n')}` : '',
    notes.length ? `Anotações sobre o jeito de atender neste número:\n${notes.map((n) => `- ${n.content.slice(0, 300)}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
  cache.set(key, { at: Date.now(), text });
  return text;
}

/** Ultimas mensagens que o dono do numero escreveu para este contato (o jeito real de falar com ele). */
export async function ownMessagesTo(threadId: string, limit = 30): Promise<string[]> {
  const rows = await q<{ content: string }>(
    `SELECT m.content FROM messages m WHERE m.thread_id = $1 AND m.sender = 'HUMAN' AND m.status <> 'DRAFT' AND ${HUMAN_TEXT_FILTER}
      ORDER BY m.created_at DESC LIMIT $2`,
    [threadId, limit],
  );
  return rows.reverse().flatMap((r) => r.content.replace(/⁣/g, '').split(/\n+/).map((l) => l.trim()).filter(Boolean));
}

const norm = (w: string) => w.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
export const wordsOf = (t: string) => (t.match(/[\p{L}]+/gu) ?? []).map(norm);

/** Palavras que o dono do numero ja usou (cache de 30 min). Serve para a IA nao usar palavra que ele nao usa. */
const vocabCache = new Map<string, { at: number; words: Set<string> }>();
export async function ownerVocabulary(instance: string): Promise<Set<string>> {
  const hit = vocabCache.get(instance);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.words;
  const rows = await q<{ content: string }>(
    `SELECT m.content FROM messages m JOIN threads t ON t.id = m.thread_id
      WHERE m.sender = 'HUMAN' AND t.instance = $1 AND m.status <> 'DRAFT' ORDER BY m.created_at DESC LIMIT 8000`,
    [instance],
  );
  const words = new Set(rows.flatMap((r) => wordsOf(r.content)));
  vocabCache.set(instance, { at: Date.now(), words });
  return words;
}

/** O que voce sabe sobre o assunto da mensagem: procedimentos, regras e respostas aprendidas neste numero. */
export async function knowledgeFor(text: string, company: string | null, instance: string): Promise<{ text: string; evidence: string[] }> {
  if (text.trim().length < 3) return { text: '', evidence: [] };
  const chunks = await searchKnowledge(text.slice(0, 500), company, 5, ['procedimento', 'politica', 'faq', 'produto', 'contato', 'manual', 'memoria'], instance).catch(() => []);
  if (!chunks.length) return { text: '', evidence: [] };
  return {
    text: chunks.map((c) => `### ${c.title}${c.company_slug ? ` (${c.company_slug})` : ''}\n${c.content}`).join('\n\n'),
    evidence: chunks.map((c) => c.content),
  };
}
