import { Worker, type Processor } from 'bullmq';
import { logger } from '../lib/logger.js';
import { redisOptions } from '../lib/redis.js';
import { summarizeThread } from '../memory/summarize.js';
import { ingestWorker, mediaWorker } from './ingest.js';
import { maintenanceWorker, renewGmailWatch, scheduleMaintenance } from './maintenance.js';
import { outboundWorker } from './outbound.js';
import { respondWorker } from './respond.js';
import { scheduleSentinel, sentinelWorker } from '../sentinela/worker.js';
import { startSettingsRefresh } from '../lib/settings.js';
import { trimFinishedJobs } from '../lib/queue-trim.js';
import { backfillClosing } from '../lib/closing-backfill.js';
import { q } from '../lib/db.js';
import { enqueueRespond } from '../lib/queues.js';
import { avisoValendo } from '../support/aviso-do-dia.js';

const connection = redisOptions();

// primeiro de tudo: libera o Redis (se ele encheu, nada mais funciona, nem o agendamento abaixo)
await trimFinishedJobs().catch((e) => logger.warn({ err: String(e) }, 'limpeza inicial das filas falhou'));
setInterval(() => void trimFinishedJobs().catch(() => undefined), 3_600_000).unref();

function start(name: string, fn: Processor, concurrency: number) {
  const w = new Worker(name, fn, { connection, concurrency });
  w.on('failed', (job, err) => logger.error({ queue: name, jobId: job?.id, err: err.message }, 'job falhou'));
  return w;
}

const workers = [
  start('ingest', ingestWorker, 20),
  start('media', mediaWorker, 5),
  start('respond', respondWorker, 10),
  start('summarize', async (job) => summarizeThread(job.data.threadId), 2),
  start('outbound', outboundWorker, 10),
  start('maintenance', maintenanceWorker, 1),
  start('sentinela', sentinelWorker, 4),
];

startSettingsRefresh();
await scheduleMaintenance();
await scheduleSentinel();
void backfillClosing().catch((e) => logger.warn({ err: String(e) }, 'marca de encerramento nao calculada'));
await renewGmailWatch().catch((e) => logger.warn({ err: String(e) }, 'watch do Gmail nao iniciado'));
logger.info('workers no ar');

// 11/12: a OpenAI ficou sem credito (~11h50-12h08) e o Joao estava fora do horario; quem escreveu desde as 11h e
// ficou sem resposta entra de novo na fila (a rota ignora quem ja foi respondido ou esta com a equipe)
if (avisoValendo('joao')) {
  void (async () => {
    const rows = await q<{ id: string }>(
      `SELECT t.id FROM app.threads t WHERE t.instance = 'joao' AND t.channel = 'WHATSAPP'
          AND EXISTS (SELECT 1 FROM app.messages m WHERE m.thread_id = t.id AND m.direction = 'INBOUND' AND m.created_at >= $1)
          AND NOT EXISTS (SELECT 1 FROM app.messages o WHERE o.thread_id = t.id AND o.direction = 'OUTBOUND' AND o.status <> 'DRAFT'
                            AND o.created_at > (SELECT max(i.created_at) FROM app.messages i WHERE i.thread_id = t.id AND i.direction = 'INBOUND'))`,
      [new Date('2026-12-11T11:00:00-03:00')],
    );
    for (const r of rows) await enqueueRespond(r.id, 'WHATSAPP', { now: true });
    logger.info({ n: rows.length }, 'joao: conversas sem resposta de hoje de volta na fila');
  })().catch((e) => logger.warn({ err: String(e) }, 'joao: falha ao refazer a fila de hoje'));
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await Promise.all(workers.map((w) => w.close()));
    process.exit(0);
  });
}
