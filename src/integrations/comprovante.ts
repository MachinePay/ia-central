import { q } from '../lib/db.js';
import type { MediaItem } from '../domain/types.js';

/**
 * Regra do suporte (02/12): ficha, credito ou jogada so e liberado com o comprovante do cliente na conversa.
 * Comprovante = print/foto ou PDF que o cliente mandou (Pix, cartao, compra das fichas no totem).
 * A imagem ja chega descrita em texto (src/media.ts): se a descricao nao parecer comprovante, o pedido
 * ainda vai para a equipe, mas com o aviso, e a equipe decide olhando a conversa.
 */
const PARECE = /comprovante|pix|transa[cç][aã]o|pagamento|pago|aprovad|cart[aã]o|d[eé]bito|cr[eé]dito|recibo|R\$\s*\d|autentica[cç][aã]o|nsu|valor/i;

export type Comprovante = { descricao: string; parece: boolean; quando: Date };

/** De uma lista de midias (a mais recente primeiro), o melhor candidato a comprovante. */
export function escolherComprovante(msgs: Array<{ media: MediaItem[]; created_at: Date }>): Comprovante | undefined {
  let primeiro: Comprovante | undefined;
  for (const m of msgs) {
    for (const it of m.media ?? []) {
      if (it.kind !== 'image' && it.kind !== 'pdf') continue;
      const c = { descricao: (it.description ?? '').slice(0, 400), parece: PARECE.test(it.description ?? ''), quando: m.created_at };
      if (c.parece) return c;
      primeiro ??= c;
    }
  }
  return primeiro;
}

/** Comprovante que o cliente mandou nesta conversa nas ultimas 48 h. */
export async function comprovanteDoCliente(threadId: string): Promise<Comprovante | undefined> {
  const rows = await q<{ media: MediaItem[]; created_at: Date }>(
    `SELECT media, created_at FROM messages
      WHERE thread_id = $1 AND direction = 'INBOUND' AND created_at > now() - interval '48 hours'
        AND (media @> '[{"kind":"image"}]' OR media @> '[{"kind":"pdf"}]')
      ORDER BY created_at DESC LIMIT 10`,
    [threadId],
  );
  return escolherComprovante(rows);
}
