import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/delivery.js', () => ({ notifyInstanceOwner: async () => 'id' }));
vi.mock('../src/lib/db.js', () => ({ q: async () => [] }));
vi.mock('../src/lib/redis.js', () => ({ redis: {} }));
vi.mock('../src/lib/logger.js', () => ({ logger: { warn: () => undefined } }));
vi.mock('../src/lib/env.js', () => ({ env: {}, instanceLabel: (n: string) => n, instanceRoles: () => new Map(), setting: () => '' }));
const { precisaResposta } = await import('../src/workers/waiting.js');

describe('cliente esperando: o que precisa de resposta', () => {
  it('despedida nao precisa (casos reais do suporte)', () => {
    for (const t of ['Muito obrigada!!', 'Ok! Obrigado', 'ok', 'Valeu 👍', '🙏', 'Obrigado, boa noite', 'kkkk blz']) expect(precisaResposta(t)).toBe(false);
  });
  it('pedido ou espera precisa', () => {
    for (const t of ['Ok. Fico no aguardo', 'Ô Lu, esse pedido, eu sei pra ver', 'Bom dia, quanto custa a bolinha?', '[Vídeo recebido, não processado]']) expect(precisaResposta(t)).toBe(true);
  });
});
