/**
 * Regressao: casos reais que ja deram problema. Roda antes de cada deploy: npm test
 * (sem rede e sem IA: so as regras de codigo que seguram esses erros)
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';

process.env.NUMBER_RULES = JSON.stringify({
  joao: { reply: 'all', auto: true, horario: { ativo: true, inicio: '18:00', fim: '07:30' } },
  nucleo: { reply: 'all', auto: true, horario: { ativo: true, inicio: '08:00', fim: '18:00' } },
});

const { toBubbles, cleanHumanText, stripEmojis } = await import('../src/channels/whatsapp/format.ts');
const { intentOf } = await import('../src/memory/quick-replies.ts');
const { unsupportedFigures, pareceIngles, semSku } = await import('../src/guardrails/output.ts');
const { isClosingMessage } = await import('../src/lib/closing.ts');
const { dentroDoHorario, inicioDoTurno } = await import('../src/lib/env.ts');
const { isPersonalChat } = await import('../src/memory/context.ts');

test('"Pode sim." nunca sai sozinho numa bolha', () => {
  const b = toBubbles('Pode sim.\n\nSegue o catálogo: https://www.girakids.com/');
  assert.equal(b.length, 1);
  assert.match(b[0], /^Pode sim\. Segue o catálogo/);
});

test('pergunta curta continua na propria bolha', () => {
  assert.equal(toBubbles('Tudo bem?\n\nMe manda o CEP').length, 2);
});

test('respostas prontas: cumprimento e catalogo generico', () => {
  assert.equal(intentOf('Boa tarde tudo bem?'), 'saudacao_pergunta');
  assert.equal(intentOf('Bom dia'), 'saudacao_simples');
  assert.equal(intentOf('Tudo certo, poderia me mandar o catalogo por fsvor'), 'catalogo');
  assert.equal(intentOf('Boa tarde, me manda o catálogo'), 'catalogo');
});

test('respostas prontas: assunto de verdade vai para a IA', () => {
  for (const t of ['tem o catálogo dos itens de promoção?', 'vc tem o catálogo das bolinhas?', 'Bom dia tudo bem? quanto custa a bolinha?',
    'Sim, 03541000', 'Posso pagar aí em espécie ?', '[Imagem: print do site]']) assert.equal(intentOf(t), undefined, t);
});

test('verificador: conta com valores das ferramentas nao e apagada', () => {
  const ev = JSON.stringify({ produtos: ['Bolinha 32mm · R$ 61,00 o pacote', 'Minecraft 1" 3D · R$ 79,00 o pacote'], frete: ['SEDEX: R$ 22,05'] });
  assert.deepEqual(unsupportedFigures('2 pacotes = R$ 158,00', ev), []);
  assert.deepEqual(unsupportedFigures('3x79 + 2x61 = R$ 359,00', ev), []);
  assert.deepEqual(unsupportedFigures('Total com SEDEX: R$ 381,05', ev), []);
});

test('verificador: valor solto inventado continua barrado', () => {
  const ev = JSON.stringify({ produtos: ['R$ 61,00', 'R$ 79,00'] });
  assert.deepEqual(unsupportedFigures('fica R$ 999,99', ev), ['R$ 999,99']);
});

test('texto interno em ingles nao sai para o cliente', () => {
  assert.equal(pareceIngles("We must remove values and keep the tone. Let's produce the final message."), true);
  assert.equal(pareceIngles('Perfeito, separei o seu pedido aqui. Me passa o CEP?'), false);
});

test('SKU interno some da mensagem', () => {
  assert.doesNotMatch(semSku('Bolinha 32mm (SKU 45625) por R$ 61,00'), /SKU/);
});

test('mensagem de encerramento nao fica como "sem resposta"', () => {
  for (const t of ['valeu', 'Obrigado!', 'ok', 'blz, tmj']) assert.equal(isClosingMessage(t), true, t);
  for (const t of ['sim', 'pode', 'quanto custa?']) assert.equal(isClosingMessage(t), false, t);
});

test('horario da IA: turno que passa da meia-noite', () => {
  const at = (iso: string) => new Date(iso);
  assert.equal(dentroDoHorario('joao', at('2026-11-30T23:30:00Z')), true);  // 20:30 em SP
  assert.equal(dentroDoHorario('joao', at('2026-12-01T10:00:00Z')), true);  // 07:00
  assert.equal(dentroDoHorario('joao', at('2026-12-01T11:00:00Z')), false); // 08:00
  assert.equal(dentroDoHorario('nucleo', at('2026-12-01T15:00:00Z')), true); // 12:00
  assert.equal(dentroDoHorario('suporte', at('2026-12-01T15:00:00Z')), true); // sem horario = 24 h
  assert.equal(inicioDoTurno('joao', at('2026-12-01T10:00:00Z'))?.toISOString(), '2026-11-30T21:00:00.000Z');
});

test('contato pessoal comprando recebe resposta completa', () => {
  assert.equal(isPersonalChat('PESSOAL', {}), true);
  assert.equal(isPersonalChat('PESSOAL', { login_confirmado_girakids: 'x' }), false);
  assert.equal(isPersonalChat('PESSOAL', {}, [{ tool: 'girakids_frete' }]), false);
  assert.equal(isPersonalChat('CLIENTE', {}), false);
});

test('texto humano: sem reticencias', () => {
  assert.doesNotMatch(cleanHumanText('deixa eu ver... já te falo'), /\.\.\./);
  assert.equal(stripEmojis('Oi 😃'), 'Oi');
});

test('mensagem automatica do WhatsApp Business nao silencia a IA', async () => {
  const { isAutoReply } = await import('../src/takeover.ts');
  const id = '00000000-0000-0000-0000-000000000000';
  assert.equal(await isAutoReply(id, 'Horário de funcionamento ⏰Segunda à sexta - Das 9:00 às 18:00 horas. Por favor, envie a sua mensagem'), true);
  assert.equal(await isAutoReply(id, 'Telefone do nosso suporte :(11)91016-9732 atendimento de seg a sex das 9:00 às 18:00.'), true);
  assert.equal(await isAutoReply(id, 'Boa tarde, tudo bem?'), false);
  assert.equal(await isAutoReply(id, 'Segue link para pagamento'), false);
}, 30_000); // importa o takeover (redis, banco): lento quando todos os testes rodam juntos
