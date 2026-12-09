import { describe, expect, it } from 'vitest';
import { beneficioInventado, confirmsAgenda, jeitoComercial, semCodigoInterno } from '../src/guardrails/output.js';

// conversa do Fernando Ferreira (08/12, 23:38-23:52)
describe('conversa do Fernando', () => {
  it('dia que o cliente pediu pode repetir; horário inventado não', () => {
    const cli = ['Consegue adiantar esse pedido para eu retirar na quinta-feira?'];
    expect(confirmsAgenda('Combinado, deixo pra retirada na quinta.', cli)).toBe(false);
    expect(confirmsAgenda('Mantemos o resto separado pra retirada na quinta por volta de 13:30.', cli)).toBe(true);
    expect(confirmsAgenda('Combinado, retirada na sexta.', cli)).toBe(true);
  });
  it('benefício inventado é pego; passar para a equipe não', () => {
    expect(beneficioInventado('Ou levar 1000 de uma cor e, se sobrar pacote fechado e sem uso, a gente credita na próxima compra.')).toHaveLength(1);
    expect(beneficioInventado('Fechado, deixo com o pessoal amanhã pra tentar flexibilizar isso.')).toEqual([]);
    expect(beneficioInventado('Pagamento no cartão de crédito em até 12x.')).toEqual([]);
  });
  it('código do sistema vira palavra', () => {
    expect(semCodigoInterno('Retirada = RETIRAR_LOCAL\nPagamento = PIX_ONLINE')).toBe('Retirada = retirada na loja\nPagamento = PIX');
  });
  it('"vou ver aqui e já te falo" depois da resposta sai', () => {
    expect(jeitoComercial('Entendo, mas a cápsula de 1 polegada é só pacote fechado de 1000 por cor.\n\nvou ver aqui e ja te falo'))
      .toBe('Entendo, mas a cápsula de 1 polegada é só pacote fechado de 1000 por cor.');
  });
});
