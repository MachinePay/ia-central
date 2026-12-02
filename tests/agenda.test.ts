import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/llm.js', () => ({ withFallback: vi.fn(), addCost: vi.fn(), costUsd: vi.fn() }));
vi.mock('../src/memory/persona.js', () => ({ INTIMATE_RE: /(amor|bb)/i }));
vi.mock('../src/memory/style.js', () => ({ wordsOf: () => [] }));
const { confirmsAgenda } = await import('../src/guardrails/output.js');

describe('trava de agenda', () => {
  it('pega confirmacao de horario/presenca (casos reais do Leo em 01/12)', () => {
    for (const t of [
      'Estou sim\n\nQuer marcar um horário?\nPosso 9:00 ou 14:00 aqui na empresa',
      'Estarei sim\n\nPode ser 9:00 ou 14:00 aqui na empresa\nQual vc prefere?',
      'pode vir amanhã que te espero',
      'fica marcado sexta às 10h então',
      'tô aqui na empresa hoje à tarde, pode passar',
    ]) expect(confirmsAgenda(t), t).toBe(true);
  });
  it('nao pega conversa normal', () => {
    for (const t of [
      'vou ver aqui e ja te falo',
      'Qual o horário aproximado do pagamento?',
      'Posso te ajudar com o catálogo? Segue: https://girakids.com',
      'Me envia o print do comprovante, por gentileza',
      'consegui achar o pagamento de R$ 10,00',
    ]) expect(confirmsAgenda(t), t).toBe(false);
  });
});
