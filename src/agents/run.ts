import { generateText, stepCountIs } from 'ai';
import { q } from '../lib/db.js';
import type { Specialist } from '../domain/types.js';
import { env, numberOf, personaFor, setting } from '../lib/env.js';
import { withFallback } from '../lib/llm.js';
import { nowLabel } from '../lib/util.js';
import { companiesText, contactProfile, isPersonalChat, toModelMessages, type ContextPack } from '../memory/context.js';
import { knowledgeFor, ownMessagesTo, styleFor } from '../memory/style.js';
import { assessorTools, toolsFor, type ToolCtx } from '../tools/index.js';
import { ownerRulesFor } from '../owner/memory.js';
import { fill, loadPrompt } from './prompts.js';
import { personaAtendimento, roteiroDo } from './roteiro.js';

const PROMPT_FILE: Record<Specialist, string> = { JOAO: 'joao', CLARA: 'clara', GABRIEL: 'gabriel' };
const AGENT_TIMEOUT_MS = 60_000;
const MAX_STEPS = 8;

export type AgentResult = {
  text: string;
  modelSpec: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  ctx: ToolCtx;
};

/** "hoje", "ontem", "ha 3 dias" */
function ago(d: Date | string | null | undefined): string {
  if (!d) return 'em data desconhecida';
  const days = Math.floor((Date.now() - new Date(d).getTime()) / 86_400_000);
  return days <= 0 ? 'hoje' : days === 1 ? 'ontem' : `há ${days} dias`;
}

const WHATSAPP_RULES = `- Escreva como no WhatsApp: de 1 a 4 mensagens curtas, separadas por uma linha em branco. Cada mensagem é uma bolha que o cliente vê chegar separada (1 a 2 frases cada).
- Uma resposta simples cabe numa bolha só. Não force várias.
- Pode usar letra minúscula no começo e as abreviações que você costuma usar (veja os exemplos acima).
- Sem markdown: nada de **, #, listas ou links formatados.`;

const EMAIL_RULES = `- E-mail curto e direto, parágrafos de 1 a 3 frases, cumprimento simples no começo e seu nome no final (só o nome).
- Sem textão, sem "venho por meio desta", sem listas longas.`;

/** Tira as linhas "Nome = telefone" (agenda do Maestro) das regras que vao para o assessor. */
export function semContatos(regras: string): string {
  const linhas = regras.split('\n').filter((l) => !/^-\s*[^=]{2,60}=\s*[\d\s()+.-]{8,20}\s*$/.test(l));
  return linhas.length ? linhas.join('\n') : '(nenhuma)';
}

const HORARIO_24H = 'Você responde a qualquer hora, 24 horas por dia, todos os dias. Nunca diga que está fora do horário, que acabou o expediente, que "amanhã eu vejo" ou que só responde em horário comercial. Se aparecer um horário de atendimento no que você sabe, ele vale para a loja ou para a equipe física, não para você responder.';
const ROTEIRO_HORARIO = 'O atendimento humano é de segunda a sexta, das 6h às 19h (horário de Brasília); você atende fora dele. Se perguntarem, diga esse horário. Não prometa que alguém responde antes disso.';
const ROTEIRO_STYLE = `Educado, simpático e direto, como um assessor respondendo no celular: frases curtas, português correto, sem gíria nem abreviação, sem apelidos.`;

/** Regras tiradas da revisao diaria (erros medios e graves dos ultimos 14 dias neste numero), com cache de 10 min. */
const regrasCache = new Map<string, { at: number; text: string }>();
async function auditRules(instance: string): Promise<string> {
  const hit = regrasCache.get(instance);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.text;
  const rows = await q<{ regra: string }>(
    `SELECT regra FROM app.ai_audits WHERE instance = $1 AND gravidade IN ('alta', 'media') AND coalesce(regra, '') <> '' AND tipo <> 'valor_ou_prazo_errado' AND dia > current_date - 14
      GROUP BY regra ORDER BY max(created_at) DESC LIMIT 8`, [instance],
  ).catch(() => [] as Array<{ regra: string }>);
  const text = rows.length ? rows.map((r) => `- ${r.regra}`).join(String.fromCharCode(10)) : '(nenhum)';
  regrasCache.set(instance, { at: Date.now(), text });
  return text;
}

export async function systemPrompt(agent: Specialist, pack: ContextPack, internalNote: string): Promise<{ text: string; evidence: string[] }> {
  const company = pack.companies.find((c) => c.slug === pack.thread.company_slug);
  // numero com roteiro (Gustavo, no numero do Leo): sem base de conhecimento nem jeito aprendido; so roteiro + o que os donos ensinaram
  const roteiro = roteiroDo(pack.thread.instance);
  const persona = roteiro ? personaAtendimento(pack.thread.instance) : personaFor(pack.thread.instance);
  const [style, knowledge] = roteiro ? [ROTEIRO_STYLE, { text: '', evidence: [] as string[] }] : await Promise.all([
    styleFor(numberOf(pack.thread.instance), pack.thread.company_slug).catch(() => ''),
    knowledgeFor(pack.blockText, pack.thread.company_slug, numberOf(pack.thread.instance)).catch(() => ({ text: '', evidence: [] as string[] })),
  ]);
  const todasRegras = await ownerRulesFor(numberOf(pack.thread.instance));
  // assessor: anotacao de contato do Maestro ("Leonardo Costa = 11 9...") e agenda interna, nao regra para cliente
  // (teste real de 15/12: o Gustavo passou o celular do Leo que estava anotado no Maestro)
  const ownerRules = roteiro ? semContatos(todasRegras) : todasRegras;
  const vars = {
    PERSONA_NAME: persona.name,
    PERSONA_ABOUT: persona.about || 'atendimento',
    CHANNEL_NAME: pack.thread.channel === 'GMAIL' ? 'e-mail' : 'WhatsApp',
    TODAY: nowLabel(env.TIMEZONE),
    STYLE: style || '(ainda sem exemplos deste número: escreva de forma simpática, curta e natural, como alguém no celular)',
    CHANNEL_RULES: pack.thread.channel === 'GMAIL' ? EMAIL_RULES : WHATSAPP_RULES,
    KNOWLEDGE: roteiro ? '(neste número não há base: use só o roteiro e o que te ensinaram)' : knowledge.text || '(nada específico sobre este assunto ainda)',
    COMPANIES: companiesText(pack.companies),
    COMPANY: company ? company.name : 'ainda não identificada (descubra com naturalidade se precisar)',
    CONTACT_PROFILE: contactProfile(pack.contact),
    // o jeito aprendido e o do Leo com a pessoa (apelidos, intimidade): o assessor nao herda
    CONTACT_TREATMENT: roteiro ? '(trate com educação e simpatia, sem apelidos nem intimidade)' : pack.contact.treatment || '(ainda não aprendido: é a primeira vez ou vocês conversaram pouco)',
    FACTS_JSON: JSON.stringify(pack.thread.facts ?? {}),
    SUMMARY: pack.thread.summary ? `(resumo feito ${ago(pack.thread.summary_at)}; o que está aqui é passado, não é novidade de hoje)
${pack.thread.summary}` : '(conversa nova)',
    OTHER_CHANNEL: pack.otherChannel ?? '(nenhum)',
    INTERNAL_NOTE: internalNote || '(nenhuma)',
    AUDIT_RULES: await auditRules(numberOf(pack.thread.instance)),
    OWNER_RULES: ownerRules,
    RULES_TITLE: roteiro ? 'O QUE O LÉO E O GABRIEL TE ENSINARAM' : `O QUE ${persona.name} TE ENSINOU`,
    HORARIO: roteiro ? ROTEIRO_HORARIO : HORARIO_24H,
  };
  // ordem pensada para o cache da OpenAI: o que e fixo (regras, jeito, instrucao do agente) vem primeiro e sai
  // muito mais barato nas proximas mensagens; o que muda a cada mensagem (hora, conhecimento, contato) vai no fim
  const common = fill(loadPrompt('comum'), vars);
  const contexto = fill(loadPrompt('contexto'), vars);
  // contato pessoal (amigo, familia, namorada): conversa, nao atendimento; ancora nas mensagens reais para essa pessoa
  if (roteiro) {
    // o roteiro e o que foi ensinado tambem sao fonte para o verificador de saida (telefones, horarios, site)
    return { text: `${common}\n${loadPrompt(roteiro.prompt)}\n\n${contexto}`, evidence: [loadPrompt(roteiro.prompt), ownerRules] };
  }
  if (isPersonalChat(pack.contact.role, pack.thread.facts, undefined, agent)) {
    const own = await ownMessagesTo(pack.thread.id).catch(() => [] as string[]);
    const personal = fill(loadPrompt('pessoal'), {
      OWN_MESSAGES: own.length ? own.map((l) => `- ${l.slice(0, 200)}`).join('\n') : '(ainda nenhuma: escreva curto e simples)',
    });
    return { text: `${common}\n${personal}\n\n${contexto}`, evidence: knowledge.evidence };
  }
  return { text: `${common}\n${loadPrompt(PROMPT_FILE[agent])}\n\n${contexto}`, evidence: knowledge.evidence };
}

export async function runAgent(agent: Specialist, pack: ContextPack, o: { internalNote: string; previous: string; introduce: boolean }): Promise<AgentResult> {
  const ctx: ToolCtx = {
    thread: pack.thread, contact: pack.contact, agent, companies: pack.companies,
    log: [], evidence: [], kbConsulted: false,
  };
  const system = await systemPrompt(agent, pack, o.internalNote);
  // o que veio da base tambem conta como fonte para o verificador de saida
  ctx.evidence.push(...system.evidence);
  if (system.evidence.length) ctx.kbConsulted = true;
  const messages = toModelMessages(pack.recent, pack.thread.channel);
  const r = await withFallback('agent', ({ model }) =>
    generateText({
      model,
      system: system.text,
      messages,
      tools: roteiroDo(pack.thread.instance) ? assessorTools(ctx) : toolsFor(agent, ctx),
      stopWhen: [stepCountIs(MAX_STEPS), () => !!ctx.handoff],
      // ultima etapa: sem ferramentas, ela TEM que escrever para o cliente (senao a resposta sai vazia e o cliente fica esperando)
      prepareStep: ({ stepNumber }) => (stepNumber >= MAX_STEPS - 1 && !ctx.handoff ? { toolChoice: 'none' as const } : undefined),
      abortSignal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
      maxRetries: 1,
      // atendimento precisa de resposta rapida: raciocinio curto nos modelos que suportam
      providerOptions: { openai: { reasoningEffort: env.LLM_REASONING_EFFORT, promptCacheKey: `agente:${numberOf(pack.thread.instance)}:${agent}` } },
    }),
    () => ctx.log.length === 0,
  );
  return {
    text: r.text.trim(),
    modelSpec: r.modelSpec,
    inputTokens: r.totalUsage?.inputTokens ?? r.usage.inputTokens ?? 0,
    outputTokens: r.totalUsage?.outputTokens ?? r.usage.outputTokens ?? 0,
    cachedTokens: r.totalUsage?.inputTokenDetails?.cacheReadTokens ?? r.usage.inputTokenDetails?.cacheReadTokens ?? 0,
    ctx,
  };
}
