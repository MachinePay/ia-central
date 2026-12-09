import { describe, expect, it } from 'vitest';
import { ACAO_COM_TERCEIRO, nomesApresentados, rastreioSemFonte, semApresentacaoAlheia } from '../src/guardrails/output.js';
import { soJeitoDeFalar } from '../src/memory/kb.js';
import { ajustarAprendido } from '../src/memory/learn.js';

// cliente do GV30 + catracas com Sedex atrasado (04/12 e 08/12)
describe('conversa do GV30 com Sedex atrasado', () => {
  it('pega "já cobrei os Correios", "pedi reclamação" e "alinhar com o Mateus"', () => {
    for (const t of [
      'Já cobrei posição nos Correios e pedi abertura de reclamação.',
      'Vou cobrar posição nos Correios pelo código e te atualizo.',
      'Já estou em cima dos Correios nessa encomenda e pedi prioridade na análise da reclamação.',
      'Enquanto isso, vou alinhar com o Mateus pra te orientar.',
      'Quer que eu combine o horário com o Mateus?',
      'Já estou cobrando forte uma posição para priorizarem essa entrega.',
    ]) expect(ACAO_COM_TERCEIRO.test(t), t).toBe(true);
    for (const t of [
      'Já passei pra equipe, eles vão ver com os Correios e te dão retorno.',
      'Poxa, entendo meu amigo.',
      'O Mateus, técnico do sistema, vai entrar em contato com o senhor.',
    ]) expect(ACAO_COM_TERCEIRO.test(t), t).toBe(false);
  });

  it('código de exemplo dos Correios não é rastreio; código do sistema é', () => {
    const print = '[Imagem: Print de tela (site). Código grande: "AA 123 456 785 BR". Campo com "AA123456785BR"]';
    expect(rastreioSemFonte('Vou te enviar o código de rastreio: AA123456785BR', [print])).toEqual(['AA123456785BR']);
    expect(rastreioSemFonte('Seu rastreio: QB987654321BR', ['{"rastreio":"QB987654321BR"}'])).toEqual([]);
    expect(rastreioSemFonte('Seu rastreio: QB987654321BR', [])).toEqual(['QB987654321BR']);
  });

  it('"Por aqui você consegue rastrear" não é apresentação', () => {
    expect(nomesApresentados('Vou te atualizar. Por aqui você consegue rastrear.')).toEqual([]);
    expect(nomesApresentados('Fala Eduardo, aqui quem fala é o Bruno da Gira Kids')).toContain('Bruno');
  });

  it('tira a frase em que se apresenta como Bruno', () => {
    const t = 'Fala Eduardo, aqui quem fala é o Bruno da Gira Kids\n\nLicenciado é oficial da marca.';
    expect(semApresentacaoAlheia(t, 'João')).toBe('Licenciado é oficial da marca.');
    expect(semApresentacaoAlheia('Aqui é o João, eu atendo à noite.', 'João')).toBe('Aqui é o João, eu atendo à noite.');
  });

  it('regra de jeito de falar não entra como conhecimento', () => {
    expect(soJeitoDeFalar("Apresentar-se pelo nome e pela empresa ao iniciar atendimento (ex.: 'Aqui quem fala é o Bruno da Gira Kids').")).toBe(true);
    expect(soJeitoDeFalar("Encerrar confirmando a ação e usando linguagem próxima e informal (ex.: 'Prontinho meu amigo').")).toBe(true);
    expect(soJeitoDeFalar('A máquina GV-30 usa cápsula de 2 polegadas. A cápsula de 105 mm é da Take Ball.')).toBe(false);
    expect(soJeitoDeFalar('Pergunta: Cliente solicita orçamento. Resposta: cumprimente e envie o orçamento (ex.: "à vista").')).toBe(false);
  });

  it('aprendiz: estilo vira estilo e apresentação com nome não é guardada', () => {
    expect(ajustarAprendido({ kind: 'faq', content: "Usar saudação acolhedora com emoji (ex.: 'Seja bem vindo(a)! 🧸')." })?.kind).toBe('estilo');
    expect(ajustarAprendido({ kind: 'estilo', content: 'Tom cordial. Exemplo: "Aqui quem fala é o Bruno da Gira Kids."' })).toBeNull();
    expect(ajustarAprendido({ kind: 'produto', content: 'GV-30 usa cápsula de 2 polegadas.' })?.kind).toBe('produto');
  });
});
