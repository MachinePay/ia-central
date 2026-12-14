import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { env } from './env.js';
import { keys, redis } from './redis.js';
import { todayIn } from './util.js';

const openai = createOpenAI({ apiKey: env.OPENAI_API_KEY });
const anthropic = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY });

export type ModelRole = 'router' | 'agent' | 'small' | 'summary' | 'vision';

const ROLE_ENV: Record<ModelRole, string> = {
  router: env.LLM_ROUTER_MODEL,
  agent: env.LLM_AGENT_MODEL,
  small: env.LLM_SMALL_MODEL,
  summary: env.LLM_SUMMARY_MODEL,
  vision: env.LLM_VISION_MODEL,
};

/** "openai:gpt-5" | "anthropic:claude-sonnet-5-5" */
export function modelFromSpec(spec: string) {
  const [provider, ...rest] = spec.split(':');
  const id = rest.join(':');
  if (provider === 'anthropic') return anthropic(id);
  return openai(id);
}

export function model(role: ModelRole) {
  return { spec: ROLE_ENV[role], model: modelFromSpec(ROLE_ENV[role]) };
}

export function fallbackModel() {
  if (!env.LLM_FALLBACK_MODEL) return undefined;
  if (env.LLM_FALLBACK_MODEL.startsWith('anthropic') && !env.ANTHROPIC_API_KEY) return undefined;
  return { spec: env.LLM_FALLBACK_MODEL, model: modelFromSpec(env.LLM_FALLBACK_MODEL) };
}

/**
 * Erro que nao passa sozinho: modelo aposentado/inexistente, conta sem credito, chave invalida.
 * Licao de 11-14/12: a OpenAI aposentou gpt-5 e gpt-5-mini numa sexta 18h e a IA ficou muda o fim de semana inteiro
 * sem ninguem saber (os erros so iam para o log).
 */
export function fatalLlmError(e: unknown): 'modelo' | 'credito' | 'chave' | undefined {
  const err = e as { message?: string; lastError?: unknown; statusCode?: number; data?: unknown };
  const s = `${String(err?.message ?? e)} ${err?.lastError ? String((err.lastError as Error)?.message ?? err.lastError) : ''} ${JSON.stringify(err?.data ?? '')}`;
  if (/deprecated|model_not_found|does not exist|not_found_error|unknown model|invalid model/i.test(s)) return 'modelo';
  if (/no credits|insufficient_quota|exceeded your current quota|credit balance|billing/i.test(s)) return 'credito';
  if (/incorrect api key|invalid_api_key|invalid x-api-key|authentication_error/i.test(s)) return 'chave';
  return undefined;
}

const FATAL_TEXT = {
  modelo: 'O provedor de IA não aceita mais este modelo (aposentado ou inexistente). Troque as variáveis LLM_* no Render (grupo selfmachine-agents) por um modelo ativo.',
  credito: 'A conta do provedor de IA está sem crédito. Coloque crédito no painel de cobrança.',
  chave: 'A chave do provedor de IA foi recusada. Confira OPENAI_API_KEY / ANTHROPIC_API_KEY no Render.',
} as const;

/** Abre (ou atualiza) um incidente do Sentinela; no maximo uma consulta ao banco a cada 10 min por modelo. */
async function reportFatal(spec: string, e: unknown, rescued: boolean) {
  const kind = fatalLlmError(e);
  if (!kind) return;
  try {
    await redis.set(`llm:quebrado:${spec}`, kind, 'EX', 7 * 86400);
    if (!(await redis.set(`llm:alertado:${spec}:${rescued ? 'w' : 'c'}`, '1', 'EX', 600, 'NX'))) return;
    const { raise } = await import('../sentinela/incidents.js');
    await raise({
      ruleId: 'llm-fatal', source: 'SELF', resourceId: `self:llm:${spec}`,
      severity: rescued ? 'WARNING' : 'CRITICAL',
      title: rescued ? `IA: modelo ${spec} falhou, usando o de reserva` : `IA parada: ${spec} não responde`,
      detail: `${FATAL_TEXT[kind]}\nErro: ${String((e as Error)?.message ?? e).slice(0, 160)}`,
    });
  } catch { /* alerta nunca derruba a chamada */ }
}

/** Modelo voltou a responder: fecha o incidente (so consulta o banco se havia um aberto). */
async function reportOk(spec: string) {
  try {
    if (!(await redis.del(`llm:quebrado:${spec}`))) return;
    const { clear } = await import('../sentinela/incidents.js');
    await clear('llm-fatal', `self:llm:${spec}`);
  } catch { /* idem */ }
}

/** Roda com o modelo principal; se falhar (fora do ar, chave, modelo aposentado), tenta o de reserva e avisa. */
export async function withFallback<T extends object>(
  role: ModelRole,
  fn: (m: { spec: string; model: ReturnType<typeof modelFromSpec> }) => Promise<T>,
  canRetry: () => boolean = () => true, // ex.: nao repetir se uma tool com efeito ja rodou
): Promise<T & { modelSpec: string }> {
  const main = model(role);
  try {
    const r = Object.assign(await fn(main), { modelSpec: main.spec });
    void reportOk(main.spec);
    return r;
  } catch (e) {
    const fb = fallbackModel();
    const usable = !!fb && fb.spec !== main.spec && canRetry();
    if (!usable) {
      void reportFatal(main.spec, e, false);
      throw e;
    }
    try {
      const r = Object.assign(await fn(fb!), { modelSpec: fb!.spec });
      void reportFatal(main.spec, e, true);
      void reportOk(fb!.spec);
      return r;
    } catch (e2) {
      void reportFatal(main.spec, e, false);
      void reportFatal(fb!.spec, e2, false);
      throw e2;
    }
  }
}

export const embeddingModel = () => openai.embedding(env.EMBEDDING_MODEL);
export const transcriptionModel = () => openai.transcription(env.TRANSCRIBE_MODEL);

// USD por 1M tokens (entrada, saida). Ajuste se mudar de modelo; desconhecido = estimativa conservadora
// (e conta no limite diario: modelo fora da tabela faz a IA "gastar" mais e parar antes).
const PRICES: Record<string, [number, number]> = {
  'gpt-5.5': [5, 30],
  'gpt-5.4': [2.5, 15],
  'gpt-5.4-mini': [0.75, 4.5],
  'gpt-5': [1.25, 10],
  'gpt-5-mini': [0.25, 2],
  'gpt-5-nano': [0.05, 0.4],
  'claude-sonnet-5-5': [3, 15],
  'claude-haiku-5-5': [1, 5],
  'claude-opus-5-5': [5, 25],
};

/** cachedTokens: parte da entrada que veio do cache da OpenAI (cobrada a 10% do preco). */
export function costUsd(spec: string, inputTokens = 0, outputTokens = 0, cachedTokens = 0): number {
  const id = spec.split(':').slice(1).join(':');
  const [i, o] = PRICES[id] ?? [3, 15];
  const cached = Math.min(cachedTokens || 0, inputTokens);
  return ((inputTokens - cached) * i + cached * i * 0.1 + outputTokens * o) / 1_000_000;
}

/** Soma o custo do dia; retorna o total. */
export async function addCost(usd: number): Promise<number> {
  const k = keys.cost(todayIn(env.TIMEZONE));
  const total = await redis.incrbyfloat(k, usd);
  await redis.expire(k, 3 * 86400);
  return Number(total);
}

export async function costToday(): Promise<number> {
  return Number((await redis.get(keys.cost(todayIn(env.TIMEZONE)))) ?? 0);
}
