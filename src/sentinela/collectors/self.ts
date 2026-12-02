import { connectionState, restartInstance } from '../../channels/whatsapp/evolution.js';
import { one } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { redis } from '../../lib/redis.js';
import { env, instanceLabel, instanceRoles, setting } from '../../lib/env.js';
import { respondQueue } from '../../lib/queues.js';
import { isBusinessHours } from '../../lib/util.js';
import { saveObservation, upsertResource } from '../core.js';
import { clear, raise } from '../incidents.js';
import { vidaStatus, vidaStep } from '../vida.js';

/** Outros numeros que podem mandar o teste de vida, os que estao passando no teste primeiro. */
async function sendersFor(name: string): Promise<string[]> {
  const others = [...instanceRoles()].filter(([n, r]) => n !== name && r !== 'OFF').map(([n]) => n);
  const fails = await Promise.all(others.map(async (n) => (await vidaStatus(n)).fails));
  return others.map((n, i) => ({ n, f: fails[i] })).sort((a, b) => a.f - b.f).map((x) => x.n);
}

const SILENCE_HOURS = 12;

/**
 * Vigia do proprio sistema de atendimento.
 * Licao de 16/11: a Evolution pode dizer "open" com a conexao morta. Por isso, alem do estado,
 * avisamos quando um numero com movimento normal fica horas sem receber nenhuma mensagem.
 */
export async function collectSelf() {
  for (const [name, role] of instanceRoles()) {
    if (role === 'OFF') continue;
    const resourceId = `self:whatsapp:${name}`;
    const label = instanceLabel(name);
    let state = 'erro';
    try { state = await connectionState(name); } catch { /* Evolution fora */ }
    // "esperado": quantas mensagens costumam chegar nesta mesma janela de horario (do ultimo recebimento ate agora),
    // na media dos 7 dias anteriores. Assim a madrugada parada nao vira alarme, e um numero movimentado mudo de dia
    // vira alarme em cerca de 1 h (licao de 01-02/12: joao e gabriel ficaram "open" e surdos por horas, Bad MAC).
    const last = await one<{ at: Date | null; usual: number; expected: number }>(
      `WITH m AS (
         SELECT m.created_at FROM app.messages m JOIN app.threads t ON t.id = m.thread_id
          WHERE t.channel = 'WHATSAPP' AND t.instance = $1 AND (m.direction = 'INBOUND' OR m.sender = 'HUMAN') AND m.created_at > now() - interval '8 days'),
       l AS (SELECT max(created_at) AS at FROM m)
       SELECT (SELECT max(m2.created_at) FROM app.messages m2 JOIN app.threads t2 ON t2.id = m2.thread_id
                WHERE t2.channel = 'WHATSAPP' AND t2.instance = $1 AND (m2.direction = 'INBOUND' OR m2.sender = 'HUMAN')) AS at,
              (SELECT count(*) FROM m WHERE created_at > now() - interval '7 days')::int AS usual,
              coalesce((SELECT count(*) FROM m, l, generate_series(1, 7) d
                         WHERE l.at IS NOT NULL AND m.created_at > l.at - make_interval(days => d) AND m.created_at <= now() - make_interval(days => d)), 0)::float / 7 AS expected`,
      [name],
    );
    const hours = last?.at ? (Date.now() - new Date(last.at).getTime()) / 3_600_000 : null;
    const expected = Math.round((last?.expected ?? 0) * 10) / 10;
    const ok = state === 'open';
    // a Evolution reconecta sozinha a cada ~50 min ("connecting" por alguns segundos): so e queda de verdade
    // se a checagem anterior (5 min atras) tambem nao estava conectada
    const prev = await one<{ status: string }>(
      `SELECT status FROM sentinela.observations WHERE resource_id = $1 AND kind = 'whatsapp_state' ORDER BY observed_at DESC LIMIT 1`, [resourceId],
    );
    await upsertResource({ source: 'SELF', externalId: `whatsapp:${name}`, name: `WhatsApp ${label}`, kind: 'whatsapp', status: ok ? 'OK' : 'FAIL', meta: { state, role, lastInboundAt: last?.at, messages7d: last?.usual, expectedSinceLast: expected } });
    await saveObservation({ source: 'SELF', resourceId, resourceName: `WhatsApp ${label}`, kind: 'whatsapp_state', status: ok ? 'OK' : 'FAIL', details: { state, expected } });

    if (!ok && prev?.status === 'FAIL') {
      await raise({ ruleId: 'whatsapp-down', source: 'SELF', resourceId, severity: 'CRITICAL', title: `WhatsApp "${label}" desconectado (${state})`, detail: 'Reconecte a instância na Evolution (pode precisar de QR code).' });
    } else if (ok) {
      await clear('whatsapp-down', resourceId);
    }

    // numero mudo: conectado, mas nada chega ha tempo demais para o movimento normal dele
    const mudoRapido = hours !== null && hours >= 1 && expected >= 4; // 0 quando o normal seria >= 4: chance de acaso ~2%
    const mudoLongo = (last?.usual ?? 0) >= 20 && hours !== null && hours > SILENCE_HOURS && isBusinessHours(setting('BUSINESS_HOURS'), env.TIMEZONE);
    // teste de vida: outro numero manda uma mensagem marcada quando este fica quieto; 2 falhas seguidas = surdo
    const vida = ok
      ? await vidaStep(name, hours === null ? null : hours * 60, await sendersFor(name)).catch(() => vidaStatus(name))
      : await vidaStatus(name);
    const vidaFalhou = vida.fails >= 2;
    const vidaOk = vida.fails === 0 && vida.okAt !== null && Date.now() - vida.okAt < 30 * 60_000;
    if (ok && (mudoRapido || mudoLongo || vidaFalhou)) {
      const desde = last?.at ? new Date(last.at).toLocaleString('pt-BR', { timeZone: env.TIMEZONE, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'nenhuma ainda';
      let acao = 'Reinicie a conexão (no painel ou mande "/reiniciar ' + label.toLowerCase() + '" aqui). Se continuar mudo, leia o QR de novo no celular.';
      if (env.WA_AUTO_RESTART && (await redis.set(`sentinela:auto-restart:${name}`, '1', 'EX', 3 * 3600, 'NX'))) {
        const r = await restartInstance(name).then(() => 'ok', (e) => String((e as Error).message ?? e).slice(0, 120));
        logger.warn({ name, r }, 'numero mudo: conexao reiniciada automaticamente');
        acao = r === 'ok'
          ? `Reiniciei a conexão sozinho agora. Se em 30 min continuar sem chegar nada, leia o QR de novo no celular (${label}).`
          : `Tentei reiniciar sozinho e a Evolution recusou (${r}). Leia o QR de novo no celular (${label}).`;
      } else if (env.WA_AUTO_RESTART) {
        acao = `Já reiniciei a conexão nas últimas 3 h e continua mudo: leia o QR de novo no celular (${label}).`;
      }
      const h = hours === null ? '' : hours < 1 ? `${Math.round(hours * 60)} min` : `${Math.round(hours)} h`;
      await raise({
        ruleId: 'whatsapp-silent', source: 'SELF', resourceId, severity: 'CRITICAL',
        title: mudoRapido || mudoLongo || !h
          ? `WhatsApp "${label}" mudo: nenhuma mensagem${h ? ` há ${h}` : ''}`
          : `WhatsApp "${label}" surdo: a mensagem de teste não chegou (última mensagem há ${h})`,
        detail: `Última mensagem (recebida ou mandada pelo celular): ${desde}${expected ? ` · nesse horário costumam passar ~${Math.round(expected)}` : ''}${vidaFalhou ? ` · o teste de vida falhou ${vida.fails}x seguidas (outro número do sistema mandou mensagem e não chegou)` : ''}. A Evolution diz "conectado", mas nada chega: clientes deste número estão sem resposta. ${acao}`,
      });
    } else if ((hours !== null && hours < 0.5) || vidaOk) {
      await clear('whatsapp-silent', resourceId);
    }
  }

  // fila de respostas acumulando
  const waiting = await respondQueue.getWaitingCount();
  if (waiting > 50) await raise({ ruleId: 'queue-backlog', source: 'SELF', resourceId: 'self:queue:respond', severity: 'WARNING', title: `Fila de respostas com ${waiting} conversas esperando` });
  else await clear('queue-backlog', 'self:queue:respond');

  // agentes falhando
  const err = await one<{ total: number; errors: number }>(
    `SELECT count(*)::int total, count(*) FILTER (WHERE outcome = 'ERROR')::int errors FROM app.agent_runs WHERE created_at > now() - interval '15 minutes'`,
  );
  if (err && err.total >= 5 && err.errors / err.total > 0.05) {
    await raise({ ruleId: 'agents-errors', source: 'SELF', resourceId: 'self:agents', severity: 'CRITICAL', title: `Agentes com ${Math.round((err.errors / err.total) * 100)}% de erro nos últimos 15 min`, detail: `${err.errors} de ${err.total} execuções falharam.` });
  } else if (err && err.total >= 5) {
    await clear('agents-errors', 'self:agents');
  }
}
