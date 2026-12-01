import { tool } from 'ai';
import { z } from 'zod';
import { logger } from '../lib/logger.js';
import {
  acharPorNome, brl, ehTransferencia, financas, financasLigada, resumir, ROTAS_FINANCAS,
  type Categoria, type Conta, type Transacao,
} from '../integrations/financas.js';

/**
 * Ferramentas das finanças pessoais (Meu Cantinho). Só entram no Maestro para o dono de FINANCAS_DONO:
 * nunca para o Leo, nunca para os agentes que falam com clientes.
 */

const hoje = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const semAcesso = { erro: 'Finanças sem acesso configurado (falta FINANCAS_API_KEY no .env da IA)' };
const erro = (e: unknown) => ({ erro: String(e instanceof Error ? e.message : e).slice(0, 300) });

/** Conta pelo nome; devolve erro legível quando não acha ou acha mais de uma */
async function conta(nome: string): Promise<Conta | { erro: string }> {
  const contas = await financas<Conta[]>('/wallets');
  const achou = acharPorNome(contas, nome);
  if (!achou) return { erro: `Não achei a conta "${nome}". Contas: ${contas.map((c) => c.name).join(', ') || 'nenhuma cadastrada'}.` };
  if (Array.isArray(achou)) return { erro: `"${nome}" bate com mais de uma conta: ${achou.map((c) => c.name).join(', ')}. Pergunte qual.` };
  return achou;
}

/** Categoria pelo nome (do tipo certo); cria se não existir */
async function categoria(nome: string, tipo: 'Receita' | 'Despesa'): Promise<Categoria | { erro: string }> {
  const todas = (await financas<Categoria[]>('/categories')).filter((c) => c.type === tipo);
  const achou = acharPorNome(todas, nome);
  if (Array.isArray(achou)) return { erro: `"${nome}" bate com mais de uma categoria: ${achou.map((c) => c.name).join(', ')}. Pergunte qual.` };
  return achou ?? financas<Categoria>('/categories', { method: 'POST', body: { name: nome.trim().replace(/^./, (c) => c.toUpperCase()), type: tipo } });
}

export function financasTools(done: (s: string) => string) {
  return {
    financas_resumo: tool({
      description: 'Finanças pessoais do Gabriel (Meu Cantinho): saldo de cada conta, receitas, despesas, a pagar e a receber do mês e contas atrasadas. Transferências entre contas não contam como receita nem despesa. mes/ano padrão: o atual.',
      inputSchema: z.object({ mes: z.number().int().min(1).max(12).optional(), ano: z.number().int().optional() }),
      execute: async ({ mes, ano }) => {
        if (!financasLigada()) return semAcesso;
        try {
          const [h, m] = [hoje(), hoje().slice(5, 7)];
          const [contas, categorias, transacoes] = await Promise.all([
            financas<Conta[]>('/wallets'),
            financas<Categoria[]>('/categories'),
            financas<Transacao[]>(`/transactions?month=${mes ?? Number(m)}&year=${ano ?? Number(h.slice(0, 4))}`),
          ]);
          const r = resumir(transacoes, categorias);
          const transf = new Set(categorias.filter(ehTransferencia).map((c) => c.id));
          const atrasadas = (await financas<Transacao[]>('/transactions?status=Pendente'))
            .filter((t) => t.dueDate < h && !(t.categoryId && transf.has(t.categoryId)));
          return {
            saldo_total: brl(contas.reduce((s, c) => s + c.balance, 0)),
            contas: contas.map((c) => `${c.name} (${c.type}): ${brl(c.balance)}`),
            mes: { receitas: brl(r.receitas), despesas: brl(r.despesas), a_receber: brl(r.aReceber), a_pagar: brl(r.aPagar), resultado: brl(r.receitas - r.despesas) },
            atrasadas: atrasadas.slice(0, 15).map((t) => `#${t.id} ${t.description} · ${brl(t.amount)} · venceu ${t.dueDate.split('-').reverse().join('/')}`),
          };
        } catch (e) { return erro(e); }
      },
    }),

    financas_lancar: tool({
      description: `Lança nas finanças pessoais do Gabriel. tipo Despesa ou Receita: precisa de valor, descricao, conta (nome) e categoria (nome; cria se não existir). tipo Transferencia: move dinheiro entre duas contas dele (conta = de onde sai, conta_destino = para onde vai); não conta como receita nem despesa.
data: AAAA-MM-DD (padrão hoje). pago: true se já foi pago/recebido/feito (padrão: true se a data é hoje ou antes). Se ele mandou lançar, lance; só pergunte o que faltar.`,
      inputSchema: z.object({
        tipo: z.enum(['Despesa', 'Receita', 'Transferencia']),
        valor: z.number().positive(),
        descricao: z.string().optional(),
        conta: z.string(),
        conta_destino: z.string().optional(),
        categoria: z.string().optional(),
        data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        pago: z.boolean().optional(),
      }),
      execute: async ({ tipo, valor, descricao, conta: nomeConta, conta_destino, categoria: nomeCategoria, data, pago }) => {
        if (!financasLigada()) return semAcesso;
        try {
          const dueDate = data ?? hoje();
          const status = (pago ?? dueDate <= hoje()) ? 'Efetivado' : 'Pendente';
          const origem = await conta(nomeConta);
          if ('erro' in origem) return origem;

          if (tipo === 'Transferencia') {
            if (!conta_destino) return { erro: 'Falta a conta de destino da transferência.' };
            const destino = await conta(conta_destino);
            if ('erro' in destino) return destino;
            if (destino.id === origem.id) return { erro: 'Origem e destino são a mesma conta.' };
            const [saida, entrada] = [await categoria('Transferência', 'Despesa'), await categoria('Transferência', 'Receita')];
            if ('erro' in saida) return saida;
            if ('erro' in entrada) return entrada;
            const description = descricao?.trim() || `Transferência: ${origem.name} → ${destino.name}`;
            const base = { description, amount: valor, dueDate, status };
            await financas('/transactions', { method: 'POST', body: { ...base, type: 'Despesa', walletId: origem.id, categoryId: saida.id } });
            await financas('/transactions', { method: 'POST', body: { ...base, type: 'Receita', walletId: destino.id, categoryId: entrada.id } });
            logger.info({ valor, de: origem.name, para: destino.name }, 'financas: transferencia');
            return { ok: done(`transferência de ${brl(valor)} de ${origem.name} para ${destino.name} (${status === 'Efetivado' ? 'feita' : `agendada para ${dueDate}`})`) };
          }

          if (!descricao?.trim()) return { erro: 'Falta a descrição (ex.: mercado, salário).' };
          if (!nomeCategoria?.trim()) return { erro: 'Falta a categoria.' };
          const cat = await categoria(nomeCategoria, tipo);
          if ('erro' in cat) return cat;
          const t = await financas<Transacao>('/transactions', {
            method: 'POST',
            body: { description: descricao.trim(), amount: valor, type: tipo, walletId: origem.id, categoryId: cat.id, dueDate, status },
          });
          logger.info({ id: t.id, tipo, valor }, 'financas: lancamento');
          return { ok: done(`${tipo.toLowerCase()} #${t.id} lançada: ${t.description} · ${brl(valor)} · ${origem.name} · ${cat.name} · ${status === 'Efetivado' ? (tipo === 'Despesa' ? 'paga' : 'recebida') : `pendente, vence ${dueDate}`}`) };
        } catch (e) { return erro(e); }
      },
    }),

    financas_consultar: tool({
      description: `Lê qualquer coisa do sistema de finanças, tarefas e agenda pessoal do Gabriel (GET). Rotas:
${ROTAS_FINANCAS.filter(([m]) => m === 'GET').map(([m, r, n]) => `${m} ${r} · ${n}`).join('\n')}
Os dados são só para o Gabriel: nunca repasse para contatos.`,
      inputSchema: z.object({ caminho: z.string().describe('ex.: /transactions?month=12&year=2026&status=Pendente') }),
      execute: async ({ caminho }) => {
        if (!financasLigada()) return semAcesso;
        if (!caminho.startsWith('/')) return { erro: 'O caminho começa com /' };
        try {
          const r = await financas<unknown>(caminho);
          const lista = Array.isArray(r) ? r : undefined;
          return lista && lista.length > 100 ? { total: lista.length, primeiros_100: lista.slice(0, 100), obs: 'Muitos itens: use filtros.' } : r;
        } catch (e) { return erro(e); }
      },
    }),

    financas_executar: tool({
      description: `Cria, altera ou apaga no sistema pessoal do Gabriel (finanças, tarefas, agenda) quando financas_lancar não cobre: dar baixa, editar ou apagar transação, contas, categorias, tarefas e compromissos. Rotas:
${ROTAS_FINANCAS.filter(([m]) => m !== 'GET').map(([m, r, n]) => `${m} ${r} · ${n}`).join('\n')}
Uma transferência são duas transações (saída e entrada, mesma descrição e data): ao apagar ou dar baixa, faça nas duas. Se ele mandou fazer, faça; para apagar, confirme antes o que vai sumir.`,
      inputSchema: z.object({
        metodo: z.enum(['POST', 'PATCH', 'DELETE']),
        caminho: z.string(),
        corpo: z.record(z.string(), z.unknown()).optional(),
        o_que_faz: z.string().describe('em palavras simples, para o registro'),
      }),
      execute: async ({ metodo, caminho, corpo, o_que_faz }) => {
        if (!financasLigada()) return semAcesso;
        if (!caminho.startsWith('/')) return { erro: 'O caminho começa com /' };
        try {
          const r = await financas<unknown>(caminho, { method: metodo, body: corpo });
          logger.info({ metodo, caminho, o_que_faz }, 'financas: acao');
          return { ok: done(o_que_faz), resultado: r };
        } catch (e) { return erro(e); }
      },
    }),
  };
}
