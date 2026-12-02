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
const sent: Array<{ from: string; to: string; text?: string; reactionId?: string }> = [];
vi.mock('../src/channels/whatsapp/evolution.js', () => ({
  sendText: async (from: string, to: string, text: string) => { sent.push({ from, to, text }); return 'id'; },
  sendInvisibleReaction: async (from: string, to: string, reactionId: string) => { sent.push({ from, to, reactionId }); },
}));
vi.mock('../src/lib/owners.js', () => ({ ownPhone: async (n: string) => `55119${n}` }));
vi.mock('../src/lib/logger.js', () => ({ logger: { warn: () => undefined, info: () => undefined } }));
const { markProbe, vidaStep } = await import('../src/sentinela/vida.js');

const atrasa = (min: number) => { for (const [k, v] of store) if (k.includes(':pending:')) { const p = JSON.parse(v); p.at -= min * 60_000; store.set(k, JSON.stringify(p)); } };
/** o que chega no webhook do numero testado */
const chegou = (s: (typeof sent)[number]) => (s.reactionId ? { reactionMessage: { key: { id: s.reactionId }, text: '' } } : { conversation: s.text });

describe('teste de vida', () => {
  beforeEach(() => { store.clear(); sent.length = 0; });

  it('com movimento recente nao manda teste', async () => {
    expect((await vidaStep('joao', 5, ['suporte'])).fails).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('quieto: manda reacao invisivel; se chega, passa sem texto nenhum', async () => {
    await vidaStep('joao', 60, ['suporte', 'gabriel']);
    expect(sent[0]).toMatchObject({ from: 'suporte', to: '55119joao' });
    expect(sent[0].reactionId).toMatch(/^VIDA[A-F0-9]{10}$/);
    expect(await markProbe('joao', chegou(sent[0]))).toBe(true);
    const v = await vidaStep('joao', 65, ['suporte', 'gabriel']);
    expect(v.fails).toBe(0);
    expect(v.okAt).not.toBeNull();
    expect(sent.filter((s) => s.text)).toHaveLength(0);
  });

  it('reacao nao chegou mas o texto chegou: vivo (nao alarma)', async () => {
    await vidaStep('joao', 60, ['suporte', 'gabriel']);
    atrasa(5);
    expect((await vidaStep('joao', 65, ['suporte', 'gabriel'])).fails).toBe(0);
    expect(sent[1].text).toMatch(/vida#/);
    await markProbe('joao', chegou(sent[1]));
    expect((await vidaStep('joao', 66, ['suporte', 'gabriel'])).fails).toBe(0);
  });

  it('surdo: reacao e dois textos sem chegar, o segundo de outro numero', async () => {
    await vidaStep('joao', 60, ['suporte', 'gabriel']);
    atrasa(5);
    await vidaStep('joao', 65, ['suporte', 'gabriel']); // reacao falhou -> texto
    atrasa(5);
    expect((await vidaStep('joao', 70, ['suporte', 'gabriel'])).fails).toBe(1);
    expect(sent[2]).toMatchObject({ from: 'gabriel' });
    atrasa(5);
    expect((await vidaStep('joao', 75, ['suporte', 'gabriel'])).fails).toBe(2);
  });

  it('mensagem normal nao conta como teste', async () => {
    expect(await markProbe('joao', { conversation: 'oi, tudo bem?' })).toBe(false);
    expect(await markProbe('joao', { reactionMessage: { key: { id: '3EB0ABC' }, text: '👍' } })).toBe(false);
  });
});
