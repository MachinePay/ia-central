import { describe, expect, it } from 'vitest';
import { itensPedidos, nomesApresentados, semCumprimentoRepetido, semFraseRepetida } from '../src/guardrails/output.js';

describe('jeito de conversa (casos reais do Joao, 04 e 05/12)', () => {
  it('acha o nome com que se apresenta', () => {
    expect(nomesApresentados('Fala Eduardo, aqui quem fala é o Bruno da Gira Kids')).toEqual(['Bruno']);
    expect(nomesApresentados('Bom dia, tudo bem? João aqui.')).toEqual(['João']);
    expect(nomesApresentados('Licenciado é oficial da marca.')).toEqual([]);
  });
  it('tira o cumprimento repetido e deixa o resto', () => {
    expect(semCumprimentoRepetido('Boa noite, tudo bem?\n\nPara a GV-30 é a cápsula 105 mm.')).toBe('Para a GV-30 é a cápsula 105 mm.');
    expect(semCumprimentoRepetido('Bom dia! Tudo bem? São 4 kits.')).toBe('São 4 kits.');
    expect(semCumprimentoRepetido('Boa noite, tudo bem?')).toBe('Boa noite, tudo bem?'); // so cumprimento: fica
    expect(semCumprimentoRepetido('Certo. Vou ver.')).toBe('Certo. Vou ver.');
  });
  it('tira frase repetida na mesma resposta', () => {
    expect(semFraseRepetida('Tenho sim. Vou dar uma averiguada, só um instante.\n\nOs que te falei: Pokémon.\n\nVou dar uma averiguada, só um instante'))
      .toBe('Tenho sim. Vou dar uma averiguada, só um instante.\n\nOs que te falei: Pokémon.');
  });
  it('sabe o que foi pedido', () => {
    expect(itensPedidos('Me passa o CPF completo do Tiago, por favor.')).toEqual(['CPF']);
    expect(itensPedidos('Leo, assim não dá pra gerar.\n\nMe manda o CPF do Tiago completo, por favor.')).toEqual(['CPF']);
    expect(itensPedidos('Me envia o print do comprovante, por gentileza')).toEqual(['comprovante']);
    expect(itensPedidos('O CPF que você mandou deu certo.')).toEqual([]);
  });
});
