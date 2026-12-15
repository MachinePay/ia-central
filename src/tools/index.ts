import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { requestApproval, NEUTRAL_REPLY, type ApprovalAction } from '../approvals/approvals.js';
import { deliver, iaRespondeSozinha, notifyGabriel, notifyInstanceOwner, notifyOwnersOf } from '../delivery.js';
import { logger } from '../lib/logger.js';
import { recentMessages, saveOutbound, setThread } from '../domain/repo.js';
import { sendImage, sendText } from '../channels/whatsapp/evolution.js';
import type { Agent, Contact, Specialist, Thread } from '../domain/types.js';
import { one, q } from '../lib/db.js';
import { env, setting } from '../lib/env.js';
import { clip } from '../lib/util.js';
import type { Company } from '../memory/context.js';
import { historyText } from '../memory/context.js';
import { searchKnowledge } from '../memory/kb.js';
import { acharProduto, buscarContaCliente, catalogo, girakids, COMO_PEDIR, contaLinha, opcoesPagamento, resumoPedido, trocarPagamento, cotarFrete, criarContaCliente, enderecoPorCep, LOJA_URL, loginDe, produtoLinha, pedidosEmAndamento, pedidoAndamentoLinha, type ContaGirakids } from '../integrations/girakids.js';
import { pareceComprovante } from '../integrations/pagou.js';
import { fecharPedido, fecharPedidoPrimeplush, montarOrcamento } from '../integrations/vendas.js';
import { conferirMaquina, diagnosticoMaquina, liberarJogada, maisParecidos, maquinaPorId, maquinasDoLocal, notaNome, pagamentosDaMaquina } from '../integrations/suporte.js';
import { comprovanteDoCliente, cruzarComprovante, falhouLiberacaoAutomatica, finaisDoCartao, lerComprovante, pagamentoJaUsado, registrarLiberacaoAutomatica, type Cruzamento } from '../integrations/comprovante.js';
import { casarVendaTrocadora, liberarFichasTrocadora, lojasDaTrocadora, reiniciarTrocadora, ultimasVendasTrocadora, type UltimasVendas } from '../integrations/trocadora.js';
import { redis } from '../lib/redis.js';
import { catalogoPrimeplush, orcarPrimeplush, produtoLinhaPp, type OrcamentoPp } from '../integrations/primeplush.js';
import { brl, clienteLinha, dia, gkClientes, gkHistorico, gkPorTelefone, type GkCliente, type GkProduto } from '../integrations/gk.js';

/**
 * Contexto da execucao. Identidade (contato, thread) vem SEMPRE daqui, nunca de argumento do modelo:
 * nenhuma tool consegue ler ou alterar dados de outro contato.
 */
export type ToolCtx = {
  thread: Thread;
  contact: Contact;
  agent: Agent;
  companies: Company[];
  log: Array<{ tool: string; input: unknown; output: unknown }>;
  /** textos devolvidos por tools: o verificador de saida aceita valores que aparecem aqui */
  evidence: string[];
  kbConsulted: boolean;
  approvalRequested?: string;
  handoff?: { to: Specialist; reason: string; summary: string };
};

function wrap<I, O>(ctx: ToolCtx, name: string, fn: (input: I) => Promise<O>) {
  return async (input: I): Promise<O | { error: string }> => {
    try {
      const out = await fn(input);
      ctx.log.push({ tool: name, input, output: out });
      ctx.evidence.push(JSON.stringify(out));
      return out;
    } catch (e) {
      const err = { error: `Falha na ferramenta: ${String((e as Error).message ?? e).slice(0, 200)}` };
      ctx.log.push({ tool: name, input, output: err });
      return err;
    }
  };
}

async function approval(ctx: ToolCtx, action: ApprovalAction, payload: Record<string, unknown>, draft: string) {
  const r = await requestApproval({
    threadId: ctx.thread.id, agent: ctx.agent, action, payload, draftReply: draft,
    context: ctx.thread.summary ?? clip(historyText(await recentMessages(ctx.thread.id, 6)), 400),
  });
  ctx.approvalRequested = r.code;
  return { ...r, instruction: `NÃO confirme nada ao cliente. Diga algo neutro e verdadeiro como: "${NEUTRAL_REPLY}"` };
}

const company = (ctx: ToolCtx, slug?: string | null) =>
  ctx.companies.find((c) => c.slug === (slug ?? ctx.thread.company_slug)) ?? (ctx.companies.length === 1 ? ctx.companies[0] : undefined);

/**
 * O cliente mandou comprovante (ou disse que ja pagou) nas ultimas 72 h e nenhum pedido feito pela IA explica esse
 * pagamento (pedido criado antes dele)? Entao pagou o que o comercial combinou na mao: novo pedido + PIX = pagar 2 vezes
 * (07/12, Glauco: pagou R$ 887,71 na chave PIX e o Joao gerou o pedido 70402 com outro PIX do mesmo valor).
 */
export async function pagouSemPedidoDaIa(threadId: string, pedidosEm: string[]): Promise<{ valor?: string } | undefined> {
  const linhas = await q<{ content: string; created_at: Date }>(
    `SELECT content, created_at FROM messages WHERE thread_id = $1 AND direction = 'INBOUND' AND created_at > now() - interval '72 hours'
        AND content ~* '(comprovante|pag|pix|transfer)' ORDER BY created_at DESC LIMIT 30`, [threadId],
  );
  const r = linhas.find((m) => pareceComprovante(m.content));
  if (!r) return undefined;
  if (pedidosEm.some((em) => new Date(em).getTime() < new Date(r.created_at).getTime())) return undefined;
  return { valor: r.content.match(/R\$\s?[\d.]+,\d{2}/)?.[0] };
}

// ------------------------------------------------------------------ tools compartilhadas
function shared(ctx: ToolCtx): ToolSet {
  return {
    catalogo_girakids: tool({
      description: 'Catálogo da Girakids AGORA (brinquedos e insumos no atacado para máquinas de grua e vending): produtos, preço por unidade e por pacote, estoque, categorias, e como fazer o pedido. Única fonte válida de preço da Girakids. Sem busca, lista as categorias.',
      inputSchema: z.object({ busca: z.string().max(120).optional(), categoria: z.string().max(100).optional() }),
      execute: wrap(ctx, 'catalogo_girakids', async ({ busca, categoria }) => {
        const r = await catalogo({ busca, categoria });
        return {
          produtos: r.produtos.slice(0, 15).map(produtoLinha),
          total: r.total,
          parecidos: r.parecidos ? 'O cliente não escreveu o nome exato: estes são os mais parecidos, do mais provável para o menos. Se o primeiro bate com o que ele quer, siga com ele; se ficar entre dois ou três, mostre esses com o preço e pergunte qual é.' : undefined,
          categorias: !busca && !categoria ? (r.categorias ?? []).map((c: any) => c.nome ?? c.categoria) : undefined,
          loja: `${LOJA_URL}/catalogo`,
          como_pedir: COMO_PEDIR,
          regra: 'Use só estes preços (são os de agora; preço que você lembra, da base ou de mensagem antiga não vale). Fale preço por unidade e o total do pacote. Se o produto não aparecer, diga que vai confirmar com o comercial. Esta busca NÃO diz qual produto serve em qual máquina (GV-30, Take Ball...): isso só vem de O QUE VOCÊ SABE; nunca afirme compatibilidade pelo resultado da busca.',
        };
      }),
    }),
    fotos_produtos: tool({
      description: 'Manda para o cliente, aqui no WhatsApp, as FOTOS dos produtos da Girakids (até 4), com nome e preço na legenda. Use quando o cliente pedir foto ("tem foto?", "manda as fotos"). Busque pelo nome do produto como no catalogo_girakids.',
      inputSchema: z.object({ busca: z.string().min(2).max(120), quantas: z.number().int().min(1).max(4).optional() }),
      execute: wrap(ctx, 'fotos_produtos', async ({ busca, quantas }) => {
        const r = await catalogo({ busca });
        const comFoto = r.produtos.filter((p) => p.imagemUrl).slice(0, quantas ?? 3);
        if (!comFoto.length) {
          return { enviado: false, instrucao: 'Não tenho foto desse produto no catálogo. Diga numa frase que vai separar as fotos e já manda (uma vez só) e use avisar_dono pedindo as fotos para o cliente.' };
        }
        if (ctx.thread.channel !== 'WHATSAPP' || !(await iaRespondeSozinha(ctx.thread, ctx.agent))) {
          return { enviado: false, fotos_disponiveis: comFoto.map((p) => p.nome), instrucao: 'As fotos não saem sozinhas nesta conversa. Diga numa frase que vai mandar as fotos (uma vez só) e use avisar_dono com os produtos para alguém mandar.' };
        }
        const enviados: string[] = [];
        for (const p of comFoto) {
          const url = p.imagemUrl!.replace(/\.webp(\?.*)?$/i, '.jpg'); // WhatsApp mostra jpg como foto; o Cloudinary converte pela extensao
          const legenda = `${p.nome} · ${brl(p.precoVenda)} a unidade${p.unidadesPacote > 1 ? `, pacote com ${p.unidadesPacote}` : ''}`;
          const id = await sendImage(ctx.thread.instance, ctx.thread.external_id, url, legenda).catch((e) => { logger.warn({ err: String(e), produto: p.nome }, 'foto do produto nao enviada'); return undefined; });
          if (!id) continue;
          enviados.push(p.nome);
          await saveOutbound(ctx.thread.id, `[foto enviada: ${legenda}]`, ctx.agent, 'SENT', { foto: true }, `wa:${ctx.thread.instance}:${id}`).catch(() => undefined);
        }
        if (!enviados.length) return { enviado: false, instrucao: 'Não consegui mandar as fotos agora. Diga numa frase que vai mandar as fotos e use avisar_dono.' };
        return { enviado: true, fotos: enviados, instrucao: 'As fotos JÁ FORAM enviadas, com nome e preço na legenda. Não repita a lista nem os preços e não diga que vai averiguar: escreva no máximo uma frase curta (ex.: "Segue as fotos. Qual te agradou mais?").' };
      }),
    }),
    minha_mensalidade: tool({
      description: 'Situação da mensalidade/cobrança da MachinePay ou CompactPay DESTE cliente (o contato desta conversa, pelo telefone dele): valor, vencimento, se está em dia ou atrasado e o PIX da cobrança em aberto. Nunca serve para consultar outra pessoa.',
      inputSchema: z.object({}),
      execute: wrap(ctx, 'minha_mensalidade', async () => {
        if (!ctx.contact.phone) return { erro: 'Sem telefone deste contato.' };
        const found = await gkPorTelefone(ctx.contact.phone);
        if (!found.length) return { encontrado: false, orientacao: 'Não achei cadastro com este número. Pergunte o nome da empresa ou o CNPJ e use avisar_dono para alguém verificar.' };
        const out = [];
        for (const c of found.slice(0, 2)) {
          const h = await gkHistorico(c.produto as GkProduto, c.id).catch(() => undefined);
          const abertas = (h?.cobrancas ?? []).filter((x) => x.situacao === 'PENDENTE' || x.situacao === 'ATRASADO').slice(0, 3)
            .map((x) => ({ competencia: x.competencia, valor: brl(x.valorMes ?? x.valor), vencimento: dia(x.vencimento), situacao: x.situacao, pix_copia_e_cola: x.pixCopiaCola ?? undefined }));
          out.push({ resumo: clienteLinha(c), em_aberto: abertas });
        }
        return { encontrado: true, clientes: out, regra: 'Informe só a situação deste cliente. Não prometa baixa, desconto nem prazo; se ele disser que já pagou, agradeça e use avisar_dono.' };
      }),
    }),
    request_handoff: tool({
      description: 'Passa a conversa para outro especialista quando o assunto sai da sua alçada. O outro agente assume já nesta resposta.',
      inputSchema: z.object({
        to: z.enum(['JOAO', 'CLARA', 'GABRIEL']),
        reason: z.string().max(200),
        summary: z.string().max(600).describe('o que o próximo agente precisa saber, incluindo o que não perguntar de novo'),
      }),
      execute: wrap(ctx, 'request_handoff', async ({ to, reason, summary }) => {
        if (to === ctx.agent) return { ok: false, note: 'Você já é esse agente; continue atendendo.' };
        ctx.handoff = { to, reason, summary };
        return { ok: true, note: 'Encerre seu turno sem escrever nada ao cliente; o próximo agente se apresenta.' };
      }),
    }),
    report_knowledge_gap: tool({
      description: 'Registra uma pergunta do cliente que a base não responde, para a equipe responder e virar conhecimento.',
      inputSchema: z.object({ question: z.string().max(400) }),
      execute: wrap(ctx, 'report_knowledge_gap', async ({ question }) => {
        await q(`INSERT INTO knowledge_gaps (company_slug, question, thread_id, instance) VALUES ($1, $2, $3, $4)`, [ctx.thread.company_slug, question, ctx.thread.id, ctx.thread.instance]);
        return { ok: true };
      }),
    }),
    avisar_dono: tool({
      description: 'Avisa a pessoa de verdade (dono do número) que este contato precisa de algo que só ela pode fazer: liberar, reiniciar, estornar, verificar uma máquina, mandar algo, decidir. Use sempre que o cliente pedir uma ação. Depois diga ao cliente só que vai averiguar.',
      inputSchema: z.object({
        what: z.string().max(400).describe('o que o contato precisa, em uma frase, com os dados que ele já passou'),
        urgency: z.enum(['LOW', 'MEDIUM', 'HIGH']).default('MEDIUM'),
      }),
      execute: wrap(ctx, 'avisar_dono', async ({ what, urgency }) => {
        // uma vez por conversa a cada 20 min, para nao virar spam
        const key = `avisar-dono:${ctx.thread.id}`;
        const { redis } = await import('../lib/redis.js');
        if (!(await redis.set(key, '1', 'EX', 1200, 'NX'))) return { ok: true, note: 'Já avisado há pouco. Só tranquilize o cliente.' };
        const who = ctx.contact.name ?? ctx.contact.phone ?? ctx.contact.email;
        await notifyGabriel(`${urgency === 'HIGH' ? '🚨' : '🙋'} ${who} (número ${ctx.thread.instance}) precisa de você: ${what}`, ctx.thread.instance).catch(() => undefined);
        return { ok: true, note: 'Avisado. Diga ao cliente só que vai averiguar (sem prometer o que vai ser feito).' };
      }),
    }),
  };
}

// ------------------------------------------------------------------ JOAO
function catalogTool(ctx: ToolCtx) {
  return tool({
    description: 'Consulta produtos, planos, preços de tabela e especificações AGORA. Única fonte válida de preço.',
    inputSchema: z.object({ query: z.string().max(200), company_slug: z.string().nullable().optional() }),
    execute: wrap(ctx, 'get_product_catalog', async ({ query, company_slug }) => {
      const c = company(ctx, company_slug);
      if (c?.catalog_url) {
        const url = new URL(c.catalog_url);
        url.searchParams.set('q', query);
        const token = c.catalog_token_env ? process.env[c.catalog_token_env] : undefined;
        const r = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(10_000) });
        if (!r.ok) return { error: `Catálogo indisponível (${r.status}). Não informe preço; ofereça confirmar com a equipe.` };
        const data = await r.json();
        return { fonte: `catálogo ${c.name} (tempo real)`, itens: data };
      }
      // sem catalogo proprio: o site da Girakids (MachinePay, Machine Coin, maquinas, insumos) e a fonte de preco de agora
      const site = await catalogo({ busca: query }).catch(() => undefined);
      if (site?.produtos.length) return { fonte: 'site Girakids (tempo real)', produtos: site.produtos.slice(0, 15).map(produtoLinha), regra: 'Use só estes preços (são os de agora).' };
      const chunks = await searchKnowledge(query, c?.slug ?? null, 6, ['produto', 'politica'], ctx.thread.instance);
      if (!chunks.length) return { itens: [], note: `Sem catálogo para ${c?.name ?? 'esta empresa'}. NÃO informe preço; ${c?.site ? `mande o site ${c.site} ou ` : ''}ofereça confirmar com a equipe.` };
      // a tabela cadastrada pode estar velha (promocao que acabou): serve para descrever, nunca para dar preco
      return { fonte: 'tabela cadastrada', itens: chunks.map((x) => ({ titulo: x.title, conteudo: x.content })), regra: 'Esta tabela pode estar desatualizada: NÃO informe nenhum preço daqui. Diga que vai confirmar o valor atualizado e use avisar_dono.' };
    }),
  });
}

type Carrinho = {
  itens: Array<{ produto: string; sku: string; pacotes: number; unidades: number; preco_pacote: number; total: number }>;
  entrega?: string; pagamento?: string; parcelas?: number; cep?: string; subtotal: number; atualizado: string;
};

function joaoTools(ctx: ToolCtx): ToolSet {
  const facts = () => ((ctx.thread.facts ?? {}) as Record<string, any>);
  const setFact = async (k: string, v: unknown) => {
    ctx.thread.facts = { ...facts(), [k]: v } as any;
    await q(`UPDATE threads SET facts = jsonb_set(coalesce(facts, '{}'), $2::text[], $3::jsonb) WHERE id = $1`, [ctx.thread.id, [k], JSON.stringify(v)]);
  };
  const salvarLogin = async (sistema: 'girakids' | 'primeplush', v: Record<string, unknown>) => {
    ctx.contact.logins = { ...(ctx.contact.logins ?? {}), [sistema]: v } as any;
    await q(`UPDATE contacts SET logins = jsonb_set(coalesce(logins, '{}'), $2::text[], $3::jsonb) WHERE id = $1`, [ctx.contact.id, [sistema], JSON.stringify(v)]);
  };
  // login confirmado vale 12 h nesta conversa (nao pergunta de novo a cada pedido)
  const confirmadoGk = () => {
    const id = facts().login_confirmado_girakids;
    const em = Date.parse(String(facts().login_confirmado_girakids_em ?? ''));
    return id && (!Number.isFinite(em) || Date.now() - em < 12 * 3600_000) ? String(id) : undefined;
  };
  const confirmarGk = async (c: { id: string; email?: string | null; nome: string; documento?: string | null }) => {
    await salvarLogin('girakids', { id: c.id, email: c.email ?? null, nome: c.nome, documento: c.documento ?? null });
    await setFact('login_confirmado_girakids', c.id);
    await setFact('login_confirmado_girakids_em', new Date().toISOString());
  };
  // o cliente ja disse qual e o cadastro (nome completo, e-mail ou CPF/CNPJ, inclusive em audio) ou ja respondeu "sim" ao "seu login e X?"
  const clienteJaDisse = async (c: { email?: string | null; nome?: string; documento?: string | null }): Promise<boolean> => {
    const norm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const dig = (t: string) => t.replace(/\D/g, '');
    const email = norm(c.email ?? '').trim();
    const doc = dig(c.documento ?? '');
    const nome = norm(c.nome ?? '').split(/\s+/).filter((w) => w.length >= 3);
    const fala = (t: string) => {
      const n = norm(t);
      return (!!email && n.includes(email)) || (doc.length >= 11 && dig(t).includes(doc)) || (nome.length >= 2 && nome.every((w) => n.includes(w)));
    };
    const ms = await recentMessages(ctx.thread.id, 20).catch(() => []);
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      if (m.direction === 'INBOUND' && fala(m.content)) return true;
      if (m.direction === 'OUTBOUND' && fala(m.content) && /login|cadastro/i.test(m.content)) {
        const resp = ms.slice(i + 1).find((x) => x.direction === 'INBOUND');
        if (resp && /^\W*(sim|isso|e esse|é esse|e sim|é sim|esse mesmo|e o meu|é o meu|correto|certo|exato|confirmo|pode)/i.test(norm(resp.content).replace(/^\[audio transcrito[^\]]*\]:\s*/i, ''))) return true;
        if (resp && /(esse mesmo|e esse|é esse|e o meu|é o meu|login e esse|login é esse)/i.test(resp.content)) return true;
      }
    }
    return false;
  };
  /** Confirmado ou, se o cliente ja disse, confirma sozinho. */
  const loginOk = async (): Promise<string | undefined> => {
    const ja = confirmadoGk();
    if (ja) return ja;
    const c = (ctx.contact.logins as any)?.girakids;
    if (c && (await clienteJaDisse(c))) { await confirmarGk(c); return String(c.id); }
    return undefined;
  };
  return {
    girakids_criar_conta: tool({
      description: `Cria a conta (login) do cliente no site da Girakids quando ele não tem cadastro. Chame com o que já souber da conversa (não peça de novo).
Precisa: nome completo, e-mail, CPF ou CNPJ, CEP e número. Rua, bairro, cidade e estado saem do CEP sozinhos; o telefone é o desta conversa.
Se faltar algo, a ferramenta devolve só o que falta: peça tudo isso numa mensagem só. Depois de criar, o login já fica salvo e confirmado: mande ao cliente o login e a senha provisória.`,
      inputSchema: z.object({ nome: z.string().optional(), email: z.string().optional(), documento: z.string().optional(), cep: z.string().optional(), numero: z.string().optional(), complemento: z.string().optional(), rua: z.string().optional(), bairro: z.string().optional(), cidade: z.string().optional(), estado: z.string().optional() }),
      execute: wrap(ctx, 'girakids_criar_conta', async (d) => {
        const end = d.cep ? await enderecoPorCep(d.cep) : undefined;
        const dados = {
          nome: (d.nome ?? '').trim(), email: (d.email ?? '').trim(), documento: (d.documento ?? '').replace(/\D/g, ''),
          telefone: (ctx.contact.phone ?? '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, ''),
          cep: (d.cep ?? '').replace(/\D/g, ''), numero: (d.numero ?? '').trim(), complemento: d.complemento,
          rua: d.rua || end?.rua || '', bairro: d.bairro || end?.bairro || '', cidade: d.cidade || end?.cidade || '', estado: d.estado || end?.estado || '',
        };
        const faltam = [
          !dados.nome.includes(' ') && 'nome completo',
          !/^\S+@\S+\.\S+$/.test(dados.email) && 'e-mail',
          dados.documento.length !== 11 && dados.documento.length !== 14 && 'CPF ou CNPJ',
          dados.cep.length !== 8 && 'CEP',
          !dados.numero && 'número da casa ou empresa',
          dados.cep.length === 8 && !dados.rua && 'rua',
          dados.cep.length === 8 && !dados.bairro && 'bairro',
        ].filter(Boolean);
        if (faltam.length) return { faltam, pergunte: `Peça numa mensagem só: ${faltam.join(', ')}. Não peça o que já tem.` };
        const existentes = await buscarContaCliente(dados.email).catch(() => [] as ContaGirakids[]);
        if (existentes.length) return { erro: `Já existe conta com esse e-mail: ${contaLinha(existentes[0])}. Pergunte se é dele e confirme com login_cliente.`, cliente_id: existentes[0].id };
        const { conta, senha } = await criarContaCliente(dados as any);
        await confirmarGk(conta);
        // login e senha saem direto pelo sistema (a IA nao escreve senha); no historico a senha fica omitida
        let enviado = false;
        if (ctx.thread.channel === 'WHATSAPP' && ctx.contact.phone) {
          const txt = (s: string) => `Prontinho, criei seu cadastro na Girakids.
Login: ${conta.email}
Senha provisória: ${s}
Dá para trocar a senha no site depois.`;
          await sendText(ctx.thread.instance, ctx.contact.phone, txt(senha)).then(() => { enviado = true; }).catch(() => undefined);
          if (enviado) await saveOutbound(ctx.thread.id, txt('[omitida]'), 'JOAO', 'SENT', {}, `conta:${conta.id}`);
        }
        return { ok: true, conta: contaLinha(conta), login: conta.email, credenciais: enviado ? 'login e senha provisória JÁ FORAM ENVIADOS ao cliente nesta conversa (não repita a senha)' : 'não consegui enviar a senha: avise que o comercial manda o acesso', proximo: 'Siga com o orçamento.' };
      }),
    }),
    login_cliente: tool({
      description: `Login (conta) do cliente no sistema de venda. SEMPRE antes de tirar um pedido:
- acao=ver: mostra o login salvo deste contato. Se tiver, pergunte ao cliente "seu login é X?" antes de fechar o pedido. Se não tiver, já procura a conta pelo telefone desta conversa.
- acao=buscar (girakids): procura a conta por e-mail, CPF/CNPJ ou nome (busca).
- acao=confirmar: quando o cliente confirmar ("sim, é esse"), salva o login. Girakids: cliente_id de uma conta mostrada. PrimePlush: documento (CPF ou CNPJ) e nome.`,
      inputSchema: z.object({ sistema: z.enum(['girakids', 'primeplush']), acao: z.enum(['ver', 'buscar', 'confirmar']), busca: z.string().optional(), cliente_id: z.string().optional(), documento: z.string().optional(), nome: z.string().optional() }),
      execute: wrap(ctx, 'login_cliente', async ({ sistema, acao, busca, cliente_id, documento, nome }) => {
        const salvo = (ctx.contact.logins as any)?.[sistema];
        if (sistema === 'primeplush') {
          if (acao === 'confirmar') {
            const doc = (documento ?? salvo?.documento ?? '').replace(/\D/g, '');
            if (doc.length !== 11 && doc.length !== 14) return { erro: 'Preciso do CPF ou CNPJ do cliente.' };
            await salvarLogin('primeplush', { documento: doc, nome: nome ?? salvo?.nome ?? ctx.contact.name ?? '' });
            await setFact('login_confirmado_primeplush', doc);
            return { ok: true, salvo: `CPF/CNPJ final ${doc.slice(-4)}`, proximo: 'Login confirmado. Pode fechar o pedido.' };
          }
          return salvo
            ? { salvo: `CPF/CNPJ final ${salvo.documento.slice(-4)} (${salvo.nome})`, pergunte: `Antes de fechar, pergunte: "seu login é o ${salvo.documento.length === 14 ? 'CNPJ' : 'CPF'} terminado em ${salvo.documento.slice(-4)}?"` }
            : { salvo: null, pergunte: 'Peça o CPF ou CNPJ e o nome completo do cliente: é o login dele na PrimePlush.' };
        }
        const andamento = async (c: ContaGirakids) => {
          const a = await pedidosEmAndamento(c).catch(() => []);
          return a.length ? { pedidos_em_andamento: a.map(pedidoAndamentoLinha), atencao: 'Este cliente já tem pedido em andamento (acima). Antes de montar outro, veja se ele está falando desse pedido; não gere pedido nem PIX de novo para o mesmo.' } : {};
        };
        if (acao === 'confirmar') {
          const contas: ContaGirakids[] = facts().contas_girakids ?? [];
          const c = contas.find((x) => x.id === String(cliente_id)) ?? (salvo && (!cliente_id || salvo.id === String(cliente_id)) ? salvo : undefined);
          if (!c) return { erro: 'Essa conta não está entre as encontradas. Busque de novo (acao=buscar).' };
          await confirmarGk(c as ContaGirakids);
          return { ok: true, salvo: contaLinha(c as ContaGirakids), ...(await andamento(c as ContaGirakids)), proximo: 'Login confirmado. Pode montar o orçamento ou fechar o pedido.' };
        }
        if (acao === 'ver' && salvo && (await loginOk())) return { salvo: contaLinha(salvo), confirmado: true, ...(await andamento(salvo)), proximo: 'Login JÁ confirmado (o cliente já disse ou já respondeu sim). NÃO pergunte o login de novo: siga com o pedido.' };
        if (acao === 'ver' && salvo) return { salvo: contaLinha(salvo), ...(await andamento(salvo)), pergunte: `Antes de tirar o pedido, pergunte: "seu login é ${loginDe(salvo)}?" Quando ele confirmar, chame acao=confirmar.` };
        const termo = acao === 'buscar' ? (busca ?? '') : (ctx.contact.phone ?? '').replace(/\D/g, '').slice(-9);
        const contas = termo ? await buscarContaCliente(termo) : [];
        await setFact('contas_girakids', contas.slice(0, 8));
        if (!contas.length) return acao === 'buscar'
          ? { contas: [], resultado: `NÃO EXISTE conta com "${busca}" no site. Não peça esse dado de novo. Diga ao cliente que não achou cadastro e ofereça criar a conta agora: use girakids_criar_conta com o que já tem e peça numa mensagem só o que faltar.` }
          : { contas: [], pergunte: 'Não achei conta pelo telefone. Peça o e-mail de login ou o CPF/CNPJ do cadastro no site (uma vez só) e busque com acao=buscar.' };
        if (contas.length === 1 && (await clienteJaDisse(contas[0]))) {
          await confirmarGk(contas[0]);
          return { contas: contas.map(contaLinha), confirmado: true, ...(await andamento(contas[0])), proximo: 'O cliente já disse que é este cadastro: login confirmado. NÃO pergunte "seu cadastro é…?"; siga com o pedido.' };
        }
        if (contas.length === 1 && acao === 'buscar') return { contas: contas.map(contaLinha), cliente_id: contas[0].id, pergunte: `Achei. Pergunte: "seu cadastro é ${contas[0].nome} (${loginDe(contas[0])})?" Com o sim, chame acao=confirmar com este cliente_id.` };
        return { contas: contas.slice(0, 8).map(contaLinha), pergunte: contas.length === 1 ? `Pergunte: "seu cadastro é ${contas[0].nome} (${loginDe(contas[0])})?"` : 'Pergunte qual é o cadastro dele, mostrando o nome e o login de cada um.' };
      }),
    }),
    carrinho_atualizar: tool({
      description: `Carrinho do cliente nesta conversa (Girakids). Chame SEMPRE que o cliente disser ou mudar produto, quantidade, entrega ou pagamento, mandando a lista COMPLETA de como ficou (não só o que mudou).
Depois use o carrinho que volta (e o que aparece em fatos.carrinho) para falar de quantidades, subtotal e total: nunca refaça a conta de cabeça.`,
      inputSchema: z.object({
        itens: z.array(z.object({ produto: z.string().min(1).describe('nome ou SKU do catálogo'), pacotes: z.number().int().min(1) })).min(1),
        entrega: z.enum(['RETIRAR_LOCAL', 'TRANSPORTADORA', 'PAC', 'SEDEX']).optional(),
        pagamento: z.enum(['PIX_ONLINE', 'DEBITO_ONLINE', 'CREDITO_ONLINE']).optional(),
        parcelas: z.number().int().min(1).max(12).optional(),
        cep: z.string().optional(),
      }),
      execute: wrap(ctx, 'carrinho_atualizar', async ({ itens, entrega, pagamento, parcelas, cep }) => {
        const antes = (facts().carrinho as Carrinho | undefined);
        const linhas: Carrinho['itens'] = [];
        for (const it of itens) {
          const p = await acharProduto(it.produto);
          if (!p) return { erro: `Não achei "${it.produto}" no catálogo. Confira com catalogo_girakids.` };
          if ('varios' in p) return { erro: `"${it.produto}" bate com vários produtos; escolha um (use o SKU):`, opcoes: p.varios };
          const pacote = p.precoVenda * (p.unidadesPacote || 1);
          linhas.push({ produto: p.nome, sku: p.sku, pacotes: it.pacotes, unidades: it.pacotes * (p.unidadesPacote || 1), preco_pacote: Math.round(pacote * 100) / 100, total: Math.round(pacote * it.pacotes * 100) / 100 });
        }
        const car: Carrinho = {
          itens: linhas, entrega: entrega ?? antes?.entrega, pagamento: pagamento ?? antes?.pagamento, parcelas: parcelas ?? antes?.parcelas,
          cep: cep ?? antes?.cep, subtotal: Math.round(linhas.reduce((t, l) => t + l.total, 0) * 100) / 100, atualizado: new Date().toISOString(),
        };
        await setFact('carrinho', car);
        return {
          ok: true,
          carrinho: car.itens.map((l) => `${l.pacotes} pct ${l.produto} (${l.unidades} un) = ${brl(l.total)}`),
          subtotal: brl(car.subtotal), entrega: car.entrega ?? 'a definir', pagamento: car.pagamento ?? 'a definir',
          proximo: 'Fale das quantidades e valores exatamente como estão aqui. Frete: girakids_frete com o CEP. Orçamento: girakids_orcamento (sem itens usa este carrinho).',
        };
      }),
    }),
    girakids_frete: tool({
      description: 'Calcula o frete da Girakids AGORA (PAC, SEDEX, Braspress, retirada grátis na loja) para o CEP e os itens (produto = SKU ou nome do catálogo, pacotes = quantidade de pacotes). Use assim que tiver o CEP; não peça rua e número para cotar.',
      inputSchema: z.object({ cep: z.string().min(8), itens: z.array(z.object({ produto: z.string().min(1), pacotes: z.number().int().min(1) })).min(1) }),
      execute: wrap(ctx, 'girakids_frete', async ({ cep, itens }) => cotarFrete(cep, itens)),
    }),
    frete_outra_transportadora: tool({
      description: 'Quando o cliente quer cotar o frete com outra transportadora (não as opções que o sistema deu). Deixa pendente e avisa o João (a pessoa) para cotar e responder. Depois diga ao cliente só que vai cotar e já retorna.',
      inputSchema: z.object({
        transportadora: z.string().max(80).optional().describe('a transportadora que o cliente pediu, se ele disse'),
        cep: z.string().optional(),
        itens: z.string().max(300).describe('o que vai no pedido, ex.: "1 pct Bolinha 32mm 001, 1 pct Minecraft 1” 3D"'),
        observacao: z.string().max(300).optional(),
      }),
      execute: wrap(ctx, 'frete_outra_transportadora', async ({ transportadora, cep, itens, observacao }) => {
        const who = ctx.contact.name ?? ctx.contact.phone ?? ctx.contact.email;
        await setFact('frete_pendente', { transportadora: transportadora ?? null, cep: cep ?? null, desde: new Date().toISOString() });
        const msg = `🚚 Frete pendente: ${who}${ctx.contact.phone ? ` (${ctx.contact.phone})` : ''} quer cotar com ${transportadora ? `a transportadora ${transportadora}` : 'outra transportadora'}.`
          + `\nItens: ${itens}${cep ? `\nCEP: ${cep}` : ''}${observacao ? `\nObs.: ${observacao}` : ''}`
          + '\nCota e responde o cliente, por favor.';
        const sent = await notifyInstanceOwner(ctx.thread.instance, msg).then(() => true).catch(() => false);
        return sent
          ? { ok: true, note: 'João avisado. Diga ao cliente só que vai cotar com essa transportadora e já retorna (sem valor nem prazo).' }
          : { ok: false, note: 'Não consegui avisar o João agora. Diga ao cliente que vai cotar e retorna, e use avisar_dono.' };
      }),
    }),
    girakids_orcamento: tool({
      description: `Monta um ORÇAMENTO no sistema da Girakids (não é pedido ainda). Use quando o cliente (ou o dono) quiser comprar ou pedir preço fechado.
Itens: produto = SKU ou nome exato do catálogo (consulte catalogo_girakids antes) e pacotes = quantidade de PACOTES.
Cliente: nome; telefone (sem dizer, usa o desta conversa); CPF/CNPJ e endereço se já tiver (para virar pedido o CPF/CNPJ é obrigatório).
entrega: RETIRAR_LOCAL, TRANSPORTADORA, PAC ou SEDEX.
pagamento (obrigatório; só por link, nada de boleto, transferência ou "a combinar"): PIX_ONLINE (PIX), DEBITO_ONLINE (cartão de débito) ou CREDITO_ONLINE (cartão de crédito, com parcelas de 1 a 12). A taxa do cartão entra no total do orçamento.
Volta o resumo com o total já com a taxa e "opcoes_pagamento" (o total no PIX, no débito e no crédito de 1x a 12x). Depois mande ao cliente o resumo e pergunte se aprova. Só gere o pedido com girakids_aprovar_orcamento depois de um "sim/pode fechar/aprovado" claro.`,
      inputSchema: z.object({
        itens: z.array(z.object({ produto: z.string().min(1), pacotes: z.number().int().min(1) })).optional().describe('sem itens usa o carrinho desta conversa'),
        cliente: z.object({ nome: z.string().min(2), telefone: z.string().optional(), documento: z.string().optional(), email: z.string().optional(), cep: z.string().optional(), rua: z.string().optional(), numero: z.string().optional(), complemento: z.string().optional(), bairro: z.string().optional(), cidade: z.string().optional(), estado: z.string().optional() }),
        entrega: z.enum(['RETIRAR_LOCAL', 'TRANSPORTADORA', 'PAC', 'SEDEX']).optional(),
        pagamento: z.enum(['PIX_ONLINE', 'DEBITO_ONLINE', 'CREDITO_ONLINE']),
        parcelas: z.number().int().min(1).max(12).optional().describe('só no crédito: em quantas vezes o cliente quer pagar'),
        observacoes: z.string().max(500).optional(),
        pedido_novo: z.boolean().optional().describe('true SÓ quando o cliente já tem pedido em andamento e confirmou que quer um pedido NOVO, além daquele'),
      }),
      execute: wrap(ctx, 'girakids_orcamento', async ({ itens, cliente, entrega, pagamento, parcelas, observacoes, pedido_novo }) => {
        // o carrinho salvo e a fonte certa (a IA errava as quantidades refazendo o pedido de cabeca)
        const car = (facts().carrinho as Carrinho | undefined);
        if (!itens?.length) itens = car?.itens.map((i) => ({ produto: i.sku || i.produto, pacotes: i.pacotes })) ?? [];
        if (!itens.length) return { erro: 'Carrinho vazio: use carrinho_atualizar com o que o cliente quer.' };
        const conta = (ctx.contact.logins as any)?.girakids;
        if (!conta) return { erro: 'Antes do orçamento identifique o login do cliente: use login_cliente (sistema girakids, acao ver).' };
        if (!(await loginOk())) return { erro: `Antes do orçamento confirme o cadastro: pergunte "seu login é ${loginDe(conta)}?" e chame login_cliente acao confirmar.` };
        // pedido ja lancado (pelo comercial ou pelo site) e ainda nao enviado: nao monta outro sem o cliente dizer que e novo
        if (!pedido_novo) {
          const abertos = await pedidosEmAndamento(conta).catch(() => []);
          const meus = new Set(((facts().pedidos_girakids as any[]) ?? []).filter((p) => Date.now() - new Date(p.em).getTime() < 2 * 3600_000).map((p) => p.id));
          const outros = abertos.filter((p) => !meus.has(p.id));
          if (outros.length) return { erro: `Este cliente JÁ TEM pedido em andamento no sistema: ${outros.map(pedidoAndamentoLinha).join(' | ')}. NÃO monte outro. Se o que ele está pedindo é esse pedido, só confirme a situação (pago ou aguardando pagamento, e que vai ser separado/enviado), sem PIX novo; se faltar pagar ou ele tiver dúvida do pedido, use avisar_dono. Só se ele disser que quer um pedido NOVO, além desse, chame girakids_orcamento de novo com pedido_novo=true.` };
        }
        // nome, documento e e-mail vem da conta confirmada (nunca de outra pessoa citada na conversa); endereco pode ser o novo que o cliente passou
        const r = await montarOrcamento({
          itens, entrega, pagamento, parcelas, observacoes, via: `WhatsApp ${ctx.thread.instance}`, clienteId: conta.id,
          cliente: { ...cliente, nome: conta.nome, documento: conta.documento ?? undefined, email: conta.email && !/sememail/i.test(conta.email) ? conta.email : undefined, telefone: cliente.telefone ?? ctx.contact.phone ?? undefined },
        });
        if ('erro' in r) return r;
        await setFact('orcamento_girakids', r.orcamento.id);
        await setFact('orcamento_girakids_conta', conta.id);
        const semParcelas = pagamento === 'CREDITO_ONLINE' && !parcelas;
        return {
          ok: true, orcamento_id: r.orcamento.id, resumo: r.resumo, opcoes_pagamento: r.opcoes_pagamento,
          proximo_passo: semParcelas
            ? 'O cliente quer crédito mas não disse em quantas vezes: pergunte, mostrando o total e o valor da parcela de algumas opções de opcoes_pagamento (ex.: 1x, 3x, 6x, 10x, 12x), e troque com girakids_trocar_pagamento. Só então pergunte se pode fechar.'
            : 'Se o cliente JÁ pediu o link/PIX ou já disse que fecha, chame girakids_aprovar_orcamento agora, sem perguntar nada. Senão, mande o resumo ao cliente (com o total já com a taxa, se for cartão) e pergunte se aprova. Se ele quiser outra forma ou outro número de parcelas, use girakids_trocar_pagamento. Se aprovar, use girakids_aprovar_orcamento.',
        };
      }),
    }),
    girakids_trocar_pagamento: tool({
      description: 'Troca a forma de pagamento ou o número de parcelas do orçamento da Girakids (PIX, débito ou crédito de 1 a 12x). O total é recalculado com a taxa do cartão. Sem orcamento_id usa o último orçamento desta conversa.',
      inputSchema: z.object({
        orcamento_id: z.string().optional(),
        pagamento: z.enum(['PIX_ONLINE', 'DEBITO_ONLINE', 'CREDITO_ONLINE']),
        parcelas: z.number().int().min(1).max(12).optional().describe('só no crédito'),
      }),
      execute: wrap(ctx, 'girakids_trocar_pagamento', async ({ orcamento_id, pagamento, parcelas }) => {
        const id = orcamento_id ?? (ctx.thread.facts as any)?.orcamento_girakids;
        if (!id) return { erro: 'Não há orçamento nesta conversa. Monte um com girakids_orcamento.' };
        const o = await trocarPagamento(id, pagamento, parcelas);
        return { ok: true, orcamento_id: id, resumo: resumoPedido(o), opcoes_pagamento: await opcoesPagamento(o).catch(() => []), proximo_passo: 'Mande o total novo ao cliente e pergunte se pode fechar.' };
      }),
    }),
    girakids_aprovar_orcamento: tool({
      description: 'Transforma o orçamento da Girakids em PEDIDO e avisa o comercial. Só use depois que o cliente aprovou claramente o resumo nesta conversa. Sem orcamento_id usa o último orçamento desta conversa. O PDF do pedido (o mesmo do sistema da Girakids) e o pagamento vão sozinhos para o cliente: o link do cartão (crédito ou débito) ou o PIX copia e cola, já com o valor final (produtos + frete + taxa).',
      inputSchema: z.object({ orcamento_id: z.string().optional(), pix: z.boolean().optional().describe('true se o cliente vai pagar no PIX') }),
      execute: wrap(ctx, 'girakids_aprovar_orcamento', async ({ orcamento_id, pix }) => {
        const id = orcamento_id ?? (ctx.thread.facts as any)?.orcamento_girakids;
        if (!id) return { erro: 'Não há orçamento nesta conversa. Monte um com girakids_orcamento.' };
        if (!(await loginOk())) { const c = (ctx.contact.logins as any)?.girakids; return { erro: `Antes de tirar o pedido pergunte "seu login é ${c ? loginDe(c) : '(peça o login)'}?" e confirme com login_cliente (acao confirmar).` }; }
        if (!orcamento_id && facts().orcamento_girakids_conta && facts().orcamento_girakids_conta !== confirmadoGk()) return { erro: 'Esse orçamento foi feito em outro cadastro. Monte o orçamento de novo (girakids_orcamento) com o login confirmado.' };
        const pago = await pagouSemPedidoDaIa(ctx.thread.id, ((facts().pedidos_girakids as any[]) ?? []).map((p) => p.em));
        if (pago) return { erro: `O cliente JÁ PAGOU (mandou comprovante${pago.valor ? ` de ${pago.valor}` : ''}) antes de existir pedido feito por você: NÃO gere pedido nem outro PIX, ele pagaria duas vezes. Diga só que recebeu o pagamento e que o pedido já vai ser separado (sem código da transação) e use avisar_dono para o comercial lançar o pedido já pago, com os itens e o endereço.` };
        const r = await fecharPedido(id, { cliente: (ctx.contact.logins as any)?.girakids?.nome ?? ctx.contact.name ?? ctx.contact.phone ?? undefined, instance: ctx.thread.instance, telefone: ctx.thread.channel === 'WHATSAPP' ? ctx.contact.phone ?? undefined : undefined, threadId: ctx.thread.id, pix });
        // guarda os pedidos feitos nesta conversa: so esses a IA pode cancelar
        await setFact('pedidos_girakids', [...((facts().pedidos_girakids as any[]) ?? []), { id: r.pedido.id, numero: r.pedido.numero, em: new Date().toISOString(), pago: false, lembrado: false }].slice(-5));
        await setFact('carrinho', null);
        await setFact('orcamento_girakids', null);
        // login continua confirmado (12 h) para o proximo pedido desta conversa: nao pergunta de novo
        const pg = r.pagamento ?? '';
        const enviado = /enviad[oa] ao cliente/.test(pg);
        return {
          ok: true, pedido: r.resumo, pdf: r.pdf, pagamento: pg,
          orientacao: enviado && !pg.startsWith('chave PIX')
            // o sistema ja mandou o PDF e a mensagem do pagamento COM o valor e o "e so pagar": repetir fica robo
            ? 'O PDF e a mensagem do pagamento (com o valor e como pagar) JÁ FORAM ENVIADOS ao cliente pelo sistema. NÃO repita total, valor, link, código, "acabei de te mandar" nem "é só pagar". Escreva só UMA frase curta agradecendo a compra (ex.: "Obrigado pela compra! Qualquer dúvida é só me chamar"). Se o cliente perguntou outra coisa ainda não respondida, responda só isso.'
            : `Confirme ao cliente, curto e agradecendo a compra, que o pedido foi feito e o total (sem número de pedido)${r.pdf?.startsWith('PDF do pedido enviado') ? ', e diga que mandou o PDF aqui no WhatsApp' : ''}`
              + (!enviado ? `. O pagamento NÃO foi enviado (${pg || 'sem link'}): diga que o comercial manda o link de pagamento e use avisar_dono.`
                : '. A chave PIX JÁ FOI ENVIADA nesta conversa: não repita a chave; peça o comprovante assim que pagar, que você já dá baixa para a expedição.'),
        };
      }),
    }),
    girakids_cancelar_pedido: tool({
      description: 'Cancela DE VERDADE, no sistema da Girakids, o pedido que foi feito nesta conversa, quando o cliente pedir para cancelar. Só cancela se ainda não foi pago nem expedido; senão avisa o comercial. Nunca diga que cancelou sem esta ferramenta devolver ok.',
      inputSchema: z.object({ motivo: z.string().max(200).optional().describe('o que o cliente disse, em poucas palavras') }),
      execute: wrap(ctx, 'girakids_cancelar_pedido', async ({ motivo }) => {
        const lista = ((facts().pedidos_girakids as Array<{ id: string; numero: number }>) ?? []);
        const ultimo = lista[lista.length - 1];
        if (!ultimo) {
          if (facts().orcamento_girakids) { await setFact('orcamento_girakids', null); return { ok: true, cancelado: 'orcamento', orientacao: 'Ainda era só orçamento (não virou pedido): diga que tudo bem, ficou cancelado, curto e com a porta aberta.' }; }
          return { ok: false, orientacao: 'Não há pedido feito nesta conversa para cancelar. Se ele fala de um pedido antigo, use avisar_dono e diga que vai ver.' };
        }
        const ped: any = await girakids(`/pedidos/${ultimo.id}`);
        const who = ctx.contact.name ?? ctx.contact.phone ?? ctx.contact.email;
        if (ped?.statusVendas === 'CANCELADO') return { ok: true, cancelado: 'ja_estava', orientacao: 'Esse pedido já estava cancelado: confirme curto.' };
        if (ped?.statusFinanceiro === 'PAGO' || ped?.statusExpedicao === 'EXPEDIDO') {
          await notifyInstanceOwner(ctx.thread.instance, `❗ ${who} pediu para cancelar o pedido ${ped.numeroFormatado ?? ultimo.numero}, mas ele já está ${ped.statusExpedicao === 'EXPEDIDO' ? 'expedido' : 'pago'}. Resolve com ele (estorno/troca), por favor.`).catch(() => undefined);
          return { ok: false, orientacao: 'O pedido já foi pago ou expedido, então não dá para cancelar sozinho: o comercial foi avisado. Diga ao cliente só que vai ver o cancelamento com o comercial e já retorna.' };
        }
        await girakids(`/pedidos/${ultimo.id}/cancelar`, { method: 'POST', body: { motivo: `Cliente pediu pelo WhatsApp (IA ${ctx.thread.instance})${motivo ? `: ${motivo}` : ''}` } });
        await setFact('pedidos_girakids', lista.slice(0, -1));
        await notifyInstanceOwner(ctx.thread.instance, `🗑️ Pedido ${ped?.numeroFormatado ?? ultimo.numero} de ${who} cancelado pela IA a pedido do cliente${motivo ? ` (${motivo})` : ''}.`).catch(() => undefined);
        return { ok: true, cancelado: 'pedido', orientacao: 'Cancelado no sistema. Confirme curto e simpático, sem número de pedido, com a porta aberta para a próxima compra. Se ele tinha recebido link ou PIX, diga para não pagar.' };
      }),
    }),
    catalogo_primeplush: tool({
      description: 'Catálogo da PrimePlush (loja de pelúcias): nome, categoria, preço por unidade e estoque. Busque pelo nome (ex.: "urso", "stitch") ou categoria.',
      inputSchema: z.object({ busca: z.string().optional(), categoria: z.string().optional() }),
      execute: wrap(ctx, 'catalogo_primeplush', async ({ busca, categoria }) => {
        const r = await catalogoPrimeplush(busca, categoria);
        return { total: r.length, produtos: r.slice(0, 25).map(produtoLinhaPp) };
      }),
    }),
    primeplush_orcamento: tool({
      description: `Monta o ORÇAMENTO da PrimePlush com os preços do catálogo (produto = nome do catálogo, quantidade = unidades). Confere o estoque.
Mande ao cliente o resumo com o total e pergunte uma vez "posso fechar o pedido?". A PrimePlush não calcula frete: entrega e pagamento a loja combina.`,
      inputSchema: z.object({ itens: z.array(z.object({ produto: z.string().min(1), quantidade: z.number().int().min(1) })).min(1) }),
      execute: wrap(ctx, 'primeplush_orcamento', async ({ itens }) => {
        const r = await orcarPrimeplush(itens);
        if ('erro' in r) return r;
        await q(`UPDATE threads SET facts = jsonb_set(coalesce(facts, '{}'), '{orcamento_primeplush}', $2::jsonb) WHERE id = $1`, [ctx.thread.id, JSON.stringify(r)]);
        return { ok: true, resumo: r.resumo, proximo_passo: 'Mande o resumo e pergunte se pode fechar. Para fechar precisa do nome completo e CPF ou CNPJ; depois use primeplush_fechar_pedido.' };
      }),
    }),
    primeplush_fechar_pedido: tool({
      description: 'Fecha o PEDIDO na PrimePlush com o último orçamento desta conversa (primeplush_orcamento), avisa a loja e manda o PDF do pedido ao cliente. Só depois de um "sim/pode fechar" claro. Precisa do nome completo e CPF ou CNPJ.',
      inputSchema: z.object({ nome: z.string().min(3), documento: z.string().min(11), pagamento: z.enum(['pix', 'credit', 'debit', 'cash', 'boleto']).optional(), observacao: z.string().max(300).optional() }),
      execute: wrap(ctx, 'primeplush_fechar_pedido', async ({ nome, documento, pagamento, observacao }) => {
        const orc = (ctx.thread.facts as any)?.orcamento_primeplush as OrcamentoPp | undefined;
        if (!orc?.itens?.length) return { erro: 'Não há orçamento da PrimePlush nesta conversa. Monte com primeplush_orcamento.' };
        if (!facts().login_confirmado_primeplush) { const c = (ctx.contact.logins as any)?.primeplush; return { erro: c ? `Antes de fechar pergunte "seu login é o CPF/CNPJ terminado em ${c.documento.slice(-4)}?" e confirme com login_cliente.` : 'Peça CPF ou CNPJ e nome e confirme com login_cliente (sistema primeplush, acao confirmar).' }; }
        const r = await fecharPedidoPrimeplush(orc, { nome, documento, pagamento, observacao }, { instance: ctx.thread.instance, telefone: ctx.thread.channel === 'WHATSAPP' ? ctx.contact.phone ?? undefined : undefined });
        await q(`UPDATE threads SET facts = facts - 'orcamento_primeplush' - 'login_confirmado_primeplush' WHERE id = $1`, [ctx.thread.id]);
        return { ok: true, pedido: r.resumo, pdf: r.pdf, orientacao: `Confirme o pedido ao cliente${r.pdf?.startsWith('PDF do pedido enviado') ? ' e diga que mandou o PDF' : ''}; pagamento e entrega a loja combina.` };
      }),
    }),
    get_product_catalog: catalogTool(ctx),
    create_or_update_lead: tool({
      description: 'Registra o que já se sabe do lead (qualificação). Chame sempre que descobrir algo novo.',
      inputSchema: z.object({
        name: z.string().optional(), company: z.string().optional(), business: z.string().optional(), volume: z.string().optional(),
        pain: z.string().optional(), deadline: z.string().optional(), decision_maker: z.string().optional(), interest: z.string().optional(),
        stage: z.enum(['QUALIFIED', 'PROPOSAL', 'NEGOTIATION']).optional(),
      }),
      execute: wrap(ctx, 'create_or_update_lead', async (i) => {
        await q(
          `INSERT INTO leads (contact_id, business, volume, pain, deadline, decision_maker, interest) VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (contact_id) DO UPDATE SET business = coalesce($2, leads.business), volume = coalesce($3, leads.volume),
             pain = coalesce($4, leads.pain), deadline = coalesce($5, leads.deadline), decision_maker = coalesce($6, leads.decision_maker),
             interest = coalesce($7, leads.interest), updated_at = now()`,
          [ctx.contact.id, i.business ?? null, i.volume ?? null, i.pain ?? null, i.deadline ?? null, i.decision_maker ?? null, i.interest ?? null],
        );
        const order = ['NEW', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION'];
        const stage = i.stage && order.indexOf(i.stage) > order.indexOf(ctx.contact.crm_stage) ? i.stage : null;
        await q(
          `UPDATE contacts SET name = coalesce(name, $2), company = coalesce($3, company), crm_stage = coalesce($4::app.crm_stage, crm_stage), updated_at = now() WHERE id = $1`,
          [ctx.contact.id, i.name ?? null, i.company ?? null, stage],
        );
        return { ok: true };
      }),
    }),
    schedule_meeting: tool({
      description: 'Pede uma demonstração/reunião. O horário é confirmado pela equipe; não prometa horário fechado.',
      inputSchema: z.object({ topic: z.string().max(200), preferred: z.string().max(200).describe('preferência de dia/horário do cliente') }),
      execute: wrap(ctx, 'schedule_meeting', async ({ topic, preferred }) => {
        await q(`INSERT INTO meetings (contact_id, thread_id, topic, preferred) VALUES ($1, $2, $3, $4)`, [ctx.contact.id, ctx.thread.id, topic, preferred]);
        await notifyGabriel(`📅 Pedido de reunião: ${ctx.contact.name ?? ctx.contact.phone ?? ctx.contact.email} — ${topic} (prefere: ${preferred})`, ctx.thread.instance).catch(() => undefined);
        return { ok: true, note: 'Pedido registrado. Diga que a equipe confirma o horário em breve.' };
      }),
    }),
    create_payment_link: tool({
      description: 'Fecha o pedido. Sempre passa pela aprovação do Gabriel antes de qualquer cobrança.',
      inputSchema: z.object({
        items: z.array(z.object({ description: z.string(), quantity: z.number().int().positive() })).min(1),
        draft_reply: z.string().max(800).describe('mensagem ao cliente se aprovado'),
      }),
      execute: wrap(ctx, 'create_payment_link', async ({ items, draft_reply }) => approval(ctx, 'PAYMENT_LINK', { items }, draft_reply)),
    }),
    apply_discount: tool({
      description: `Aplica desconto. Até ${Number(setting('MAX_AUTO_DISCOUNT_PERCENT'))}% passa direto; acima, vira pedido de aprovação automaticamente.`,
      inputSchema: z.object({
        percent: z.number().min(0).max(100),
        scope: z.string().max(200).describe('sobre o que é o desconto (plano, quantidade)'),
        reason: z.string().max(300),
        draft_reply: z.string().max(800).describe('mensagem ao cliente se aprovado'),
      }),
      execute: wrap(ctx, 'apply_discount', async ({ percent, scope, reason, draft_reply }) => {
        if (percent <= Number(setting('MAX_AUTO_DISCOUNT_PERCENT'))) {
          const facts = { ...(ctx.thread.facts as any) };
          facts.decisoes = [...(facts.decisoes ?? []), { o_que: `desconto de ${percent}% em ${scope}`, quando: new Date().toISOString().slice(0, 10), por: ctx.agent }];
          await setThread(ctx.thread.id, { facts });
          return { applied: true, percent, scope };
        }
        return approval(ctx, 'DISCOUNT', { percent, scope, reason, limite_automatico: Number(setting('MAX_AUTO_DISCOUNT_PERCENT')) }, draft_reply);
      }),
    }),
  };
}

// ------------------------------------------------------------------ CLARA
function claraTools(ctx: ToolCtx): ToolSet {
  return {
    maquinas_do_local: tool({
      description: 'Máquinas da AgarraMais num local (shopping, aeroporto/terminal), com o id, o nome e se está online. Use para achar a máquina que o cliente usou pelo que ele descreveu (tipo, número, personagem). Se ficar em dúvida entre duas, pergunte.',
      inputSchema: z.object({ local: z.string().min(2).max(120).describe('o local que o cliente disse, ex.: "Shopping Metrô Tatuapé", "aeroporto terminal 2"') }),
      execute: wrap(ctx, 'maquinas_do_local', async ({ local }) => {
        const r = await maquinasDoLocal(local);
        if (r.outraCentral) return { outra_central: true, orientacao: 'A loja do Shopping União é atendida por outra central: diga isso ao cliente e use avisar_dono para a equipe mandar o número da outra central.' };
        return r;
      }),
    }),
    maquina_conferir: tool({
      description: 'Confere NO SISTEMA (MachinePay, Machine Coin ou CompactPay) a máquina: se está online e os pagamentos perto do horário e valor que o cliente disse, com o que aconteceu (jogada liberada ou não, expirado, devolvido, ficha registrada). Use sempre antes de dizer qualquer coisa sobre o pagamento.',
      inputSchema: z.object({ maquina_id: z.string().min(3), horario: z.string().max(20).optional().describe('horário que o cliente disse, ex.: "20:40"'), valor: z.number().optional() }),
      execute: wrap(ctx, 'maquina_conferir', async ({ maquina_id, horario, valor }) => {
        const r = await conferirMaquina(maquina_id, { horario, valor });
        if (!('erro' in r)) await q(`UPDATE threads SET facts = jsonb_set(coalesce(facts, '{}'), '{suporte_maquina}', $2::jsonb) WHERE id = $1`, [ctx.thread.id, JSON.stringify({ maquina_id: r.maquina_id, nome: r.maquina })]);
        return r;
      }),
    }),
    maquina_liberar_jogada: tool({
      description: 'Libera a jogada ou as fichas (crédito na máquina). Só depois de maquina_conferir E de o cliente mandar o print do comprovante. Confere o print com o sistema: se o pagamento bate e a máquina não recebeu, LIBERA NA HORA; nos outros casos devolve o que dizer ao cliente (siga a instruction à risca). pedir_equipe=true manda para a equipe decidir (cliente insiste depois de não conferir ou depois de reiniciar a máquina).',
      inputSchema: z.object({
        maquina_id: z.string().min(3), valor: z.number().positive().max(100).describe('o valor que o cliente pagou'),
        comprovado: z.string().max(200).describe('o que comprova: ex. "pix 10,00 às 18:47 aprovado e sem pulso no sistema" ou "print do comprovante"'),
        pedir_equipe: z.boolean().optional().describe('true só quando o cliente insiste depois de "não confere" ou a máquina continua sem jogar depois de reiniciar'),
      }),
      execute: wrap(ctx, 'maquina_liberar_jogada', async ({ maquina_id, valor, comprovado, pedir_equipe }) => {
        const f = (ctx.thread.facts as any)?.suporte_maquina;
        if (!f || f.maquina_id !== maquina_id) return { erro: 'Confira a máquina no sistema primeiro (maquina_conferir).' };
        // regra da equipe: sem o comprovante do cliente na conversa, nada de liberar ficha/jogada
        const comp = await comprovanteDoCliente(ctx.thread.id);
        if (!comp) return { erro: 'O cliente ainda não mandou o comprovante. Peça agora, educado e curto: "Me envia o print do comprovante, por gentileza, que já verifico pra você." Não prometa liberar nada antes de chegar.' };
        // cruza valor e horario do print com os pagamentos da maquina no sistema
        let x: Cruzamento | undefined;
        let usado: string | undefined;
        try {
          const m = await maquinaPorId(maquina_id);
          if (m) {
            x = cruzarComprovante(comp.descricao, await pagamentosDaMaquina(m));
            usado = x.ref ? await pagamentoJaUsado(maquina_id, x.ref) : undefined;
          }
        } catch { /* sistema da maquina fora: vai para a equipe */ }
        const conferencia = `${x?.linha ?? '⚠️ não consegui conferir no sistema agora: confira o print na conversa'}${usado ? ` · ⚠️ ESTE PAGAMENTO JÁ FOI USADO na liberação #${usado}` : ''}`;
        const comprovante = `${conferencia} · ${comp.parece ? '' : '⚠️ a imagem não parece comprovante · '}print: ${comp.descricao}`;
        const p = x?.pagamento;

        // a IA conduz sozinha (pedido da equipe, 04/12): so vai para aprovacao o que sobrar ou quando o cliente insistir
        if (!pedir_equipe && x && !usado) {
          // confere e a maquina nao recebeu: libera sozinha o valor do pagamento do sistema (nunca o valor que o cliente disse)
          // so libera sozinha se a resposta da IA sai sozinha tambem (em modo rascunho o cliente nao saberia que liberou)
          if (x.resultado === 'confere' && p && p.situacao === 'nao_liberada' && p.valor > 0 && p.valor <= 100 && (await iaRespondeSozinha(ctx.thread, ctx.agent))) {
            const reply = 'Prontinho, liberei a jogada aí na máquina. Pode jogar! Se o crédito não aparecer ou a máquina travar, desliga e liga de novo no botão vermelho atrás dela e me avisa.';
            const regId = await registrarLiberacaoAutomatica({ threadId: ctx.thread.id, agent: ctx.agent, payload: { maquina_id, maquina: f.nome, valor: p.valor, comprovado, comprovante, pagamento_ref: x.ref, automatico: true }, reply });
            const r = await liberarJogada(maquina_id, p.valor).catch((e) => ({ ok: false, detalhe: String((e as Error).message ?? e) }));
            if (!r.ok) await falhouLiberacaoAutomatica(regId, 'detalhe' in r ? String(r.detalhe ?? '') : '').catch(() => undefined);
            if (r.ok) {
              await notifyGabriel(`✅ Liberei sozinho ${f.nome}: R$ ${p.valor.toFixed(2).replace('.', ',')} (${p.forma} às ${p.hora} de ${p.data}, comprovante confere com o sistema).`, ctx.thread.instance).catch(() => undefined);
              return { liberado: true, valor: p.valor, instruction: `JÁ LIBEROU. Diga ao cliente, curto: "${reply}"` };
            }
            await notifyGabriel(`⚠️ Comprovante confere, mas a máquina ${f.nome} não aceitou o crédito de R$ ${p.valor.toFixed(2).replace('.', ',')}: ${'detalhe' in r ? r.detalhe : ''}. Resolve com o cliente, por favor.`, ctx.thread.instance).catch(() => undefined);
            return { liberado: false, instruction: 'A máquina não aceitou o crédito agora. NÃO diga que liberou. Diga: "Tentei liberar aqui, mas a máquina não respondeu agora. Já chamei a equipe pra resolver com você."' };
          }
          if (x.resultado === 'confere' && p?.situacao === 'liberada') {
            return { liberado: false, instruction: `O sistema mostra que a jogada desse pagamento JÁ FOI LIBERADA (${p.hora}). Não libere de novo. Peça para desligar e ligar a máquina no botão vermelho atrás dela e testar. Se mesmo assim não jogar, chame maquina_liberar_jogada de novo com pedir_equipe=true.` };
          }
          if (x.resultado === 'confere' && p?.situacao === 'devolvido') {
            return { liberado: false, instruction: 'Esse pagamento JÁ FOI DEVOLVIDO ao cliente pelo sistema. Não libere. Explique com educação que o valor já foi estornado (pode levar alguns dias para aparecer, conforme o banco).' };
          }
          if (x.resultado === 'confere' && p?.situacao === 'expirado') {
            return { liberado: false, instruction: 'A máquina estava sem internet e não pegou esse pagamento: o estorno é automático (de 30 min a alguns dias, conforme o banco). Não libere. Explique e use avisar_dono para a equipe acionar o técnico.' };
          }
          if (x.resultado === 'so_valor') {
            return { liberado: false, instruction: 'Não deu para ler o horário no print. Peça educado: "Consegue me mandar o print completo do comprovante, mostrando a data e a hora do pagamento?" Não prometa liberar.' };
          }
          if (x.resultado === 'ilegivel') {
            return { liberado: false, instruction: 'Não deu para ler o comprovante. Peça de novo, educado: "Não consegui ler o comprovante aqui, consegue me mandar o print de novo, mais nítido, mostrando o valor, a data e a hora?" Não prometa liberar.' };
          }
          if (x.resultado === 'nao_confere') {
            return { liberado: false, instruction: 'O pagamento do comprovante NÃO aparece no sistema dessa máquina (valor/dia/hora não batem). Não libere e não acuse o cliente. Diga que não localizou esse pagamento nessa máquina e confirme o local e o número da máquina e o dia do pagamento; se ele apontar outra máquina, confira de novo (maquina_conferir). Se ele insistir que está certo, chame maquina_liberar_jogada com pedir_equipe=true.' };
          }
        }
        // resto (pagamento ja usado, sistema fora, ficha, insistencia do cliente): a equipe decide
        const r = await approval(ctx, 'MACHINE_CREDIT', { maquina_id, maquina: f.nome, valor: p?.valor ?? valor, comprovado, comprovante, pagamento_ref: x?.ref },
          'Prontinho, liberei a jogada aí na máquina. Pode jogar! Se o crédito não aparecer ou a máquina travar, desliga e liga de novo no botão vermelho atrás dela e me avisa.');
        return { ...r, instruction: 'NÃO diga que já liberou. Diga só algo como: "Vou verificar com a equipe aqui e já te retorno."' };
      }),
    }),
    trocadora_fichas: tool({
      description: 'Cliente comprou fichas na TROCADORA (totem da loja) e as fichas não saíram, ou a máquina engoliu a ficha comprada. Precisa do local (loja). Com o print do comprovante na conversa: confere a venda (valor, horário e final do cartão) e o estado da trocadora. Se o cliente disse que NÃO tem comprovante: chame com sem_comprovante=true e o que ele informou (valor, horário, final do cartão), sem pedir o print de novo. Siga a instruction à risca.',
      inputSchema: z.object({
        local: z.string().min(2).max(120).describe('a loja/shopping que o cliente disse, ex.: "Metrô Tatuapé"'),
        problema: z.string().max(200).optional().describe('o que aconteceu, nas palavras do cliente: "as fichas não saíram", "a máquina do Stitch engoliu a ficha"'),
        sem_comprovante: z.boolean().optional().describe('true quando o cliente disse que não tem o comprovante'),
        valor: z.number().positive().max(500).optional().describe('valor que o cliente disse ter pago'),
        horario: z.string().max(20).optional().describe('horário que o cliente disse, ex.: "02:49"'),
        final_cartao: z.string().max(8).optional().describe('4 últimos dígitos do cartão que o cliente disse'),
      }),
      execute: wrap(ctx, 'trocadora_fichas', async ({ local, problema, sem_comprovante, valor, horario, final_cartao }) => {
        const comp = await comprovanteDoCliente(ctx.thread.id);
        const quem = ctx.contact.name ?? ctx.contact.phone ?? 'cliente';
        const oQue = problema?.trim() || 'as fichas não saíram';
        if (!comp && !sem_comprovante) return { instruction: 'Peça o print do comprovante UMA vez, educado e curto: "Me envia o print do comprovante, por gentileza, que já verifico pra você." Se ele já disse que não tem, chame de novo com sem_comprovante=true (não peça de novo).' };
        const lojasAchadas = await lojasDaTrocadora(local);
        if (lojasAchadas.length > 1) return { instruction: `Pergunte uma vez só em qual destas lojas foi: ${lojasAchadas.map((l) => l.nome).join(', ')}.` };
        const loja = lojasAchadas[0];

        // sem comprovante (regra da equipe, 04/12): o sistema bloqueia a liberacao; so o tecnico libera.
        // Nao pede de novo: avisa o suporte com tudo e diz ao cliente que vai falar com o tecnico.
        if (!comp) {
          const hm = horario?.match(/(\d{1,2})\s*[:h]\s*(\d{2})?/);
          const dados = { valores: valor ? [valor] : [], horas: hm ? [Number(hm[1]) * 60 + Number(hm[2] ?? 0)] : [], datas: [] as string[], finais: final_cartao ? [final_cartao.replace(/\D/g, '').slice(-4)] : [] };
          let conferencia = 'não deu para conferir na trocadora';
          if (loja) {
            const uv = await ultimasVendasTrocadora(loja.id).catch(() => undefined);
            if (uv) {
              const c = casarVendaTrocadora(uv.vendas, dados);
              conferencia = `${c.resultado === 'confere' ? `✅ a venda existe: ${c.linha} (${c.venda.fichas} fichas)` : c.resultado === 'nao_confere' ? `❌ ${c.linha}` : '⚠️ faltou valor ou horário para conferir'} · trocadora ${uv.status.pronta ? 'funcionando (PRONTA)' : `com problema ("${uv.status.lcd}")`}`;
            }
          }
          const disse = [valor ? `R$ ${valor.toFixed(2).replace('.', ',')}` : '', horario ? `às ${horario}` : '', final_cartao ? `cartão final ${final_cartao}` : ''].filter(Boolean).join(' ');
          if (await redis.set(`trocadora:sem-comp:${ctx.thread.id}`, '1', 'EX', 6 * 3600, 'NX')) {
            await notifyGabriel(`🧾 Sem comprovante: ${quem} disse que pagou ${disse || '(não informou valor/horário)'} na trocadora ${loja ? `da ${loja.nome}` : `(${local})`} e ${oQue}. ${conferencia}. Sem comprovante o sistema não libera: confiram (câmeras) e liberem se for o caso.`, ctx.thread.instance).catch(() => undefined);
          }
          return { instruction: 'NÃO peça o comprovante de novo. Diga, gentil e curto, que sem o comprovante o sistema bloqueia a liberação, então vai falar com o técnico, que é o único que consegue liberar sem o comprovante, e que já retorna (ex.: "Sem o comprovante o sistema bloqueia a liberação por aqui 😕 Vou falar com o nosso técnico, que é quem consegue liberar nesses casos, e já te retorno!"). Não prometa que vai liberar.' };
        }
        if (!loja) {
          await notifyGabriel(`⚠️ Não achei a loja "${local}" no sistema para conferir a trocadora de ${quem} (${oQue}). Confere na mão, por favor.`, ctx.thread.instance).catch(() => undefined);
          return { instruction: 'Não pergunte a loja de novo. Diga: "Vou verificar com a equipe aqui e já te retorno."' };
        }
        let uv: UltimasVendas;
        try { uv = await ultimasVendasTrocadora(loja.id); } catch (e) {
          await notifyGabriel(`⚠️ Não consegui ler a trocadora da ${loja.nome} para conferir o pagamento de ${ctx.contact.name ?? ctx.contact.phone} (${String((e as Error).message).slice(0, 120)}). Confere na mão, por favor.`, ctx.thread.instance).catch(() => undefined);
          return { instruction: 'Não deu para consultar a trocadora agora. Diga: "Vou verificar com a equipe aqui e já te retorno." Não prometa liberar.' };
        }
        const dados = { ...lerComprovante(comp.descricao), finais: finaisDoCartao(comp.descricao) };
        const c = casarVendaTrocadora(uv.vendas, dados);
        if (c.resultado === 'ilegivel') {
          return { instruction: 'Não deu para ler o comprovante. Peça de novo, educado: "Não consegui ler o comprovante aqui, consegue me mandar o print de novo, mais nítido, mostrando o valor, a data e a hora?" Não prometa liberar.' };
        }
        if (c.resultado === 'nao_confere') {
          return { instruction: `O pagamento NÃO aparece nas vendas da trocadora da ${loja.nome} (${c.linha}). Não libere e não acuse o cliente. Diga que não localizou esse pagamento nessa trocadora e confirme a loja e o dia/horário do pagamento; se ele apontar outra loja, chame trocadora_fichas de novo com ela.` };
        }
        const v = c.venda;
        // mesma venda nunca e tratada duas vezes (nem libera de novo, nem repete o aviso das cameras)
        const chave = `trocadora:venda:${loja.id}:${v.quando}:${v.valor}`;
        const primeira = await redis.set(chave, ctx.thread.id, 'EX', 7 * 86400, 'NX');
        if (!primeira) {
          return { instruction: 'Essa venda já foi tratada antes. Não libere de novo. Diga: "Vou verificar com a equipe aqui e já te retorno."' };
        }
        if (!uv.status.pronta) {
          // trocadora com problema: reinicia (cadeado + segura "Reiniciar Maquina") e libera as fichas.
          // So sozinha se a resposta da IA tambem sai sozinha (senao o cliente nao fica sabendo): o resto vai para a equipe
          if (uv.status.online && v.fichas > 0 && (await iaRespondeSozinha(ctx.thread, ctx.agent))) {
            // o reinicio leva ~3 min (testado no Tatuape em 04/12): responde ja e termina por tras
            const motivo = `Suporte IA: ${quem} pagou ${c.linha} e as fichas não saíram (trocadora "${uv.status.lcd}")`;
            const thread = ctx.thread; const agent = ctx.agent;
            void (async () => {
              const re = await reiniciarTrocadora(loja.id, 'maquina', motivo).catch((e) => ({ ok: false, voltouPronta: false, erro: String((e as Error).message) }));
              const lib = re.voltouPronta
                ? await liberarFichasTrocadora(loja.id, v.fichas, motivo).catch((e) => ({ ok: false, erro: String((e as Error).message) }))
                : undefined;
              if (lib?.ok) {
                await deliver({ thread, agent, force: true, text: `Prontinho! Reiniciei a trocadora e liberei as suas ${v.fichas} fichas. Pode pegar lá, qualquer coisa me avisa!` }).catch(() => undefined);
                await notifyGabriel(`✅ Trocadora da ${loja.nome} estava com problema: reiniciei e liberei ${v.fichas} ficha(s) para ${quem} (${c.linha}).`, thread.instance).catch(() => undefined);
                return;
              }
              const porque = 'erro' in re && re.erro ? re.erro.slice(0, 120) : !re.voltouPronta ? 'ela não voltou para PRONTA' : `a liberação falhou${lib && 'erro' in lib ? ` (${String(lib.erro).slice(0, 100)})` : ''}`;
              await notifyGabriel(`🔧 Trocadora da ${loja.nome}: tentei reiniciar e liberar ${v.fichas} ficha(s) para ${quem} (${c.linha}), mas não deu certo: ${porque}. Resolvam com o cliente, por favor.`, thread.instance).catch(() => undefined);
              await deliver({ thread, agent, force: true, text: 'A trocadora ainda não voltou, já chamei a equipe pra liberar suas fichas. Te aviso assim que sair, desculpa a demora!' }).catch(() => undefined);
            })().catch((e) => logger.warn({ err: String(e) }, 'trocadora: reiniciar/liberar falhou'));
            return { liberado: 'em_andamento', instruction: `A venda confere e a trocadora travou: já estou reiniciando e as fichas saem sozinhas quando ela voltar (leva uns 3 minutos); o cliente recebe outra mensagem quando sair. Diga agora, curto e gentil: "Localizei seu pagamento! A trocadora deu uma travadinha, já estou reiniciando ela aqui. Em uns 3 minutinhos suas ${v.fichas} fichas saem, aguarda só um pouquinho do lado dela." Não diga que já liberou.` };
          }
          await notifyGabriel(`🔧 Trocadora da ${loja.nome} com problema (display: "${uv.status.lcd || uv.trocadora.status || 'sem resposta'}"). ${quem} pagou ${c.linha} — a venda confere. Reinicie a trocadora e libere ${v.fichas} ficha(s) para o cliente.`, ctx.thread.instance).catch(() => undefined);
          return { instruction: `A venda confere (${c.linha}) e a trocadora está com problema. Diga ao cliente, curto e gentil, que localizou o pagamento, que a trocadora teve um probleminha e que já estão resolvendo para liberar as ${v.fichas} fichas, e que avisa assim que sair. Não diga que já liberou.` };
        }
        // trocadora funcionando: nao libera; a equipe olha as cameras
        await notifyGabriel(`🎥 Olhem as câmeras: ${quem} disse que pagou ${c.linha} na trocadora da ${loja.nome} (${v.fichas} fichas) e ${oQue}. A venda existe e a trocadora está funcionando ("${uv.status.lcd}"). Se confirmarem que não saiu, liberem as fichas.`, ctx.thread.instance).catch(() => undefined);
        return { instruction: 'Não libere. Diga, gentil e curto, que vai falar com o técnico para conseguir liberar as fichas e que já retorna (ex.: "Vou falar com o nosso técnico aqui pra conseguir liberar pra você, só um instante que já te retorno"). Não diga que a trocadora está funcionando nem que vão olhar câmeras.' };
      }),
    }),
    search_knowledge_base: tool({
      description: 'Busca nos manuais, FAQ e procedimentos. Responda SOMENTE com o que os trechos dizem.',
      inputSchema: z.object({ query: z.string().max(300) }),
      execute: wrap(ctx, 'search_knowledge_base', async ({ query }) => {
        ctx.kbConsulted = true;
        const chunks = await searchKnowledge(query, ctx.thread.company_slug, 5, undefined, ctx.thread.instance);
        if (!chunks.length) return { trechos: [], note: 'Nada na base cobre isso. Não invente: diga que vai verificar com a engenharia.' };
        return { trechos: chunks.map((c) => ({ titulo: c.title, origem: c.source, conteudo: c.content })) };
      }),
    }),
    check_customer_status: tool({
      description: 'Situação do cliente desta conversa: cadastro, equipamentos conhecidos, chamados abertos.',
      inputSchema: z.object({}),
      execute: wrap(ctx, 'check_customer_status', async () => {
        const tickets = await q(`SELECT priority, category, summary, status, created_at FROM tickets WHERE contact_id = $1 ORDER BY created_at DESC LIMIT 5`, [ctx.contact.id]);
        return {
          nome: ctx.contact.name, empresa: ctx.contact.company, papel: ctx.contact.role, estagio: ctx.contact.crm_stage, tags: ctx.contact.tags,
          equipamentos: (ctx.thread.facts as any)?.equipamentos ?? [], chamados: tickets,
        };
      }),
    }),
    create_support_ticket: tool({
      description: 'Abre (ou resolve) um chamado com o que já foi testado.',
      inputSchema: z.object({
        priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
        category: z.enum(['HARDWARE', 'SOFTWARE', 'PAGAMENTO', 'ENTREGA']),
        summary: z.string().max(800),
        tested_steps: z.array(z.string()).default([]),
        status: z.enum(['OPEN', 'RESOLVED']).default('OPEN'),
      }),
      execute: wrap(ctx, 'create_support_ticket', async (i) => {
        const t = await one<{ id: string }>(
          `INSERT INTO tickets (contact_id, thread_id, priority, category, summary, tested_steps, status) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [ctx.contact.id, ctx.thread.id, i.priority, i.category, i.summary, JSON.stringify(i.tested_steps), i.status],
        );
        if (i.status === 'OPEN' && (i.priority === 'HIGH' || i.priority === 'CRITICAL')) {
          await notifyGabriel(`🛠️ Chamado ${i.priority} (${i.category}) — ${ctx.contact.name ?? ctx.contact.phone ?? ctx.contact.email}: ${clip(i.summary, 300)}`, ctx.thread.instance).catch(() => undefined);
        }
        return { ok: true, ticket: t?.id.slice(0, 8) };
      }),
    }),
    get_invoice_copy: tool({
      description: 'Segunda via de boleto ou nota fiscal.',
      inputSchema: z.object({ what: z.string().max(200) }),
      execute: wrap(ctx, 'get_invoice_copy', async ({ what }) => {
        await notifyGabriel(`🧾 ${ctx.contact.name ?? ctx.contact.phone ?? ctx.contact.email} pediu segunda via: ${what}`, ctx.thread.instance).catch(() => undefined);
        return { available: false, note: 'Ainda não há integração com o financeiro. Diga que vai averiguar e já te retorna por aqui, sem prometer prazo.' };
      }),
    }),
    request_refund: tool({
      description: 'Reembolso, cancelamento ou troca: sempre vira pedido de aprovação.',
      inputSchema: z.object({ kind: z.enum(['REEMBOLSO', 'CANCELAMENTO', 'TROCA']), details: z.string().max(500), draft_reply: z.string().max(800) }),
      execute: wrap(ctx, 'request_refund', async ({ kind, details, draft_reply }) => approval(ctx, 'REFUND', { kind, details }, draft_reply)),
    }),
  };
}

// ------------------------------------------------------------------ GABRIEL (IA)
function gabrielTools(ctx: ToolCtx): ToolSet {
  return {
    get_full_thread_context: tool({
      description: 'Resumo, fatos, últimas 30 mensagens, chamados e aprovações desta conversa.',
      inputSchema: z.object({}),
      execute: wrap(ctx, 'get_full_thread_context', async () => ({
        resumo: ctx.thread.summary,
        fatos: ctx.thread.facts,
        historico: historyText(await recentMessages(ctx.thread.id, 30)),
        chamados: await q(`SELECT priority, category, summary, status FROM tickets WHERE contact_id = $1 ORDER BY created_at DESC LIMIT 5`, [ctx.contact.id]),
        aprovacoes: await q(`SELECT code, action, status, payload FROM pending_approvals WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 5`, [ctx.thread.id]),
      })),
    }),
    approve_special_condition: tool({
      description: 'Condição especial, prazo de desenvolvimento, contrato ou escopo fechado: cria aprovação pendente para o Gabriel real.',
      inputSchema: z.object({
        type: z.enum(['CUSTOM_TERM', 'CONTRACT', 'DEADLINE', 'DISCOUNT']),
        description: z.string().max(600),
        draft_reply: z.string().max(1000),
      }),
      execute: wrap(ctx, 'approve_special_condition', async ({ type, description, draft_reply }) => approval(ctx, type, { description }, draft_reply)),
    }),
    notify_real_gabriel: tool({
      description: 'Chama o Gabriel em pessoa (cliente estratégico irritado, incidente grave, proposta grande, pedido explícito).',
      inputSchema: z.object({ urgency: z.enum(['LOW', 'MEDIUM', 'HIGH']), summary: z.string().max(600) }),
      execute: wrap(ctx, 'notify_real_gabriel', async ({ urgency, summary }) => {
        await notifyGabriel(`${urgency === 'HIGH' ? '🚨' : '👋'} ${ctx.contact.name ?? ctx.contact.phone ?? ctx.contact.email} precisa de você (${urgency}): ${summary}`, ctx.thread.instance);
        return { ok: true, note: 'Gabriel avisado. Diga que ele vai falar pessoalmente assim que possível, sem prometer horário.' };
      }),
    }),
    schedule_meeting: joaoTools(ctx).schedule_meeting,
    create_support_ticket: claraTools(ctx).create_support_ticket,
    search_knowledge_base: claraTools(ctx).search_knowledge_base,
    get_product_catalog: catalogTool(ctx),
  };
}

/**
 * Assessor (Gustavo, no numero do Leo): suporte MachinePay ate onde der, catalogo da Girakids e aviso aos donos.
 * Sem base de conhecimento, sem lacuna que vira base, sem agendar e sem passar para outro agente.
 */
export function assessorTools(ctx: ToolCtx): ToolSet {
  const clara = claraTools(ctx);
  const { request_handoff: _h, report_knowledge_gap: _g, avisar_dono: _a, ...comuns } = shared(ctx);
  void _h; void _g; void _a;
  return {
    ...comuns,
    check_customer_status: clara.check_customer_status,
    get_full_thread_context: gabrielTools(ctx).get_full_thread_context,
    minha_mensalidade: tool({
      description: 'Mensalidade da MachinePay/CompactPay do cliente desta conversa, no Grupo GK: valor (R$ 40 por máquina), vencimento, se está em dia ou atrasado e o PIX em aberto. Se o cliente já disse a conta na conversa, passe em conta (ela vale mais que o telefone); senão acha pelo telefone desta conversa e, se não achar, pergunte a conta (busca aproximada). Pela conta: chame primeiro com confirmado=false, confirme com o cliente o nome da conta encontrado e só depois chame com confirmado=true.',
      inputSchema: z.object({
        conta: z.string().max(80).optional().describe('nome da conta (empresa) que o cliente disse'),
        confirmado: z.boolean().optional().describe('true só depois que o cliente confirmou que a conta encontrada é a dele'),
      }),
      execute: wrap(ctx, 'minha_mensalidade', async ({ conta: contaDita, confirmado: confirmadoDito }) => {
        let conta = contaDita; let confirmado = confirmadoDito;
        const REGRA = 'A mensalidade é R$ 40 por máquina. Informe só a situação deste cliente. Não prometa baixa, desconto nem prazo; se ele disser que já pagou, agradeça e diga que vai ser conferido.';
        const detalhar = async (cs: GkCliente[]) => {
          const out = [];
          for (const c of cs.slice(0, 2)) {
            const h = await gkHistorico(c.produto as GkProduto, c.id).catch(() => undefined);
            const abertas = (h?.cobrancas ?? []).filter((x) => x.situacao === 'PENDENTE' || x.situacao === 'ATRASADO').slice(0, 3)
              .map((x) => ({ competencia: x.competencia, valor: brl(x.valorMes ?? x.valor), vencimento: dia(x.vencimento), situacao: x.situacao, pix_copia_e_cola: x.pixCopiaCola ?? undefined }));
            out.push({ conta: c.nome, maquinas: c.totalMaquinas ?? undefined, mensalidade: c.totalMaquinas ? `${c.totalMaquinas} × R$ 40 = ${brl(c.totalMaquinas * 40)}` : 'R$ 40 por máquina', resumo: clienteLinha(c), em_aberto: abertas });
          }
          return { encontrado: true, clientes: out, regra: REGRA };
        };
        if (!conta?.trim()) conta = (await redis.get(`conta-cliente:${ctx.thread.id}`).catch(() => null)) ?? undefined;
        if (conta?.trim() && !confirmado && await redis.get(`conta-cliente:${ctx.thread.id}`).catch(() => null)) confirmado = true; // ja confirmada na conversa pelo diagnostico
        const peloTel = !conta?.trim() && ctx.contact.phone ? await gkPorTelefone(ctx.contact.phone).catch(() => [] as GkCliente[]) : [];
        if (peloTel.length) return detalhar(peloTel);
        if (!conta?.trim()) return { encontrado: false, regra: REGRA, orientacao: 'Não achei pelo telefone. Pergunte o nome da conta dele na MachinePay (como aparece no app). Enquanto isso, pode dizer que a mensalidade é R$ 40 por máquina.' };
        const todos = (await Promise.all((['machinepay', 'compactpay'] as GkProduto[]).map((p) => gkClientes(p).catch(() => [] as GkCliente[])))).flat();
        const achados = maisParecidos(todos, (c) => notaNome(conta, c.nome));
        if (!achados.length) return { encontrado: false, regra: REGRA, orientacao: `Não achei a conta "${conta}" no sistema. Pergunte uma vez como está escrito; se continuar sem achar, passe o suporte técnico (Gabriel e Mateus, do roteiro).` };
        if (achados.length > 3) return { encontrado: false, regra: REGRA, orientacao: 'Esse nome bate com várias contas: peça o nome completo da conta ou o CNPJ. Não diga nomes de outras contas.' };
        if (!confirmado) return { encontrado: true, precisa_confirmar: true, conta_encontrada: achados.map((c) => c.nome).join(' ou '), orientacao: 'Pergunte ao cliente se a conta dele é essa (diga o nome). Não passe valores antes de ele confirmar; depois chame de novo com confirmado=true e a mesma conta.' };
        return detalhar(achados);
      }),
    }),
    diagnostico_maquina: tool({
      description: 'Pagamento que não chegou ou não liberou, pix que não entra, máquina offline. Serve para QUEM JOGA (passe local: onde fica e qual máquina é, ex. "shopping tatuapé grua pokemon"; mais horário e valor do pix) e para o DONO DO PONTO (passe conta e ponto). Busca aproximada; confere offline/internet oscilando, último pagamento, se o pulso chegou e o último pulso, e manda o resumo ao Gabriel sozinho.',
      inputSchema: z.object({
        local: z.string().max(120).optional().describe('quem joga: onde fica a máquina (shopping, cidade, lugar), qual é (grua, take ball...) e o bichinho/tema (stitch, vingadores, pokémon...)'),
        conta: z.string().max(80).optional().describe('dono do ponto: nome da conta dele na MachinePay'),
        ponto: z.string().max(80).optional().describe('dono do ponto: nome do ponto ou caixa'),
        horario: z.string().max(20).optional().describe('horário do pagamento que não liberou'),
        valor: z.number().optional().describe('valor do pagamento em R$'),
        forma: z.enum(['pix', 'cartao']).optional().describe('pagou com pix ou cartão'),
      }),
      execute: wrap(ctx, 'diagnostico_maquina', async ({ local, conta, ponto, horario, valor, forma }) => {
        let nomeConta = conta?.trim();
        if (!nomeConta && !local && ctx.contact.phone) nomeConta = (await gkPorTelefone(ctx.contact.phone).catch(() => []))[0]?.nome;
        if (!nomeConta && !local) return { achou: false, orientacao: 'Pergunte numa mensagem só: onde fica a máquina (shopping, cidade, lugar), qual bichinho tinha nela (ex.: Stitch, Vingadores, Pokémon), o valor, se pagou com pix ou cartão e mais ou menos que horas. Se a pessoa for dona do ponto, peça o nome da conta e do ponto. Não peça número da máquina.' };
        const d = await diagnosticoMaquina({ conta: nomeConta, ponto, local, horario, valor, forma });
        if ('erro' in d || !d.achou) return { ...d, orientacao: 'NÃO mande lista de máquinas nem de pontos para o cliente. Se ainda não perguntou, pergunte UMA vez mais detalhe (quem joga: o lugar e qual máquina, horário e valor; dono do ponto: como a conta ou o ponto aparecem no app). Se já perguntou e de novo não achou, não peça mais: passe o suporte técnico (Gabriel e Mateus, do roteiro).' };
        // a conta achada vale para a mensalidade depois (nao cair no cadastro do telefone: teste real de 15/12)
        if (nomeConta && 'conta' in d && d.conta) await redis.set(`conta-cliente:${ctx.thread.id}`, nomeConta, 'EX', 86400).catch(() => undefined);
        const chave = `diag-gabriel:${ctx.thread.id}:${ponto ?? ''}`;
        if (await redis.set(chave, '1', 'EX', 1200, 'NX')) {
          const quem = ctx.contact.name ?? ctx.contact.phone ?? 'cliente';
          await notifyGabriel(`🔎 Gustavo (número do Léo) · ${quem}${ctx.contact.phone && ctx.contact.name ? ` (${ctx.contact.phone})` : ''} diz que o pagamento não chega:\n${d.resumo}`, ctx.thread.instance).catch(() => undefined);
        }
        // varias maquinas e o pagamento dele ainda nao apareceu: nao concluir nada (teste real de 15/12: dizia
        // "apareceu", depois "nao apareceu", depois "foi aprovado", olhando maquinas diferentes)
        const maqs = d.maquinas ?? [];
        // varias maquinas: so o valor nao basta para achar o pagamento dele (R$ 10 tem em varias); precisa do horario
        const achouPagamento = maqs.some((m) => m.achou_pagamento_citado) && (maqs.length === 1 || !!horario);
        if (!achouPagamento && maqs.length > 1) {
          return {
            achou: true, varias_maquinas: maqs.length, resumo_enviado_ao_gabriel: true,
            orientacao: horario
              ? 'O pagamento que ele citou não apareceu em nenhuma máquina desse lugar. Não afirme nada sobre online/offline nem sobre outros pagamentos. Diga que não localizou esse pagamento no sistema, peça o print do comprovante e passe o suporte técnico (Gabriel e Mateus, do roteiro).'
              : 'O LUGAR JÁ ESTÁ IDENTIFICADO (não pergunte o lugar, a cidade nem qual aeroporto de novo), mas ele tem mais de uma máquina. Falta só mais ou menos que horas foi: pergunte isso uma vez, com gentileza. Pix ou cartão é opcional: não insista. Assim que ele disser o horário, chame diagnostico_maquina de novo com o mesmo local, o horário e o valor. Não afirme nada sobre pagamento nem internet antes disso.',
          };
        }
        return {
          ...d, resumo_enviado_ao_gabriel: true,
          orientacao: 'Explique ao cliente em palavras simples o que viu (offline, internet oscilando, último pagamento e se o pulso chegou), sem jargão e sem listar nomes de máquina. Se o ponto tem mais de uma máquina, fale só da que tem problema. Offline ou oscilando: peça para conferir a internet do ponto (roteador, chip ou wifi) e religar a máquina. Se continuar, ou se ele pedir ligação, passe o contato do Gabriel e do Mateus que está no roteiro. Não diga que vai confirmar com o Leonardo: isso é suporte da MachinePay.',
        };
      }),
    }),
    avisar_dono: tool({
      description: 'Avisa o Léo e o Gabriel (pelo Maestro) quando você não consegue resolver, não sabe a resposta, ou o assunto precisa do Léo: agendar horário, reunião, visita ou ligação com ele, disponibilidade dele, condição especial, qualquer confirmação dele. Depois diga ao cliente só que vai confirmar com o Leonardo e retorna.',
      inputSchema: z.object({
        what: z.string().max(400).describe('o que a pessoa quer, em uma frase, com os dados que ela já passou (dia, hora, assunto)'),
        urgency: z.enum(['LOW', 'MEDIUM', 'HIGH']).default('MEDIUM'),
      }),
      execute: wrap(ctx, 'avisar_dono', async ({ what, urgency }) => {
        const key = `avisar-dono:${ctx.thread.id}`;
        if (!(await redis.set(key, '1', 'EX', 1200, 'NX'))) return { ok: true, note: 'Já avisado há pouco. Não repita que vai confirmar: diga com outras palavras que o recado já está com o Léo, ou só siga a conversa.' };
        const who = ctx.contact.name ?? ctx.contact.phone ?? ctx.contact.email;
        await notifyOwnersOf(ctx.thread.instance, `${urgency === 'HIGH' ? '🚨' : '🙋'} Gustavo (número do Léo): ${who}${ctx.contact.phone && ctx.contact.name ? ` (${ctx.contact.phone})` : ''} precisa de vocês: ${what}`);
        return { ok: true, note: 'Avisado. Diga uma vez, com suas palavras, que passou para o Léo e retorna (se já disse antes, não repita). Não confirme nada, não diga horário.' };
      }),
    }),
  };
}

export function toolsFor(agent: Specialist, ctx: ToolCtx): ToolSet {
  const specific = agent === 'JOAO' ? joaoTools(ctx) : agent === 'CLARA' ? claraTools(ctx) : gabrielTools(ctx);
  return { ...specific, ...shared(ctx) };
}
