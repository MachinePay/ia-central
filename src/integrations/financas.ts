/**
 * Meu Cantinho: finanças pessoais, tarefas e agenda do Gabriel (projeto financeiro-pessoal, API em Docker).
 * Só o Gabriel usa: as ferramentas só entram no Maestro quando quem fala é o dono de FINANCAS_DONO.
 * FINANCAS_API_URL = endereço da API (ex.: http://localhost:3333 ou http://host.docker.internal:3333)
 * FINANCAS_API_KEY = a mesma API_KEY do .env do financeiro-pessoal (cabeçalho X-API-Key)
 */
const BASE = () => (process.env.FINANCAS_API_URL || 'http://localhost:3333').replace(/\/$/, '');
const CHAVE = () => process.env.FINANCAS_API_KEY || '';

export const financasLigada = () => !!CHAVE();

/** Número (instância) cujo dono tem acesso às finanças. Padrão: gabriel. */
export const financasDono = () => (process.env.FINANCAS_DONO || 'gabriel').trim();

export async function financas<T = any>(path: string, init?: { method: string; body?: unknown }): Promise<T> {
  if (!financasLigada()) throw new Error('Finanças sem acesso configurado (falta FINANCAS_API_KEY)');
  const r = await fetch(`${BASE()}${path}`, {
    method: init?.method ?? 'GET',
    signal: AbortSignal.timeout(20_000),
    headers: { 'x-api-key': CHAVE(), ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const txt = await r.text();
  if (!r.ok) {
    let err = txt; try { err = JSON.parse(txt).message ?? txt; } catch { /* texto */ }
    throw new Error(`Finanças: ${String(err).slice(0, 200) || r.status}`);
  }
  return (txt ? JSON.parse(txt) : null) as T;
}

export type Conta = { id: number; name: string; type: string; balance: number };
export type Categoria = { id: number; name: string; type: 'Receita' | 'Despesa'; colorHex: string };
export type Transacao = {
  id: number; description: string; amount: number; type: 'Receita' | 'Despesa'; walletId: number; categoryId: number | null;
  dueDate: string; paymentDate: string | null; status: 'Efetivado' | 'Pendente';
};

const plain = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
export const ehTransferencia = (c?: Pick<Categoria, 'name'>) => !!c && plain(c.name).startsWith('transfer');

/** Acha pelo nome: exato, depois começo, depois contém. Mais de um candidato = pergunta. */
export function acharPorNome<T extends { name: string }>(lista: T[], nome: string): T | T[] | undefined {
  const n = plain(nome);
  const exato = lista.filter((x) => plain(x.name) === n);
  if (exato.length === 1) return exato[0];
  const parcial = lista.filter((x) => plain(x.name).startsWith(n) || plain(x.name).includes(n));
  if (parcial.length === 1) return parcial[0];
  return parcial.length ? parcial : undefined;
}

export const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Totais do período sem as transferências (elas só movem dinheiro entre contas) */
export function resumir(transacoes: Transacao[], categorias: Categoria[]) {
  const transf = new Set(categorias.filter(ehTransferencia).map((c) => c.id));
  const r = { receitas: 0, despesas: 0, aReceber: 0, aPagar: 0 };
  for (const t of transacoes) {
    if (t.categoryId && transf.has(t.categoryId)) continue;
    const pago = t.status === 'Efetivado';
    if (t.type === 'Receita') { if (pago) r.receitas += t.amount; else r.aReceber += t.amount; }
    else if (pago) r.despesas += t.amount; else r.aPagar += t.amount;
  }
  return r;
}

/** Rotas da API, para o Maestro achar o caminho certo */
export const ROTAS_FINANCAS: Array<[string, string, string]> = [
  ['GET', '/transactions/dashboard', 'saldo total e pendências do mês'],
  ['GET', '/wallets', 'contas e saldo de cada uma'],
  ['POST', '/wallets', 'nova conta {name, type: Corrente|Poupança|Crédito, balance}'],
  ['PATCH', '/wallets/:id', 'editar conta {name?, type?, balance? (saldo atual desejado)}'],
  ['DELETE', '/wallets/:id', 'apagar conta (apaga as transações dela)'],
  ['GET', '/categories', 'categorias'],
  ['POST', '/categories', 'nova categoria {name, type: Receita|Despesa, colorHex?}'],
  ['PATCH', '/categories/:id', 'editar categoria'],
  ['DELETE', '/categories/:id', 'apagar categoria'],
  ['GET', '/transactions', 'transações; filtros: month, year, startDate, endDate (AAAA-MM-DD), walletId, categoryId, status (Efetivado|Pendente), type, search'],
  ['POST', '/transactions', 'nova transação {description, amount, type: Receita|Despesa, walletId, categoryId, dueDate, status}'],
  ['PATCH', '/transactions/:id', 'editar transação (qualquer campo)'],
  ['PATCH', '/transactions/:id/baixa', 'dar baixa (marca como paga/recebida)'],
  ['DELETE', '/transactions/:id', 'apagar transação'],
  ['GET', '/tasks', 'tarefas; filtro status (A Fazer|Em Andamento|Concluído)'],
  ['POST', '/tasks', 'nova tarefa {title, description?, priority: Alta|Média|Baixa, dueDate?}'],
  ['PATCH', '/tasks/:id', 'editar tarefa (ex.: {status: "Concluído"})'],
  ['DELETE', '/tasks/:id', 'apagar tarefa'],
  ['GET', '/events', 'compromissos; filtros startDate, endDate'],
  ['POST', '/events', 'novo compromisso {title, description?, startDate: AAAA-MM-DDTHH:mm, endDate?}'],
  ['DELETE', '/events/:id', 'apagar compromisso'],
];
