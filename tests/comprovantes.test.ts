import { describe, expect, it } from 'vitest';
import { contaNaConversa, escolherPedido, pedidoDoLink, pedidoPeloValor, valorDoComprovante } from '../src/workers/comprovantes.js';

describe('comprovante -> pedido', () => {
  it('lê o valor do comprovante', () => {
    expect(valorDoComprovante('[Imagem: Comprovante R$ 1.200 — 04/12/2026 às 09:55:11; forma de pagamento: Pix]')).toBe(1200);
    expect(valorDoComprovante('[PDF "comp.pdf": Comprovante de Pix R$ 887,71]')).toBeCloseTo(887.71);
    expect(valorDoComprovante('Comprovante R$ 1200,00')).toBe(1200);
    expect(valorDoComprovante('já paguei')).toBeUndefined();
  });

  it('acha o pedido pelo link de pagamento', () => {
    expect(pedidoDoLink('https://www.girakids.com/pagamento/435da3b3-fc49-4b98-964f-31490e2cf0d6')).toBe('435da3b3-fc49-4b98-964f-31490e2cf0d6');
    expect(pedidoDoLink('https://www.girakids.com/?categoria=Cápsulas')).toBeUndefined();
  });

  it('pega CPF/CNPJ e e-mail que o cliente escreveu', () => {
    expect(contaNaConversa(['CEP 60135280', '118.401.197-48'])).toEqual({ documento: '11840119748', email: undefined });
    expect(contaNaConversa(['meu email é Fulano@Gmail.com'])).toEqual({ documento: undefined, email: 'fulano@gmail.com' });
    expect(contaNaConversa(['CEP 60135280']).documento).toBeUndefined();
  });

  it('acha pelo valor exato; empate só pelo nome', () => {
    const ps = [{ id: '1', total: '1681.18', clienteNome: 'Emerson Acosta' }, { id: '2', total: '230.00', clienteNome: 'Thiago Lima' }, { id: '3', total: '230.00', clienteNome: 'Maria Souza' }];
    expect(pedidoPeloValor(ps, 1681.18, 'EMERSON ACOSTA')?.id).toBe('1');
    expect(pedidoPeloValor(ps, 1681.18, null)?.id).toBe('1');
    expect(pedidoPeloValor(ps, 230, 'Thiago')?.id).toBe('2');
    expect(pedidoPeloValor(ps, 230, 'Fulano')).toBeUndefined();
    expect(pedidoPeloValor(ps, 1681.19, null)).toBeUndefined();
    // valor redondo, um pedido só, nome diferente (Caetano x pedido da Lariza): não liga
    expect(pedidoPeloValor([{ id: '70420', total: '450.00', clienteNome: 'Lariza Souza' }], 450, 'caetano Maia')).toBeUndefined();
    expect(pedidoPeloValor([{ id: '70420', total: '450.00', clienteNome: 'Lariza Souza' }], 450, 'Lariza')?.id).toBe('70420');
  });

  it('escolhe o pedido de valor igual ao comprovante', () => {
    const ps = [{ id: 'a', total: 350 }, { id: 'b', total: 1200 }];
    expect(escolherPedido(ps, 1200)?.id).toBe('b');
    expect(escolherPedido(ps, 999)).toBeUndefined();
    expect(escolherPedido([{ id: 'a', total: 350 }], 999)?.id).toBe('a');
  });
});
