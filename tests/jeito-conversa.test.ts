import { describe, expect, it } from 'vitest';
import { compatibilidadeSemFonte, itensPedidos, nomesApresentados, semCumprimentoRepetido, semFraseRepetida } from '../src/guardrails/output.js';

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

describe('produto x maquina sem fonte (GV-30, 04/12)', () => {
  const kb = 'A máquina GV-30 (GV30, GV 30) usa cápsula de 2 polegadas. Cápsula vazia de 2 polegadas, brinquedos de 2 polegadas encapsulados (Prime) e mostruário de 2 polegadas servem para a GV-30. A cápsula de 105 mm é da Take Ball.';
  const catalogo = JSON.stringify({ produtos: ['Cápsula 105mm Transparente (Cápsulas vazias de 105mm na cor transparente (Take Ball)) · R$ 1,35 a unidade'] });
  it('pega o caso real: so o catalogo, sem a regra na base', () => {
    expect(compatibilidadeSemFonte('Boa noite!\n\nPara a GV-30 é a cápsula 105 mm. Temos transparente vazia.', [catalogo, 'Eu preciso da gv30'])).toHaveLength(1);
  });
  it('com a regra na base: 105 mm continua errado, 2 polegadas passa', () => {
    expect(compatibilidadeSemFonte('Para a GV-30 é a cápsula 105 mm.', [kb, catalogo])).toHaveLength(1);
    expect(compatibilidadeSemFonte('Pra GV30 é a cápsula de 2 polegadas.', [kb, catalogo])).toEqual([]);
    expect(compatibilidadeSemFonte('A de 105mm é da Take Ball.', [kb, catalogo])).toEqual([]);
  });
  it('modelo sem regra nenhuma (GV-25) nao passa', () => {
    expect(compatibilidadeSemFonte('Na GV-25 usa a cápsula de 2 polegadas.', [kb])).toHaveLength(1);
  });
  it('pergunta e frase sem produto nao contam', () => {
    expect(compatibilidadeSemFonte('Sua máquina é a GV-30?', [])).toEqual([]);
    expect(compatibilidadeSemFonte('O sistema da GV-30 já foi enviado.', [])).toEqual([]);
  });
  it('o que o cliente afirmou vale', () => {
    expect(compatibilidadeSemFonte('Certo, pra sua GV-20 é a de 2 polegadas.', ['minha gv20 usa capsula de 2 polegadas'])).toEqual([]);
  });
});
