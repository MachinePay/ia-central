import { generateText } from 'ai';
import { sendText } from '../channels/whatsapp/evolution.js';
import { q } from '../lib/db.js';
import { env, instanceRoles, personaFor } from '../lib/env.js';
import { addCost, costUsd, model } from '../lib/llm.js';
import { logger } from '../lib/logger.js';
import { ownPhone } from '../lib/owners.js';

/**
 * Revisao semanal do Maestro: le os pedidos da semana (tela "Maestro") e aponta o que corrigir:
 * erros, pedidos que o dono teve de repetir, coisas que ele nao soube fazer. Vai para o "Voce" de cada dono.
 */
const PROMPT = `Você revisa o assistente "Maestro", que executa pedidos de WhatsApp dos donos de uma empresa.
Abaixo estão os pedidos da última semana: hora, quem pediu, o pedido, status, erros e o começo da resposta.
Encontre o que precisa ser corrigido no Maestro:
- erros que se repetem (ex.: "não achou contato pelo apelido" 3 vezes);
- pedidos que o dono teve de repetir ou reclamar ("não foi isso", "de novo", "já te falei") logo depois;
- coisas que ele disse que não consegue fazer;
- respostas lentas demais (mais de 40 s).
Responda em português, curto, para WhatsApp, sem markdown: no máximo 8 linhas começando com "- ", cada uma com o problema, quantas vezes e um exemplo curto.
Se a semana foi limpa, diga isso em uma linha. Não invente nada que não esteja na lista.`;

export async function weeklyMaestroReview(send = true): Promise<string> {
  const runs = await q<{ instance: string; request: string; reply: string | null; status: string; errors: string[]; latency_ms: number | null; created_at: Date }>(
    `SELECT instance, request, reply, status, errors, latency_ms, created_at FROM app.maestro_runs
      WHERE created_at > now() - interval '7 days' ORDER BY created_at LIMIT 400`,
  );
  const gaps = await q<{ n: number }>(`SELECT count(*)::int n FROM app.knowledge_gaps WHERE resolved_at IS NULL`);
  const stats = { total: runs.length, ok: runs.filter((r) => r.status === 'ok').length };
  let text: string;
  if (!runs.length) {
    text = 'Revisão da semana do Maestro: nenhum pedido registrado nesta semana.';
  } else {
    const fmt = (d: Date) => new Intl.DateTimeFormat('pt-BR', { timeZone: env.TIMEZONE, weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(d));
    const lines = runs.map((r) =>
      `${fmt(r.created_at)} · ${personaFor(r.instance).name} · ${r.status}${r.latency_ms ? ` · ${Math.round(r.latency_ms / 1000)}s` : ''}\n  pedido: ${r.request.replace(/\s+/g, ' ').slice(0, 220)}${r.errors?.length ? `\n  erros: ${r.errors.join(' | ').slice(0, 300)}` : ''}\n  resposta: ${(r.reply ?? '').replace(/\s+/g, ' ').slice(0, 160)}`);
    const m = model('small');
    const r = await generateText({ model: m.model, system: PROMPT, prompt: lines.join('\n'), maxRetries: 1 });
    await addCost(costUsd(m.spec, r.usage?.inputTokens ?? 0, r.usage?.outputTokens ?? 0));
    text = `Revisão da semana do Maestro: ${stats.total} pedidos, ${stats.ok} deram certo de primeira.\n\n${r.text.trim()}`;
  }
  if (gaps[0]?.n) text += `\n\n${gaps[0].n} pergunta(s) de clientes que a IA não soube responder. Me pede "perguntas sem resposta" que eu te mostro e você responde aqui.`;
  if (send) {
    for (const [inst, role] of instanceRoles()) {
      if (role !== 'GABRIEL') continue;
      const to = await ownPhone(inst).catch(() => undefined);
      if (to) await sendText(inst, to, text).catch((e) => logger.warn({ err: String(e), inst }, 'revisao do Maestro nao enviada'));
    }
  }
  return text;
}
