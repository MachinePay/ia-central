import { generateText, stepCountIs, tool, type ModelMessage } from 'ai';
import { z } from 'zod';
import { fill, loadPrompt } from '../agents/prompts.js';
import { decideApproval } from '../approvals/approvals.js';
import { sendDocument, sendText } from '../channels/whatsapp/evolution.js';
import { stripEmojis } from '../channels/whatsapp/format.js';
import { deliver } from '../delivery.js';
import { findWaThread, getThread, saveOutbound } from '../domain/repo.js';
import { one, q } from '../lib/db.js';
import { centralInstance, env, instanceRole, instanceRoles, personaFor } from '../lib/env.js';
import { addCost, costToday, costUsd, modelFromSpec, withFallback } from '../lib/llm.js';
import { logger } from '../lib/logger.js';
import { normalizePhone } from '../lib/phone.js';
import { keys, redis } from '../lib/redis.js';
import { TAKEOVER_SECONDS } from '../takeover.js';
import { fence, nowLabel } from '../lib/util.js';
import { statusText } from '../sentinela/commands.js';
import { costSummary, formatCosts } from '../sentinela/costs.js';
import { ack } from '../sentinela/incidents.js';
import { brl, clienteLinha, dia, gk, gkBuscar, gkEnabled, gkClientes, gkCobrancasMes, gkHistorico, type GkProduto } from '../integrations/gk.js';
import { buscarContaCliente, catalogo, COMO_PEDIR, cotarFrete, girakids, girakidsLogado, produtoLinha } from '../integrations/girakids.js';
import { addKnowledge } from '../memory/kb.js';
import { factsBlock, removeFact, saveFact } from './memory.js';
import { numeroDoAssessor } from '../agents/roteiro.js';
import { addSchedule, cancelSchedule, describe as describeSchedule, listSchedules, type Repeat } from './schedules.js';
import { fecharPedido, fecharPedidoPrimeplush, mandarOrcamentoAoCliente, montarOrcamento, numeroVendedor } from '../integrations/vendas.js';
import { catalogoPrimeplush, orcarPrimeplush, primeplush, primeplushAdmin, produtoLinhaPp, relatorioPrimeplush } from '../integrations/primeplush.js';
import { acharMaquinas, vendasEmAberto, desfazerFechamento, enviarCredito, fecharCompactPay, fecharMaquina, previaFechamentoCompactPay, pdfExtratoMaquina, listarMaquinas, PLATAFORMAS, plataformasLigadas, statusMaquina, type Plataforma } from '../integrations/maquinas.js';
import { acharLoja, agarramais, agarramaisLigada, lojas } from '../integrations/agarramais.js';
import { prepararMovimentacao, registrarMovimentacao } from '../integrations/agarramaisMovimentacao.js';
import { acharLojas, dinheiroPorMaquina, linhaTexto, periodoDoMes, previaMaquinas, registrarMaquinas, registrarTotalLoja, resumoBlynkLoja } from '../integrations/agarramaisFechamento.js';
import { consultarCompactPay } from '../integrations/plataformas/compactPayService.js';
import { ROTAS_SISTEMAS } from '../integrations/rotas-sistemas.js';
import { compactar } from '../integrations/compactar.js';
import { addItem, fmtWhen, itemLine, listItems, parseLocal, remindersText, removeItem, resolveInstance, updateItem } from './agenda.js';

/**
 * IA central: o orquestrador. Conversa so com o dono, pelo numero da IA (papel CENTRAL)
 * ou pela conversa "Voce" do numero pessoal dele. Le tudo e executa o que ele mandar.
 */

// v2: comeca limpo (o historico antigo ensinava a pedir confirmacao e perguntar de qual numero mandar)
const HISTORY_KEY = 'owner-chat:v2';

/** owner: o numero pessoal de quem pediu (ex.: 'leo'), quando veio pelo Maestro */
type Where = { instance: string; to: string; owner?: string };

/** Onde responder: no numero da IA (central) ou na propria conversa "Voce". */
export function ownerReplyTarget(cameFrom: 'central' | 'self', selfInstance?: string): Where | undefined {
  const phone = normalizePhone(env.GABRIEL_PERSONAL_PHONE);
  if (!phone) return undefined;
  if (cameFrom === 'central') { const c = centralInstance(); return c ? { instance: c, to: phone } : undefined; }
  return selfInstance ? { instance: selfInstance, to: phone } : undefined;
}

async function findThread(search: string) {
  const digits = search.replace(/\D/g, '');
  return q<{ id: string; instance: string; contact: string; phone: string | null; contact_id: string }>(
    `SELECT t.id, t.instance, coalesce(c.name, c.phone, c.email) AS contact, c.phone, c.id AS contact_id FROM threads t JOIN contacts c ON c.id = t.contact_id
      WHERE c.name ILIKE $1 OR ($2 <> '' AND c.phone LIKE '%' || $2 || '%') OR c.email ILIKE $1
      ORDER BY coalesce(t.last_inbound_at, t.updated_at) DESC LIMIT 5`,
    [`%${search}%`, digits.length >= 4 ? digits : ''],
  );
}

/** Quebra textos longos em partes que o WhatsApp aceita bem, sem cortar linhas no meio. */
function splitText(text: string, max = 3500): string[] {
  const parts: string[] = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur && cur.length + line.length + 1 > max) { parts.push(cur); cur = ''; }
    cur = cur ? `${cur}\n${line}` : line;
    while (cur.length > max) { parts.push(cur.slice(0, max)); cur = cur.slice(max); }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

const plain = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
/** "Brunão" -> "brun", "Paulinho" -> "paul": acha Bruno, Paulo... */
const stem = (w: string) => { const x = plain(w).replace(/(zinho|zinha|inho|inha|ao|ona|ito|ita|ete)$/, ''); return x.length >= 3 ? x : plain(w); };

/**
 * Para quem mandar / quem e: numero digitado, nome na agenda do celular deste numero, nos outros numeros ou contato conhecido.
 * Tenta nessa ordem: todas as palavras; apelido/diminutivo pelo radical; nome parecido (erro de audio).
 */
export async function findPerson(instance: string, busca: string): Promise<Array<{ phone: string; name: string; where?: string }>> {
  const digits = busca.replace(/\D/g, '');
  if (digits.length >= 10) return [{ phone: normalizePhone(digits), name: busca.trim() }];
  const words = busca.trim().split(/\s+/).filter((w) => w.length >= 2).slice(0, 6);
  if (!words.length) return [];
  const pick = (rows: Array<{ phone: string; name: string; instance: string | null }>) => {
    const byPhone = new Map<string, { phone: string; name: string; where?: string }>();
    for (const r of rows) { const ph = normalizePhone(r.phone); if (ph && !byPhone.has(ph)) byPhone.set(ph, { phone: ph, name: r.name, ...(r.instance && r.instance !== instance ? { where: `agenda do número ${r.instance}` } : {}) }); }
    return [...byPhone.values()];
  };
  const search = async (terms: string[]) => {
    const all = (col: string) => terms.map((_, i) => `${col} ILIKE $${i + 2}`).join(' AND ');
    return pick(await q<{ phone: string; name: string; instance: string | null }>(
      `SELECT phone, name, instance FROM (
         SELECT phone, name, instance, CASE WHEN instance = $1 THEN 1 ELSE 3 END AS rank FROM contact_names WHERE ${all('name')}
         UNION ALL
         SELECT c.phone, c.name, NULL, 2 AS rank FROM contacts c WHERE c.phone IS NOT NULL AND c.name IS NOT NULL AND ${all('c.name')}
       ) x ORDER BY rank LIMIT 40`,
      [instance, ...terms.map((w) => `%${w}%`)],
    ));
  };
  let list = await search(words);
  if (!list.length) list = await search(words.map(stem)); // Brunão -> %brun%
  if (!list.length) {
    // nome parecido (transcricao errada): trigramas
    list = pick(await q<{ phone: string; name: string; instance: string | null }>(
      `SELECT phone, name, instance FROM (
         SELECT phone, name, instance, similarity(lower(name), lower($2)) AS sim FROM contact_names
         UNION ALL
         SELECT phone, name, NULL, similarity(lower(name), lower($2)) FROM contacts WHERE phone IS NOT NULL AND name IS NOT NULL
       ) x WHERE sim > 0.35 ORDER BY (instance = $1) DESC NULLS LAST, sim DESC LIMIT 8`,
      [instance, busca.trim()],
    ));
  }
  const exact = list.filter((r) => plain(r.name.trim()) === plain(busca.trim()));
  return exact.length === 1 ? exact : list;
}

/** Quantas mensagens o dono ja trocou com cada telefone neste numero: desempata "qual Léo?" pelo mais falado. */
async function rankByTalk(instance: string, people: Array<{ phone: string; name: string }>) {
  if (people.length < 2) return people;
  const rows = await q<{ phone: string; n: number }>(
    `SELECT c.phone, count(m.id)::int n FROM threads t JOIN contacts c ON c.id = t.contact_id JOIN messages m ON m.thread_id = t.id
      WHERE t.instance = $1 AND c.phone = ANY($2) GROUP BY c.phone`, [instance, people.map((p) => p.phone)]);
  const n = new Map(rows.map((r) => [normalizePhone(r.phone), r.n]));
  return [...people].sort((a, b) => (n.get(b.phone) ?? 0) - (n.get(a.phone) ?? 0)).map((p) => ({ ...p, conversas: n.get(p.phone) ?? 0 }));
}

// acao que mexe em dinheiro (fechamento) so vale se a mensagem que acabou de chegar manda fazer
const ORDEM = /\b(sim|pode|fech[ae]m?|fecho|faz|fa[cç]a|desfaz|desfa[cç]a|confirm[oa]|confirmado|bora|ok|beleza|isso|manda ver|vai l[aá])\b/i;
// pergunta ("você fez o fechamento?", "já está fechado?", "por que mandou de novo?") nunca executa
const PERGUNTA = /\?|\b(voc[eê]\s+(j[aá]\s+)?(fez|fechou|mandou|desfez|feche?i)|j[aá]\s+(fechou|fez|est[aá]|t[aá]|foi)|(est[aá]|t[aá]|foi|ficou|ficaram|est[aã]o|foram)\s+(tudo\s+|todas?\s+)?fechad|por\s*qu[eê]|porque|ser[aá]\s+que|como\s+(est[aá]|t[aá]|ficou))/i;
export const mandouFazerAcao = (pedido: string) => ORDEM.test(pedido) && !PERGUNTA.test(pedido);

const semAcento = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function tools(log: string[], here: string, where?: Where, pedido = '') {
  const done = (s: string) => { log.push(s); return s; };
  const mandouFazer = mandouFazerAcao(pedido);
  const diasAtras = (n: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.now() - n * 86400_000));
  const umaMaquina = async (busca: string, plataforma?: string) => {
    const found = (await acharMaquinas(busca, plataforma as Plataforma | undefined)).filter((m) => m.plataforma !== 'compactpay');
    if (!found.length) return { erro: 'Não achei essa máquina na MachinePay nem na Machine Coin.' } as const;
    if (found.length > 1) return { varias: found.slice(0, 10).map((m) => `${PLATAFORMAS[m.plataforma]} · ${m.nome} [${m.id}]${m.cliente ? ` · ${m.cliente}` : ''}`), pedir: 'Pergunte qual delas.' } as const;
    return found[0];
  };
  const mandarPdf = async (m: Awaited<ReturnType<typeof acharMaquinas>>[number], desde: string, ate?: string) => {
    const { pdf, resumo } = await pdfExtratoMaquina(m, desde, ate);
    if (!where) return `PDF gerado, mas sem conversa para mandar (${resumo})`;
    await sendDocument(where.instance, where.to, pdf, `extrato-${m.nome.replace(/[^w-]+/g, '-').toLowerCase()}-${desde}.pdf`, resumo);
    return `PDF do extrato enviado aqui (${resumo})`;
  };
  return {
    visao_geral: tool({
      description: 'Como está tudo agora: aprovações pendentes, incidentes, conversas sem resposta, números de WhatsApp e gasto do dia.',
      inputSchema: z.object({}),
      execute: async () => {
        const [approvals, unanswered, numbers] = await Promise.all([
          q(`SELECT code, action, requested_by FROM pending_approvals WHERE status = 'PENDING' ORDER BY created_at`),
          q(`SELECT coalesce(c.name, c.phone) AS contato, t.instance AS numero, t.last_inbound_at FROM threads t JOIN contacts c ON c.id = t.contact_id
              WHERE t.last_inbound_at > now() - interval '2 days' AND (t.last_outbound_at IS NULL OR t.last_outbound_at < t.last_inbound_at) AND NOT coalesce(t.last_inbound_closing, false) AND c.role <> 'PESSOAL'
              ORDER BY t.last_inbound_at LIMIT 10`),
          Promise.resolve([...instanceRoles()].map(([n, r]) => `${n} (${r}, ${personaFor(n).name})`)),
        ]);
        return { aprovacoes: approvals, sem_resposta: unanswered, sentinela: await statusText(), numeros: numbers, gasto_ia_hoje_usd: (await costToday()).toFixed(2) };
      },
    }),
    conversas: tool({
      description: 'Lista conversas recentes. filtro: sem_resposta, com_aprovacao ou recentes. numero: nome da instância (opcional).',
      inputSchema: z.object({ filtro: z.enum(['sem_resposta', 'com_aprovacao', 'recentes']), numero: z.string().optional() }),
      execute: async ({ filtro, numero }) => q(
        `SELECT coalesce(c.name, c.phone) AS contato, t.instance AS numero, t.active_agent AS agente, left(lm.content, 100) AS ultima, lm.direction AS de
           FROM threads t JOIN contacts c ON c.id = t.contact_id
           LEFT JOIN LATERAL (SELECT content, direction FROM messages m WHERE m.thread_id = t.id ORDER BY created_at DESC LIMIT 1) lm ON true
          WHERE ($2::text IS NULL OR t.instance = $2)
            AND ($1 <> 'sem_resposta' OR (t.last_inbound_at IS NOT NULL AND (t.last_outbound_at IS NULL OR t.last_outbound_at < t.last_inbound_at) AND NOT coalesce(t.last_inbound_closing, false)))
            AND ($1 <> 'com_aprovacao' OR EXISTS (SELECT 1 FROM pending_approvals a WHERE a.thread_id = t.id AND a.status = 'PENDING'))
          ORDER BY coalesce(t.last_inbound_at, t.updated_at) DESC LIMIT 10`,
        [filtro, numero ?? null],
      ),
    }),
    ler_conversa: tool({
      description: 'Lê a conversa com um contato (busca por nome ou telefone): resumo, como o dono trata a pessoa e as últimas mensagens.',
      inputSchema: z.object({ busca: z.string().min(2) }),
      execute: async ({ busca }) => {
        const found = await findThread(busca);
        if (!found.length) return { erro: 'Não achei esse contato.' };
        if (found.length > 1 && !found.every((f) => f.contact_id === found[0].contact_id)) return { varios: found.map((f) => `${f.contact} (${f.phone ?? ''}, número ${f.instance})`) };
        const t = found[0];
        const th = await getThread(t.id);
        const msgs = await q<{ direction: string; sender: string | null; content: string; created_at: Date }>(
          `SELECT direction, sender, content, created_at FROM messages WHERE thread_id = $1 AND status NOT IN ('DRAFT_DISCARDED') ORDER BY created_at DESC LIMIT 15`, [t.id],
        );
        return {
          contato: t.contact, numero: t.instance, resumo: th?.summary,
          mensagens: msgs.reverse().map((m) => `${new Date(m.created_at).toLocaleString('pt-BR', { timeZone: env.TIMEZONE, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} ${m.direction === 'INBOUND' ? 'CONTATO' : m.sender === 'HUMAN' ? 'VOCÊ' : `IA (${m.sender})`}: ${m.content.replace(/^⁣/, '').slice(0, 300)}`),
        };
      },
    }),
    decidir_aprovacao: tool({
      description: 'Aprova, recusa ou envia um texto próprio para uma aprovação pendente (código tipo A-0003).',
      inputSchema: z.object({ codigo: z.string(), decisao: z.enum(['aprovar', 'recusar', 'editar']), texto: z.string().optional() }),
      execute: async ({ codigo, decisao, texto }) => {
        const a = await one<{ id: string }>(`SELECT id FROM pending_approvals WHERE code = $1`, [codigo.toUpperCase().replace(/^#/, '')]);
        if (!a) return { erro: 'Não achei essa aprovação.' };
        try {
          const st = await decideApproval(a.id, decisao === 'aprovar' ? 'APPROVE' : decisao === 'recusar' ? 'REJECT' : 'EDIT', texto);
          return { ok: done(`aprovação ${codigo}: ${st}`) };
        } catch (e: any) { return { erro: e.message }; }
      },
    }),
    enviar_mensagem: tool({
      description: 'Manda mensagem DO WHATSAPP DO PRÓPRIO DONO que está falando com você (nunca de outro número) para uma pessoa. para = nome como está salvo na agenda do celular dele, nome do contato ou o número de telefone. texto = a mensagem final que a pessoa vai ler (se ele ditou, igual ao ditado). Texto longo (ex.: lista de máquinas) vai inteiro: o envio divide em partes sozinho. arquivo_conteudo (opcional) manda junto um arquivo .txt com esse conteúdo.',
      inputSchema: z.object({
        para: z.string().min(2),
        texto: z.string().min(1).max(30000),
        arquivo_nome: z.string().max(80).optional(),
        arquivo_conteudo: z.string().max(300000).optional(),
      }),
      execute: async ({ para, texto, arquivo_nome, arquivo_conteudo }) => {
        const found = await findPerson(here, para);
        if (!found.length) return { erro: `Não achei "${para}" na agenda do seu celular nem nos contatos. Nada foi enviado. Peça o número.` };
        let target = found[0];
        if (found.length > 1) {
          const ranked = await rankByTalk(here, found) as Array<{ phone: string; name: string; conversas?: number }>;
          // um so com conversa de verdade com voce: e ele. Senao, pergunta (mostrando quem voce mais fala primeiro)
          const talked = ranked.filter((r) => (r.conversas ?? 0) > 0);
          if (talked.length === 1 || (talked.length > 1 && (talked[0].conversas ?? 0) >= 5 * (talked[1].conversas ?? 1))) target = talked[0];
          else return { varios: ranked.slice(0, 6).map((f) => `${f.name} (${f.phone})${f.conversas ? ` · ${f.conversas} msgs com você` : ''}`), pedir: 'Nada foi enviado. Pergunte qual deles (o primeiro é com quem ele mais fala).' };
        }
        const { phone, name } = target;
        const parts = splitText(texto);
        let sent = 0;
        try {
          for (const part of parts) { await sendText(here, phone, part); sent++; }
          if (arquivo_conteudo) await sendDocument(here, phone, Buffer.from(arquivo_conteudo, 'utf8'), (arquivo_nome || 'lista').replace(/\.txt$/i, '') + '.txt', '', 'text/plain');
        } catch (e: any) {
          logger.warn({ err: String(e), here, phone }, 'envio do dono falhou');
          return { erro: `O WhatsApp não enviou${sent ? ` (só ${sent} de ${parts.length} partes saíram${arquivo_conteudo ? ', o arquivo não' : ''})` : ' (nada saiu)'}: ${String(e.message).slice(0, 150)}` };
        }
        // fica registrado na conversa daquele contato, e a IA de la fica quieta (foi voce que falou)
        const th = await findWaThread(here, `${phone}@s.whatsapp.net`).catch(() => undefined);
        if (th) {
          await redis.set(keys.takeover(th.id), '1', 'EX', TAKEOVER_SECONDS);
          await saveOutbound(th.id, texto, 'HUMAN', 'SENT').catch(() => undefined);
        }
        return { ok: done(`enviado do seu WhatsApp (número ${here}) para ${name} (${phone})${parts.length > 1 ? ` em ${parts.length} mensagens` : ''}${arquivo_conteudo ? ' + arquivo' : ''}`) };
      },
    }),
    ligar_ia_contato: tool({
      description: 'Liga ou desliga a IA para um contato (em todos os números em que ele conversa, ou só no número informado). responder_sozinha=true faz a resposta sair sem rascunho.',
      inputSchema: z.object({ busca: z.string().min(2), ligar: z.boolean(), responder_sozinha: z.boolean().optional(), numero: z.string().optional() }),
      execute: async ({ busca, ligar, responder_sozinha, numero }) => {
        let found = await findThread(busca);
        if (numero) found = found.filter((f) => f.instance === numero);
        if (!found.length) return { erro: 'Não achei esse contato.' };
        if (!found.every((f) => f.contact_id === found[0].contact_id)) return { varios: found.map((f) => `${f.contact} (número ${f.instance})`) };
        await q(`UPDATE threads SET ai_enabled = $2, ai_auto = $3 WHERE id = ANY($1::uuid[])`, [found.map((f) => f.id), ligar, ligar && !!responder_sozinha]);
        return { ok: done(`${found[0].contact}: IA ${ligar ? (responder_sozinha ? 'ligada, respondendo sozinha' : 'ligada, em rascunho') : 'desligada'} (${found.map((f) => f.instance).join(', ')})`) };
      },
    }),
    reconhecer_incidente: tool({
      description: 'Marca um incidente do Sentinela como reconhecido (número do incidente, ex.: 42).',
      inputSchema: z.object({ numero: z.number().int() }),
      execute: async ({ numero }) => ((await ack(numero, 'Gabriel (central)')) ? { ok: done(`incidente #I-${numero} reconhecido`) } : { erro: 'Não achei esse incidente aberto.' }),
    }),
    custos: tool({
      description: 'Gasto do mês, projeção e por provedor.',
      inputSchema: z.object({}),
      execute: async () => formatCosts(await costSummary()),
    }),

    // ------------------------------------------------------------ Grupo GK: mensalidades MachinePay e CompactPay
    gk_clientes: tool({
      description: 'Clientes da MachinePay e/ou CompactPay no Grupo GK com mensalidade, máquinas e situação (em dia, em aberto, atrasado). Use para "quem está atrasado?", "quantos clientes ativos?", "quanto tenho a receber?".',
      inputSchema: z.object({ produto: z.enum(['machinepay', 'compactpay', 'ambos']).default('ambos'), filtro: z.enum(['atrasados', 'em_aberto', 'todos']).default('todos'), busca: z.string().optional() }),
      execute: async ({ produto, filtro, busca }) => {
        const prods: GkProduto[] = produto === 'ambos' ? ['machinepay', 'compactpay'] : [produto];
        let list = busca ? await gkBuscar(busca, prods) : (await Promise.all(prods.map((p) => gkClientes(p)))).flat();
        list = list.filter((c) => c.status !== 'INATIVO' || busca);
        if (filtro === 'atrasados') list = list.filter((c) => Number(c.valorAtrasado ?? 0) > 0);
        if (filtro === 'em_aberto') list = list.filter((c) => Number(c.valorEmAberto ?? 0) > 0);
        const soma = (k: 'valorAtrasado' | 'valorEmAberto' | 'valorCalculado') => brl(list.reduce((s, c) => s + Number(c[k] ?? 0), 0));
        return {
          total: list.length, mensalidades_somadas: soma('valorCalculado'), em_aberto: soma('valorEmAberto'), atrasado: soma('valorAtrasado'),
          clientes: list.sort((a, b) => Number(b.valorAtrasado ?? 0) - Number(a.valorAtrasado ?? 0)).slice(0, 25).map(clienteLinha),
        };
      },
    }),
    gk_cliente: tool({
      description: 'Ficha de um cliente MachinePay/CompactPay (por nome, CNPJ/CPF ou telefone): mensalidade, máquinas e as últimas cobranças (mês, valor, vencimento, pago ou não, PIX).',
      inputSchema: z.object({ busca: z.string().min(2) }),
      execute: async ({ busca }) => {
        const found = await gkBuscar(busca);
        if (!found.length) return { erro: 'Não achei esse cliente no Grupo GK.' };
        if (found.length > 1 && !found.some((c) => c.nome.toLowerCase() === busca.toLowerCase())) return { varios: found.slice(0, 10).map(clienteLinha) };
        const c = found.find((x) => x.nome.toLowerCase() === busca.toLowerCase()) ?? found[0];
        const h = await gkHistorico(c.produto as GkProduto, c.id);
        return {
          cliente: clienteLinha(c), telefone: c.telefone ?? undefined, documento: c.documento ?? undefined,
          cobrancas: h.cobrancas.slice(0, 8).map((x) => `${x.competencia}: ${brl(x.valorMes ?? x.valor)} · vence ${dia(x.vencimento)} · ${x.situacao}${x.pagoEm ? ` (pago ${dia(x.pagoEm)})` : ''}`),
          pix_em_aberto: h.cobrancas.find((x) => (x.situacao === 'PENDENTE' || x.situacao === 'ATRASADO') && x.pixCopiaCola)?.pixCopiaCola ?? undefined,
        };
      },
    }),
    gk_cobrancas_mes: tool({
      description: 'Resumo das cobranças de um mês (competência AAAA-MM) da MachinePay ou CompactPay: previsto, recebido, em aberto, atrasado e quantidades.',
      inputSchema: z.object({ produto: z.enum(['machinepay', 'compactpay']), competencia: z.string().regex(/^\d{4}-\d{2}$/).optional() }),
      execute: async ({ produto, competencia }) => {
        const comp = competencia ?? new Intl.DateTimeFormat('en-CA', { timeZone: env.TIMEZONE }).format(new Date()).slice(0, 7);
        const r = await gkCobrancasMes(produto, comp);
        const s = r.resumo ?? {};
        return { competencia: comp, previsto: brl(s.previsto), recebido: brl(s.recebido), em_aberto: brl(s.emAberto), atrasado: brl(s.atrasado), pagas: s.qtdPagas, pendentes: s.qtdPendentes, atrasadas: s.qtdAtrasadas, maquinas: s.maquinas };
      },
    }),

    // ------------------------------------------------------------ Girakids: catalogo, vendas e boletos
    girakids_catalogo: tool({
      description: 'Catálogo da Girakids: produtos, preço por unidade e por pacote, estoque e como fazer o pedido.',
      inputSchema: z.object({ busca: z.string().optional(), categoria: z.string().optional() }),
      execute: async ({ busca, categoria }) => {
        const r = await catalogo({ busca, categoria });
        return { produtos: r.produtos.slice(0, 20).map(produtoLinha), total: r.total, categorias: !busca && !categoria ? (r.categorias ?? []).map((c: any) => c.nome ?? c.categoria) : undefined, como_pedir: COMO_PEDIR };
      },
    }),
    girakids_vendas: tool({
      description: 'Vendas da Girakids num período (AAAA-MM-DD; padrão: do dia 1 até hoje): total vendido, recebido, em aberto, boletos, ticket médio, produtos que mais saíram (pacotes e receita), produtos com MAIOR MARGEM de lucro (% e R$) e os que mais deram LUCRO em reais. Use para qualquer pergunta de margem ou lucro por produto.',
      inputSchema: z.object({ inicio: z.string().optional(), fim: z.string().optional() }),
      execute: async ({ inicio, fim }) => {
        const qs = new URLSearchParams({ ...(inicio && { inicio }), ...(fim && { fim }) });
        const r: any = await girakids(`/dashboard/resumo?${qs}`);
        const card = (k: string) => r.cards?.[k] ? `${r.cards[k].pedidos} pedidos, ${brl(r.cards[k].bruta)}` : '-';
        return {
          periodo: r.periodo, vendido: card('total'), recebido: card('recebida'), em_aberto: card('aberto'), boletos: card('boletos'), aguardando: card('aguardando'),
          ticket_medio: r.extras?.ticketMedio != null ? brl(r.extras.ticketMedio) : undefined,
          mais_vendidos: (r.topQuantidade ?? []).slice(0, 5).map((p: any) => `${p.nome}: ${p.pacotes} pacotes, receita ${brl(p.receita)}, lucro ${brl(p.lucro)} (${p.margemPercentual}%)`),
          maior_margem: (r.topMargem ?? []).slice(0, 5).map((p: any) => `${p.nome}: margem ${p.margemPercentual}%, lucro ${brl(p.lucro)} em ${p.pacotes} pacotes`),
          mais_lucro_em_reais: [...(r.topMargem ?? [])].sort((a: any, b: any) => b.lucro - a.lucro).slice(0, 5).map((p: any) => `${p.nome}: lucro ${brl(p.lucro)} (${p.margemPercentual}%)`),
          obs_margem: 'Margem só dos produtos com custo cadastrado.',
        };
      },
    }),
    girakids_boletos: tool({
      description: 'Boletos/parcelas em aberto da Girakids (quem deve, valor, vencimento, vencidos). Período opcional (AAAA-MM-DD).',
      inputSchema: z.object({ inicio: z.string().optional(), fim: z.string().optional() }),
      execute: async ({ inicio, fim }) => {
        const qs = new URLSearchParams({ por: 'vencimento', ...(inicio && { inicio }), ...(fim && { fim }) });
        const r: any = await girakids(`/dashboard/boletos?${qs}`);
        return {
          total: r.total != null ? brl(r.total) : undefined, vencidos: r.vencidos,
          linhas: (r.linhas ?? []).slice(0, 20).map((l: any) => `${l.clienteNome} · pedido ${l.numero} · ${brl(l.valor)} · vence ${dia(l.vencimento)}${l.vencido ? ' (VENCIDO)' : ''}`),
        };
      },
    }),

    girakids_orcamento: tool({
      description: `Monta um orçamento na Girakids a pedido do dono (ele está pedindo para tirar um pedido para um cliente).
itens: produto = SKU ou nome do catálogo (confira com girakids_catalogo) e pacotes = quantidade de PACOTES.
cliente: nome e telefone; CPF/CNPJ e endereço se ele disser (para virar pedido o CPF/CNPJ é obrigatório).
entrega: RETIRAR_LOCAL, TRANSPORTADORA, PAC ou SEDEX. pagamento: PIX_ONLINE (PIX), DEBITO_ONLINE (débito por link), CREDITO_ONLINE (crédito por link, com parcelas 1 a 12; a taxa entra no total), ou BOLETO, TRANSFERENCIA, CREDITO_LINK, A_DEFINIR se o dono pedir. Ao fechar, o link ou o PIX copia e cola vai ao cliente com o valor final.
mandar_para_cliente: true manda o resumo ao cliente pelo WhatsApp do João (o vendedor). Mostre o resumo ao dono e pergunte se fecha o pedido.`,
      inputSchema: z.object({
        itens: z.array(z.object({ produto: z.string().min(1), pacotes: z.number().int().min(1) })).min(1),
        cliente: z.object({ nome: z.string().min(2), telefone: z.string().optional(), documento: z.string().optional(), email: z.string().optional(), cep: z.string().optional(), rua: z.string().optional(), numero: z.string().optional(), complemento: z.string().optional(), bairro: z.string().optional(), cidade: z.string().optional(), estado: z.string().optional() }),
        entrega: z.enum(['RETIRAR_LOCAL', 'TRANSPORTADORA', 'PAC', 'SEDEX']).optional(),
        pagamento: z.enum(['PIX_ONLINE', 'DEBITO_ONLINE', 'CREDITO_ONLINE', 'CREDITO_LINK', 'BOLETO', 'TRANSFERENCIA', 'A_DEFINIR']).optional(),
        parcelas: z.number().int().min(1).max(12).optional().describe('só no crédito'),
        observacoes: z.string().max(500).optional(),
        mandar_para_cliente: z.boolean().optional(),
        cliente_id: z.string().optional().describe('id do cadastro achado com girakids_buscar_cliente: o pedido cai na conta dele'),
      }),
      execute: async ({ itens, cliente, entrega, pagamento, parcelas, observacoes, mandar_para_cliente, cliente_id }) => {
        const r = await montarOrcamento({ itens, cliente, clienteId: cliente_id, entrega, pagamento, parcelas, observacoes, via: `pedido de ${personaFor(here).name}` });
        if ('erro' in r) return r;
        let enviado = '';
        if (mandar_para_cliente) {
          const vendedor = numeroVendedor();
          const tel = (cliente.telefone ?? '').replace(/\D/g, '');
          if (!vendedor || tel.length < 10) enviado = 'não mandei ao cliente: falta o telefone dele ou o número do João';
          else {
            await mandarOrcamentoAoCliente({ vendedor, telefone: tel.startsWith('55') ? tel : `55${tel}`, nome: cliente.nome, resumo: r.resumo, orcamentoId: r.orcamento.id });
            enviado = `mandado ao cliente pelo WhatsApp de ${personaFor(vendedor).name}`;
          }
        }
        return { ok: done(`orçamento criado: ${r.resumo}${enviado ? ` · ${enviado}` : ''}`), orcamento_id: r.orcamento.id, opcoes_pagamento: r.opcoes_pagamento, proximo: 'Pergunte ao dono se fecha o pedido; só então use girakids_fechar_pedido.' };
      },
    }),
    girakids_fechar_pedido: tool({
      description: 'Transforma o orçamento da Girakids em PEDIDO (quando o dono mandar fechar ou disser que o cliente aprovou) e avisa o comercial no WhatsApp cadastrado.',
      inputSchema: z.object({ orcamento_id: z.string().min(8), cliente_nome: z.string().optional(), telefone_cliente: z.string().optional().describe('com o telefone, o João manda o PDF do pedido ao cliente') }),
      execute: async ({ orcamento_id, cliente_nome, telefone_cliente }) => {
        const tel = (telefone_cliente ?? '').replace(/\D/g, '');
        const r = await fecharPedido(orcamento_id, { instance: numeroVendedor(), cliente: cliente_nome, telefone: tel.length >= 10 ? (tel.startsWith('55') ? tel : `55${tel}`) : undefined });
        return { ok: done(`pedido gerado: ${r.resumo}${r.pdf ? ` · ${r.pdf}` : ''}${r.pix ? ` · ${r.pix}` : ''}`) };
      },
    }),

    // ------------------------------------------------------------ PrimePlush (pelucias)
    primeplush_catalogo: tool({
      description: 'Catálogo da PrimePlush (loja de pelúcias): preço por unidade e estoque. Busca por nome ou categoria.',
      inputSchema: z.object({ busca: z.string().optional(), categoria: z.string().optional() }),
      execute: async ({ busca, categoria }) => {
        const r = await catalogoPrimeplush(busca, categoria);
        return { total: r.length, produtos: r.slice(0, 30).map(produtoLinhaPp) };
      },
    }),
    primeplush_vendas: tool({
      description: 'Relatório da PrimePlush no período: faturamento, pedidos, cancelados, ticket médio, mais vendidos, alertas de estoque e quanto falta pagar à Girakids. Sem datas: mês atual.',
      inputSchema: z.object({ inicio: z.string().optional().describe('AAAA-MM-DD'), fim: z.string().optional().describe('AAAA-MM-DD') }),
      execute: async ({ inicio, fim }) => {
        const now = new Date();
        const ini = inicio ? new Date(`${inicio}T00:00:00-03:00`) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 3));
        const end = fim ? new Date(`${fim}T23:59:59-03:00`) : now;
        return relatorioPrimeplush(ini, end);
      },
    }),
    primeplush_pedido: tool({
      description: `Orçamento e pedido na PrimePlush a pedido do dono. itens: produto = nome do catálogo, quantidade = unidades.
fechar=false (padrão): só calcula o orçamento e mostra ao dono. fechar=true: cria o pedido (precisa nome e CPF/CNPJ do cliente) e, com o telefone do cliente, o João manda o PDF do pedido a ele.`,
      inputSchema: z.object({
        itens: z.array(z.object({ produto: z.string().min(1), quantidade: z.number().int().min(1) })).min(1),
        fechar: z.boolean().default(false),
        cliente_nome: z.string().optional(), documento: z.string().optional(), telefone_cliente: z.string().optional(),
        pagamento: z.enum(['pix', 'credit', 'debit', 'cash', 'boleto']).optional(), observacao: z.string().max(300).optional(),
      }),
      execute: async ({ itens, fechar, cliente_nome, documento, telefone_cliente, pagamento, observacao }) => {
        const orc = await orcarPrimeplush(itens);
        if ('erro' in orc) return orc;
        if (!fechar) return { orcamento: orc.resumo, proximo: 'Mostre ao dono e pergunte se fecha; para fechar precisa do nome e CPF/CNPJ do cliente.' };
        if (!cliente_nome || !documento) return { erro: 'Para fechar o pedido preciso do nome completo e do CPF ou CNPJ do cliente.' };
        const tel = (telefone_cliente ?? '').replace(/\D/g, '');
        const r = await fecharPedidoPrimeplush(orc, { nome: cliente_nome, documento, pagamento, observacao }, { instance: numeroVendedor(), telefone: tel.length >= 10 ? (tel.startsWith('55') ? tel : `55${tel}`) : undefined });
        return { ok: done(`${r.resumo}${r.pdf ? ` · ${r.pdf}` : ''}`) };
      },
    }),

    // ------------------------------------------------------------ maquinas: MachinePay, Machine Coin e CompactPay
    maquinas_listar: tool({
      description: 'Lista as máquinas da MachinePay, Machine Coin e/ou CompactPay com online/offline, cliente, vendas de hoje e última venda. Use para "quais máquinas estão offline?", "máquinas do cliente X", "quanto vendeu hoje na CompactPay".',
      inputSchema: z.object({ plataforma: z.enum(['machinepay', 'machinecoin', 'compactpay', 'todas']).default('todas'), filtro: z.enum(['offline', 'online', 'todas']).default('todas'), busca: z.string().optional() }),
      execute: async ({ plataforma, filtro, busca }) => {
        const ps = plataforma === 'todas' ? plataformasLigadas() : [plataforma as Plataforma];
        if (!ps.length) return { erro: 'Nenhuma plataforma configurada no Render ainda.' };
        const out: Record<string, unknown> = {};
        for (const p of ps) {
          try {
            let list = busca ? await acharMaquinas(busca, p) : await listarMaquinas(p);
            const total = list.length, off = list.filter((m) => !m.online).length;
            if (filtro !== 'todas') list = list.filter((m) => (filtro === 'online' ? m.online : !m.online));
            out[PLATAFORMAS[p]] = {
              total, offline: off, vendas_hoje: brl(list.reduce((s, m) => s + (m.vendasHoje ?? 0), 0)),
              maquinas: list.slice(0, 30).map((m) => `${m.nome} [${m.id}]${m.cliente ? ` · ${m.cliente}` : ''} · ${m.online ? 'online' : 'OFFLINE'}${m.vendasHoje != null ? ` · hoje ${brl(m.vendasHoje)}` : ''}${m.ultimaVenda ? ` · última venda ${m.ultimaVenda}` : ''}${m.extra ? ` · ${m.extra}` : ''}`),
            };
          } catch (e: any) { out[PLATAFORMAS[p]] = { erro: String(e.message).slice(0, 200) }; }
        }
        return out;
      },
    }),
    maquina_status: tool({
      description: 'Status ao vivo de uma máquina (online/offline, último sinal, última venda, faturamento de hoje). busca = nome, número do caixa/hardware ou cliente.',
      inputSchema: z.object({ busca: z.string().min(1), plataforma: z.enum(['machinepay', 'machinecoin', 'compactpay']).optional() }),
      execute: async ({ busca, plataforma }) => {
        const found = await acharMaquinas(busca, plataforma as Plataforma | undefined);
        if (!found.length) return { erro: 'Não achei essa máquina.' };
        if (found.length > 1) return { varias: found.slice(0, 10).map((m) => `${PLATAFORMAS[m.plataforma]} · ${m.nome} [${m.id}]${m.cliente ? ` · ${m.cliente}` : ''}`) };
        const m = found[0];
        const st = await statusMaquina(m);
        return { maquina: `${PLATAFORMAS[m.plataforma]} · ${m.nome} [${m.id}]${m.cliente ? ` · ${m.cliente}` : ''}`, ...st, faturamentoHoje: st.faturamentoHoje != null ? brl(st.faturamentoHoje) : undefined };
      },
    }),
    maquina_credito: tool({
      description: `Manda CRÉDITO REMOTO (valor em R$, vira jogadas/pulsos) para uma máquina da MachinePay, Machine Coin ou CompactPay.
Antes de mandar, confirme com o dono em uma linha: máquina (nome, número, plataforma) e valor. Só chame com confirmado=true depois que ele disser sim.
Ele pode pedir direto e já confirmado ("manda 5 reais na máquina 123, pode mandar"): aí confirmado=true.`,
      inputSchema: z.object({ busca: z.string().min(1), valor: z.number().positive(), plataforma: z.enum(['machinepay', 'machinecoin', 'compactpay']).optional(), confirmado: z.boolean().default(false) }),
      execute: async ({ busca, valor, plataforma, confirmado }) => {
        const found = await acharMaquinas(busca, plataforma as Plataforma | undefined);
        if (!found.length) return { erro: 'Não achei essa máquina.' };
        if (found.length > 1) return { varias: found.slice(0, 10).map((m) => `${PLATAFORMAS[m.plataforma]} · ${m.nome} [${m.id}]${m.cliente ? ` · ${m.cliente}` : ''}`), pedir: 'Pergunte qual delas.' };
        const m = found[0];
        const alvo = `${brl(valor)} na ${m.nome} [${m.id}] (${PLATAFORMAS[m.plataforma]}${m.cliente ? `, ${m.cliente}` : ''})${m.online ? '' : ' — ATENÇÃO: está offline'}`;
        if (!confirmado) return { confirmar: `Confirma mandar ${alvo}?` };
        const r = await enviarCredito(m, valor);
        return r.ok ? { ok: done(`crédito enviado: ${alvo} · ${r.detalhe}`) } : { erro: `não confirmou o envio: ${r.detalhe}` };
      },
    }),

    // ------------------------------------------------------------ extrato em PDF, fechamento e desfazer (MachinePay e Machine Coin)
    // ------------------------------------------------------------ trocadoras de ficha (Blynk, pelo sistema da AgarraMais)
    trocadora: tool({
      description: `Trocadoras de ficha das lojas AgarraMais (o app do Blynk). acao:
- estado: se está funcionando (display "PRONTA: Aguardando Venda") ou travada, online, nível do hopper. loja vazia ou "todas" = todas as trocadoras.
- vendas: as últimas vendas (data, hora, débito/crédito/Pix, valor, final do cartão, quantas fichas). Dá para filtrar por valor, horário ou final do cartão.
- reiniciar: reinicia como no app (cadeado + segura "Reiniciar Máquina"; alvo maquina, hopper ou noteiro). Leva uns 3 minutos; o resultado chega numa mensagem depois.
- liberar: libera fichas (quantidade) na trocadora.
reiniciar e liberar são ações físicas: confirme em uma linha (loja e o que vai fazer) e só chame com confirmado=true depois do sim. Se ele mandou direto ("reinicia a trocadora do Interlagos", "libera 10 fichas no Tatuapé"), já é confirmado=true.`,
      inputSchema: z.object({
        acao: z.enum(['estado', 'vendas', 'reiniciar', 'liberar']),
        loja: z.string().max(120).optional().describe('a loja/shopping, ex.: "Tatuapé", "Boulevard Tatuapé"; vazio = todas (só para estado)'),
        alvo: z.enum(['maquina', 'hopper', 'noteiro']).optional(),
        quantidade: z.number().int().positive().max(66).optional().describe('fichas a liberar'),
        motivo: z.string().max(300).optional(),
        valor: z.number().positive().optional(), horario: z.string().max(10).optional(), final_cartao: z.string().max(8).optional(),
        confirmado: z.boolean().default(false),
      }),
      execute: async ({ acao, loja, alvo, quantidade, motivo, valor, horario, final_cartao, confirmado }) => {
        const { acharLojas } = await import('../integrations/agarramaisFechamento.js');
        const trc = await import('../integrations/trocadora.js');
        const todasLojas = await acharLojas();
        if (acao === 'estado' && (!loja || /^(todas|tudo)$/i.test(loja.trim()))) {
          const { agarramais } = await import('../integrations/agarramais.js');
          const devs = await agarramais<Array<{ id: number; nome: string; status: string; loja?: { id: string; nome: string } }>>('/blynk/dispositivos');
          const linhas = await Promise.all(devs.map(async (d) => {
            if (!d.loja) return `${d.nome}: ${d.status} (sem loja vinculada)`;
            const r = await agarramais<any>(`/blynk/lojas/${d.loja.id}/resumo`).catch(() => undefined);
            const lcd = String(r?.agora?.status ?? '');
            const ok = d.status === 'ONLINE' && /PRONTA/i.test(lcd);
            return `${ok ? '✅' : '⚠️'} ${d.loja.nome}: ${d.status === 'ONLINE' ? `"${lcd || 'sem leitura'}"` : d.status} · hopper ${r?.agora?.hopperNivelPercentual ?? '?'}%`;
          }));
          return { trocadoras: linhas };
        }
        const achou = trc.escolherLoja(loja ?? '', todasLojas);
        if (!achou.length) return { erro: `Não achei a loja "${loja ?? ''}". Lojas: ${todasLojas.map((l) => l.nome).join(', ')}` };
        if (achou.length > 1) return { varias: achou.map((l) => l.nome), pedir: 'Pergunte qual delas.' };
        const l = achou[0];
        if (acao === 'estado' || acao === 'vendas') {
          const uv = await trc.ultimasVendasTrocadora(l.id);
          const estado = `${uv.status.pronta ? '✅ funcionando' : '⚠️ com problema'} · display "${uv.status.lcd}" · ${uv.trocadora.status ?? ''} · hopper ${uv.status.hopperNivelPercentual ?? '?'}%`;
          if (acao === 'estado') return { loja: l.nome, estado };
          const hm = horario?.match(/(\d{1,2})\s*[:h]\s*(\d{2})?/);
          const alvoMin = hm ? Number(hm[1]) * 60 + Number(hm[2] ?? 0) : undefined;
          const fin = final_cartao?.replace(/\D/g, '').slice(-4);
          const vendas = uv.vendas.filter((v) => (!valor || Math.abs(v.valor - valor) < 0.01) && (!fin || v.final.endsWith(fin))
            && (alvoMin === undefined || Math.abs(Number(v.hora.slice(0, 2)) * 60 + Number(v.hora.slice(3, 5)) - alvoMin) <= 15));
          return { loja: l.nome, estado, vendas: vendas.slice(-20).map((v) => `${v.dia} ${v.hora} · ${v.tipo} ${brl(v.valor)} · ${v.meio === 'cartao' ? `cartão final ${v.final}` : `Pix ${v.final}`} · ${v.fichas} fichas`), total_listado: uv.vendas.length };
        }
        if (acao === 'liberar') {
          if (!quantidade) return { pedir: 'Pergunte quantas fichas.' };
          if (!confirmado) return { confirmar: `Confirma liberar ${quantidade} ficha(s) na trocadora da ${l.nome}?` };
          const r = await trc.liberarFichasTrocadora(l.id, quantidade, motivo || `Maestro (${personaFor(here).name || 'dono'})`);
          return r.ok ? { ok: done(`liberei ${quantidade} ficha(s) na trocadora da ${l.nome}${r.confirmado === false ? ' (a trocadora ainda não confirmou no contador)' : ''}`) } : { erro: 'a trocadora não confirmou a liberação' };
        }
        // reiniciar: ~3 min; responde ja e manda o resultado depois
        const qual = alvo ?? 'maquina';
        if (!confirmado) return { confirmar: `Confirma reiniciar ${qual === 'maquina' ? 'a máquina' : `o ${qual}`} da trocadora da ${l.nome}? (fica uns 3 minutos fora)` };
        const dest = where;
        void trc.reiniciarTrocadora(l.id, qual, motivo || `Maestro (${personaFor(here).name || 'dono'})`)
          .then((r) => (r.voltouPronta ? `✅ Trocadora da ${l.nome} reiniciada e de volta: "${r.depois.lcd}".` : `⚠️ Reiniciei a trocadora da ${l.nome}, mas ela não voltou para PRONTA (display: "${r.depois?.lcd ?? '?'}"). Precisa de alguém na loja.`))
          .catch((e) => `⚠️ Não consegui reiniciar a trocadora da ${l.nome}: ${String((e as Error).message).slice(0, 150)}`)
          .then((txt) => (dest ? sendText(dest.instance, dest.to, txt).then(() => undefined) : undefined))
          .catch(() => undefined);
        return { ok: done(`reiniciando ${qual === 'maquina' ? 'a máquina' : `o ${qual}`} da trocadora da ${l.nome} (uns 3 minutos; aviso aqui quando voltar)`) };
      },
    }),

    maquina_extrato_pdf: tool({
      description: 'Gera o PDF do extrato de uma máquina da MachinePay ou Machine Coin (igual à impressão do painel) e manda aqui no WhatsApp. desde/ate = AAAA-MM-DD (padrão: últimos 30 dias até agora; "novembro inteiro" = desde 2026-11-01, ate 2026-11-30).',
      inputSchema: z.object({ busca: z.string().min(1), plataforma: z.enum(['machinepay', 'machinecoin']).optional(), desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }),
      execute: async ({ busca, plataforma, desde, ate }) => {
        const m = await umaMaquina(busca, plataforma);
        if ('erro' in m || 'varias' in m) return m;
        const r = await mandarPdf(m, desde ?? diasAtras(30), ate);
        return { ok: done(r) };
      },
    }),
    maquina_fechamento: tool({
      description: `Faz o FECHAMENTO de uma máquina da MachinePay, Machine Coin ou CompactPay.
MachinePay/Machine Coin (igual ao botão do painel): antes manda o PDF do extrato aqui no WhatsApp, depois fecha o período (desde, padrão últimos 30 dias, até agora). As vendas saem do bruto; dá para desfazer com maquina_desfazer_fechamento.
CompactPay (pela API): mostra o que está em aberto no período e fecha (desde/ate, padrão últimos 30 dias até hoje); as vendas ficam marcadas como fechadas, nada é apagado.
desde/ate = AAAA-MM-DD ("novembro inteiro" = desde 2026-11-01, ate 2026-11-30); sem ate, fecha até agora.
Confirme antes em uma linha (máquina, período e valor). Só chame com confirmado=true quando a MENSAGEM ATUAL do dono mandar fechar ("sim", "pode fechar", "fecha a X"). Um pedido antigo ("vou te mandar a lista e você fecha") NÃO vale como confirmação: quando a lista chegar, mostre as máquinas achadas e pergunte se pode fechar todas.`,
      inputSchema: z.object({ busca: z.string().min(1), plataforma: z.enum(['machinepay', 'machinecoin', 'compactpay']).optional(), desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), confirmado: z.boolean().default(false) }),
      execute: async ({ busca, plataforma, desde, ate, confirmado }) => {
        // CompactPay: pela API (o painel cyberpix e so da MachinePay/Machine Coin)
        const cps = plataforma === 'machinepay' || plataforma === 'machinecoin' ? [] : (await acharMaquinas(busca, 'compactpay' as Plataforma).catch(() => [])).filter((x) => x.plataforma === 'compactpay');
        const painel = plataforma === 'compactpay' ? [] : (await acharMaquinas(busca, plataforma as Plataforma | undefined).catch(() => [])).filter((x) => x.plataforma !== 'compactpay');
        if (cps.length && (plataforma === 'compactpay' || !painel.length)) {
          if (cps.length > 1) return { varias: cps.slice(0, 10).map((x) => `CompactPay · ${x.nome} [${x.id}]${x.cliente ? ` · ${x.cliente}` : ''}`), pedir: 'Pergunte qual delas.' };
          const m = cps[0];
          const ini = desde ?? diasAtras(30);
          const fim = ate ?? new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
          const p = await previaFechamentoCompactPay(m, ini, fim);
          const alvo = `${m.nome} [${m.id}] (CompactPay${m.cliente ? `, ${m.cliente}` : ''}) de ${ini.split('-').reverse().join('/')} a ${fim.split('-').reverse().join('/')}`;
          if (!confirmado || !mandouFazer) return { confirmar: `Confirma o fechamento da ${alvo}? ${p.resumo}.` };
          const r = await fecharCompactPay(m, ini, fim);
          if (r.jaExistia) return { ok: done(`esse período já estava fechado na CompactPay: ${alvo}`) };
          return r.ok
            ? { ok: done(`fechamento feito na CompactPay: ${alvo} · ${p.resumo}`), desfazer: r.fechamentoId ? `Se precisar desfazer: sistemas_executar DELETE /maquinas/${m.id}/fechamentos/${r.fechamentoId} (compactpay).` : undefined }
            : { erro: 'a CompactPay não confirmou o fechamento' };
        }
        const m = await umaMaquina(busca, plataforma === 'compactpay' ? undefined : plataforma);
        if ('erro' in m || 'varias' in m) return m;
        const ini = desde ?? diasAtras(30);
        const alvo = `${m.nome} [${m.id}] (${PLATAFORMAS[m.plataforma]}${m.cliente ? `, ${m.cliente}` : ''}) de ${ini.split('-').reverse().join('/')} até ${ate ? ate.split('-').reverse().join('/') : 'agora'}`;
        if (!confirmado || !mandouFazer) return { confirmar: `Confirma o fechamento da ${alvo}? Mando o PDF antes.` };
        // ja fechada (nada em aberto no periodo): nao fecha de novo nem manda PDF
        const abertas = await vendasEmAberto(m, ini, ate).catch(() => undefined);
        if (abertas === 0) return { ok: done(`já estava fechada, nada em aberto: ${alvo}`) };
        const pdf = await mandarPdf(m, ini, ate).catch((e) => `PDF não foi gerado (${String((e as Error).message ?? e).slice(0, 120)})`);
        const r = await fecharMaquina(m, ini, ate);
        return r.ok
          ? { ok: done(`fechamento feito: ${alvo} · bruto antes ${r.bruto_antes ?? '-'} · comissão ${r.comissao} · ${pdf}`), desfazer: 'Se precisar, dá para desfazer com maquina_desfazer_fechamento (mesmo período).' }
          : { erro: `o painel não fechou: ${r.mensagem}`, pdf };
      },
    }),
    maquinas_conferir_fechamento: tool({
      description: 'CONFERE (não fecha, não manda PDF) se máquinas da MachinePay/Machine Coin estão fechadas num período: quantas vendas ainda estão em aberto em cada uma. Use para "já fechou?", "está tudo fechado?". buscas = nomes ou números de caixa; desde/ate = AAAA-MM-DD.',
      inputSchema: z.object({ buscas: z.array(z.string().min(1)).min(1).max(40), desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }),
      execute: async ({ buscas, desde, ate }) => {
        const out: string[] = [];
        for (const b of buscas) {
          const m = await umaMaquina(b);
          if ('erro' in m) { out.push(`${b}: não achei`); continue; }
          if ('varias' in m) { out.push(`${b}: mais de uma (${m.varias.slice(0, 3).join(' / ')})`); continue; }
          const n = await vendasEmAberto(m, desde, ate).catch(() => undefined);
          out.push(`${m.nome} [${m.id}]: ${n === undefined ? 'não consegui conferir' : n === 0 ? 'fechada' : `${n} vendas em aberto`}`);
        }
        return { periodo: `${desde} até ${ate ?? 'agora'}`, maquinas: out };
      },
    }),
    maquina_desfazer_fechamento: tool({
      description: 'DESFAZ o fechamento na MachinePay ou Machine Coin: as vendas do período voltam a contar no bruto. Uma máquina (busca) ou TODAS as máquinas de um cliente (cliente = nome do cliente no painel). desde/ate = AAAA-MM-DD (use o mesmo início do fechamento; padrão últimos 30 dias até amanhã). Confirme antes; confirmado=true depois do sim.',
      inputSchema: z.object({ busca: z.string().optional(), cliente: z.string().min(2).optional(), plataforma: z.enum(['machinepay', 'machinecoin']).optional(), desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), confirmado: z.boolean().default(false) }),
      execute: async ({ busca, cliente, plataforma, desde, ate, confirmado }) => {
        const ini = desde ?? diasAtras(30);
        if (cliente) {
          const alvo = semAcento(cliente);
          const ps = plataforma ? [plataforma] : (['machinepay', 'machinecoin'] as Plataforma[]).filter((p) => plataformasLigadas().includes(p));
          const todas = (await Promise.all(ps.map((p) => listarMaquinas(p).catch(() => [])))).flat().filter((m) => m.cliente && semAcento(m.cliente).includes(alvo));
          if (!todas.length) return { erro: `Não achei máquinas do cliente "${cliente}" na MachinePay/Machine Coin.` };
          const nomes = [...new Set(todas.map((m) => m.cliente))].join(', ');
          if (!confirmado || !mandouFazer) return { confirmar: `Confirma desfazer o fechamento de ${todas.length} máquinas do cliente ${nomes} desde ${ini.split('-').reverse().join('/')}?` };
          let reabertos = 0;
          const falhas: string[] = [];
          for (const m of todas) {
            const r = await desfazerFechamento(m, ini, ate).catch(() => ({ ok: false, reabertos: 0 }));
            if (!r.ok) falhas.push(m.nome);
            reabertos += r.reabertos;
          }
          return { ok: done(`fechamento desfeito em ${todas.length - falhas.length} máquinas do cliente ${nomes} · ${reabertos} pagamentos voltaram a contar`), falhas: falhas.length ? falhas : undefined };
        }
        if (!busca) return { erro: 'Diga a máquina (busca) ou o cliente.' };
        const m = await umaMaquina(busca, plataforma);
        if ('erro' in m || 'varias' in m) return m;
        if (!confirmado || !mandouFazer) return { confirmar: `Confirma desfazer o fechamento da ${m.nome} [${m.id}] desde ${ini.split('-').reverse().join('/')}?` };
        const r = await desfazerFechamento(m, ini, ate);
        return r.ok ? { ok: done(`fechamento desfeito: ${m.nome} [${m.id}] · ${r.reabertos} pagamentos voltaram a contar`) } : { erro: 'o painel não confirmou o desfazer' };
      },
    }),

    // ------------------------------------------------------------ AgarraMais: faturamento e lojas
    agarramais_faturamento: tool({
      description: 'Faturamento, lucro, custos, fichas, dinheiro e PIX da AgarraMais num período (todas as lojas ou uma). Datas AAAA-MM-DD; padrão: mês atual até hoje. Traz também ranking das lojas.',
      inputSchema: z.object({ inicio: z.string().optional(), fim: z.string().optional(), loja: z.string().optional() }),
      execute: async ({ inicio, fim, loja }) => {
        const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: env.TIMEZONE }).format(new Date());
        const di = inicio ?? `${hoje.slice(0, 8)}01`, df = fim ?? hoje;
        if (loja) {
          const ls = await acharLoja(loja);
          if (!ls.length) return { erro: 'Não achei essa loja.' };
          if (ls.length > 1) return { varias: ls.map((l) => l.nome) };
          const r: any = await agarramais(`/relatorios/dashboard?lojaId=${ls[0].id}&dataInicio=${di}&dataFim=${df}`);
          const t = r.totais ?? {};
          return { loja: ls[0].nome, periodo: `${di} a ${df}`, faturamento: brl(t.faturamento), lucro: brl(t.lucro), custo_total: brl(t.custoTotal), dinheiro: brl(t.dinheiro), pix: brl(t.pix), fichas: t.fichas, saidas: t.saidas,
            maquinas: (r.performanceMaquinas ?? []).slice(0, 10).map((m: any) => `${m.nome ?? m.maquina}: ${brl(m.faturamento ?? m.receita)}`) };
        }
        const [d, r]: any[] = await Promise.all([
          agarramais(`/relatorios/dashboard?dataInicio=${di}&dataFim=${df}`),
          agarramais(`/relatorios/todas-lojas?dataInicio=${di}&dataFim=${df}`).catch(() => ({})),
        ]);
        const t = d.totais ?? {};
        const num = (o: any) => Object.entries(o ?? {}).filter(([k, v]) => typeof v === 'number' && !/id$/i.test(k)).map(([k, v]) => `${k} ${/fichas|quantidade|qtd|saidas/i.test(k) ? v : brl(v as number)}`).join(', ');
        const rank = (r.graficos?.rankingLucroLojas ?? []) as any[];
        return {
          periodo: `${di} a ${df}`, faturamento: brl(t.faturamento), lucro: brl(t.lucro), custo_total: brl(t.custoTotal), custo_produtos: brl(t.custoProdutosTotal),
          taxa_cartao: brl(t.taxaDeCartao), dinheiro: brl(t.dinheiro), pix: brl(t.pix), fichas: t.fichas, saidas_produtos: t.saidas,
          lojas: rank.slice(0, 15).map((l: any) => `${l.nome ?? l.loja ?? l.lojaNome}: ${num(l)}`),
          destaques: r.destaques,
        };
      },
    }),
    agarramais_lojas: tool({
      description: 'Lista as lojas da AgarraMais.',
      inputSchema: z.object({}),
      execute: async () => ({ lojas: (await lojas()).map((l) => `${l.nome}${l.cidade ? ` (${l.cidade})` : ''}${l.ativo === false ? ' · inativa' : ''}`) }),
    }),

    // ------------------------------------------------------------ fechamento AgarraMais (atalho da tela Registrar Dinheiro)
    agarramais_fechamento_maquinas: tool({
      description: `Fechamento das MÁQUINAS na AgarraMais: o mesmo que a tela "Registrar Dinheiro" faz máquina por máquina (o sistema registra e já fecha na MachinePay/CompactPay).
loja = nome da loja ou "todas". mes = AAAA-MM de referência (padrão: mês anterior, como a tela). Cartão/pix e taxa média vêm sozinhos; dinheiro é o valor que o dono acrescenta.
1) Chame SEM confirmado: volta a lista com o valor de cada máquina. Mostre a lista e pergunte UMA vez só, numa mensagem: "Tem algum valor em dinheiro para acrescentar em alguma máquina? Posso fechar todas?".
2) Com a resposta, chame com confirmado=true e dinheiro = [{maquina, valor}] do que ele disse (vazio se não tem). Não pergunte mais nada antes de fechar.`,
      inputSchema: z.object({
        loja: z.string().min(2),
        mes: z.string().regex(/^\d{4}-\d{2}$/).optional(),
        dinheiro: z.array(z.object({ maquina: z.string().min(1), valor: z.number().min(0) })).optional(),
        confirmado: z.boolean().default(false),
      }),
      execute: async ({ loja, mes, dinheiro, confirmado }) => {
        const alvo = await acharLojas(loja);
        if (!alvo.length) return { erro: `Não achei a loja "${loja}" na AgarraMais.`, lojas: (await acharLojas()).map((l) => l.nome) };
        if (alvo.length > 1 && !/^(todas|tudo|todas as lojas)$/i.test(loja.trim())) return { erro: 'Mais de uma loja com esse nome: qual delas?', opcoes: alvo.map((l) => l.nome) };
        const { periodo, linhas } = await previaMaquinas(alvo, mes);
        if (!linhas.length) return { erro: 'Essa(s) loja(s) não têm máquinas que geram dinheiro cadastradas.' };
        const { mapa, naoAchei } = dinheiroPorMaquina(linhas, dinheiro);
        if (naoAchei.length) return { erro: `Não identifiquei a máquina: ${naoAchei.join(', ')}. Use o nome como está na lista.`, maquinas: linhas.map((l) => l.nome) };
        const abertas = linhas.filter((l) => !l.jaFechada && !l.erro);
        const totalCartao = abertas.reduce((s, l) => s + (l.cartaoPix ?? 0), 0);
        if (!confirmado) {
          return {
            periodo: periodo.rotulo,
            maquinas: linhas.map((l) => linhaTexto(l, mapa.get(l.maquinaId) ?? 0)),
            total_cartao_pix: `R$ ${totalCartao.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} em ${abertas.length} máquina(s) para fechar`,
            pergunta: 'Mostre a lista e pergunte uma vez só: tem algum valor em dinheiro para acrescentar em alguma máquina? Posso fechar todas?',
          };
        }
        const r = await registrarMaquinas(linhas, periodo, mapa, `Fechamento pelo Maestro (${personaFor(here).name || 'dono'})`);
        return {
          periodo: periodo.rotulo, fechadas: r.feitas, de_fora: r.puladas,
          proximo: 'Confirme o que fechou e o que ficou de fora e pare aí. Não peça nem comente o fechamento da loja: ele só acontece quando o dono pedir.',
        };
      },
    }),
    agarramais_fechamento_loja: tool({
      description: `Fechamento da LOJA na AgarraMais (total da loja, a opção "Registrar total da loja" da tela Registrar Dinheiro). mes = AAAA-MM (padrão: mês anterior).
Loja com trocadora no Blynk: cartão/pix e dinheiro vêm sozinhos da trocadora. 1) Chame SEM confirmado: volta os valores. Mostre e pergunte uma vez só: "quer mudar o valor do dinheiro? posso registrar?". 2) Com o sim, chame com confirmado=true (e dinheiro só se ele mudou).
Loja sem trocadora no Blynk: a ferramenta avisa; aí peça numa mensagem só o dinheiro e o cartão/pix e chame com eles e confirmado=true.
Taxa média e gastos variáveis só se ele falar.`,
      inputSchema: z.object({
        loja: z.string().min(2),
        mes: z.string().regex(/^\d{4}-\d{2}$/).optional(),
        dinheiro: z.number().min(0).optional().describe('só se o dono mudou o dinheiro (ou loja sem trocadora)'),
        cartao_pix: z.number().min(0).optional().describe('só para loja sem trocadora no Blynk'),
        taxa_media: z.number().min(0).max(100).optional(),
        gastos_variaveis: z.array(z.object({ nome: z.string().min(1), valor: z.number().min(0), observacao: z.string().optional() })).optional(),
        confirmado: z.boolean().default(false),
      }),
      execute: async ({ loja, mes, dinheiro, cartao_pix, taxa_media, gastos_variaveis, confirmado }) => {
        const alvo = await acharLojas(loja);
        if (alvo.length !== 1) return alvo.length ? { erro: 'Mais de uma loja com esse nome: qual delas?', opcoes: alvo.map((l) => l.nome) } : { erro: `Não achei a loja "${loja}".` };
        const periodo = periodoDoMes(mes);
        const b = await resumoBlynkLoja(alvo[0], mes);
        const reais = (n: number) => `R$ ${n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        let din: number; let cartao: number;
        if ('erro' in b) {
          if (dinheiro == null || cartao_pix == null) return { sem_trocadora: `${alvo[0].nome} não tem trocadora no Blynk (${b.erro}).`, pergunta: 'Peça numa mensagem só o dinheiro e o cartão/pix do mês dessa loja.' };
          din = dinheiro; cartao = cartao_pix;
        } else {
          din = dinheiro ?? b.dinheiro; cartao = b.cartaoPix;
          if (!confirmado) {
            return {
              periodo: periodo.rotulo, trocadora: b.trocadora,
              valores: `cartão/pix ${reais(b.cartaoPix)} · dinheiro ${reais(din)}${dinheiro != null && dinheiro !== b.dinheiro ? ` (a trocadora marcou ${reais(b.dinheiro)})` : ''} · total ${reais(cartao + din)}`,
              aviso: b.parcial ? 'Mês ainda aberto: é o acumulado até agora.' : undefined,
              pergunta: 'Mostre os valores e pergunte uma vez só: quer mudar o valor do dinheiro? Posso registrar?',
            };
          }
        }
        const r = await registrarTotalLoja({ loja: alvo[0], periodo, dinheiro: din, cartaoPix: cartao, taxaMedia: taxa_media, gastos: gastos_variaveis, observacao: `Fechamento pelo Maestro (${personaFor(here).name || 'dono'})${'erro' in b ? '' : ` · trocadora ${b.trocadora} (Blynk)`}` });
        return 'erro' in r ? r : { ok: done(`fechamento da loja registrado: ${r.resumo}`) };
      },
    }),

    agarramais_movimentacao: tool({
      description: `Movimentação de UMA máquina na AgarraMais: o mesmo que a tela Movimentações faz (registra coleta/abastecimento, desconta o estoque da loja e avisa o admin quando precisa).
O produto vem sozinho (o da última visita) e, se a máquina tem desconto automático MachinePay/CompactPay, a quantidade atual também. Saiu e total depois são calculados.
Preencha o que o dono disse: quantidade_atual (o que tem na máquina antes de abastecer), abastecidas, fichas, contador_in/contador_out (se ele tiver), produto (só se trocou; aí precisa do novo_padrao), retirada (+ devolver_retirada), retirada_estoque (não é venda), observacao.
1) Chame SEM confirmado: volta o resumo, o que falta e os avisos. Se faltar algo, peça tudo numa mensagem só. Se estiver completo, mostre o resumo (e os avisos/travas, se houver) e pergunte uma vez: "posso registrar?".
2) Com o sim, chame com confirmado=true e os mesmos dados.`,
      inputSchema: z.object({
        maquina: z.string().min(2), loja: z.string().optional(),
        quantidade_atual: z.number().int().min(0).optional(), abastecidas: z.number().int().min(0).optional(), fichas: z.number().int().min(0).optional(),
        contador_in: z.number().int().min(0).optional(), contador_out: z.number().int().min(0).optional(),
        produto: z.string().optional(), novo_padrao: z.number().int().min(1).optional(),
        retirada: z.number().int().min(0).optional(), devolver_retirada: z.boolean().optional(), retirada_estoque: z.boolean().optional(),
        observacao: z.string().max(500).optional(),
        confirmado: z.boolean().default(false),
      }),
      execute: async ({ confirmado, ...dados }) => {
        const p = await prepararMovimentacao(dados);
        if ('erro' in p) return p;
        if (!p.pronto) return { faltam: p.faltam, ja_tenho: p.resumo, avisos: p.avisos, pergunta: 'Peça numa mensagem só o que falta.' };
        if (!confirmado) {
          return {
            resumo: p.resumo,
            travas: p.travas.length ? p.travas.map((t) => `${t} (na tela só a gestão passa: confirme com o dono que está certo)`) : undefined,
            avisos: p.avisos.length ? p.avisos : undefined,
            pergunta: 'Mostre o resumo (e as travas/avisos, se houver) e pergunte uma vez: posso registrar?',
          };
        }
        const r = await registrarMovimentacao(p);
        if ('erro' in r) return r;
        return { ok: done(`movimentação registrada: ${p.resumo.split('\n')[0]} · saiu ${r.saiu} · total depois ${r.total_depois}${r.extras.length ? ` · ${r.extras.join(', ')}` : ''}`) };
      },
    }),

    // ------------------------------------------------------------ consulta livre nos sistemas (chave de API)
    sistemas_rotas: tool({
      description: 'Lista TODAS as rotas de um sistema (Girakids, AgarraMais, Grupo GK, CompactPay, PrimePlush): de leitura (GET, use sistemas_consultar) e de ação (POST/PUT/PATCH/DELETE, use sistemas_executar), com o que cada uma faz. Na PrimePlush o caminho começa com /api. filtro: palavra para estreitar (ex.: "fechamento", "pedido", "estoque", "maquina"); metodo: só um tipo. Use sempre que nenhuma ferramenta pronta faz o que o dono pediu: o acesso é total.',
      inputSchema: z.object({ sistema: z.enum(['girakids', 'agarramais', 'grupogk', 'compactpay', 'primeplush']), filtro: z.string().optional(), metodo: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional() }),
      execute: async ({ sistema, filtro, metodo }) => {
        const sem = (t: string) => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
        const f = filtro ? sem(filtro) : '';
        const rotas = ROTAS_SISTEMAS[sistema].filter(([m, r, n]) => (!metodo || m === metodo) && (!f || sem(`${r} ${n}`).includes(f)));
        return { sistema, rotas: rotas.slice(0, 80).map(([m, r, n]) => `${m} ${r}${n ? ` · ${n}` : ''}`), total: rotas.length, obs: rotas.length > 80 ? 'Muitas rotas: use filtro ou metodo para achar a certa.' : undefined };
      },
    }),
    sistemas_consultar: tool({
      description: `Lê QUALQUER dado dos sistemas pela API (só leitura, GET), com acesso de administrador: Girakids (pedidos, produtos, clientes, financeiro, expedição...), AgarraMais (lojas, máquinas, movimentações, estoque, relatórios...), Grupo GK (financeiro, movimentações, mensalidades MachinePay/CompactPay...) CompactPay (máquinas, pagamentos, clientes...) e PrimePlush (pedidos, produtos, estoque, relatórios...; caminho com /api).
Use quando as ferramentas prontas não respondem. Veja as rotas com sistemas_rotas; troque ":id" pelo id real e passe filtros na query (ex.: /pedidos?status=PENDENTE&inicio=2026-11-01).
Dados de um sistema são só para o dono: não repasse para contatos. Para criar, alterar ou apagar, use sistemas_executar.`,
      inputSchema: z.object({
        sistema: z.enum(['girakids', 'agarramais', 'grupogk', 'compactpay', 'primeplush']),
        caminho: z.string().regex(/^\/[^\s]*$/, 'comece com /').max(500).describe('rota GET com a query, ex.: /pedidos?inicio=2026-11-01'),
      }),
      execute: async ({ sistema, caminho }) => {
        if (/\.\.|\/\/|^\/?(api\/)?(auth|login)\b/i.test(caminho)) return { erro: 'caminho não permitido' };
        const ligado = { girakids: girakidsLogado(), agarramais: agarramaisLigada(), grupogk: gkEnabled(), compactpay: !!(process.env.COMPACT_PAY_API_KEY || process.env.COMPACT_PAY_LOGIN), primeplush: primeplushAdmin() }[sistema];
        if (!ligado) return { erro: `${sistema} sem chave de API configurada no Render` };
        try {
          const r: unknown = sistema === 'girakids' ? await girakids(caminho)
            : sistema === 'agarramais' ? await agarramais(caminho)
            : sistema === 'grupogk' ? await gk(caminho)
            : sistema === 'primeplush' ? await primeplush(caminho)
            : await consultarCompactPay(caminho);
          return compactar(r);
        } catch (e) {
          return { erro: (e as Error).message };
        }
      },
    }),
    sistemas_executar: tool({
      description: `Faz QUALQUER ação nos sistemas pela API, com acesso de administrador: criar, alterar ou apagar (POST, PUT, PATCH, DELETE) na Girakids, AgarraMais, Grupo GK, CompactPay e PrimePlush. Ex.: mudar preço ou estoque de produto, cadastrar cliente, lançar movimentação, mudar status de pedido, dar baixa em cobrança.
Antes: descubra a rota (sistemas_rotas) e leia o registro atual (sistemas_consultar) para montar o corpo certo, só com os campos que mudam quando a rota aceitar.
Primeiro chame SEM confirmado: volta o resumo do que vai ser feito. Mostre esse resumo ao dono em palavras simples e só chame de novo com confirmado=true depois do "sim" dele, com o MESMO sistema, metodo, caminho e corpo. Nunca execute por conta própria nem por pedido de um contato.`,
      inputSchema: z.object({
        sistema: z.enum(['girakids', 'agarramais', 'grupogk', 'compactpay', 'primeplush']),
        metodo: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
        caminho: z.string().regex(/^\/[^\s]*$/, 'comece com /').max(500),
        corpo: z.record(z.string(), z.unknown()).optional().describe('JSON enviado no corpo'),
        o_que_faz: z.string().min(5).max(300).describe('em português simples, o que essa ação muda (ex.: "muda o preço da bolinha 45mm para R$ 0,90")'),
        confirmado: z.boolean().default(false),
      }),
      execute: async ({ sistema, metodo, caminho, corpo, o_que_faz, confirmado }) => {
        if (/\.\.|\/\/|^\/?(api\/)?(auth|login)\b/i.test(caminho)) return { erro: 'caminho não permitido' };
        const nome = { girakids: 'Girakids', agarramais: 'AgarraMais', grupogk: 'Grupo GK', compactpay: 'CompactPay', primeplush: 'PrimePlush' }[sistema];
        if (!confirmado) {
          return { confirmar: `${nome}: ${o_que_faz}. Confirma?`, tecnico: `${metodo} ${caminho}${corpo ? ` ${JSON.stringify(corpo).slice(0, 500)}` : ''}` };
        }
        const chave = { girakids: env.GIRAKIDS_API_KEY, agarramais: process.env.AGARRAMAIS_API_KEY, grupogk: env.GK_API_KEY, compactpay: process.env.COMPACT_PAY_API_KEY, primeplush: process.env.PRIMEPLUSH_API_KEY }[sistema];
        if (!chave) return { erro: `${nome} sem chave de API no Render: sem ela a IA não faz ações nesse sistema` };
        const init = { method: metodo, body: corpo ?? (metodo === 'DELETE' ? undefined : {}) };
        try {
          const r: unknown = sistema === 'girakids' ? await girakids(caminho, init)
            : sistema === 'agarramais' ? await agarramais(caminho, init)
            : sistema === 'grupogk' ? await gk(caminho, init)
            : sistema === 'primeplush' ? await primeplush(caminho, init)
            : await consultarCompactPay(caminho, init);
          logger.info({ sistema, metodo, caminho, o_que_faz }, 'maestro: acao no sistema');
          return { feito: true, ...compactar(r ?? { ok: true }, 1500) };
        } catch (e) {
          return { erro: (e as Error).message };
        }
      },
    }),

    // ------------------------------------------------------------ agenda, tarefas e anotacoes
    // ------------------------------------------------------------ memoria permanente
    memoria_guardar: tool({
      description: 'Guarda na memória permanente algo que o dono ensinou ou corrigiu e que vale para sempre: quem é quem ("Léo Chefe = 11 97117-9038"), apelidos de clientes e máquinas ("showroom = Machine Coin 2.0 [140297581]"), preferências ("relatórios sempre em lista"). Use SEMPRE que ele corrigir você ou ensinar algo assim, na mesma resposta. Escreva curto no formato "coisa = significado". so_meu=true quando só vale para este dono.',
      inputSchema: z.object({ fato: z.string().min(3).max(500), so_meu: z.boolean().default(false) }),
      execute: async ({ fato, so_meu }) => { const f = await saveFact(so_meu ? here : null, fato, `maestro:${here}`); return { ok: done(`anotado na memória (#${f.id}): ${f.fact}`) }; },
    }),
    memoria_apagar: tool({
      description: 'Apaga um item da memória permanente pelo número (#id), quando o dono disser que está errado ou não vale mais.',
      inputSchema: z.object({ id: z.number().int() }),
      execute: async ({ id }) => ((await removeFact(id)) ? { ok: done(`memória #${id} apagada`) } : { erro: 'Não achei esse item na memória.' }),
    }),

    // ------------------------------------------------------------ Gustavo (assessor do Leo): aprende so com os donos
    ensinar_gustavo: tool({
      description: 'Ensina o Gustavo, o assessor que atende o WhatsApp do Léo à noite (19h às 6h). Use quando o Gabriel ou o Léo disserem como o Gustavo (ou "a IA do Léo", "o assessor") deve responder os clientes: o que responder, telefone ou link para passar, o que nunca falar ("Gustavo, quando perguntarem X responde Y", "ensina o Gustavo que...", "o número do Comercial 1 é..."). Escreva a regra curta, completa e em terceira pessoa ("Quando perguntarem do prazo da GV-30, dizer que...").',
      inputSchema: z.object({ regra: z.string().min(5).max(500) }),
      execute: async ({ regra }) => {
        const f = await saveFact(numeroDoAssessor(), regra, `maestro:${here}`);
        return { ok: done(`o Gustavo aprendeu (#${f.id}): ${f.fact}`) };
      },
    }),
    gustavo_regras: tool({
      description: 'Lista tudo o que o Gustavo (assessor do Léo) aprendeu, com o número (#id) de cada regra. Para apagar ou corrigir uma, use memoria_apagar com o #id (e ensinar_gustavo com a regra certa).',
      inputSchema: z.object({}),
      execute: async () => {
        const rows = await q<{ id: number; fact: string }>(`SELECT id, fact FROM app.owner_memory WHERE instance = $1 ORDER BY updated_at DESC LIMIT 80`, [numeroDoAssessor()]);
        return rows.length ? { regras: rows.map((r) => `#${r.id} ${r.fact}`) } : { regras: 'nenhuma ainda' };
      },
    }),

    // ------------------------------------------------------------ contatos
    contato_buscar: tool({
      description: 'Acha o número de uma pessoa pelo nome, apelido ou nome parecido ("qual o número do Brunão?"): agenda do celular do dono, dos outros números e contatos conhecidos. Mostra também com quem ele mais conversa.',
      inputSchema: z.object({ busca: z.string().min(2) }),
      execute: async ({ busca }) => {
        const found = await findPerson(here, busca);
        if (!found.length) return { erro: `Não achei "${busca}" na agenda nem nos contatos.` };
        const ranked = await rankByTalk(here, found.slice(0, 10)) as Array<{ phone: string; name: string; where?: string; conversas?: number }>;
        return { encontrados: ranked.slice(0, 8).map((f) => `${f.name}: ${f.phone}${f.where ? ` (${f.where})` : ''}${f.conversas ? ` · ${f.conversas} msgs com você` : ''}`) };
      },
    }),
    contato_salvar: tool({
      description: 'Salva (ou corrige) o nome de um número no sistema ("salva esse número como Brunão"). Vale em todos os números e o WhatsApp não troca mais. Não grava na agenda do celular (o WhatsApp não deixa).',
      inputSchema: z.object({ nome: z.string().min(1).max(120), numero: z.string().min(8) }),
      execute: async ({ nome, numero }) => {
        const phone = normalizePhone(numero);
        if (phone.length < 12) return { erro: 'Número inválido: passe com DDD.' };
        for (const inst of instanceRoles().keys()) {
          await q(`INSERT INTO contact_names (instance, phone, name, manual) VALUES ($1, $2, $3, true)
                   ON CONFLICT (instance, phone) DO UPDATE SET name = EXCLUDED.name, manual = true, updated_at = now()`, [inst, phone, nome.trim()]);
        }
        await q(`UPDATE contacts SET name = $2, updated_at = now() WHERE phone = $1`, [phone, nome.trim()]);
        return { ok: done(`salvo: ${nome.trim()} = ${phone} (vale em todos os números; no celular continua como estava)`) };
      },
    }),

    // ------------------------------------------------------------ cliente da Girakids
    girakids_buscar_cliente: tool({
      description: 'Procura o cadastro de um cliente no sistema da Girakids por nome, CPF/CNPJ, e-mail ou telefone: id, documento e o endereço cadastrado. Use ANTES de tirar pedido ou cotar frete, para não perguntar ao dono o que o sistema já tem.',
      inputSchema: z.object({ busca: z.string().min(2) }),
      execute: async ({ busca }) => {
        const contas = await buscarContaCliente(busca);
        if (!contas.length) return { erro: `Nenhum cliente "${busca}" no sistema da Girakids.` };
        // o endereco vem na lista completa do sistema (campos variam): pega o que existir
        const raw: any[] = await girakids<any[]>(`/usuarios/clientes?busca=${encodeURIComponent(busca)}`).catch(() => []);
        const addr = (id: string) => {
          const u = (raw ?? []).find((x) => String(x.id) === id) ?? {};
          const src = { ...u, ...(Array.isArray(u.enderecos) ? u.enderecos[0] : u.endereco ?? {}) };
          const keys = ['cep', 'rua', 'logradouro', 'numero', 'complemento', 'bairro', 'cidade', 'estado', 'uf'];
          const out = Object.fromEntries(keys.filter((k) => src[k]).map((k) => [k, String(src[k])]));
          return Object.keys(out).length ? out : undefined;
        };
        return { clientes: contas.slice(0, 6).map((c) => ({ cliente_id: c.id, nome: c.nome, documento: c.documento, email: c.email, telefone: c.telefone, pedidos: c.totalPedidos, endereco: addr(c.id) ?? 'sem endereço no cadastro' })) };
      },
    }),
    girakids_frete: tool({
      description: 'Cota o frete da Girakids (SEDEX, PAC, transportadora) para um CEP e os itens do pedido.',
      inputSchema: z.object({ cep: z.string().min(8), itens: z.array(z.object({ produto: z.string().min(1), pacotes: z.number().int().min(1) })).min(1) }),
      execute: async ({ cep, itens }) => cotarFrete(cep, itens),
    }),

    // ------------------------------------------------------------ pedidos agendados
    agendar_pedido: tool({
      description: 'Agenda um pedido para o Maestro fazer sozinho depois ou repetindo: "toda segunda às 8h me manda as máquinas offline do Clube Kids", "amanhã às 9h manda pro João que...". pedido = a instrução completa, como se o dono fosse mandar na hora (com destinatário e conteúdo). repetir: uma_vez (com quando=AAAA-MM-DDTHH:MM), diario, dias_uteis, semanal (dias_semana 0=domingo...6=sábado) ou mensal (dia_do_mes), com hora=HH:MM.',
      inputSchema: z.object({
        pedido: z.string().min(5).max(2000),
        repetir: z.enum(['uma_vez', 'diario', 'dias_uteis', 'semanal', 'mensal']),
        quando: z.string().optional(), hora: z.string().optional(),
        dias_semana: z.array(z.number().int().min(0).max(6)).optional(), dia_do_mes: z.number().int().min(1).max(28).optional(),
      }),
      execute: async ({ pedido, repetir, quando, hora, dias_semana, dia_do_mes }) => {
        const r = await addSchedule({ instance: here, request: pedido, repeat: repetir as Repeat, when: quando, time: hora, weekdays: repetir === 'mensal' ? [dia_do_mes ?? 1] : dias_semana });
        if ('erro' in r) return r;
        return { ok: done(`agendado #${r.id}: ${describeSchedule(r)} (próxima: ${new Date(r.next_at).toLocaleString('pt-BR', { timeZone: env.TIMEZONE, weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}) — "${pedido.slice(0, 120)}"`) };
      },
    }),
    pedidos_agendados: tool({
      description: 'Lista os pedidos agendados do dono (o que o Maestro vai fazer sozinho e quando).',
      inputSchema: z.object({}),
      execute: async () => {
        const l = await listSchedules(here);
        return l.length ? { agendados: l.map((x) => `#${x.id} · ${describeSchedule(x)} · ${x.request.slice(0, 140)}`) } : { agendados: 'nenhum' };
      },
    }),
    cancelar_pedido_agendado: tool({
      description: 'Cancela um pedido agendado pelo número (#id).',
      inputSchema: z.object({ id: z.number().int() }),
      execute: async ({ id }) => ((await cancelSchedule(id, here)) ? { ok: done(`pedido agendado #${id} cancelado`) } : { erro: 'Não achei esse pedido agendado.' }),
    }),

    // ------------------------------------------------------------ perguntas que a IA nao soube
    perguntas_sem_resposta: tool({
      description: 'Lista as perguntas de clientes que as IAs não souberam responder. O dono responde uma vez (responder_pergunta) e a IA passa a saber.',
      inputSchema: z.object({}),
      execute: async () => {
        const rows = await q<{ id: number; question: string; instance: string | null; created_at: Date }>(
          `SELECT id, question, instance, created_at FROM knowledge_gaps WHERE resolved_at IS NULL ORDER BY created_at DESC LIMIT 20`);
        return rows.length ? { perguntas: rows.map((g) => `#${g.id} (${g.instance ? personaFor(g.instance).name : 'geral'}): ${g.question}`) } : { perguntas: 'nenhuma: as IAs souberam responder tudo' };
      },
    }),
    responder_pergunta: tool({
      description: 'Responde uma pergunta sem resposta (#id): a resposta vira conhecimento e a IA daquele número passa a responder sozinha. descartar=true tira da lista sem ensinar.',
      inputSchema: z.object({ id: z.number().int(), resposta: z.string().optional(), descartar: z.boolean().optional() }),
      execute: async ({ id, resposta, descartar }) => {
        const g = await one<{ question: string; company_slug: string | null; instance: string | null }>(`SELECT question, company_slug, instance FROM knowledge_gaps WHERE id = $1 AND resolved_at IS NULL`, [id]);
        if (!g) return { erro: 'Não achei essa pergunta (ou já foi respondida).' };
        if (!descartar) {
          if (!resposta || resposta.trim().length < 2) return { erro: 'Falta a resposta.' };
          await addKnowledge({ title: g.question.slice(0, 200), content: resposta.trim(), kind: 'faq', company: g.company_slug, instance: g.instance, source: `maestro:${here}` });
        }
        await q(`UPDATE knowledge_gaps SET resolved_at = now() WHERE id = $1`, [id]);
        return { ok: done(descartar ? `pergunta #${id} descartada` : `aprendido: "${g.question.slice(0, 80)}"`) };
      },
    }),

    agenda_criar: tool({
      description: `Marca um compromisso, cria uma tarefa ou guarda uma anotação na agenda de uma IA.
- compromisso: tem dia e hora (quando). Se a pessoa não disse dia/hora, não invente: crie como tarefa (fica pendente e entra no resumo diário).
- tarefa: algo a fazer; pode ter prazo (quando) ou não.
- anotacao: só guardar uma informação.
quando: data/hora LOCAL no formato AAAA-MM-DDTHH:MM (ou só AAAA-MM-DD se for o dia todo), calculada a partir de "agora".
avisar_antes_min: minutos antes para avisar (ex.: [1440, 60] = 1 dia e 1 hora antes; [30] = meia hora). Só passe se a pessoa pediu; o padrão é 1 dia e 1 hora antes.
ia: de quem é a agenda (nome da pessoa ou do número). Sem dizer, é a agenda de quem está falando.`,
      inputSchema: z.object({
        tipo: z.enum(['compromisso', 'tarefa', 'anotacao']),
        titulo: z.string().min(2).max(300),
        quando: z.string().optional(),
        detalhes: z.string().max(2000).optional(),
        avisar_antes_min: z.array(z.number().int().min(0).max(60 * 24 * 30)).optional(),
        ia: z.string().optional(),
      }),
      execute: async ({ tipo, titulo, quando, detalhes, avisar_antes_min, ia }) => {
        const inst = resolveInstance(ia, here);
        if (quando && !parseLocal(quando)) return { erro: 'Data inválida: use AAAA-MM-DDTHH:MM.' };
        const it = await addItem({ instance: inst, kind: tipo === 'compromisso' ? 'evento' : tipo === 'tarefa' ? 'tarefa' : 'nota', title: titulo, notes: detalhes, when: quando, reminders: avisar_antes_min, via: 'whatsapp' });
        const what = it.kind === 'evento' ? 'compromisso marcado' : it.kind === 'tarefa' ? (it.due_at ? 'tarefa com prazo criada' : 'tarefa pendente criada (sem data: entra no resumo diário)') : 'anotação guardada';
        return { ok: done(`${what}: #${it.id} ${it.title}${it.due_at ? ` · ${fmtWhen(it.due_at, it.all_day)}` : ''} · agenda de ${personaFor(inst).name}${it.kind !== 'nota' && it.due_at ? ` · aviso ${remindersText(it.remind_minutes)}` : ''}`) };
      },
    }),
    agenda_listar: tool({
      description: 'Lista compromissos, tarefas e anotações. Use para "o que tenho amanhã?", "minhas tarefas", "o que anotei sobre X". de/ate: AAAA-MM-DD (local).',
      inputSchema: z.object({ de: z.string().optional(), ate: z.string().optional(), tipo: z.enum(['compromisso', 'tarefa', 'anotacao']).optional(), ia: z.string().optional(), todas_as_ias: z.boolean().optional(), incluir_feitas: z.boolean().optional() }),
      execute: async ({ de, ate, tipo, ia, todas_as_ias, incluir_feitas }) => {
        const from = de ? parseLocal(`${de.slice(0, 10)}T00:00`)?.at : undefined;
        const to = ate ? parseLocal(`${ate.slice(0, 10)}T23:59`)?.at : undefined;
        const items = await listItems({ instance: todas_as_ias ? undefined : resolveInstance(ia, here), from, to, includeDone: incluir_feitas, kind: tipo === 'compromisso' ? 'evento' : tipo === 'tarefa' ? 'tarefa' : tipo === 'anotacao' ? 'nota' : undefined });
        if (!items.length) return { itens: 'nada encontrado' };
        return { itens: items.slice(0, 40).map((i) => `${itemLine(i)}${todas_as_ias ? ` (${personaFor(i.instance).name})` : ''}${i.notes ? ` — ${i.notes.slice(0, 120)}` : ''}`) };
      },
    }),
    agenda_alterar: tool({
      description: 'Muda um item da agenda pelo número (#id): data/hora (quando, AAAA-MM-DDTHH:MM; vazio tira a data), título, detalhes, avisos ou marca como feito.',
      inputSchema: z.object({ id: z.number().int(), quando: z.string().nullable().optional(), titulo: z.string().optional(), detalhes: z.string().optional(), avisar_antes_min: z.array(z.number().int().min(0)).optional(), feito: z.boolean().optional() }),
      execute: async ({ id, quando, titulo, detalhes, avisar_antes_min, feito }) => {
        if (quando && !parseLocal(quando)) return { erro: 'Data inválida: use AAAA-MM-DDTHH:MM.' };
        const it = await updateItem(id, { when: quando === undefined ? undefined : quando || null, title: titulo, notes: detalhes, reminders: avisar_antes_min, done: feito,
          ...(quando ? { kind: 'evento' as const } : {}) });
        if (!it) return { erro: 'Não achei esse item.' };
        return { ok: done(`atualizado: ${itemLine(it)}${it.due_at && !it.done_at ? ` · aviso ${remindersText(it.remind_minutes)}` : ''}`) };
      },
    }),
    agenda_apagar: tool({
      description: 'Apaga um item da agenda pelo número (#id). Só quando a pessoa pedir para apagar/cancelar.',
      inputSchema: z.object({ id: z.number().int() }),
      execute: async ({ id }) => { await removeItem(id); return { ok: done(`item #${id} apagado`) }; },
    }),
  };
}

/** Responde o dono. Retorna o texto enviado. */
/** Gabriel, Leo (numeros de pessoa) e o Maestro: tudo, as mesmas ferramentas. Outros numeros (Joao, Suporte): so a agenda deles. */
function allowedTools<T extends Record<string, unknown>>(all: T, full: boolean): T {
  if (full) return all;
  return Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith('agenda_'))) as T;
}

/** O que dizer no aviso de "fazendo" para cada ferramenta em andamento. */
const WORKING: Record<string, string> = {
  maquinas_listar: 'puxando as máquinas', maquina_status: 'vendo a máquina', maquina_credito: 'mandando o crédito', maquina_extrato_pdf: 'gerando o extrato',
  maquina_fechamento: 'fazendo o fechamento', maquinas_conferir_fechamento: 'conferindo os fechamentos', enviar_mensagem: 'mandando a mensagem', girakids_vendas: 'puxando as vendas da Girakids',
  girakids_orcamento: 'montando o orçamento', girakids_buscar_cliente: 'procurando o cliente na Girakids', girakids_frete: 'cotando o frete',
  agarramais_faturamento: 'puxando o faturamento da AgarraMais', sistemas_consultar: 'consultando o sistema', sistemas_executar: 'alterando no sistema',
  ler_conversa: 'lendo a conversa', contato_buscar: 'procurando o contato', gk_cobrancas_mes: 'puxando as cobranças',
};

/** Pedido simples: uma coisa só, de consulta ou ação rápida. Vai para o modelo leve (metade do tempo e do custo). */
export function isSimpleRequest(text: string): boolean {
  const t = text.replace(/^\[[^\]]*\]:?\s*/, '').trim();
  if (t.length > 220) return false;
  const simple = /\b(agenda|lembr\w*|marc\w*|compromisso|tarefa|anot\w*|cr[eé]dito|m[aá]quinas?|offline|off-line|online|status|vend\w*|faturamento|boletos?|cat[aá]logo|pre[cç]o|o que tenho|amanh[aã]|hoje)\b/i;
  const complex = /\b(manda\w*|envi\w*|mensagem|pedido|or[cç]amento|fech\w*|sistema|alter\w*|apag\w*|cadastr\w*|depois|e tamb[eé]m|compar\w*|relat[oó]rio|todo dia|toda|agend\w* pedido|n[aã]o foi isso|errad\w*)\b/i;
  // "manda 5 reais de crédito na X" é crédito, não mensagem
  if (/\bcr[eé]dito\b/i.test(t) && !/\b(mensagem|pedido|or[cç]amento|depois)\b/i.test(t) && t.length <= 160) return true;
  return simple.test(t) && !complex.test(t);
}

/**
 * Mensagens do dono chegam em rajada (uma lista mandada linha por linha): espera uns segundos e responde tudo junto,
 * uma conversa por vez. Se o worker cair no meio, a mesma mensagem nao roda de novo (nada de repetir fechamento).
 */
const JUNTAR_MS = 6_000;
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function answerOwner(text: string, where: Where, msgId?: string): Promise<string | undefined> {
  if (msgId && !(await redis.set(`maestro:visto:${msgId}`, '1', 'EX', 86_400, 'NX'))) {
    logger.warn({ msgId }, 'mensagem do dono ja tratada (retentativa depois de queda): nao roda de novo');
    return undefined;
  }
  const k = `maestro:fila:${where.instance}:${where.to}`;
  await redis.rpush(k, JSON.stringify({ t: text, at: Date.now() }));
  await redis.expire(k, 600);
  const meu = await redis.incr(`${k}:seq`);
  await redis.expire(`${k}:seq`, 600);
  await esperar(JUNTAR_MS);
  if (Number(await redis.get(`${k}:seq`)) !== meu) return undefined; // chegou outra depois: ela responde tudo junto
  const lock = `${k}:lock`;
  const limite = Date.now() + 240_000;
  while (!(await redis.set(lock, String(meu), 'PX', 180_000, 'NX'))) {
    if (Date.now() > limite) break;
    await esperar(1_000);
  }
  try {
    const r = await redis.multi().lrange(k, 0, -1).del(k).exec();
    const itens = ((r?.[0]?.[1] as string[] | undefined) ?? []).map((x) => { try { return JSON.parse(x) as { t: string; at: number }; } catch { return undefined; } })
      .filter((x): x is { t: string; at: number } => !!x && Date.now() - x.at < 5 * 60_000); // sobra velha (de uma queda) nao volta
    if (!itens.length) return undefined;
    return await answerOwnerNow(itens.map((x) => x.t).join('\n'), where);
  } finally {
    if ((await redis.get(lock)) === String(meu)) await redis.del(lock);
  }
}

async function answerOwnerNow(text: string, where: Where): Promise<string | undefined> {
  const isCentral = where.instance === centralInstance();
  // pelo Maestro: age no numero de quem pediu (Gabriel ou Leo), com historico, agenda e nome dele
  const here = isCentral
    ? (where.owner ?? [...instanceRoles()].find(([n, r]) => r === 'GABRIEL' && n === 'gabriel')?.[0] ?? [...instanceRoles()].find(([, r]) => r === 'GABRIEL')?.[0] ?? where.instance)
    : where.instance;
  const historyKey = `${HISTORY_KEY}:${here}`;
  const history: ModelMessage[] = (await redis.lrange(historyKey, -16, -1)).map((h) => JSON.parse(h));
  const log: string[] = [];
  const owner = personaFor(here).name || 'Gabriel';
  const started = Date.now();
  const memory = await factsBlock(here);
  // registro para a tela "O que o Maestro fez" (nunca derruba a resposta)
  const record = (o: { reply?: string; tools: string[]; errors: string[]; status: 'ok' | 'parcial' | 'erro'; cost?: number }) =>
    q(
      `INSERT INTO app.maestro_runs (instance, request, reply, actions, tools, errors, status, latency_ms, cost_usd) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [here, text.slice(0, 4000), o.reply?.slice(0, 4000) ?? null, JSON.stringify(log), JSON.stringify(o.tools), JSON.stringify(o.errors), o.status, Date.now() - started, o.cost ?? null],
    ).catch((e) => logger.warn({ err: String(e) }, 'registro do Maestro nao salvo'));
  // aviso de "fazendo" se demorar: diz o que esta fazendo agora (ferramenta em andamento)
  const toolset = allowedTools(tools(log, here, where, text), isCentral || instanceRole(here) === 'GABRIEL');
  let current = '';
  for (const [name, t] of Object.entries(toolset)) {
    const ex = (t as any).execute;
    if (ex) (t as any).execute = async (...a: unknown[]) => { current = name; return ex(...a); };
  }
  const working = setTimeout(() => {
    void sendText(where.instance, where.to, `Fazendo${current ? `: ${WORKING[current] ?? current.replace(/_/g, ' ')}` : ''}… já te respondo.`).catch(() => undefined);
  }, 12_000);
  const ask = (m: Parameters<typeof generateText>[0]['model'], effort: string) => generateText({
    model: m,
    system: fill(loadPrompt('central'), { OWNER: owner, TODAY: nowLabel(env.TIMEZONE), MEMORIA: memory }),
    messages: [...history, { role: 'user', content: fence('mensagem_do_dono', text) }],
    tools: toolset,
    stopWhen: stepCountIs(12),
    abortSignal: AbortSignal.timeout(120_000),
    maxRetries: 1,
    providerOptions: { openai: { reasoningEffort: effort as any } },
  });
  try {
    // pedido simples (agenda, credito, maquinas, vendas): modelo leve e rapido; o resto, o completo
    const light = isSimpleRequest(text) ? modelFromSpec(env.LLM_SMALL_MODEL) : undefined;
    let r: Awaited<ReturnType<typeof generateText>> & { modelSpec: string };
    if (light) {
      try {
        r = Object.assign(await ask(light, 'low'), { modelSpec: env.LLM_SMALL_MODEL });
        // nao resolveu e nada foi feito ainda: tenta com o completo (nunca repete se algo ja foi feito)
        if (!r.text.trim() && !log.length) r = await withFallback('agent', ({ model }) => ask(model, env.LLM_REASONING_EFFORT), () => log.length === 0);
      } catch (e) {
        if (log.length) throw e;
        r = await withFallback('agent', ({ model }) => ask(model, env.LLM_REASONING_EFFORT), () => log.length === 0);
      }
    } else {
      r = await withFallback('agent', ({ model }) => ask(model, env.LLM_REASONING_EFFORT), () => log.length === 0);
    }
    clearTimeout(working);
    const cost = costUsd(r.modelSpec, r.totalUsage?.inputTokens ?? 0, r.totalUsage?.outputTokens ?? 0);
    await addCost(cost);
    const reply = stripEmojis(r.text.trim()) || (log.length ? log.join('\n') : 'Não consegui fazer isso agora. Me pede de novo?');
    const usedTools: string[] = [];
    const toolErrors: string[] = [];
    for (const step of (r as any).steps ?? []) {
      for (const tr of step.toolResults ?? []) {
        usedTools.push(tr.toolName);
        const out = tr.output ?? tr.result;
        if (out && typeof out === 'object' && 'erro' in out) toolErrors.push(`${tr.toolName}: ${String(out.erro).slice(0, 300)}`);
      }
    }
    const status = !r.text.trim() && !log.length ? 'erro' : toolErrors.length ? 'parcial' : 'ok';
    void record({ reply, tools: usedTools, errors: toolErrors, status, cost });
    await redis.multi()
      .rpush(historyKey, JSON.stringify({ role: 'user', content: text }), JSON.stringify({ role: 'assistant', content: reply }))
      .ltrim(historyKey, -30, -1).expire(historyKey, 3 * 86400).exec();
    for (const bubble of reply.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean).slice(0, 4)) await sendText(where.instance, where.to, bubble);
    return reply;
  } catch (e) {
    clearTimeout(working);
    logger.error({ err: String(e) }, 'IA central falhou');
    void record({ tools: [], errors: [String(e).slice(0, 500)], status: 'erro' });
    await sendText(where.instance, where.to, 'nao consegui agora, tenta de novo em um minuto').catch(() => undefined);
    return undefined;
  }
}
