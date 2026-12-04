import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/db.js', () => ({ one: async () => undefined }));
const { semBoasVindasRepetida, BOAS_VINDAS_SUPORTE } = await import('../src/support/boas-vindas.js');

describe('mensagem padrao do suporte', () => {
  it('tira o "Seja bem vindo" do cumprimento quando a padrao ja saiu', () => {
    const pronta = 'Olá Cliente Agarra Mais, boa tarde! Tudo bem?😃\n\nSeja bem vindo(a) a AGarraMais! 🧸🐻';
    expect(semBoasVindasRepetida(pronta)).toBe('Olá Cliente Agarra Mais, boa tarde! Tudo bem?😃');
  });
  it('cumprimento sem boas-vindas fica igual', () => {
    expect(semBoasVindasRepetida('Olá Cliente Agarra Mais, boa noite!\nTudo bem?😃')).toBe('Olá Cliente Agarra Mais, boa noite!\nTudo bem?😃');
  });
  it('texto da equipe tem a marca que o sistema usa para saber que ja saiu', () => {
    expect(BOAS_VINDAS_SUPORTE).toMatch(/PEDIMOS A COMPREENS/);
  });
});
