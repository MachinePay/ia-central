import { describe, expect, it } from 'vitest';
import { precosSemFonte } from '../src/guardrails/output.js';

// caso real (08/12): o Joao ofereceu a MachinePay por 600,00 (Black Friday, estava na base); o site ja estava em R$ 980
const site = JSON.stringify({ produtos: [
  'Point Pro 3 + Machine Pay (Máquina de cartão avançada com sistema de pagamento.) · Sistema de pagamento · R$ 980,00 a unidade',
  'KIT MACHINE COIN (KIT MACHINE COIN) · Sistema de pagamento · R$ 600,00 a unidade',
  'Bolinha 32mm · R$ 0,79 a unidade, pacote com 100 = R$ 79,00',
] });
const real = 'Sobre os equipamentos: o leitor MachinePay está por 600,00 na promoção. Mensalidade 40,00. Temos também o Machine Coin (para máquinas que usam ficha/moeda) por 550,00. Mensalidade 15,00.';

describe('preço só do site consultado agora', () => {
  it('pega o caso real sem consulta ao site (so a base)', () => {
    expect(precosSemFonte(real, ['Eu quero 2 equipamentos'])).toEqual(['600,00', '550,00']);
  });
  it('com o site consultado: 600 do Machine Coin existe, 550 não', () => {
    expect(precosSemFonte('O Machine Coin está R$ 600,00.', [site])).toEqual([]);
    expect(precosSemFonte('O Machine Coin está por 550 reais.', [site])).toEqual(['550 reais']);
    expect(precosSemFonte('A MachinePay com a Point Pro 3 está R$ 980,00.', [site])).toEqual([]);
  });
  it('conta feita com o preço do site vale', () => {
    expect(precosSemFonte('2 pacotes dão R$ 158,00.', [site])).toEqual([]);
    expect(precosSemFonte('2 unidades ficam R$ 1.960,00.', [site])).toEqual([]);
  });
  it('mensalidade e valor que o cliente disse não contam', () => {
    expect(precosSemFonte('A mensalidade é R$ 40,00.', [])).toEqual([]);
    expect(precosSemFonte('Certo, os R$ 10,00 que você pagou.', ['paguei R$ 10,00 na grua'])).toEqual([]);
  });
});
