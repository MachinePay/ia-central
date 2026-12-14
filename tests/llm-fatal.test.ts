import { beforeEach, describe, expect, it, vi } from 'vitest';

// Licao de 11-14/12: gpt-5 e gpt-5-mini aposentados, IA muda o fim de semana e ninguem foi avisado.
const store = new Map<string, string>();
vi.mock('../src/lib/redis.js', () => ({
  keys: { cost: (d: string) => `cost:${d}` },
  redis: {
    set: async (k: string, v: string, ...a: unknown[]) => {
      if (a.includes('NX') && store.has(k)) return null;
      store.set(k, v); return 'OK';
    },
    del: async (k: string) => (store.delete(k) ? 1 : 0),
  },
}));
const raised: Array<{ severity: string; title: string; resourceId: string }> = [];
const cleared: string[] = [];
vi.mock('../src/sentinela/incidents.js', () => ({
  raise: async (o: { severity: string; title: string; resourceId: string }) => { raised.push(o); return 1; },
  clear: async (_rule: string, resourceId: string) => { cleared.push(resourceId); },
}));

const { fatalLlmError, withFallback } = await import('../src/lib/llm.js');
const tick = () => new Promise((r) => setTimeout(r, 0));
const aposentado = Object.assign(new Error('The model `gpt-5.4` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations'), { statusCode: 404 });

beforeEach(() => { store.clear(); raised.length = 0; cleared.length = 0; });

describe('erro de IA que nao passa sozinho', () => {
  it('reconhece modelo aposentado, falta de credito e chave recusada', () => {
    expect(fatalLlmError(aposentado)).toBe('modelo');
    expect(fatalLlmError({ message: 'Failed after 2 attempts', lastError: new Error('You have no credits remaining. Add credits') })).toBe('credito');
    expect(fatalLlmError(new Error('Incorrect API key provided'))).toBe('chave');
    expect(fatalLlmError(new Error('Request timed out'))).toBeUndefined();
    expect(fatalLlmError(new Error('Rate limit reached'))).toBeUndefined();
  });

  it('principal aposentado: usa a reserva e abre aviso (nao critico)', async () => {
    const r = await withFallback('agent', async ({ spec }) => {
      if (spec === 'openai:gpt-5.4') throw aposentado;
      return { text: 'ok' };
    });
    await tick();
    expect(r.modelSpec).toBe('openai:gpt-5.5');
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ severity: 'WARNING', resourceId: 'self:llm:openai:gpt-5.4' });
  });

  it('principal e reserva fora: alerta critico, uma vez a cada 10 min', async () => {
    const falha = () => withFallback('agent', async () => { throw aposentado; }).catch(() => undefined);
    await falha(); await tick();
    await falha(); await tick();
    expect(raised.filter((x) => x.severity === 'CRITICAL').length).toBe(2); // principal + reserva
    expect(raised.every((x) => x.severity === 'CRITICAL')).toBe(true);
  });

  it('erro passageiro nao vira alerta', async () => {
    await withFallback('small', async () => { throw new Error('Request timed out'); }).catch(() => undefined);
    await tick();
    expect(raised).toHaveLength(0);
  });

  it('modelo volta a responder: fecha o incidente', async () => {
    await withFallback('small', async () => { throw aposentado; }).catch(() => undefined);
    await tick();
    await withFallback('small', async () => ({ text: 'ok' }));
    await tick();
    expect(cleared).toContain('self:llm:openai:gpt-5.4-mini');
  });
});
