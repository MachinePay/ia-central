import { one, q } from '../lib/db.js';
import { centralInstance, env } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { ownPhone } from '../lib/owners.js';
import { fmtWhen, parseLocal } from './agenda.js';

/**
 * Pedidos agendados ao Maestro: "toda segunda as 8h me manda as maquinas offline do Clube Kids",
 * "amanha as 9h manda isso pro Joao". Na hora, o pedido roda como se o dono tivesse acabado de mandar.
 */
export type Repeat = 'uma_vez' | 'diario' | 'dias_uteis' | 'semanal' | 'mensal';
export type Schedule = {
  id: number; instance: string; request: string; repeat: Repeat; weekdays: number[]; time_local: string | null;
  next_at: Date; last_run_at: Date | null; active: boolean;
};

const DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const localDate = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: env.TIMEZONE }).format(d);
const addDays = (day: string, n: number) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

/** Proxima vez depois de `after`, na hora local. mensal: weekdays[0] = dia do mes. */
export function nextRun(repeat: Repeat, weekdays: number[], time: string, after: Date): Date | undefined {
  const start = localDate(after);
  for (let i = 0; i < 62; i++) {
    const day = addDays(start, i);
    const at = parseLocal(`${day}T${time}`)?.at;
    if (!at || at <= after) continue;
    const d = dow(day);
    if (repeat === 'diario' || repeat === 'uma_vez') return at;
    if (repeat === 'dias_uteis' && d >= 1 && d <= 5) return at;
    if (repeat === 'semanal' && weekdays.includes(d)) return at;
    if (repeat === 'mensal' && Number(day.slice(8, 10)) === (weekdays[0] ?? 1)) return at;
  }
  return undefined;
}

export function describe(s: Pick<Schedule, 'repeat' | 'weekdays' | 'time_local' | 'next_at'>): string {
  const h = s.time_local ?? '';
  if (s.repeat === 'uma_vez') return fmtWhen(s.next_at);
  if (s.repeat === 'diario') return `todo dia às ${h}`;
  if (s.repeat === 'dias_uteis') return `de segunda a sexta às ${h}`;
  if (s.repeat === 'semanal') return `toda ${s.weekdays.map((d) => DIAS[d]).join(', ')} às ${h}`;
  return `todo dia ${s.weekdays[0] ?? 1} do mês às ${h}`;
}

export async function addSchedule(o: { instance: string; request: string; repeat: Repeat; weekdays?: number[]; time?: string; when?: string }): Promise<Schedule | { erro: string }> {
  let next: Date | undefined;
  let time = o.time;
  if (o.repeat === 'uma_vez') {
    const w = o.when ? parseLocal(o.when) : undefined;
    if (!w || w.allDay) return { erro: 'Para uma vez só, passe quando=AAAA-MM-DDTHH:MM.' };
    if (w.at.getTime() < Date.now() - 60_000) return { erro: 'Esse horário já passou.' };
    next = w.at;
    time = o.when!.slice(11, 16);
  } else {
    if (!time || !/^\d{1,2}:\d{2}$/.test(time)) return { erro: 'Passe a hora no formato HH:MM.' };
    time = time.padStart(5, '0');
    if (o.repeat === 'semanal' && !o.weekdays?.length) return { erro: 'Diga em quais dias da semana (0=domingo ... 6=sábado).' };
    next = nextRun(o.repeat, o.weekdays ?? [], time, new Date());
  }
  if (!next) return { erro: 'Não consegui calcular a próxima vez.' };
  return (await one<Schedule>(
    `INSERT INTO app.maestro_schedules (instance, request, repeat, weekdays, time_local, next_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [o.instance, o.request.slice(0, 2000), o.repeat, o.weekdays ?? [], time ?? null, next],
  ))!;
}

export const listSchedules = (instance: string) =>
  q<Schedule>(`SELECT * FROM app.maestro_schedules WHERE instance = $1 AND active ORDER BY next_at`, [instance]);

export async function cancelSchedule(id: number, instance: string): Promise<boolean> {
  return !!(await one(`UPDATE app.maestro_schedules SET active = false WHERE id = $1 AND instance = $2 AND active RETURNING id`, [id, instance]));
}

/** Roda os pedidos que venceram (a cada minuto). Cada um e "reservado" antes de rodar: nunca roda duas vezes. */
export async function runDueSchedules(): Promise<void> {
  const due = await q<Schedule>(`SELECT * FROM app.maestro_schedules WHERE active AND next_at <= now() ORDER BY next_at LIMIT 10`);
  if (!due.length) return;
  const { answerOwner } = await import('./assistant.js'); // import tardio: o assistente tambem usa este modulo
  for (const s of due) {
    const next = s.repeat === 'uma_vez' ? undefined : nextRun(s.repeat, s.weekdays, s.time_local ?? '08:00', new Date());
    const claimed = await one(
      `UPDATE app.maestro_schedules SET last_run_at = now(), next_at = coalesce($2, next_at), active = $3 WHERE id = $1 AND next_at = $4 AND active RETURNING id`,
      [s.id, next ?? null, !!next, s.next_at],
    );
    if (!claimed) continue;
    // atrasou mais de 2 h (sistema fora do ar): nao faz um pedido velho fora de hora
    if (Date.now() - new Date(s.next_at).getTime() > 2 * 3600_000) { logger.warn({ id: s.id }, 'pedido agendado atrasado demais, pulado'); continue; }
    const to = await ownPhone(s.instance).catch(() => undefined);
    if (!to) { logger.warn({ id: s.id, instance: s.instance }, 'pedido agendado sem telefone do numero'); continue; }
    // com o numero da IA ligado, o resultado sai por ele (o Maestro nao fala mais no "Voce" de cada numero)
    const central = centralInstance();
    const where = central ? { instance: central, to, owner: s.instance } : { instance: s.instance, to };
    await answerOwner(`[pedido agendado #${s.id}, faça agora sem perguntar] ${s.request}`, where).catch((e) =>
      logger.error({ err: String(e), id: s.id }, 'pedido agendado falhou'));
  }
}
