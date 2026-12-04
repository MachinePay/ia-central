import { notifyInstanceOwner } from '../delivery.js';
import { q } from '../lib/db.js';
import { env, instanceLabel, instanceRoles, setting } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { redis } from '../lib/redis.js';
import { isBusinessHours } from '../lib/util.js';

/**
 * Cliente esperando (04/12): mensagem de cliente sem resposta (nem da IA nem da equipe) ha mais de 30 min,
 * em horario comercial. Vai no "Voce" do proprio numero (o do joao recebe os do joao), no maximo um aviso por
 * hora por numero, e cada mensagem so aparece uma vez. Pega conversa esquecida e as mensagens que chegaram
 * atrasadas depois de uma queda (a IA nao responde atrasada). Numero surdo nao: ai a mensagem nem chega.
 */
const ESPERA_MIN = 30;
const JANELA_HORAS = 18; // mensagem de ontem no fim do dia ainda aparece de manha
const MAX_LISTA = 10;

// "ok", "Muito obrigada!!", "Ok! Obrigado", 👍: fim de conversa, nao precisa de resposta.
// So e fim se TODAS as palavras forem de despedida ("Ok. Fico no aguardo" continua: o cliente espera retorno)
const DESPEDIDA = new Set(
  ('ok okay okk okkk blz beleza obrigado obrigada obrigados obg brigado brigada muito mto mt muitissimo vlw valeu ta bom certo '
  + 'perfeito show top combinado fechado entendi de nada amem bom dia boa tarde noite tchau ate mais abraco abracos abs '
  + 'gratidao agradeco sim joia tmj kk kkk kkkk rs rsrs isso otimo maravilha disponha').split(' '),
);
const norm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export type Esperando = { thread_id: string; msg_id: string; instance: string; content: string; created_at: Date; name: string | null; phone: string | null };

export function precisaResposta(texto: string): boolean {
  const palavras = norm(texto).match(/[a-z]+/g) ?? [];
  if (!palavras.length) return !/^[\s\p{Extended_Pictographic}️!.?,]*$/u.test(texto); // so emoji/pontuacao = fim
  return !palavras.every((p) => DESPEDIDA.has(p) || /^k+$/.test(p) || /^(rs)+$/.test(p));
}

const minutosDesde = (d: Date) => Math.round((Date.now() - new Date(d).getTime()) / 60_000);
const tempo = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`);

export async function avisarClientesEsperando() {
  if (!isBusinessHours(setting('BUSINESS_HOURS'), env.TIMEZONE)) return;
  const numeros = [...instanceRoles()].filter(([, r]) => r === 'ATENDIMENTO').map(([n]) => n);
  if (!numeros.length) return;
  // ultima mensagem de verdade de cada conversa (rascunho nao e resposta); se for do cliente e velha, esta esperando
  const rows = await q<Esperando>(
    `WITH ult AS (
       SELECT DISTINCT ON (m.thread_id) m.thread_id, m.id AS msg_id, m.direction, m.content, m.created_at
         FROM messages m JOIN threads t ON t.id = m.thread_id
        WHERE t.channel = 'WHATSAPP' AND t.instance = ANY($1) AND m.status <> 'DRAFT'
          AND m.created_at > now() - make_interval(hours => $2)
        ORDER BY m.thread_id, m.created_at DESC)
     SELECT u.thread_id, u.msg_id, t.instance, u.content, u.created_at, c.name, c.phone
       FROM ult u JOIN threads t ON t.id = u.thread_id JOIN contacts c ON c.id = t.contact_id
      WHERE u.direction = 'INBOUND' AND u.created_at < now() - make_interval(mins => $3)
        AND t.status <> 'CLOSED' AND NOT coalesce(c.opted_out, false) AND coalesce(c.role::text, '') <> 'PESSOAL'
      ORDER BY u.created_at`,
    [numeros, JANELA_HORAS, ESPERA_MIN],
  );
  const porNumero = new Map<string, Esperando[]>();
  for (const r of rows) {
    if (!precisaResposta(r.content ?? '')) continue;
    if (await redis.exists(`esperando:avisado:${r.msg_id}`)) continue;
    porNumero.set(r.instance, [...(porNumero.get(r.instance) ?? []), r]);
  }
  for (const [numero, lista] of porNumero) {
    // no maximo um aviso por hora por numero; quem ficar de fora entra no proximo
    if (!(await redis.set(`esperando:ultimo-aviso:${numero}`, '1', 'EX', 3600, 'NX'))) continue;
    const linhas = lista.slice(0, MAX_LISTA).map((r) => {
      const quem = r.name || r.phone || 'cliente';
      const txt = (r.content || '(mídia)').replace(/\s+/g, ' ').slice(0, 80);
      return `• ${quem}${r.name && r.phone ? ` (${r.phone})` : ''}, há ${tempo(minutosDesde(r.created_at))}: "${txt}"`;
    });
    const resto = lista.length > MAX_LISTA ? `\n…e mais ${lista.length - MAX_LISTA}.` : '';
    const texto = `⏳ ${lista.length === 1 ? 'Cliente esperando' : `${lista.length} clientes esperando`} resposta há mais de ${ESPERA_MIN} min no ${instanceLabel(numero)}:\n${linhas.join('\n')}${resto}`;
    try {
      await notifyInstanceOwner(numero, texto);
      for (const r of lista.slice(0, MAX_LISTA)) await redis.set(`esperando:avisado:${r.msg_id}`, '1', 'EX', 3 * 86400);
    } catch (e) {
      await redis.del(`esperando:ultimo-aviso:${numero}`);
      logger.warn({ err: String(e), numero }, 'aviso de cliente esperando nao enviado');
    }
  }
}
