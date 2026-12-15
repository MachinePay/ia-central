import { notifyInstanceOwner } from '../delivery.js';
import { maquinasAgarraMais, OFFLINE_KEY, offlineDesde } from '../integrations/suporte.js';
import { centralInstance, instanceRoles } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { ownPhone } from '../lib/owners.js';
import { redis } from '../lib/redis.js';

/**
 * Vigia as maquinas da AgarraMais (a cada 5 min): se uma cai (offline ha 10 min ou mais), avisa o Gabriel, o Leo e o
 * numero do suporte numa mensagem so; quando volta, avisa tambem. A Clara usa o "offline desde" para responder na hora.
 */
const ALERTADAS = 'maq-offline-alertadas';       // set: as que ja avisamos
const MIN_OFFLINE_MS = 10 * 60_000;

const hora = (ms: number) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }).format(new Date(ms));

export async function vigiarMaquinas(): Promise<void> {
  const maquinas = await maquinasAgarraMais(true);
  if (!maquinas.length) return;
  const agora = Date.now();
  const caiu: string[] = [];
  const voltou: string[] = [];
  for (const m of maquinas) {
    const id = `${m.plataforma}:${m.id}`;
    if (!m.online) {
      const desde = (await offlineDesde(id)) ?? (await redis.hset(OFFLINE_KEY, id, String(agora)), agora);
      if (agora - desde >= MIN_OFFLINE_MS && (await redis.sadd(ALERTADAS, id)) === 1) caiu.push(`${m.nome} (desde ${hora(desde)})`);
    } else {
      await redis.hdel(OFFLINE_KEY, id);
      if ((await redis.srem(ALERTADAS, id)) === 1) voltou.push(m.nome);
    }
  }
  if (!caiu.length && !voltou.length) return;
  const txt = [
    caiu.length ? `⚠️ Máquina${caiu.length > 1 ? 's' : ''} da AgarraMais offline:\n${caiu.map((x) => `• ${x}`).join('\n')}\nQuem pagar nelas não recebe a jogada (o Pix/cartão expira e é estornado). Vale acionar o técnico.` : '',
    voltou.length ? `✅ Voltaram a ficar online: ${voltou.join(', ')}.` : '',
  ].filter(Boolean).join('\n\n');
  // Gabriel, Leo e o dono do numero do suporte: pelo Maestro (numero da IA); sem ele, no "Voce" de cada um
  const enviados = new Set<string>();
  for (const [inst, role] of instanceRoles()) {
    if (role !== 'GABRIEL' && inst !== 'suporte') continue;
    const to = await ownPhone(inst).catch(() => undefined);
    if (to && centralInstance()) { if (enviados.has(to)) continue; enviados.add(to); }
    await notifyInstanceOwner(inst, txt).catch((e) => logger.warn({ err: String(e), inst }, 'aviso de maquina offline nao enviado'));
  }
}
