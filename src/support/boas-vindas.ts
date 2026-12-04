import { one } from '../lib/db.js';

/**
 * Mensagem padrao do suporte AgarraMais (texto da equipe, 04/12). O WhatsApp Business do celular do suporte ja manda
 * ela sozinho 2 a 10 s depois do primeiro "oi" de quem nao falou nos ultimos dias. A IA so manda quando ela NAO saiu
 * (cliente que voltou com assunto novo, contato antigo): nunca duas vezes.
 */
export const BOAS_VINDAS_SUPORTE = `Seja bem vindo(a) a AGarraMais! 🧸🐻
Para melhor atende-lo (a) informe:

Nome Completo
Local onde está o equipamento
Tipo de equipamento e número
Forma de pagamento ultilizada (dinheiro ou cartão)
Valor pago na brincadeira
Se for cartão: qual bandeira e 4 últimos dígitos
Horário aproximado da jogada
Qual ocorrência
Enviar um print do comprovante da compra do serviço ou ficha.

📲 PEDIMOS A COMPREENSÃO, A DEMANDA NO WHATSAPP É ELEVADA, E RESPONDEMOS POR ORDEM DE RECEBIMENTO.

*Este canal não atende ligações*

(Alessandra)`;

/** Numeros que usam a mensagem padrao do suporte. */
export const NUMEROS_COM_BOAS_VINDAS = new Set(['suporte']);

/** O WhatsApp Business manda a dele em ate ~10 s: antes disso a IA espera para nao mandar duplicado. */
export const ESPERA_AUTOMATICA_MS = 15_000;

const MARCA = '%PEDIMOS A COMPREENS%';

/**
 * Precisa mandar a mensagem padrao? Sim quando e comeco de atendimento: ninguem (equipe, celular ou IA) mandou
 * nada nas ultimas 6 h e a mensagem padrao nao saiu nas ultimas 24 h. Conversa em andamento nao recebe de novo.
 */
export async function precisaBoasVindas(threadId: string): Promise<boolean> {
  const r = await one<{ padrao: number; recente: number }>(
    // a padrao conta ate como rascunho (no modo rascunho nao fica propondo de novo a cada mensagem)
    `SELECT count(*) FILTER (WHERE content ILIKE $2 AND created_at > now() - interval '24 hours')::int padrao,
            count(*) FILTER (WHERE status <> 'DRAFT' AND created_at > now() - interval '6 hours')::int recente
       FROM messages WHERE thread_id = $1 AND direction = 'OUTBOUND'`, [threadId, MARCA],
  );
  return !r?.padrao && !r?.recente;
}

/** A mensagem padrao saiu nas ultimas 24 h (pelo celular ou pela IA)? */
export async function boasVindasJaSaiu(threadId: string): Promise<boolean> {
  const r = await one<{ n: number }>(
    `SELECT count(*)::int n FROM messages WHERE thread_id = $1 AND direction = 'OUTBOUND' AND content ILIKE $2
        AND created_at > now() - interval '24 hours'`, [threadId, MARCA],
  );
  return !!r?.n;
}

/** Tira o "Seja bem vindo(a) a AGarraMais!" de uma resposta quando a mensagem padrao ja deu as boas-vindas. */
export function semBoasVindasRepetida(text: string): string {
  return text.split(/\n\s*\n/).filter((p) => !/seja bem[- ]vind[oa]/i.test(p)).join('\n\n').trim() || text;
}

/** Instrucao para a IA depois que a mensagem padrao ja foi para o cliente. */
export const NOTA_DEPOIS_DA_PADRAO = `A MENSAGEM PADRÃO DO SUPORTE (a lista: nome, local, equipamento e número, forma de pagamento, valor, bandeira e 4 últimos dígitos, horário, ocorrência, print do comprovante) JÁ FOI ENVIADA a este cliente. NÃO mande a lista de novo nem dê boas-vindas de novo. Releia tudo o que ele já mandou (texto, fotos, prints, áudios) e:
- se ele ainda não respondeu a lista, só cumprimente curto e diga que aguarda os dados (a lista já pede tudo);
- se respondeu parte, siga o atendimento com o que já tem e peça SÓ o que falta e é necessário para este caso, numa frase curta ("Só me confirma o horário aproximado e o print do comprovante, por gentileza"). Não repita item que ele já respondeu ou disse que não tem.`;
