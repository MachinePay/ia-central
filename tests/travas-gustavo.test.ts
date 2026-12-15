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
