import { describe, expect, it } from 'vitest';
import { pareceComprovante } from '../src/integrations/pagou.js';

describe('o cliente já pagou?', () => {
  it('foto e PDF de comprovante', () => {
    expect(pareceComprovante('[Imagem: Comprovante\nValor: R$ 887,71\nForma de pagamento: Pix]')).toBe(true);
    expect(pareceComprovante('[PDF "Comprovante.pdf": Tipo: Comprovante de pagamento (Extrato da transação) — Pagamento Pix.\n\nValor: R$ 25,90.]')).toBe(true);
    expect(pareceComprovante('[PDF "192831421033.pdf": Tipo: Comprovante de pagamento (Mercado Pago).  \nValor: R$ 18,00.]')).toBe(true);
  });
  it('cartão do CNPJ e orçamento não são pagamento', () => {
    expect(pareceComprovante('[PDF "CNPJ.pdf": Documento: Comprovante de Inscrição e de Situação Cadastral (CNPJ).]')).toBe(false);
    expect(pareceComprovante('[PDF "pedido-order_1796675344980.pdf": Tipo: Orçamento (não é comprovante de pagamento).]')).toBe(false);
    expect(pareceComprovante('[Imagem: Foto de ambiente. Máquina de garras]')).toBe(false);
  });
  it('o que o cliente diz', () => {
    expect(pareceComprovante('O pix já foi feito')).toBe(true);
    expect(pareceComprovante('paguei pelo outro número')).toBe(true);
    expect(pareceComprovante('mandei o comprovante no outro whats')).toBe(true);
    expect(pareceComprovante('vou pagar amanhã')).toBe(false);
    expect(pareceComprovante('qual a forma de pagamento?')).toBe(false);
  });
});
