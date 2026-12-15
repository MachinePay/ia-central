import { notifyInstanceOwner } from '../delivery.js';
import { agarramais, agarramaisLigada } from '../integrations/agarramais.js';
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
  await avisarEquipe(txt, 'aviso de maquina offline nao enviado');
}

/** Gabriel, Leo e o dono do numero do suporte: pelo Maestro (numero da IA); sem ele, no "Voce" de cada um. */
async function avisarEquipe(txt: string, erro: string) {
  const enviados = new Set<string>();
  for (const [inst, role] of instanceRoles()) {
    if (role !== 'GABRIEL' && inst !== 'suporte') continue;
    const to = await ownPhone(inst).catch(() => undefined);
    if (to && centralInstance()) { if (enviados.has(to)) continue; enviados.add(to); }
    await notifyInstanceOwner(inst, txt).catch((e) => logger.warn({ err: String(e), inst }, erro));
  }
}

// ------------------------------------------------------------------ trocadoras de ficha (Blynk)
/**
 * Trocadora fora de "Pronta" (o mesmo selo da tela Blynk · Trocadoras da AgarraMais): reiniciando, sem leitura,
 * offline ou com o display diferente de "PRONTA: Aguardando Venda". Pedido do Gabriel (15/12): qualquer coisa
 * diferente de Pronta avisa no Maestro. So avisa depois de 5 min assim (venda em andamento muda o display por
 * alguns segundos) e avisa de novo quando volta.
 */
const TROC_DESDE = 'troc-nao-pronta-desde';      // hash: lojaId -> ms da primeira vez fora de Pronta
const TROC_ALERTADAS = 'troc-nao-pronta-alertadas'; // set
const TROC_MIN_MS = 5 * 60_000;

type TrocadoraPainel = {
  id: string; loja?: { nome?: string }; erro?: string; reinicio?: { emAndamento?: boolean } | null;
  trocadora?: { nome?: string; status?: string } | null; estado?: { lcd?: string; pronta?: boolean };
};

/** O selo da tela: Pronta, Reiniciando, Sem leitura, Offline ou Atenção (com o que o display mostra). */
export function situacaoTrocadora(t: TrocadoraPainel): { pronta: boolean; texto: string } {
  if (t.reinicio?.emAndamento) return { pronta: false, texto: 'reiniciando' };
  if (t.erro) return { pronta: false, texto: 'sem leitura' };
  if (t.trocadora?.status && t.trocadora.status !== 'ONLINE') return { pronta: false, texto: 'offline' };
  if (t.estado?.pronta) return { pronta: true, texto: 'pronta' };
  return { pronta: false, texto: t.estado?.lcd ? `display: "${t.estado.lcd}"` : 'atenção' };
}

export async function vigiarTrocadoras(): Promise<void> {
  if (!agarramaisLigada()) return;
  const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  const painel = await agarramais<{ configurado?: boolean; trocadoras?: TrocadoraPainel[] }>(`/blynk/painel?inicio=${hoje}&fim=${hoje}&semLojasTeste=1`);
  if (!painel?.configurado || !painel.trocadoras?.length) return;
  const agora = Date.now();
  const caiu: string[] = [];
  const voltou: string[] = [];
  for (const t of painel.trocadoras) {
    const id = String(t.id);
    const nome = t.loja?.nome ?? t.trocadora?.nome ?? id;
    const s = situacaoTrocadora(t);
    if (!s.pronta) {
      const salvo = await redis.hget(TROC_DESDE, id);
      const desde = salvo ? Number(salvo) : (await redis.hset(TROC_DESDE, id, String(agora)), agora);
      if (agora - desde >= TROC_MIN_MS && (await redis.sadd(TROC_ALERTADAS, id)) === 1) caiu.push(`${nome}: ${s.texto} (desde ${hora(desde)})`);
    } else {
      await redis.hdel(TROC_DESDE, id);
      if ((await redis.srem(TROC_ALERTADAS, id)) === 1) voltou.push(nome);
    }
  }
  if (!caiu.length && !voltou.length) return;
  const txt = [
    caiu.length ? `⚠️ Trocadora${caiu.length > 1 ? 's' : ''} de fichas fora de "Pronta":\n${caiu.map((x) => `• ${x}`).join('\n')}\nQuem pagar nela pode ficar sem as fichas. Vale reiniciar pela tela da AgarraMais ou acionar o técnico.` : '',
    voltou.length ? `✅ Trocadora${voltou.length > 1 ? 's' : ''} de volta em "Pronta": ${voltou.join(', ')}.` : '',
  ].filter(Boolean).join('\n\n');
  await avisarEquipe(txt, 'aviso de trocadora nao enviado');
}
