import { one } from '../lib/db.js';

/**
 * Aviso do dia no numero do Joao (11/12/2026): a equipe da Girakids esta na confraternizacao de fim de ano e volta
 * na segunda (14/12). Quem mandar mensagem ate as 18h recebe o aviso uma vez; depois o Joao segue normal, sem
 * prometer nada que dependa da equipe antes de segunda. Passou das 18h, nada disso vale mais.
 */
export const AVISO_INICIO = new Date('2026-12-11T00:00:00-03:00');
export const AVISO_FIM = new Date('2026-12-11T18:00:00-03:00');
export const NUMEROS_COM_AVISO = new Set(['joao']);

export const AVISO_DO_DIA = `Oi! Tudo bem? 😊

Hoje a equipe da Girakids está reunida na nossa confraternização de fim de ano 🎉🥂

Voltamos com tudo na *segunda-feira (14/12)* e aí damos sequência a pedidos, envios e retiradas. Se quiser, já pode deixar sua mensagem por aqui que eu adianto o que der!

Obrigado pelo carinho e um ótimo fim de semana! 💛`;

export const NOTA_DEPOIS_DO_AVISO = `HOJE A EQUIPE ESTÁ NA CONFRATERNIZAÇÃO DE FIM DE ANO e volta na segunda-feira (14/12). O aviso com cumprimento já foi mandado nesta conversa: não cumprimente nem repita o aviso. Pode tirar dúvidas e passar informações (catálogo, preço do site), mas tudo que depende da equipe (fechar pedido, separar, enviar, retirada, confirmar pagamento, recado) fica para segunda: diga isso de forma leve e use avisar_dono para o recado.`;

const MARCA = '%confraternização de fim de ano%';

export function avisoValendo(instance: string, agora = new Date()): boolean {
  return NUMEROS_COM_AVISO.has(instance) && agora >= AVISO_INICIO && agora < AVISO_FIM;
}

/** O aviso ja saiu nesta conversa hoje? */
export async function avisoJaSaiu(threadId: string): Promise<boolean> {
  const r = await one<{ n: number }>(
    `SELECT count(*)::int n FROM messages WHERE thread_id = $1 AND direction = 'OUTBOUND' AND content ILIKE $2 AND created_at >= $3`,
    [threadId, MARCA, AVISO_INICIO],
  );
  return !!r?.n;
}
