import type { Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { NEUTRAL_REPLY } from '../approvals/approvals.js';
import { runAgent, type AgentResult } from '../agents/run.js';
import { deliver, notifyGabriel, notifyOwnersOf } from '../delivery.js';
import { personaAtendimento, roteiroDo } from '../agents/roteiro.js';
import { getThread, lastInboundId, setThread } from '../domain/repo.js';
import type { Agent, Specialist, Thread } from '../domain/types.js';
import { one, q } from '../lib/db.js';
import { emojisAllowed, env, inicioDoTurno, numberOf, numberRule, personaFor, setting } from '../lib/env.js';
import { corrigeSaudacao, saudacaoAgora } from '../lib/util.js';
import { cleanHumanText, stripEmojis } from '../channels/whatsapp/format.js';
import { sendPresence } from '../channels/whatsapp/evolution.js';
import { addCost, costToday, costUsd } from '../lib/llm.js';
import { logger } from '../lib/logger.js';
import { enqueueRespond, summarizeQueue } from '../lib/queues.js';
import { acquireLock, keys, redis, releaseLock } from '../lib/redis.js';
import { ACAO_COM_TERCEIRO, ASKS_BOT, checkOutput, confirmsAgenda, isSmallTalk, itensPedidos, precosSemFonte } from '../guardrails/output.js';
import { INTIMATE_RE } from '../memory/persona.js';
import { buildContext, isPersonalChat } from '../memory/context.js';
import { ownerVocabulary, wordsOf } from '../memory/style.js';
import { summarizeThread } from '../memory/summarize.js';
import { respostaPronta } from '../memory/quick-replies.js';
import { BOAS_VINDAS_SUPORTE, boasVindasJaSaiu, ESPERA_AUTOMATICA_MS, NOTA_DEPOIS_DA_PADRAO, NUMEROS_COM_BOAS_VINDAS, precisaBoasVindas, semBoasVindasRepetida } from '../support/boas-vindas.js';
import { route, switchLimitReached, type RouteDecision } from '../routing/route.js';
import { AVISO_DO_DIA, avisoJaSaiu, avisoValendo, NOTA_DEPOIS_DO_AVISO } from '../support/aviso-do-dia.js';
import { avisoExpedicaoJaSaiu, ehSemResposta, expedicaoAberta, notaExpedicaoFechada, NUMEROS_COM_EXPEDICAO, SEM_RESPOSTA } from '../support/expedicao.js';

const LOCK_MS = 90_000;
const SUMMARY_EVERY = 10;
const MAX_EMPTY_RETRIES = 2;
const emptyKey = (threadId: string, lastSeen: unknown) => `empty-retry:${threadId}:${String(lastSeen ?? '')}`;

type RunLog = {
  agent: Agent; model: string; route: unknown; toolCalls: unknown[]; inTok: number; outTok: number; cachedTok?: number;
  latency: number; outcome: string; reply?: string; error?: string;
};

/** Saidas de ferramenta que valem como preco: nada que venha da base de conhecimento (pode estar velho). */
function fontesDePreco(log: Array<{ tool: string; output: unknown }>): string[] {
  return log
    .filter((l) => l.tool !== 'search_knowledge_base' && !(l.tool === 'get_product_catalog' && (l.output as any)?.fonte === 'tabela cadastrada'))
    .map((l) => JSON.stringify(l.output ?? ''));
}
/** O que as ferramentas trouxeram nesta conversa nas ultimas 2 h (o cliente pode voltar ao preco que ja recebeu). */
async function precosRecentes(threadId: string): Promise<string[]> {
  const r = await q<{ tool_calls: Array<{ tool: string; output: unknown }> | null }>(
    `SELECT tool_calls FROM agent_runs WHERE thread_id = $1 AND created_at > now() - interval '2 hours'`, [threadId],
  ).catch(() => []);
  return r.flatMap((x) => fontesDePreco(Array.isArray(x.tool_calls) ? x.tool_calls : []));
}

/** Onde um preco pode ter vindo: ferramentas desta resposta e das ultimas 2 h, e o que o cliente escreveu. */
async function fontesDePrecoDaConversa(threadId: string, log: Array<{ tool: string; output: unknown }>, pack: { recent: Array<{ direction: string; content: string }>; blockText: string }): Promise<string[]> {
  return [...fontesDePreco(log), ...(await precosRecentes(threadId)), ...pack.recent.filter((m) => m.direction === 'INBOUND').map((m) => m.content), pack.blockText].filter(Boolean);
}

async function saveRun(threadId: string, r: RunLog) {
  const cost = costUsd(r.model, r.inTok, r.outTok, r.cachedTok ?? 0);
  if (r.inTok || r.outTok) await addCost(cost);
  await q(
    `INSERT INTO agent_runs (thread_id, agent, model, route, tool_calls, input_tokens, output_tokens, cost_usd, latency_ms, outcome, reply, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [threadId, r.agent, r.model, JSON.stringify(r.route ?? null), JSON.stringify(r.toolCalls), r.inTok, r.outTok, cost, r.latency, r.outcome, r.reply ?? null, r.error ?? null],
  );
}

export async function respondWorker(job: Job) {
  const { threadId, channel } = job.data as { threadId: string; channel: Thread['channel'] };
  const token = randomUUID();
  if (!(await acquireLock(keys.lock(threadId), token, LOCK_MS))) {
    await enqueueRespond(threadId, channel); // outra execucao em curso: tenta depois
    return;
  }
  await redis.del(keys.pendingSince(threadId));
  const started = Date.now();
  try {
    await respond(threadId, started);
  } catch (e) {
    logger.error({ err: e, threadId }, 'falha na execucao do agente');
    await saveRun(threadId, { agent: 'LEO', model: '-', route: null, toolCalls: [], inTok: 0, outTok: 0, latency: Date.now() - started, outcome: 'ERROR', error: String(e).slice(0, 1000) });
    // ultima tentativa falhou: o cliente ficaria sem resposta, entao o dono fica sabendo
    if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
      const t = await getThread(threadId).catch(() => undefined);
      if (t) await notifyGabriel(`⚠️ A IA deu erro ${job.opts.attempts ?? 1} vezes tentando responder uma conversa em ${t.instance}. Dá uma olhada no painel: o cliente pode estar sem resposta.`, t.instance).catch(() => undefined);
    }
    throw e;
  } finally {
    await releaseLock(keys.lock(threadId), token);
  }
}

async function respond(threadId: string, started: number) {
  let thread = await getThread(threadId);
  if (!thread) return;
  const lastSeen = await lastInboundId(threadId);
  const pack = await buildContext(thread);
  const decision = await route(pack);

  if (decision.action === 'SILENT') {
    if (thread.instance === 'joao') logger.info({ threadId, reason: decision.reason }, 'joao em silencio');
    if (decision.escalate) await notifyGabriel(`⚠️ Parece um robô conversando com a IA (mais de 200 mensagens em 1 hora) com ${pack.contact.name ?? pack.contact.phone ?? pack.contact.email}. A IA parou de responder nessa conversa por 1 hora; se for gente, responda você ou libere pelo painel.`, thread.instance).catch(() => undefined);
    if (decision.reason !== 'nada novo para responder') {
      await saveRun(threadId, { agent: thread.active_agent, model: '-', route: decision, toolCalls: [], inTok: 0, outTok: 0, latency: 0, outcome: 'SILENT' });
    }
    return;
  }

  // suporte: mensagem padrao da equipe (lista de dados) no comeco do atendimento, uma vez so. O celular do suporte
  // (WhatsApp Business) ja manda ela sozinho para quem e novo; a IA so manda quando ela nao saiu.
  let padraoJaSaiu = false;
  if (decision.action === 'AGENT' && decision.agent === 'CLARA' && thread.channel === 'WHATSAPP' && NUMEROS_COM_BOAS_VINDAS.has(thread.instance)) {
    if (await precisaBoasVindas(threadId)) {
      // da tempo do celular mandar a dele (2 a 10 s depois do "oi") antes de decidir
      const primeira = pack.block[0]?.created_at ? new Date(pack.block[0].created_at).getTime() : Date.now();
      const falta = ESPERA_AUTOMATICA_MS - (Date.now() - primeira);
      if (falta > 0) await new Promise((r) => setTimeout(r, falta));
      if (await precisaBoasVindas(threadId)) {
        await deliver({ thread, agent: 'CLARA', text: BOAS_VINDAS_SUPORTE, lastInboundId: lastSeen, tag: 'boas-vindas' });
        await setThread(threadId, { active_agent: 'CLARA', last_bot_at: new Date() });
        // so cumprimentou ("oi", "boa tarde"): a mensagem padrao ja e a resposta
        if (pack.block.every((m) => !(m.media?.length) && isSmallTalk(m.content))) {
          await saveRun(threadId, { agent: 'CLARA', model: 'padrao', route: { ...decision, boasVindas: true }, toolCalls: [], inTok: 0, outTok: 0, latency: Date.now() - started, outcome: 'SENT', reply: BOAS_VINDAS_SUPORTE });
          return;
        }
      }
    }
    padraoJaSaiu = await boasVindasJaSaiu(threadId);
    if (padraoJaSaiu) decision.internalNote = `${decision.internalNote ?? ''}\n${NOTA_DEPOIS_DA_PADRAO}`.trim();
  }

  // aviso do dia (confraternizacao 11/12): uma vez por conversa ate as 18h; depois o Joao segue sabendo disso
  let avisou = false;
  if (thread.channel === 'WHATSAPP' && avisoValendo(thread.instance)
      && !isPersonalChat(pack.contact.role, thread.facts, undefined, decision.action === 'AGENT' ? decision.agent : undefined)) {
    avisou = true;
    if (!(await avisoJaSaiu(threadId))) {
      const texto = emojisAllowed() ? AVISO_DO_DIA : (stripEmojis(AVISO_DO_DIA) || AVISO_DO_DIA);
      const status = await deliver({ thread, agent: 'JOAO', text: texto, lastInboundId: lastSeen, tag: 'aviso-do-dia' });
      await setThread(threadId, { active_agent: 'JOAO', last_bot_at: new Date() });
      // so cumprimentou: o aviso ja e a resposta
      if (pack.block.every((m) => !(m.media?.length) && isSmallTalk(m.content))) {
        await saveRun(threadId, { agent: 'JOAO', model: 'aviso', route: { ...decision, aviso: true }, toolCalls: [], inTok: 0, outTok: 0, latency: Date.now() - started, outcome: status === 'DRAFT' ? 'DRAFT' : 'SENT', reply: texto });
        return;
      }
    }
    if (decision.action === 'AGENT') decision.internalNote = `${decision.internalNote ?? ''}\n${NOTA_DEPOIS_DO_AVISO}`.trim();
  }

  // expedicao/estoque fechados (fora de seg-sex 9h-18h): avisa uma vez que confirma quando abrir; se insistir, nao responde
  let expedicaoFechada = false;
  if (decision.action === 'AGENT' && decision.agent === 'JOAO' && thread.channel === 'WHATSAPP' && NUMEROS_COM_EXPEDICAO.has(numberOf(thread.instance))
      && !expedicaoAberta() && !isPersonalChat(pack.contact.role, thread.facts, undefined, decision.agent)) {
    expedicaoFechada = true;
    const jaAvisou = await avisoExpedicaoJaSaiu(threadId).catch(() => false);
    decision.internalNote = `${decision.internalNote ?? ''}\n${notaExpedicaoFechada(jaAvisou)}`.trim();
  }

  // horario da IA ligado: na primeira resposta do turno para esta pessoa, cumprimenta e se apresenta com o turno
  let apresentar = false;
  if (!avisou && decision.action === 'AGENT' && thread.channel === 'WHATSAPP') {
    const ini = inicioDoTurno(numberOf(thread.instance));
    if (ini) {
      const ja = await one<{ n: number }>(`SELECT count(*)::int n FROM messages WHERE thread_id = $1 AND direction = 'OUTBOUND' AND sender IS NOT NULL AND sender <> 'HUMAN' AND created_at >= $2`, [threadId, ini]);
      if (!ja?.n) {
        apresentar = true;
        const h = numberRule(numberOf(thread.instance)).horario;
        const nome = personaAtendimento(thread.instance).name;
        const exemplo = roteiroDo(thread.instance) ? `aqui é o ${nome}, assessor do Léo` : `aqui é o ${nome}, eu atendo no turno das ${h.inicio} às ${h.fim}`;
        decision.internalNote = `${decision.internalNote ?? ''}
PRIMEIRA RESPOSTA DO SEU TURNO para esta pessoa: comece com "${saudacaoAgora(env.TIMEZONE)}" (é a hora de Brasília agora) e se apresente numa frase curta, ex.: "${exemplo}". Depois responda o que ela pediu. Nas próximas mensagens não se apresente de novo.`.trim();
      }
    }
  }

  // pergunta de sempre (cumprimento, catalogo): resposta pronta da equipe, sem gastar o modelo grande
  if (!apresentar && !expedicaoFechada && !roteiroDo(thread.instance) && decision.action === 'AGENT' && thread.channel === 'WHATSAPP' && !isPersonalChat(pack.contact.role, thread.facts, undefined, decision.agent)) {
    const pronta = await respostaPronta({ instance: thread.instance, contact: pack.contact, block: pack.block, recent: pack.recent }).catch(() => undefined);
    if (pronta) {
      let text = pronta.text;
      if (padraoJaSaiu) text = semBoasVindasRepetida(text);
      if (!emojisAllowed()) text = stripEmojis(text) || text;
      text = cleanHumanText(text) || text;
      const status = await deliver({ thread, agent: decision.agent, text, lastInboundId: lastSeen });
      await setThread(threadId, { active_agent: decision.agent, last_bot_at: new Date() });
      await saveRun(threadId, { agent: decision.agent, model: 'pronta', route: { ...decision, pronta: pronta.intent, versoes: pronta.ids, perfil: pronta.perfil }, toolCalls: [], inTok: 0, outTok: 0, latency: Date.now() - started, outcome: status === 'DRAFT' ? 'DRAFT' : 'SENT', reply: text });
      return;
    }
  }

  // teto de custo diario
  const spent = await costToday();
  if (spent >= Number(setting('DAILY_COST_LIMIT_USD'))) {
    if (await redis.set('cost-alert:limit', '1', 'EX', 86400, 'NX')) await notifyGabriel(`💸 Limite diário de custo de IA atingido (US$ ${spent.toFixed(2)}). Bots pausados até amanhã.`).catch(() => undefined);
    await saveRun(threadId, { agent: thread.active_agent, model: '-', route: decision, toolCalls: [], inTok: 0, outTok: 0, latency: 0, outcome: 'SILENT', error: 'limite de custo' });
    return;
  }
  // aviso de 80% do limite: o Sentinela ja avisa de custo (previsao/orcamento); aqui era repetido

  // Gmail anti-loop: mais de 3 respostas do bot em 1 h sem humano -> pausa
  if (thread.channel === 'GMAIL') {
    const n = await one<{ n: number }>(`SELECT count(*)::int n FROM messages WHERE thread_id = $1 AND direction = 'OUTBOUND' AND sender <> 'HUMAN' AND created_at > now() - interval '1 hour'`, [threadId]);
    if ((n?.n ?? 0) >= 3) {
      await setThread(threadId, { status: 'PAUSED' });
      await notifyGabriel(`⏸️ Thread de e-mail com ${pack.contact.email} pausada (muitas respostas do bot em 1 h). Revise.`, thread.instance).catch(() => undefined);
      return;
    }
  }

  let reply: string;
  let agent: Agent;
  let result: AgentResult | undefined;
  let routeLog: unknown = decision;

  if (decision.action === 'TRIAGE') {
    agent = 'LEO';
    reply = decision.question;
  } else {
    agent = decision.agent;
    if (decision.router?.company_slug && decision.router.company_slug !== thread.company_slug && pack.companies.some((c) => c.slug === decision.router!.company_slug)) {
      await setThread(threadId, { company_slug: decision.router.company_slug });
      thread = { ...thread, company_slug: decision.router.company_slug };
      pack.thread = thread;
    }
    if (agent !== thread.active_agent && thread.active_agent !== 'LEO') {
      if (switchLimitReached(thread.agent_switches)) {
        await setThread(threadId, { status: 'PAUSED' });
        await notifyGabriel(`🔁 Conversa com ${pack.contact.name ?? pack.contact.phone ?? pack.contact.email} trocou de agente 3 vezes em 30 min. Pausei os bots: assume você? (/bot on para devolver)`, thread.instance).catch(() => undefined);
        await saveRun(threadId, { agent, model: '-', route: decision, toolCalls: [], inTok: 0, outTok: 0, latency: 0, outcome: 'ESCALATED' });
        return;
      }
      thread.agent_switches = [...thread.agent_switches, { at: new Date().toISOString(), to: agent }].slice(-10);
    }
    if (decision.notifyGabriel) {
      await notifyGabriel(`🚨 Cliente irritado com urgência alta: ${pack.contact.name ?? pack.contact.phone ?? pack.contact.email} — ${decision.reason}`).catch(() => undefined);
    }
    // o cliente ja ve "digitando..." enquanto a resposta e pensada
    if (thread.channel === 'WHATSAPP') void sendPresence(thread.instance, thread.external_id, 20_000);
    const tries = Number((await redis.get(emptyKey(threadId, lastSeen))) ?? 0);
    if (tries > 0) {
      decision.internalNote = `${decision.internalNote ?? ''}\nATENÇÃO: na tentativa anterior você terminou sem escrever nada e o cliente ficou sem resposta. Agora escreva a mensagem para o cliente (se ainda falta informação, diga o que já tem e o que vai fazer).`.trim();
    }
    const out = await runWithHandoff(agent, thread, pack, decision);
    result = out.result;
    agent = out.agent;
    thread = out.thread;
    routeLog = { ...decision, handoffs: out.hops };
    reply = result.text || (result.ctx.approvalRequested ? NEUTRAL_REPLY : '');
    // venda com preco que nao veio do site agora (memoria, base, mensagem antiga): o Joao consulta o site e
    // responde de novo com o valor de agora, sem "vou confirmar" (08/12: MachinePay por 600,00 da Black Friday)
    const velhos = agent === 'JOAO' && reply ? precosSemFonte(reply, await fontesDePrecoDaConversa(threadId, result.ctx.log, pack)) : [];
    if (velhos.length && agent === 'JOAO') {
      const nota = `${decision.internalNote ?? ''}\nATENÇÃO: você ia mandar ${velhos.join(', ')}, valor que NÃO veio do site consultado agora (preço de memória ou da base pode ser de promoção que acabou). Chame catalogo_girakids AGORA para cada produto de que vai falar o preço e responda usando só os preços que o site trouxer. Não diga "vou confirmar o valor": consulte e já mande o valor certo. Só se o produto não aparecer no site, não diga preço dele e use avisar_dono.`.trim();
      const again = await runAgent('JOAO', pack, { internalNote: nota, previous: thread.active_agent, introduce: false });
      if (again.text && !again.ctx.handoff) {
        again.ctx.log.unshift(...result.ctx.log);
        again.ctx.evidence.push(...result.ctx.evidence);
        result = again;
        reply = again.text;
        routeLog = { ...(routeLog as object), precoRefeito: velhos };
      }
    }
  }

  // expedicao fechada e o cliente insistiu no mesmo assunto: a IA escolheu nao responder (ja tinha avisado)
  if (reply && ehSemResposta(reply)) {
    await redis.del(emptyKey(threadId, lastSeen));
    await saveRun(threadId, runLog(agent, result, { ...(routeLog as object), expedicaoFechada: true }, started, 'SILENT', '', 'expedicao fechada: ja avisado, cliente insistiu'));
    return;
  }
  if (reply.includes(SEM_RESPOSTA)) reply = reply.replace(new RegExp(`\\W*${SEM_RESPOSTA}\\W*`, 'g'), ' ').trim();

  if (!reply) {
    // nunca deixar o cliente sem resposta: tenta de novo (ate 2 vezes); se ainda assim nao sair, avisa o dono
    const n = await redis.incr(emptyKey(threadId, lastSeen));
    await redis.expire(emptyKey(threadId, lastSeen), 1800);
    if (n <= MAX_EMPTY_RETRIES) {
      await saveRun(threadId, runLog(agent, result, routeLog, started, 'DISCARDED', '', `resposta vazia, tentando de novo (${n})`));
      await enqueueRespond(threadId, thread.channel, { now: true });
    } else {
      await saveRun(threadId, runLog(agent, result, routeLog, started, 'ESCALATED', '', 'resposta vazia depois de varias tentativas'));
      await notifyGabriel(`⚠️ A IA não conseguiu responder ${pack.contact.name ?? pack.contact.phone ?? pack.contact.email} depois de ${n} tentativas. Responde você, por favor: o cliente está esperando.`, thread.instance).catch(() => undefined);
    }
    return;
  }
  await redis.del(emptyKey(threadId, lastSeen));

  // saudacao sempre pela hora de Brasilia (o modelo dizia "boa tarde" as 11h55: teste real de 15/12)
  if (reply) reply = corrigeSaudacao(reply, saudacaoAgora(env.TIMEZONE));
  const check = await checkOutput({
    // o que ja foi mandado nesta conversa (IA ou equipe) tambem e fonte: ja passou pela trava ou veio de gente.
    // Sem isso, repetir "temos 27mm e 32mm" sem chamar a ferramenta de novo virava "tenho em." (teste real de 15/12)
    text: reply, channel: thread.channel, agent,
    evidence: [...(result?.ctx.evidence ?? []), ...pack.recent.filter((m) => m.direction === 'OUTBOUND' && m.status !== 'DRAFT' && m.content).map((m) => m.content)],
    facts: thread.facts, kbConsulted: result?.ctx.kbConsulted ?? false,
    intimateAllowed: INTIMATE_RE.test(pack.contact.treatment ?? '') || pack.recent.some((m) => m.sender === 'HUMAN' && INTIMATE_RE.test(m.content)),
    didAction: (result?.ctx.log ?? []).some((l) => /^(girakids_(orcamento|aprovar_orcamento)|primeplush_(orcamento|fechar_pedido))$/.test(l.tool) && !(l.output as any)?.erro && !(l.output as any)?.error),
    clientAskedBot: ASKS_BOT.test(pack.blockText), shortClient: pack.block.every((m) => isSmallTalk(m.content)),
    personal: isPersonalChat(pack.contact.role, thread.facts, result?.ctx.log, agent),
    vocab: isPersonalChat(pack.contact.role, thread.facts, result?.ctx.log, agent) ? await ownerVocabulary(thread.instance).catch(() => undefined) : undefined,
    clientWords: new Set([...pack.recent.filter((m) => m.direction === 'INBOUND').map((m) => m.content), pack.blockText].flatMap((t) => wordsOf(t ?? ''))),
    clientTexts: [...pack.recent.filter((m) => m.direction === 'INBOUND').map((m) => m.content), pack.blockText].filter(Boolean),
    personaName: thread.channel === 'WHATSAPP' ? personaAtendimento(thread.instance).name : undefined,
    soTelefoneDaFonte: !!roteiroDo(thread.instance),
    // conversa andando (mensagem nossa, da IA ou da equipe, nas ultimas 3 h): sem "Boa noite, tudo bem?" de novo
    alreadyGreeted: !apresentar && pack.recent.some((m) => m.direction === 'OUTBOUND' && m.status !== 'DRAFT' && Date.now() - new Date(m.created_at).getTime() < 3 * 3600_000),
    // o que a IA ja pediu nas ultimas 3 h (a mensagem padrao do suporte nao conta: depois dela pode pedir de novo uma vez)
    askedBefore: [...new Set(pack.recent.filter((m) => m.direction === 'OUTBOUND' && m.sender && m.sender !== 'HUMAN' && m.status !== 'DRAFT'
      && !/PEDIMOS A COMPREENS/i.test(m.content) && Date.now() - new Date(m.created_at).getTime() < 3 * 3600_000).flatMap((m) => itensPedidos(m.content)))],
    // venda: preco so do site/ferramenta consultado agora (ou nas ultimas 2 h) e do que o cliente escreveu; nunca da base
    precoFontes: agent === 'JOAO' ? await fontesDePrecoDaConversa(threadId, result?.ctx.log ?? [], pack) : undefined,
    comercial: agent === 'JOAO' && thread.channel === 'WHATSAPP'
      ? { ultimas: pack.recent.filter((m) => m.direction === 'OUTBOUND' && Date.now() - new Date(m.created_at).getTime() < 3 * 3600_000).map((m) => m.content) }
      : undefined,
  });
  if (confirmsAgenda(reply, [...pack.recent.filter((m) => m.direction === 'INBOUND').map((m) => m.content), pack.blockText]) && !(result?.ctx.log ?? []).some((l) => l.tool === 'avisar_dono')) {
    // a IA ia confirmar horario/presenca: a trava tirou; o dono precisa saber o que a pessoa quer
    const aviso = `📅 ${pack.contact.name ?? pack.contact.phone ?? pack.contact.email} (número ${thread.instance}) quer marcar horário ou saber se você vai estar: "${pack.blockText.slice(0, 300)}". A IA não confirmou nada, só disse que vai ver. Responda você (ou me diga o que responder).`;
    await (roteiroDo(thread.instance) ? notifyOwnersOf(thread.instance, aviso) : notifyGabriel(aviso, thread.instance)).catch(() => undefined);
  }
  if (ACAO_COM_TERCEIRO.test(reply) && !(result?.ctx.log ?? []).some((l) => l.tool === 'avisar_dono')) {
    // a IA ia dizer que cobrou os Correios / combinou com o tecnico (09/12, cliente do GV30 com Sedex atrasado): quem faz
    // isso e a equipe, entao a equipe fica sabendo agora
    await notifyGabriel(`📦 ${pack.contact.name ?? pack.contact.phone ?? pack.contact.email} (número ${thread.instance}) precisa da equipe (entrega, Correios ou técnico): "${pack.blockText.slice(0, 300)}". A IA disse só que passou pra equipe. Respondam vocês.`, thread.instance).catch(() => undefined);
  }
  if (check.blocked) {
    // o cliente nunca fica no vacuo (08/12, Fernando: "Pode ser via Pix" ficou sem resposta a noite toda): sai uma
    // frase neutra, sem prometer nada, e o dono recebe o rascunho barrado para responder de verdade
    const neutra = thread.channel === 'WHATSAPP' && agent !== 'LEO' ? 'Certo! Vou confirmar aqui e já te retorno.' : undefined;
    if (neutra) await deliver({ thread, agent, text: neutra, lastInboundId: lastSeen, tag: 'neutra' }).catch(() => undefined);
    await notifyGabriel(`🛑 Resposta bloqueada pelo verificador (${agent}) para ${pack.contact.name ?? pack.contact.phone ?? pack.contact.email}: ${check.issues.join('; ')}\n\nRascunho: ${reply}${neutra ? `\n\nO cliente recebeu só: "${neutra}". Responda você.` : ''}`, thread.instance).catch(() => undefined);
    await saveRun(threadId, runLog(agent, result, { ...(routeLog as object), guard: check.issues }, started, 'ESCALATED', reply));
    return;
  }

  // chegou mensagem nova enquanto o LLM pensava? descarta e refaz com tudo junto
  if ((await lastInboundId(threadId)) !== lastSeen) {
    await saveRun(threadId, runLog(agent, result, routeLog, started, 'DISCARDED', check.text, 'mensagem nova durante a geracao'));
    await enqueueRespond(threadId, thread.channel, { now: true });
    return;
  }

  // sem emoji (padrao): tirado no codigo, nao depende do modelo obedecer
  if (!emojisAllowed()) check.text = stripEmojis(check.text) || check.text;
  check.text = cleanHumanText(check.text) || check.text;
  const lastMsg = pack.block[pack.block.length - 1];
  const status = await deliver({
    thread, agent, text: check.text, lastInboundId: lastSeen,
    quotedId: lastMsg?.metadata?.quotedMessageId ? lastMsg.external_id?.split(':').pop() : undefined,
  });
  await setThread(threadId, {
    active_agent: agent === 'LEO' ? thread.active_agent : agent,
    pending_handoff: null,
    agent_switches: thread.agent_switches,
    last_bot_at: new Date(),
  });
  await saveRun(threadId, runLog(agent, result, { ...(routeLog as object), guard: check.issues }, started, result?.ctx.approvalRequested ? 'APPROVAL' : status === 'DRAFT' ? 'DRAFT' : 'SENT', check.text));

  const fresh = await getThread(threadId);
  if (fresh && fresh.msgs_since_summary >= SUMMARY_EVERY) {
    await summarizeQueue.add('summarize', { threadId }, { deduplication: { id: `sum:${threadId}` }, removeOnComplete: true });
  }
}

/** Roda o agente; se ele pedir handoff, o destino assume na mesma execucao (no maximo 2 saltos). */
async function runWithHandoff(first: Specialist, thread: Thread, pack: Awaited<ReturnType<typeof buildContext>>, d: Extract<RouteDecision, { action: 'AGENT' }>) {
  let agent: Specialist = first;
  let internalNote = d.internalNote;
  let previous: Agent = thread.active_agent;
  const hops: Array<{ from: string; to: string; reason: string }> = [];
  for (let i = 0; ; i++) {
    const introduce = agent !== thread.active_agent || !pack.recent.some((m) => m.sender === agent);
    const result = await runAgent(agent, pack, { internalNote, previous, introduce });
    const h = result.ctx.handoff;
    if (!h || i >= 2) return { result, agent, thread, hops };
    hops.push({ from: agent, to: h.to, reason: h.reason });
    await summarizeThread(thread.id).catch(() => undefined); // resumo atualizado antes de passar
    const updated = (await getThread(thread.id))!;
    thread = { ...updated, active_agent: agent, agent_switches: [...thread.agent_switches, { at: new Date().toISOString(), to: h.to }] };
    pack.thread = thread;
    previous = agent;
    agent = h.to;
    internalNote = `${h.reason}. ${h.summary}`;
  }
}

function runLog(agent: Agent, r: AgentResult | undefined, route: unknown, started: number, outcome: string, reply?: string, error?: string): RunLog {
  return {
    agent, model: r?.modelSpec ?? '-', route, toolCalls: r?.ctx.log ?? [], inTok: r?.inputTokens ?? 0, outTok: r?.outputTokens ?? 0, cachedTok: r?.cachedTokens ?? 0,
    latency: Date.now() - started, outcome, reply, error,
  };
}
