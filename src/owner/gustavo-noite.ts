import { numerosComRoteiro, roteiroDo } from '../agents/roteiro.js';
import { notifyInstanceOwner } from '../delivery.js';
import { q } from '../lib/db.js';
import { logger } from '../lib/logger.js';

/**
 * Resumo da noite do Gustavo (15/12, Gabriel): as 6h, quando o Leo volta, chega pelo Maestro quem falou com o
 * assessor desde as 18h de ontem, o que ficou para o Leo confirmar (avisar_dono ou trava de agenda) e quem escreveu
 * e ficou sem resposta. Sem conversa na noite, nao manda nada.
 */
export type ConversaDaNoite = {
  nome: string | null; telefone: string | null; ultimaCliente: string | null; ultimaGustavo: string | null;
  paraConfirmar: boolean; respondida: boolean;
};

const clip = (t: string | null, n = 120) => {
  const s = (t ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const quem = (c: ConversaDaNoite) => `${c.nome ?? c.telefone ?? 'sem nome'}${c.nome && c.telefone ? ` (${c.telefone})` : ''}`;

export function textoResumoNoite(nome: string, conversas: ConversaDaNoite[]): string | undefined {
  if (!conversas.length) return undefined;
  const confirmar = conversas.filter((c) => c.paraConfirmar);
  const atendidas = conversas.filter((c) => !c.paraConfirmar && c.respondida);
  const semResposta = conversas.filter((c) => !c.paraConfirmar && !c.respondida);
  const partes = [`🌙 Resumo da noite do ${nome}: ${conversas.length} conversa${conversas.length > 1 ? 's' : ''}.`];
  if (confirmar.length) partes.push(`Para você confirmar (ele disse que confirmava com você):\n${confirmar.map((c) => `• ${quem(c)}: "${clip(c.ultimaCliente)}"`).join('\n')}`);
  if (atendidas.length) partes.push(`Atendidas:\n${atendidas.map((c) => `• ${quem(c)}: "${clip(c.ultimaCliente, 80)}" → ${clip(c.ultimaGustavo, 100)}`).join('\n')}`);
  if (semResposta.length) partes.push(`Escreveram e ficaram sem resposta:\n${semResposta.map((c) => `• ${quem(c)}: "${clip(c.ultimaCliente)}"`).join('\n')}`);
  return partes.join('\n\n');
}

export async function conversasDaNoite(instance: string, desde: Date): Promise<ConversaDaNoite[]> {
  return q<ConversaDaNoite>(
    `SELECT c.name AS nome, c.phone AS telefone,
            (SELECT content FROM messages WHERE thread_id = t.id AND direction = 'INBOUND' AND created_at > $2 ORDER BY created_at DESC LIMIT 1) AS "ultimaCliente",
            (SELECT content FROM messages WHERE thread_id = t.id AND direction = 'OUTBOUND' AND sender IS NOT NULL AND sender <> 'HUMAN' AND status <> 'DRAFT' AND created_at > $2 ORDER BY created_at DESC LIMIT 1) AS "ultimaGustavo",
            EXISTS (SELECT 1 FROM agent_runs r WHERE r.thread_id = t.id AND r.created_at > $2 AND r.tool_calls::text LIKE '%"avisar_dono"%') AS "paraConfirmar",
            EXISTS (SELECT 1 FROM messages WHERE thread_id = t.id AND direction = 'OUTBOUND' AND created_at > $2) AS respondida
       FROM threads t JOIN contacts c ON c.id = t.contact_id
      WHERE t.instance = $1 AND t.channel = 'WHATSAPP' AND c.role <> 'PESSOAL'
        AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.direction = 'INBOUND' AND m.created_at > $2)
      ORDER BY t.last_inbound_at DESC NULLS LAST LIMIT 40`,
    [instance, desde],
  );
}

export async function enviarResumoDaNoite(agora = new Date()): Promise<void> {
  const desde = new Date(agora.getTime() - 12 * 3600_000); // das 18h de ontem as 6h de hoje
  for (const inst of numerosComRoteiro()) {
    try {
      const texto = textoResumoNoite(roteiroDo(inst)!.nome, await conversasDaNoite(inst, desde));
      if (texto) await notifyInstanceOwner(inst, texto);
    } catch (e) {
      logger.warn({ err: String(e), inst }, 'resumo da noite do assessor nao enviado');
    }
  }
}
