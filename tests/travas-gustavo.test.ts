import { describe, expect, it } from 'vitest';

const { confirmsAgenda, prometeAcao } = await import('../src/guardrails/output.ts');

// simulacao do Gustavo (15/12): respostas certas eram bloqueadas ou reescritas
describe('travas: status de maquina e recusa nao sao agenda nem promessa', () => {
  it('hora da ultima venda nao e horario marcado', () => {
    expect(confirmsAgenda('A que está offline é a 40112. A última venda foi ontem às 22:14. Esse caso não consigo resolver por aqui na conversa.')).toBe(false);
  });
  it('agenda de verdade continua barrada', () => {
    expect(confirmsAgenda('posso sim, amanhã às 10h fica marcado')).toBe(true);
    expect(confirmsAgenda('não consigo hoje, mas pode passar amanhã às 9h')).toBe(true);
  });
  it('recusa e o que o cliente fez nao sao promessa', () => {
    expect(prometeAcao('por aqui eu não consigo te ligar.')).toBe(false);
    expect(prometeAcao('como você já desligou e ligou e continua igual, passe no suporte')).toBe(false);
    expect(prometeAcao('como já reiniciou e continua igual, esse caso não dá para resolver por aqui')).toBe(false);
  });
  it('promessa da IA continua barrada', () => {
    expect(prometeAcao('vou liberar sua jogada agora')).toBe(true);
    expect(prometeAcao('já te mando o boleto')).toBe(true);
    expect(prometeAcao('reiniciei a máquina aqui')).toBe(true);
  });
});

// teste real de 15/12: o Gustavo passou o celular do Leo que estava anotado no Maestro
describe('assessor: telefone so da fonte', async () => {
  const { telefonesSemFonte } = await import('../src/guardrails/output.ts');
  const roteiro = 'suporte técnico (11) 99531-9977 ou (11) 97117-4080; comercial (11) 94205-8445';
  it('telefone que nao esta no roteiro e barrado', () => {
    expect(telefonesSemFonte('o número do Leonardo é 11 97117-3117.', roteiro)).toEqual(['11 97117-3117']);
  });
  it('telefones do roteiro passam, em qualquer formato', () => {
    expect(telefonesSemFonte('liga no (11) 99531-9977 ou 11971174080. comercial: 11 94205 8445', roteiro)).toEqual([]);
  });
  it('preco e numero de maquina nao sao telefone', () => {
    expect(telefonesSemFonte('o pacote com 500 sai por R$ 205,00, máquina 40112', roteiro)).toEqual([]);
  });
});

describe('cumprimento x pedido (teste real de 15/12)', async () => {
  const { isSmallTalk } = await import('../src/guardrails/output.ts');
  it('cumprimento puro', () => {
    for (const t of ['oi', 'Ola', 'Bom dia', 'bom dia, tudo bem?', 'e ai', 'valeu', 'obrigado!', 'oi tudo bem', 'boa noite pessoal', 'ok obrigado']) expect(isSmallTalk(t), t).toBe(true);
  });
  it('comeca com cumprimento mas pede algo', () => {
    for (const t of ['e ai vou receber meu dinheiro de volta?', 'oi paguei e nao liberou', 'bom dia, quanto ta a capsula?', 'ok mas e o frete?']) expect(isSmallTalk(t), t).toBe(false);
  });
});

describe('saudacao pela hora de Brasilia', async () => {
  const { saudacaoAgora, corrigeSaudacao } = await import('../src/lib/util.ts');
  it('hora certa', () => {
    expect(saudacaoAgora('America/Sao_Paulo', new Date('2026-12-15T14:55:00Z'))).toBe('bom dia'); // 11h55 em Brasilia
    expect(saudacaoAgora('America/Sao_Paulo', new Date('2026-12-15T18:10:00Z'))).toBe('boa tarde');
    expect(saudacaoAgora('America/Sao_Paulo', new Date('2026-12-15T23:30:00Z'))).toBe('boa noite');
    expect(saudacaoAgora('America/Sao_Paulo', new Date('2026-12-16T05:00:00Z'))).toBe('boa noite'); // 2h
  });
  it('troca a errada', () => {
    expect(corrigeSaudacao('boa tarde, aqui é o Gustavo', 'bom dia')).toBe('bom dia, aqui é o Gustavo');
    expect(corrigeSaudacao('Boa noite! tudo bem?', 'bom dia')).toBe('Bom dia! tudo bem?');
  });
});
