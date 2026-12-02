import { randomBytes } from 'node:crypto';
import { sendText } from '../channels/whatsapp/evolution.js';
import { logger } from '../lib/logger.js';
import { ownPhone } from '../lib/owners.js';
import { redis } from '../lib/redis.js';

/**
 * Teste de vida dos numeros de WhatsApp (licao de 01-02/12: a Evolution dizia "conectado" e o numero estava surdo, Bad MAC).
 * Quando um numero fica quieto, outro numero do sistema manda para ele uma mensagem marcada; se ela nao chegar pelo
 * webhook em alguns minutos, manda de novo (de outro numero, se houver). Duas falhas seguidas = numero surdo.
 * Assim descobrimos em ~15-30 min, a qualquer hora (de madrugada nao ha movimento para comparar).
 * A mensagem comeca com BOT_MARK: a IA ignora (nunca vira conversa nem resposta).
 */
const PROBE_RE = /\bvida#([a-z0-9]{10})\b/;
const QUIET_MIN = 20; // so testa quem esta sem receber nada ha 20 min (com movimento, o proprio movimento prova que esta vivo)
const WAIT_MIN = 4; // tempo para a mensagem de teste chegar
const EVERY_MIN = 20; // intervalo entre testes de um numero que passou

const K = {
  pending: (n: string) => `sentinela:vida:pending:${n}`,
  got: (token: string) => `sentinela:vida:got:${token}`,
  fails: (n: string) => `sentinela:vida:fails:${n}`,
  lastOk: (n: string) => `sentinela:vida:ok:${n}`,
  lastSent: (n: string) => `sentinela:vida:sent:${n}`,
};

/** Chamado na entrada de toda mensagem de WhatsApp: se for teste de vida, marca como recebida. */
export async function markProbe(instance: string, text: string): Promise<boolean> {
  const m = PROBE_RE.exec(text ?? '');
  if (!m) return false;
  await redis.set(K.got(m[1]), instance, 'EX', 6 * 3600);
  return true;
}

export type Vida = { fails: number; okAt: number | null };

export async function vidaStatus(name: string): Promise<Vida> {
  const [f, ok] = await redis.mget(K.fails(name), K.lastOk(name));
  return { fails: Number(f ?? 0), okAt: ok ? Number(ok) : null };
}

/**
 * Um passo do teste de vida para `name` (roda a cada 5 min junto com o coletor).
 * `quietMin`: minutos desde a ultima mensagem recebida; `senders`: outros numeros conectados, melhores primeiro.
 */
export async function vidaStep(name: string, quietMin: number | null, senders: string[]): Promise<Vida> {
  const now = Date.now();
  // chegou mensagem de verdade ha pouco: esta vivo, sem teste
  if (quietMin !== null && quietMin < QUIET_MIN) {
    await redis.del(K.pending(name), K.fails(name));
    await redis.set(K.lastOk(name), String(now), 'EX', 24 * 3600);
    return { fails: 0, okAt: now };
  }
  const raw = await redis.get(K.pending(name));
  if (raw) {
    const p = JSON.parse(raw) as { token: string; at: number; from: string };
    if (await redis.exists(K.got(p.token))) {
      await redis.del(K.pending(name), K.fails(name));
      await redis.set(K.lastOk(name), String(now), 'EX', 24 * 3600);
      return { fails: 0, okAt: now };
    }
    if (now - p.at < WAIT_MIN * 60_000) return vidaStatus(name); // ainda esperando
    await redis.del(K.pending(name));
    const fails = await redis.incr(K.fails(name));
    await redis.expire(K.fails(name), 24 * 3600);
    logger.warn({ name, from: p.from, fails }, 'teste de vida: mensagem nao chegou');
    // falhou: confirma ja com um segundo teste (de outro numero), sem esperar o intervalo
    if (fails < 2) await send(name, senders.filter((s) => s !== p.from).concat(p.from));
    return vidaStatus(name);
  }
  const st = await vidaStatus(name);
  const last = Number((await redis.get(K.lastSent(name))) ?? 0);
  const interval = st.fails >= 2 ? 30 : EVERY_MIN; // surdo: continua testando, mais devagar, para saber quando voltou
  if (now - last >= interval * 60_000) await send(name, senders);
  return st;
}

async function send(name: string, senders: string[]) {
  const to = await ownPhone(name).catch(() => undefined);
  if (!to) return;
  for (const from of senders) {
    const token = randomBytes(8).toString('hex').slice(0, 10);
    try {
      await sendText(from, to, `🔎 teste automático do sistema, pode ignorar (vida#${token})`);
      await redis.set(K.pending(name), JSON.stringify({ token, at: Date.now(), from }), 'EX', 3600);
      await redis.set(K.lastSent(name), String(Date.now()), 'EX', 24 * 3600);
      return;
    } catch (e) {
      logger.warn({ name, from, err: String(e) }, 'teste de vida: nao consegui mandar, tento outro numero');
    }
  }
}
