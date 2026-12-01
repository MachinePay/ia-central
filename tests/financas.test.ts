/** Finanças pessoais (Meu Cantinho): regras que não dependem da API */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { acharPorNome, ehTransferencia, financasDono, resumir } = await import('../src/integrations/financas.ts');

test('finanças são só do Gabriel por padrão', () => {
  const antes = process.env.FINANCAS_DONO;
  delete process.env.FINANCAS_DONO;
  assert.equal(financasDono(), 'gabriel');
  process.env.FINANCAS_DONO = antes ?? '';
  if (antes === undefined) delete process.env.FINANCAS_DONO;
});

test('transferência entre contas não entra em receitas nem despesas', () => {
  const categorias = [
    { id: 1, name: 'Mercado', type: 'Despesa' as const, colorHex: '' },
    { id: 2, name: 'Transferência', type: 'Despesa' as const, colorHex: '' },
    { id: 3, name: 'transferencia entre banco', type: 'Receita' as const, colorHex: '' },
  ];
  const base = { walletId: 1, dueDate: '2026-12-01', paymentDate: null, description: 'x', status: 'Efetivado' as const };
  const r = resumir([
    { ...base, id: 1, amount: 50, type: 'Despesa', categoryId: 1 },
    { ...base, id: 2, amount: 300, type: 'Despesa', categoryId: 2 },
    { ...base, id: 3, amount: 300, type: 'Receita', categoryId: 3 },
  ], categorias);
  assert.deepEqual(r, { receitas: 0, despesas: 50, aReceber: 0, aPagar: 0 });
  assert.ok(ehTransferencia(categorias[2]));
});

test('conta pelo nome: exato, parcial e ambíguo', () => {
  const contas = [{ name: 'Nubank' }, { name: 'Nubank PJ' }, { name: 'Inter' }];
  assert.equal((acharPorNome(contas, 'nubank') as { name: string }).name, 'Nubank');
  assert.equal((acharPorNome(contas, 'inte') as { name: string }).name, 'Inter');
  assert.ok(Array.isArray(acharPorNome(contas, 'nub')));
  assert.equal(acharPorNome(contas, 'itau'), undefined);
});
