import { env } from '../lib/env.js';
import { buscaParecida, normBusca } from './busca.js';

/**
 * Girakids (loja de brinquedos no atacado): catalogo publico (precos, pacotes, estoque) para todas as IAs
 * e, com login (GIRAKIDS_EMAIL / GIRAKIDS_SENHA), vendas e boletos para o dono.
 */
export type GkProduto = {
  id: string; sku: string; nome: string; descricao?: string | null; categoria: string; precoVenda: number; precoOriginal?: number | null;
  blackFriday?: boolean; unidadesPacote: number; estoque: number; disponivel: boolean; modoVenda?: string; imagemUrl?: string | null;
};

const BASE = () => env.GIRAKIDS_API_URL.replace(/\/$/, '');
export const LOJA_URL = 'https://girakidsfrontend.vercel.app';

export const COMO_PEDIR = [
  'Girakids: brinquedos e insumos no atacado para máquinas de grua e vending (bolinhas, cápsulas, brinquedos de cápsula, pelúcias, peças e máquinas).',
  'Preço do catálogo é por UNIDADE; a venda é em PACOTES. Total = preço unitário x unidades do pacote x quantidade de pacotes.',
  'Não tem pedido mínimo; cada item é no mínimo 1 pacote. Produto esgotado não entra no pedido (só os sob encomenda).',
  `Pedido pelo site: ${LOJA_URL}/catalogo -> escolhe os produtos -> carrinho (${LOJA_URL}/checkout) -> entrega -> pagamento -> confirma. Precisa de cadastro com CPF ou CNPJ.`,
  'Entrega: retirar na loja (grátis, Av. Cachoeira Paulista, 17), transportadora (combinada com o comercial), Correios PAC/SEDEX ou Braspress (o site calcula pelo CEP).',
  'Pagamento: PIX ou cartão pelo site, link de cartão enviado pelo comercial, ou "combinar com o comercial". Cartão de crédito tem taxa conforme as parcelas.',
  'Se preferir, o comercial monta o pedido pelo WhatsApp: precisa dos produtos e quantidades em pacotes, CPF/CNPJ, endereço ou retirada e a forma de pagamento.',
].join('\n');

/** Busca no catalogo: por semelhanca no catalogo inteiro (o cliente nao fala o nome certinho); se o site nao responder, a busca do site. */
type Catalogo = { produtos: GkProduto[]; total: number; paginas: number; categorias?: Array<{ categoria: string; total: number }>; parecidos?: boolean; pontos?: number[] };
export async function catalogo(o: { busca?: string; categoria?: string; pagina?: number }): Promise<Catalogo> {
  if (!o.busca) return catalogoBruto(o);
  const todos = await catalogoInteiro().catch(() => undefined);
  if (todos?.length) {
    const base = o.categoria ? todos.filter((p) => normBusca(p.categoria) === normBusca(o.categoria!)) : todos;
    const r = buscaParecida(base, o.busca);
    if (r.produtos.length) return { produtos: r.produtos, total: r.produtos.length, paginas: 1, parecidos: !r.exato, pontos: r.pontos };
  }
  return catalogoPeloSite(o.busca, o);
}

// catalogo inteiro (166 produtos, 2 paginas de 100) por 60 s: preco sempre fresco, sem bater no site a cada palavra
let inteiro: { at: number; produtos: GkProduto[] } | undefined;
async function catalogoInteiro(): Promise<GkProduto[]> {
  if (inteiro && Date.now() - inteiro.at < 60_000) return inteiro.produtos;
  const produtos: GkProduto[] = [];
  for (let pagina = 1; pagina <= 10; pagina++) {
    const u = new URL(`${BASE()}/catalogo`);
    u.searchParams.set('limite', '100');
    u.searchParams.set('pagina', String(pagina));
    const r = await fetch(u, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`catálogo Girakids respondeu ${r.status}`);
    const j = (await r.json()) as { produtos: GkProduto[]; paginas: number };
    produtos.push(...j.produtos);
    if (pagina >= (j.paginas || 1)) break;
  }
  inteiro = { at: Date.now(), produtos };
  return produtos;
}

/** Busca do proprio site (frase exata); se nao achar, tenta com menos palavras. Reserva para quando o catalogo inteiro falha. */
async function catalogoPeloSite(busca: string, o: { categoria?: string; pagina?: number }): Promise<Catalogo> {
  const busca0 = normBusca(busca);
  const palavras = busca0.split(/\s+/).filter((w) => w.length > 1 && !/^(de|da|do|com|para|pct|pacote|pacotes|unidade|unidades)$/.test(w));
  const tentativas = [busca, palavras.slice(0, 3).join(' '), palavras.slice(0, 2).join(' '), palavras[0]].filter((t, i, a) => t && a.indexOf(t) === i);
  let ultimo: Catalogo | undefined;
  for (const t of tentativas) {
    const r = await catalogoBruto({ ...o, busca: t });
    ultimo = r;
    if (r.produtos.length) return r;
  }
  return { ...(ultimo as Catalogo), produtos: [], total: 0 };
}

async function catalogoBruto(o: { busca?: string; categoria?: string; pagina?: number }) {
  const u = new URL(`${BASE()}/catalogo`);
  if (o.busca) u.searchParams.set('busca', o.busca);
  if (o.categoria) u.searchParams.set('categoria', o.categoria);
  if (o.pagina) u.searchParams.set('pagina', String(o.pagina));
  u.searchParams.set('limite', '30');
  const r = await fetch(u, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`catálogo Girakids respondeu ${r.status}`);
  return r.json() as Promise<{ produtos: GkProduto[]; total: number; paginas: number; categorias?: Array<{ categoria: string; total: number }> }>;
}

const brl = (n: number) => `R$ ${Number(n).toFixed(2).replace('.', ',')}`;
/** Linha curta e com as contas feitas (preco por unidade e por pacote), para a IA nao errar conta. */
export function produtoLinha(p: GkProduto): string {
  const pacote = p.precoVenda * (p.unidadesPacote || 1);
  return `${p.nome}${p.descricao ? ` (${p.descricao})` : ''} · SKU ${p.sku} · ${p.categoria} · ${brl(p.precoVenda)} a unidade`
    + (p.unidadesPacote > 1 ? `, pacote com ${p.unidadesPacote} = ${brl(pacote)}` : '')
    + (p.blackFriday && p.precoOriginal ? ` (promoção, antes ${brl(p.precoOriginal)})` : '')
    + (!p.disponivel || p.estoque <= 0 ? ' · ESGOTADO' : '');
}

// ------------------------------------------------------------------ com login (so para o dono)
// chave da IA (GIRAKIDS_API_KEY, cabecalho X-API-Key): sem login; e-mail e senha ficam de reserva
export const girakidsLogado = () => !!(env.GIRAKIDS_API_KEY || (env.GIRAKIDS_EMAIL && env.GIRAKIDS_SENHA));
let token: { value: string; at: number } | undefined;
async function login() {
  const r = await fetch(`${BASE()}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: env.GIRAKIDS_EMAIL, senha: env.GIRAKIDS_SENHA }), signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`login na Girakids recusado (${r.status})`);
  const j = (await r.json()) as { token?: string };
  if (!j.token) throw new Error('Girakids não devolveu token');
  token = { value: j.token, at: Date.now() };
  return j.token;
}
export async function girakids<T = any>(path: string, init?: { method: string; body?: unknown }): Promise<T> {
  if (!girakidsLogado()) throw new Error('Girakids sem acesso configurado (falta GIRAKIDS_API_KEY no Render)');
  const go = (auth: Record<string, string>) => fetch(`${BASE()}${path}`, {
    method: init?.method ?? 'GET', signal: AbortSignal.timeout(45_000),
    headers: { ...auth, ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  let r: Response;
  if (env.GIRAKIDS_API_KEY) r = await go({ 'x-api-key': env.GIRAKIDS_API_KEY });
  else {
    const t = token && Date.now() - token.at < 24 * 3600_000 ? token.value : await login();
    r = await go({ authorization: `Bearer ${t}` });
    if (r.status === 401) r = await go({ authorization: `Bearer ${await login()}` });
  }
  if (!r.ok) {
    const msg = await r.text().catch(() => '');
    let err = msg; try { err = JSON.parse(msg).error ?? JSON.parse(msg).message ?? msg; } catch { /* texto */ }
    throw new Error(`Girakids: ${String(err).slice(0, 200) || r.status}`);
  }
  const txt = await r.text();
  return (txt ? JSON.parse(txt) : null) as T;
}

// ------------------------------------------------------------------ orcamento -> pedido (usuario da IA com permissao VENDAS)
export type ItemPedido = { produto: string; pacotes: number };
export type ClientePedido = { nome: string; telefone?: string; documento?: string; email?: string; cep?: string; rua?: string; numero?: string; complemento?: string; bairro?: string; cidade?: string; estado?: string };

/** Acha o produto do catalogo pelo SKU (exato) ou pelo nome. */
export async function acharProduto(ref: string): Promise<GkProduto | { varios: string[] } | undefined> {
  // a IA manda de varios jeitos: "SKU 45625", "Bolinha 32mm 001", "001 (Bolinha pula pula de 32mm)"
  const norm = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const clean = ref.replace(/^\s*sku[:\s#]*/i, '').trim();
  const words = norm(clean).replace(/[()"”“,.;:]/g, ' ').split(/\s+/).filter(Boolean);
  const hay = (p: GkProduto) => norm(`${p.nome} ${p.descricao ?? ''} ${p.sku} ${p.categoria ?? ''}`);
  const tries = [...new Set([clean, clean.replace(/\(.*?\)/g, ' ').replace(/\s+/g, ' ').trim(), ...(clean.match(/\b\d{3,6}\b/g) ?? [])])].filter(Boolean);
  let varios: string[] | undefined;
  for (const t of tries) {
    const r = await catalogo({ busca: t });
    const bySku = r.produtos.find((p) => p.sku.toLowerCase() === t.toLowerCase());
    if (bySku) return bySku;
    const exact = r.produtos.filter((p) => [norm(p.nome), norm(`${p.nome} (${p.descricao ?? ''})`)].includes(norm(clean)));
    if (exact.length === 1) return exact[0];
    const all = r.produtos.filter((p) => words.every((w) => hay(p).includes(w)));
    if (all.length === 1) return all[0];
    if (r.produtos.length === 1) return r.produtos[0];
    // busca por semelhanca: o primeiro bem a frente do segundo e o produto ("Capsula 2 polegadas Minions" = o encapsulado, nao o mostruario)
    if (r.pontos && r.pontos.length > 1 && r.pontos[0] >= r.pontos[1] * 1.25) return r.produtos[0];
    if (!varios && r.produtos.length > 1) varios = r.produtos.slice(0, 8).map(produtoLinha);
  }
  return varios ? { varios } : undefined;
}

export type PedidoResumo = { id: string; numero: number; tipo: string; total: number; subtotal?: number; frete?: number; taxas?: number; formaPagamento?: string; parcelasCartao?: number | null; itens: Array<{ nome: string; quantidade: number; unidadesPacote: number; precoUnitario: number; total: number }> };

export async function criarOrcamento(o: { itens: Array<{ produtoId: string; quantidade: number }>; cliente: ClientePedido; clienteId?: string; metodoEnvio?: string; formaPagamento?: string; parcelasCartao?: number; observacoes?: string }): Promise<PedidoResumo> {
  return girakids<PedidoResumo>('/orcamentos', { method: 'POST', body: {
    itens: o.itens, cliente: o.cliente, ...o.cliente, clienteId: o.clienteId || undefined, // conta do cliente no site: o pedido aparece na conta dele
    metodoEnvio: o.metodoEnvio || undefined, formaPagamento: o.formaPagamento || 'A_DEFINIR', parcelasCartao: o.parcelasCartao || undefined,
    observacoes: o.observacoes ?? 'Orçamento feito pela IA (WhatsApp).',
  } });
}

export const gerarPedido = (orcamentoId: string) => girakids<PedidoResumo>(`/orcamentos/${orcamentoId}/gerar-pedido`, { method: 'POST', body: {} });

export function resumoPedido(p: PedidoResumo): string {
  const itens = (p.itens ?? []).map((i) => `${i.quantidade} pct ${i.nome} (${i.unidadesPacote} un) = ${brl(Number(i.total))}`).join('; ');
  const taxa = Number(p.taxas ?? 0);
  const forma = formaLabel(p.formaPagamento, p.parcelasCartao);
  const parcelas = p.formaPagamento === 'CREDITO_ONLINE' && (p.parcelasCartao ?? 1) > 1 ? ` (${p.parcelasCartao}x de ${brl(Number(p.total) / Number(p.parcelasCartao))})` : '';
  return `${p.tipo === 'ORCAMENTO' ? 'Orçamento' : 'Pedido'} nº ${p.numero}: ${itens}${p.frete ? ` + frete ${brl(Number(p.frete))}` : ''}`
    + `${taxa > 0 ? ` + taxa do cartão ${brl(taxa)}` : ''} · total ${brl(Number(p.total))}${parcelas}${forma ? ` · pagamento: ${forma}` : ''}`;
}

// ------------------------------------------------------------------ pagamento por link (PIX, debito e credito)
/** Formas que o Joao vende: tudo por link (cobranca online da Girakids, hoje pela SumUp). */
export type FormaLink = 'PIX_ONLINE' | 'CREDITO_ONLINE' | 'DEBITO_ONLINE';
export const FORMAS_LINK: FormaLink[] = ['PIX_ONLINE', 'CREDITO_ONLINE', 'DEBITO_ONLINE'];

export function formaLabel(forma?: string, parcelas?: number | null): string {
  if (forma === 'PIX_ONLINE') return 'PIX';
  if (forma === 'DEBITO_ONLINE') return 'cartão de débito (link)';
  if (forma === 'CREDITO_ONLINE') return `cartão de crédito em ${parcelas || 1}x (link)`;
  return forma && forma !== 'A_DEFINIR' ? forma.toLowerCase().replace(/_/g, ' ') : '';
}

// mesma tabela padrao do sistema da Girakids (src/utils/formasPagamento.js); a configurada la tem prioridade
const TAXAS_CREDITO_PADRAO: Record<number, number> = { 1: 3.15, 2: 4.39, 3: 5.19, 4: 5.99, 5: 6.79, 6: 7.59, 7: 8.39, 8: 9.19, 9: 9.99, 10: 10.79, 11: 11.59, 12: 12.39 };
const arred = (n: number) => Math.round(n * 100) / 100;

export async function taxasPagamento(): Promise<{ credito: Record<number, number>; debito: number }> {
  const r = await girakids<any>('/checkout/opcoes').catch(() => null);
  const credito = { ...TAXAS_CREDITO_PADRAO };
  for (const [k, v] of Object.entries(r?.taxasCartao ?? {})) if (Number(k) >= 1 && Number(k) <= 12 && v != null && !Number.isNaN(Number(v))) credito[Number(k)] = Number(v);
  const deb = r?.formas?.find((f: any) => f.codigo === 'DEBITO_ONLINE')?.taxa;
  return { credito, debito: deb != null ? Number(deb) : 0.85 };
}

/** Total de cada forma de pagamento para o mesmo pedido (a taxa entra no valor do link). */
export async function opcoesPagamento(p: PedidoResumo): Promise<string[]> {
  const base = arred(Number(p.total) - Number(p.taxas ?? 0));
  const t = await taxasPagamento();
  const comTaxa = (pct: number) => arred(base + arred((base * pct) / 100));
  const linhas = [`PIX: ${brl(base)}`, `Débito: ${brl(comTaxa(t.debito))}`];
  for (let n = 1; n <= 12; n++) {
    const total = comTaxa(t.credito[n]);
    linhas.push(n === 1 ? `Crédito à vista (1x): ${brl(total)}` : `Crédito ${n}x de ${brl(total / n)} (total ${brl(total)})`);
  }
  return linhas;
}

/** Troca a forma de pagamento (e as parcelas) de um orcamento: o total e recalculado pela Girakids com a taxa. */
export async function trocarPagamento(id: string, forma: string, parcelas?: number): Promise<PedidoResumo> {
  return girakids<PedidoResumo>(`/pedidos/${id}/forma-pagamento`, { method: 'PUT', body: { formaPagamento: forma, parcelasCartao: forma === 'CREDITO_ONLINE' ? parcelas || 1 : undefined } });
}

/** Frete pelo sistema da Girakids (Correios PAC/SEDEX, Braspress, retirada, transportadora) para os itens e o CEP. */
export async function cotarFrete(cep: string, itens: ItemPedido[]) {
  const resolved: Array<{ produtoId: string; quantidade: number }> = [];
  let subtotal = 0;
  for (const it of itens) {
    const p = await acharProduto(it.produto);
    if (!p) return { erro: `Não identifiquei "${it.produto}" no catálogo para calcular o frete. Tente de novo com o SKU do catálogo (é interno: nunca peça SKU ou código ao cliente).` };
    if ('varios' in p) return { erro: `"${it.produto}" bate com vários produtos. Use o SKU de um destes; se não souber qual, pergunte ao cliente pelo nome (nunca fale SKU ou código para ele):`, opcoes: p.varios };
    resolved.push({ produtoId: p.id, quantidade: it.pacotes });
    subtotal += p.precoVenda * (p.unidadesPacote || 1) * it.pacotes;
  }
  const r = await girakids<{ opcoes: Array<{ metodo: string; nome: string; valor: number; prazoDias: number | null; disponivel: boolean; motivo?: string }>; pesoGramas: number }>(
    '/checkout/frete', { method: 'POST', body: { cep: cep.replace(/\D/g, ''), itens: resolved } },
  );
  // o sistema ja escolhe pelo peso (leve: Correios; pesado: transportadora): a IA oferece so o que veio disponivel
  const outra = (o: { metodo: string; nome: string }) => /outra/i.test(o.nome) || /OUTRA/i.test(o.metodo);
  const disponiveis = (r.opcoes ?? []).filter((o) => o.disponivel && !outra(o));
  return {
    subtotal_produtos: brl(subtotal),
    peso: `${((r.pesoGramas ?? 0) / 1000).toFixed(1)} kg`,
    ofereca: disponiveis.map((o) => /retir/i.test(o.nome) || /RETIR/i.test(o.metodo)
      ? `${o.nome}: sem custo`
      : `${o.nome}: ${o.valor ? brl(o.valor) : 'sem custo'}${o.prazoDias ? ` · ${o.prazoDias} dias úteis` : ''}${o.valor ? ` · total com produtos ${brl(subtotal + o.valor)}` : ''}`),
    regra: 'Ofereça ao cliente só as opções de "ofereca", com valor e total (o sistema já escolheu Correios ou transportadora pelo peso da caixa). '
      + 'Se o cliente quiser outra transportadora (uma que ele indica ou que não está na lista), NÃO invente valor: chame frete_outra_transportadora.',
  };
}

// ------------------------------------------------------------------ conta (login) do cliente no site
export type ContaGirakids = { id: string; nome: string; email: string | null; documento: string | null; telefone: string | null; totalPedidos?: number };

/**
 * Pedidos do cliente em andamento no sistema (ultimos dias, nem cancelados nem enviados): o comercial pode ter
 * lancado o pedido na mao (07/12, Glauco: pedido feito e pago, e a IA montou outro com outro PIX).
 */
export type PedidoAndamento = { id: string; numero: string; criado: string; total: number; pagamento: string; itens: string };
export async function pedidosEmAndamento(conta: Pick<ContaGirakids, 'email' | 'documento'>, dias = 15): Promise<PedidoAndamento[]> {
  const doc = (conta.documento ?? '').replace(/\D/g, '');
  const email = conta.email && !/sememail/i.test(conta.email) ? conta.email.toLowerCase() : '';
  if (!doc && !email) return [];
  const inicio = new Date(Date.now() - dias * 86_400_000).toISOString().slice(0, 10);
  // por e-mail e por documento (o documento pode estar gravado com pontuacao): junta os dois
  const listas = await Promise.all([email, doc].filter(Boolean).map((b) =>
    girakids<{ itens: any[] }>(`/pedidos?busca=${encodeURIComponent(b)}&inicio=${inicio}&limite=20`).then((x) => x.itens ?? [])));
  const vistos = new Set<string>();
  const r = { itens: listas.flat().filter((p) => !vistos.has(p.id) && !!vistos.add(p.id)) };
  const FIN: Record<string, string> = { PAGO: 'pago', AGUARDANDO_PAGAMENTO: 'aguardando pagamento', ATRASADO: 'pagamento atrasado', PARCIAL: 'pago em parte' };
  return (r.itens ?? [])
    // a busca do site e por "contem": so os pedidos deste cadastro mesmo
    .filter((p) => (doc && String(p.documento ?? '').replace(/\D/g, '') === doc) || (email && String(p.clienteEmail ?? '').toLowerCase() === email))
    .filter((p) => p.statusVendas !== 'CANCELADO' && p.statusExpedicao !== 'EXPEDIDO')
    .map((p) => ({
      id: p.id,
      numero: String(p.numeroFormatado ?? p.numero),
      criado: new Date(p.createdAt).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }),
      total: Number(p.total),
      pagamento: FIN[p.statusFinanceiroEfetivo ?? p.statusFinanceiro] ?? String(p.statusFinanceiroEfetivo ?? p.statusFinanceiro ?? '').toLowerCase(),
      itens: (p.itens ?? []).map((i: any) => `${i.quantidade} pct ${i.nome ?? 'item'}`).join(', '),
    }));
}
export const pedidoAndamentoLinha = (p: PedidoAndamento) => `pedido de ${p.criado} · ${brl(p.total)} · ${p.pagamento} · ${p.itens}`;

/** Procura a conta do cliente no site (por e-mail, CPF/CNPJ, nome ou telefone). */
export async function buscarContaCliente(busca: string): Promise<ContaGirakids[]> {
  const b = busca.trim();
  if (b.length < 2) return [];
  const r = await girakids<any[]>(`/usuarios/clientes?busca=${encodeURIComponent(b)}`);
  const digitos = b.replace(/\D/g, '');
  const ehDoc = /^[\d.\-\/\s]+$/.test(b) && (digitos.length === 11 || digitos.length === 14);
  const ehEmail = /@/.test(b);
  return (r ?? []).filter((u) => !u.role || u.role === 'CLIENTE')
    // CPF/CNPJ e e-mail: so a conta exata (a busca do site acha parecidos)
    .filter((u) => !ehDoc || String(u.documento ?? '').replace(/\D/g, '') === digitos)
    .filter((u) => !ehEmail || String(u.email ?? '').toLowerCase() === b.toLowerCase())
    .map((u) => ({
    id: String(u.id), nome: u.nome, email: u.email ?? null, documento: u.documento ?? null, telefone: u.telefone ?? null, totalPedidos: u.totalPedidos,
  }));
}

/** O que o cliente reconhece como login: o e-mail de verdade; conta criada sem e-mail ("...@sememail...") vira CPF/CNPJ ou nome. */
export const loginDe = (c: Pick<ContaGirakids, 'email' | 'documento' | 'nome'>) =>
  c.email && !/sememail/i.test(c.email) ? c.email : c.documento ? `${c.documento.length === 14 ? 'CNPJ' : 'CPF'} terminado em ${c.documento.slice(-4)}` : `cadastro no nome ${c.nome}`;

export const contaLinha = (c: ContaGirakids) =>
  `${c.nome} · login ${loginDe(c)}${c.documento ? ` · doc final ${c.documento.slice(-4)}` : ''}${c.totalPedidos ? ` · ${c.totalPedidos} pedidos` : ''} [id ${c.id}]`;

/** Endereco pelo CEP (ViaCEP): o cliente so precisa dizer o numero. */
export async function enderecoPorCep(cep: string): Promise<{ rua: string; bairro: string; cidade: string; estado: string } | undefined> {
  const d = cep.replace(/\D/g, '');
  if (d.length !== 8) return undefined;
  const r = await fetch(`https://viacep.com.br/ws/${d}/json/`, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  const j: any = r?.ok ? await r.json().catch(() => undefined) : undefined;
  if (!j || j.erro) return undefined;
  return { rua: j.logradouro ?? '', bairro: j.bairro ?? '', cidade: j.localidade ?? '', estado: j.uf ?? '' };
}

export type NovaConta = { nome: string; email: string; documento: string; telefone: string; cep: string; rua: string; numero: string; complemento?: string; bairro: string; cidade: string; estado: string };

/**
 * Cria a conta de cliente no site. Tenta pelo cadastro interno (com troca de senha no primeiro acesso);
 * sem essa permissao, usa o cadastro publico ("Criar Nova Conta"). Devolve a conta e a senha provisoria.
 */
export async function criarContaCliente(d: NovaConta): Promise<{ conta: ContaGirakids; senha: string }> {
  const senha = `Gk${Math.random().toString(36).slice(2, 8)}${Math.floor(10 + Math.random() * 89)}`;
  const corpo = { ...d, documento: d.documento.replace(/\D/g, ''), cep: d.cep.replace(/\D/g, ''), telefone: d.telefone.replace(/\D/g, ''), email: d.email.trim().toLowerCase(), senha };
  let u: any;
  try {
    u = await girakids('/usuarios', { method: 'POST', body: { ...corpo, role: 'CLIENTE', trocarSenha: true } });
  } catch (e) {
    const msg = String((e as Error).message);
    if (/j[aá] existe/i.test(msg)) throw new Error('Já existe uma conta com esse e-mail no site.');
    if (!/permiss|acesso|403|negad/i.test(msg)) throw e;
    const r = await fetch(`${BASE()}/auth/registrar`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corpo), signal: AbortSignal.timeout(30_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Girakids: ${String(j.error ?? j.message ?? r.status).slice(0, 200)}`);
    u = j.usuario ?? j;
  }
  return { conta: { id: String(u.id), nome: u.nome, email: u.email ?? corpo.email, documento: u.documento ?? corpo.documento, telefone: u.telefone ?? corpo.telefone }, senha };
}
