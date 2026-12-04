import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/db.js', () => ({ q: async () => [] }));
vi.mock('../src/integrations/agarramais.js', () => ({ agarramais: async () => ({}) }));
vi.mock('../src/integrations/agarramaisFechamento.js', () => ({ acharLojas: async () => [] }));
const { casarVendaTrocadora, escolherLoja } = await import('../src/integrations/trocadora.js');

describe('loja pelo que o cliente disse', () => {
  const lojas = ['Shopping Tatuapé', 'Boulevard Tatuapé', 'Shopping Aricanduva', 'Shopping Interlagos', 'Vila Olímpia'].map((nome) => ({ nome }));
  it('acha pelo bairro, sem confundir com o Boulevard', () => {
    expect(escolherLoja('Shopping Metrô Tatuapé', lojas).map((l) => l.nome)).toEqual(['Shopping Tatuapé']);
    expect(escolherLoja('metro tatuape', lojas).map((l) => l.nome)).toEqual(['Shopping Tatuapé']);
    expect(escolherLoja('Boulevard Tatuapé', lojas).map((l) => l.nome)).toEqual(['Boulevard Tatuapé']);
    expect(escolherLoja('aricanduva', lojas).map((l) => l.nome)).toEqual(['Shopping Aricanduva']);
    expect(escolherLoja('shopping', lojas)).toEqual([]);
  });
});
const { lerComprovante, finaisDoCartao } = await import('../src/integrations/comprovante.js');

// vendas reais da trocadora do Shopping Tatuape (03/12)
const venda = (dia: string, hora: string, tipo: string, valor: number, final: string) => ({
  quando: `2026-12-03T${hora}-03:00`, dia, hora, tipo, valor, meio: (tipo === 'PIX' ? 'pix' : 'cartao') as 'pix' | 'cartao', final, fichas: valor / 3, linha: '',
});
const vendas = [
  venda('03/12', '20:40:57', 'DEB', 30, '6206'),
  venda('03/12', '20:47:40', 'DEB', 30, '9889'),
  venda('03/12', '20:49:52', 'DEB', 18, '9889'),
  venda('03/12', '20:18:17', 'PIX', 18, '9694'),
];
const comp = (t: string) => ({ ...lerComprovante(t), finais: finaisDoCartao(t) });

describe('trocadora: comprovante x ultimas vendas', () => {
  it('le o final do cartao do comprovante', () => {
    expect(finaisDoCartao('Comprovante débito R$ 30,00 03/12/2026 20:47, cartão final 9889')).toEqual(['9889']);
    expect(finaisDoCartao('MASTERCARD **** 9889 aprovado')).toEqual(['9889']);
  });

  it('valor, hora e final batem: confere', () => {
    const c = casarVendaTrocadora(vendas, comp('Comprovante débito R$ 30,00 03/12/2026 20:47, cartão final 9889'));
    expect(c.resultado).toBe('confere');
    if (c.resultado === 'confere') expect(c.venda.hora).toBe('20:47:40');
  });

  it('mesmo valor e hora, mas outro cartao: nao confere', () => {
    expect(casarVendaTrocadora(vendas, comp('Comprovante débito R$ 30,00 03/12/2026 20:47, cartão final 1111')).resultado).toBe('nao_confere');
  });

  it('Pix: so valor e hora', () => {
    expect(casarVendaTrocadora(vendas, comp('Comprovante Pix R$ 18,00 03/12/2026 20:18')).resultado).toBe('confere');
  });

  it('horario longe ou valor errado: nao confere; print sem hora: ilegivel', () => {
    expect(casarVendaTrocadora(vendas, comp('Comprovante R$ 30,00 03/12/2026 19:00')).resultado).toBe('nao_confere');
    expect(casarVendaTrocadora(vendas, comp('Comprovante R$ 60,00 03/12/2026 20:47')).resultado).toBe('nao_confere');
    expect(casarVendaTrocadora(vendas, comp('Comprovante R$ 30,00')).resultado).toBe('ilegivel');
  });
});
