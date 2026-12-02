import { one, q } from '../lib/db.js';

/**
 * Memoria permanente do Maestro: fatos que os donos ensinaram e que nunca somem
 * (o historico de conversa so guarda as ultimas mensagens por 3 dias).
 */
export type Fact = { id: number; instance: string | null; fact: string; updated_at: Date };

export async function listFacts(instance: string): Promise<Fact[]> {
  return q<Fact>(`SELECT id, instance, fact, updated_at FROM app.owner_memory WHERE instance IS NULL OR instance = $1 ORDER BY updated_at DESC LIMIT 200`, [instance]);
}

/** Guarda um fato. Se ja existe um quase igual (mesmo comeco), atualiza em vez de duplicar. */
export async function saveFact(instance: string | null, fact: string, source: string): Promise<Fact> {
  const f = fact.trim().replace(/\s+/g, ' ').slice(0, 500);
  const key = f.split(/[=:]/)[0].trim().toLowerCase();
  const same = key.length >= 3
    ? await one<Fact>(`SELECT * FROM app.owner_memory WHERE instance IS NOT DISTINCT FROM $1 AND trim(lower(split_part(split_part(fact, '=', 1), ':', 1))) = $2 LIMIT 1`, [instance, key])
    : undefined;
  if (same) return (await one<Fact>(`UPDATE app.owner_memory SET fact = $2, source = $3, updated_at = now() WHERE id = $1 RETURNING *`, [same.id, f, source]))!;
  return (await one<Fact>(`INSERT INTO app.owner_memory (instance, fact, source) VALUES ($1, $2, $3) RETURNING *`, [instance, f, source]))!;
}

export async function removeFact(id: number): Promise<boolean> {
  return !!(await one(`DELETE FROM app.owner_memory WHERE id = $1 RETURNING id`, [id]));
}

/**
 * Regras que o dono ensinou ao Maestro e que valem para a IA que atende os clientes deste numero:
 * as gravadas para o numero e as gravadas "para todos" a partir dele (ex.: o Leo ensinou no Maestro do numero dele).
 * Antes so o Maestro lia: o Leo pedia "nunca confirme horario" e a IA do cliente nao ficava sabendo.
 */
export async function ownerRulesFor(instance: string): Promise<string> {
  const rows = await q<Fact>(
    `SELECT id, instance, fact, updated_at FROM app.owner_memory WHERE instance = $1 OR (instance IS NULL AND source = $2) ORDER BY updated_at DESC LIMIT 60`,
    [instance, `maestro:${instance}`],
  ).catch(() => [] as Fact[]);
  return rows.length ? rows.map((f) => `- ${f.fact}`).join('\n') : '(nenhuma)';
}

/** Bloco que entra no prompt do Maestro. */
export async function factsBlock(instance: string): Promise<string> {
  const facts = await listFacts(instance).catch(() => [] as Fact[]);
  if (!facts.length) return '(nada ainda)';
  return facts.map((f) => `- #${f.id} ${f.fact}`).join('\n');
}
