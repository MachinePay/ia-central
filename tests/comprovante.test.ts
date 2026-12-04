import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/db.js', () => ({ q: async () => [] }));
const { escolherComprovante, comprovanteDoCliente, lerComprovante, cruzarComprovante } = await import('../src/integrations/comprovante.js');

// 03/12 18:47 em Sao Paulo = 21:47Z
const pag = (iso: string, valor: number, situacao = 'nao_liberada') => ({ ts: Date.parse(iso), valor, forma: 'Pix', situacao });
const sistema = [pag('2026-12-03T21:47:30Z', 10), pag('2026-12-03T21:20:00Z', 5, 'liberada'), pag('2026-12-02T21:47:00Z', 10, 'liberada')];

describe('conferir o comprovante com o sistema', () => {
  it('le valor, hora e data do texto', () => {
    const c = lerComprovante('Comprovante Pix, R$ 10,00, 03/12/2026 às 18:47:12, para AGARRA MAIS, valor R$ 1.234,56');
    expect(c.valores).toEqual([10, 1234.56]);
    expect(c.horas).toContain(18 * 60 + 47);
    expect(c.datas).toContain('03/12');
    expect(lerComprovante('pago em 3 de dez 2026 18h47 R$10').datas).toContain('03/12');
  });

  it('valor, dia e hora batem: confere e diz a situacao', () => {
    const x = cruzarComprovante('Comprovante Pix R$ 10,00 03/12/2026 18:45', sistema);
    expect(x.resultado).toBe('confere');
    expect(x.linha).toMatch(/✅.*R\$ 10,00 às 18:47 de 03\/12.*não recebeu/);
    expect(x.ref).toBeDefined();
  });

  it('mesmo valor mas de outro dia nao confunde', () => {
    expect(cruzarComprovante('Comprovante Pix R$ 10,00 01/12/2026 18:47', sistema).resultado).toBe('nao_confere');
  });

  it('valor que nao existe no sistema: nao confere', () => {
    const x = cruzarComprovante('Comprovante Pix R$ 20,00 03/12/2026 18:47', sistema);
    expect(x.resultado).toBe('nao_confere');
    expect(x.linha).toMatch(/❌.*R\$ 20,00.*18:47/);
  });

  it('pagamento ja liberado no sistema: confere, mas com alerta', () => {
    expect(cruzarComprovante('Comprovante R$ 5,00 03/12 18:21', sistema).linha).toMatch(/já liberada.*⚠️/);
  });

  it('sem horario no print / sem valor', () => {
    expect(cruzarComprovante('Comprovante Pix R$ 10,00', sistema).resultado).toBe('so_valor');
    expect(cruzarComprovante('Foto de uma máquina de garra', sistema).resultado).toBe('ilegivel');
  });
});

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
