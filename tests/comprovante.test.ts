import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/db.js', () => ({ q: async () => [] }));
const { escolherComprovante, comprovanteDoCliente } = await import('../src/integrations/comprovante.js');

const img = (description: string) => ({ kind: 'image' as const, description });
const at = new Date();

describe('comprovante do cliente (liberar fichas/jogada)', () => {
  it('sem imagem nenhuma: nao tem comprovante', async () => {
    expect(escolherComprovante([])).toBeUndefined();
    expect(escolherComprovante([{ media: [{ kind: 'audio', description: 'audio' }], created_at: at }])).toBeUndefined();
    expect(await comprovanteDoCliente('t1')).toBeUndefined();
  });

  it('print do Pix: e comprovante', () => {
    const c = escolherComprovante([{ media: [img('Comprovante de transferência Pix, R$ 10,00, 02/12 18:47, aprovado')], created_at: at }]);
    expect(c?.parece).toBe(true);
  });

  it('prefere a imagem que parece comprovante entre varias', () => {
    const c = escolherComprovante([
      { media: [img('Foto de uma pelúcia presa na garra da máquina')], created_at: at },
      { media: [img('Print de pagamento no cartão de débito, valor R$ 5,00')], created_at: at },
    ]);
    expect(c?.descricao).toMatch(/cartão/);
  });

  it('so foto da maquina: passa, mas marcado para a equipe conferir', () => {
    const c = escolherComprovante([{ media: [img('Foto de uma máquina de garra rosa num shopping')], created_at: at }]);
    expect(c).toBeDefined();
    expect(c?.parece).toBe(false);
  });
});
