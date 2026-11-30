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

/** Bloco que entra no prompt do Maestro. */
export async function factsBlock(instance: string): Promise<string> {
  const facts = await listFacts(instance).catch(() => [] as Fact[]);
  if (!facts.length) return '(nada ainda)';
  return facts.map((f) => `- #${f.id} ${f.fact}`).join('\n');
}
