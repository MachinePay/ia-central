import { beforeEach, describe, expect, it, vi } from 'vitest';

// redis em memoria (so o que o teste de vida usa)
const store = new Map<string, string>();
vi.mock('../src/lib/redis.js', () => ({
  redis: {
    get: async (k: string) => store.get(k) ?? null,
    mget: async (...ks: string[]) => ks.map((k) => store.get(k) ?? null),
    set: async (k: string, v: string) => { store.set(k, v); return 'OK'; },
    del: async (...ks: string[]) => { ks.forEach((k) => store.delete(k)); return 1; },
    exists: async (k: string) => (store.has(k) ? 1 : 0),
    incr: async (k: string) => { const n = Number(store.get(k) ?? 0) + 1; store.set(k, String(n)); return n; },
    expire: async () => 1,
  },
}));
const sent: Array<{ from: string; to: string; text: string }> = [];
vi.mock('../src/channels/whatsapp/evolution.js', () => ({ sendText: async (from: string, to: string, text: string) => { sent.push({ from, to, text }); return 'id'; } }));
vi.mock('../src/lib/owners.js', () => ({ ownPhone: async (n: string) => `55119${n}` }));
vi.mock('../src/lib/logger.js', () => ({ logger: { warn: () => undefined } }));
const { markProbe, vidaStep } = await import('../src/sentinela/vida.js');

const atrasa = (min: number) => { for (const [k, v] of store) if (k.includes(':pending:')) { const p = JSON.parse(v); p.at -= min * 60_000; store.set(k, JSON.stringify(p)); } };

describe('teste de vida', () => {
  beforeEach(() => { store.clear(); sent.length = 0; });

  it('com movimento recente nao manda teste', async () => {
    expect((await vidaStep('joao', 5, ['suporte'])).fails).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('quieto: manda teste; se chega, passa', async () => {
    await vidaStep('joao', 60, ['suporte', 'gabriel']);
    expect(sent[0]).toMatchObject({ from: 'suporte', to: '55119joao' });
    expect(await markProbe('joao', sent[0].text)).toBe(true);
    const v = await vidaStep('joao', 65, ['suporte', 'gabriel']);
    expect(v.fails).toBe(0);
    expect(v.okAt).not.toBeNull();
  });

  it('surdo: duas falhas seguidas, a segunda de outro numero', async () => {
    await vidaStep('joao', 60, ['suporte', 'gabriel']);
    atrasa(5);
    expect((await vidaStep('joao', 65, ['suporte', 'gabriel'])).fails).toBe(1);
    expect(sent[1].from).toBe('gabriel');
    atrasa(5);
    expect((await vidaStep('joao', 70, ['suporte', 'gabriel'])).fails).toBe(2);
  });

  it('mensagem normal nao conta como teste', async () => {
    expect(await markProbe('joao', 'oi, tudo bem?')).toBe(false);
  });
});
