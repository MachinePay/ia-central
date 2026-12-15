import { one } from '../lib/db.js';

/**
 * Expedicao e estoque da Girakids (onde ficam os produtos) so funcionam de segunda a sexta, das 9h as 18h.
 * Fora disso o Joao nao tem como ver pedido, separacao, envio nem produto na prateleira (15/12, Ibrael: a IA
 * inventou resposta a noite). Entao: avisa uma vez que confirma com a expedicao quando abrir e, se a pessoa
 * perguntar de novo a mesma coisa antes de abrir, nao responde mais.
 */
export const NUMEROS_COM_EXPEDICAO = new Set(['joao']);
export const SEM_RESPOSTA = 'SEM_RESPOSTA';

const ABRE = 9, FECHA = 18;
// Sao Paulo nao tem horario de verao desde 2019: UTC-3 fixo
const OFFSET_MS = 3 * 3600_000;
const local = (d: Date) => new Date(d.getTime() - OFFSET_MS); // campos UTC desta data = hora de Brasilia
const util = (dow: number) => dow >= 1 && dow <= 5;

export function expedicaoAberta(agora = new Date()): boolean {
  const l = local(agora);
  return util(l.getUTCDay()) && l.getUTCHours() >= ABRE && l.getUTCHours() < FECHA;
}

/** Quando a expedicao fechou pela ultima vez (o aviso vale a partir dai). */
export function fechouEm(agora = new Date()): Date {
  const l = local(agora);
  const d = new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate(), FECHA));
  if (!(util(l.getUTCDay()) && l.getUTCHours() >= FECHA)) {
    do d.setUTCDate(d.getUTCDate() - 1); while (!util(d.getUTCDay()));
  }
  return new Date(d.getTime() + OFFSET_MS);
}

/** "hoje a partir das 9h", "amanhã" ou "na segunda" */
export function quandoAbre(agora = new Date()): string {
  const l = local(agora);
  if (util(l.getUTCDay()) && l.getUTCHours() < ABRE) return 'hoje a partir das 9h';
  const amanha = (l.getUTCDay() + 1) % 7;
  return util(amanha) ? 'amanhã' : 'na segunda';
}

/** Marca do aviso na mensagem que saiu: "de segunda a sexta, das 9h às 18h" */
export const MARCA_AVISO = /segunda a sexta.{0,25}9\s*h?.{0,10}18\s*h/i;

export function notaExpedicaoFechada(jaAvisou: boolean, agora = new Date()): string {
  const quando = quandoAbre(agora);
  const base = `EXPEDIÇÃO E ESTOQUE FECHADOS AGORA: a expedição e o estoque (onde ficam os produtos) só funcionam de segunda a sexta, das 9h às 18h. Fora disso ninguém consegue ver pedido, separação, envio, retirada nem produto na prateleira, e você não sabe nada disso agora: nunca invente status, prazo, local, quantidade ou que "já está separado".`;
  if (!jaAvisou) {
    return `${base}
Se o cliente perguntar algo que depende da expedição ou do estoque (cadê o pedido, se já foi separado ou enviado, retirada, se tem o produto físico, onde está, foto do produto, conferir item): responda só isso, numa mensagem curta e simpática, com estas palavras: a expedição e o estoque funcionam de segunda a sexta, das 9h às 18h, e você confirma com eles ${quando} e já retorna. Use avisar_dono com o que o cliente quer. Não diga mais nada sobre o assunto. Pergunta que não depende deles (preço do site, catálogo) você responde normal.`;
  }
  return `${base}
VOCÊ JÁ AVISOU nesta conversa que a expedição funciona de segunda a sexta, das 9h às 18h, e que confirma ${quando}. Se a mensagem nova é de novo sobre isso (insistir, perguntar de novo, "e aí?", "conseguiu ver?", "?", cobrar), NÃO responda: escreva só ${SEM_RESPOSTA}, sem mais nada. Só responda se for um assunto novo que não depende da expedição (preço do site, catálogo).`;
}

/** O aviso de expedicao fechada ja saiu nesta conversa desde que ela fechou? */
export async function avisoExpedicaoJaSaiu(threadId: string, agora = new Date()): Promise<boolean> {
  const r = await one<{ n: number }>(
    `SELECT count(*)::int n FROM messages WHERE thread_id = $1 AND direction = 'OUTBOUND' AND coalesce(status, '') <> 'DRAFT' AND created_at >= $2
        AND content ~* 'segunda a sexta.{0,25}9\\s*h?.{0,10}18\\s*h'`,
    [threadId, fechouEm(agora)],
  );
  return !!r?.n;
}

/** Resposta da IA e o "nao responder"? */
export const ehSemResposta = (t: string) => new RegExp(`^\\W*${SEM_RESPOSTA}\\W*$`).test(t.trim());
