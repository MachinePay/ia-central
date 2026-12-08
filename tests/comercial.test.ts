import { describe, expect, it } from 'vitest';
import { itensPedidos, jeitoComercial } from '../src/guardrails/output.js';
import { buscaParecida } from '../src/integrations/busca.js';

describe('jeito do comercial (conversa do Glauco, 07/12)', () => {
  it('tira "Fico à disposição", enchimento e código da transação', () => {
    expect(jeitoComercial('Boa noite, tudo bem?\n\nPagamento recebido via Pix, código E08561701202612072348L93UGI7MZU1. Obrigado\n\nFico à disposição'))
      .toBe('Boa noite, tudo bem?\n\nPagamento recebido via Pix. Obrigado');
    expect(jeitoComercial('Perfeito, obrigado\n\nPagamento recebido certinho\n\nVou dar uma averiguada, só um instante\n\nFico à disposição', ['Perfeito, senhor']))
      .toBe('Pagamento recebido certinho');
  });
  it('enchimento sozinho vira "Só um minutinho"; "Perfeito" so sai se a anterior abriu assim', () => {
    expect(jeitoComercial('Vou dar uma averiguada, só um instante')).toBe('Só um minutinho');
    expect(jeitoComercial('Perfeito! Separo hoje.', [])).toBe('Perfeito! Separo hoje.');
    expect(jeitoComercial('Perfeito! Separo hoje.', ['Perfeito, obrigado'])).toBe('Separo hoje.');
  });
  it('travessão vira vírgula', () => {
    expect(jeitoComercial('2 Minions e 1 Princesa — envio por PAC')).toBe('2 Minions e 1 Princesa, envio por PAC');
  });
  it('envio ou retirada conta como já pedido', () => {
    expect(itensPedidos('Você quer retirada ou envio?')).toEqual(['envio ou retirada']);
    expect(itensPedidos('O senhor prefere envio ou retirada?')).toEqual(['envio ou retirada']);
  });
});

const cat = [
  { nome: 'MINIONS 2 POL PRIME ENCAPSULADO', descricao: 'MINIONS 2 POL PRIME ENCAPSULADO', categoria: 'Brinquedos 2 polegadas Encapsulados' },
  { nome: 'MINIONS PRIME 2 POLEGADAS MOSTRUÁRIO', descricao: '', categoria: 'Brinquedos 2 polegadas Encapsulados' },
  { nome: 'Cápsula de 2 polegadas Verde', descricao: 'Cápsulas vazias de 2 polegadas na cor verde', categoria: 'Cápsulas' },
  { nome: 'Cápsula 105mm Transparente', descricao: 'Cápsulas vazias de 105mm na cor transparente (Take Ball)', categoria: 'Cápsulas' },
  { nome: 'Maquininha Point Pro 3 + Suporte', descricao: 'Maquininha de cartão para machine pay', categoria: 'Sistema de pagamento' },
  { nome: 'KIT MACHINE COIN', descricao: 'KIT MACHINE COIN', categoria: 'Sistema de pagamento' },
  { nome: 'Fichas 500 unidades', descricao: 'Fichas para máquinas de bolinhas', categoria: 'Fichas' },
  { nome: 'Pelúcia Capivara', descricao: 'Pelúcia importada de Capivaras variadas', categoria: 'Pelúcia' },
  { nome: 'TESTEIRAS PERSONAGENS DA MÁQUINA GV-25', descricao: '', categoria: 'Expositores' },
  { nome: '001', descricao: 'Bolinha pula pula de 32mm', categoria: 'Bolinha 32mm' },
  { nome: '77', descricao: 'bolinha pula pula', categoria: 'Bolinha 27mm' },
];
const primeiro = (b: string) => buscaParecida(cat, b).produtos[0]?.nome;

describe('busca por semelhança (o cliente não escreve o nome certinho)', () => {
  it('acha pelo jeito que o cliente fala', () => {
    expect(primeiro('Cápsula 2 polegadas Minions')).toBe('MINIONS 2 POL PRIME ENCAPSULADO');
    expect(primeiro('maquininha de cartao')).toBe('Maquininha Point Pro 3 + Suporte');
    expect(primeiro('machinepay')).toBe('Maquininha Point Pro 3 + Suporte');
    expect(primeiro('fixas pra maquina')).toBe('Fichas 500 unidades');
    expect(primeiro('ursinho')).toBe('Pelúcia Capivara');
    expect(primeiro('testeira gv25')).toBe('TESTEIRAS PERSONAGENS DA MÁQUINA GV-25');
    expect(primeiro('bolinha pula-pula 32')).toBe('001');
  });
  it('nunca troca o tamanho: 2" transparente não vira 105 mm', () => {
    expect(buscaParecida(cat, 'capsula 2 pol transparente').produtos.map((p) => p.nome)).not.toContain('Cápsula 105mm Transparente');
  });
});
