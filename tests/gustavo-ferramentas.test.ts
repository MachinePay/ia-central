import { expect, it, vi } from 'vitest';

vi.mock('../src/lib/db.js', () => ({ q: async () => [], one: async () => undefined }));
vi.mock('../src/lib/redis.js', () => ({ redis: { set: async () => 'OK' }, keys: {}, connection: {} }));
vi.mock('../src/lib/queues.js', () => ({ outboundQueue: {}, mediaQueue: {}, respondQueue: {} }));

const { assessorTools } = await import('../src/tools/index.js');

it('Gustavo: suporte MachinePay, catalogo e aviso aos donos; sem base, sem agendar, sem passar para outro agente', () => {
  const ctx = { thread: { id: 't', instance: 'nucleo', facts: {} }, contact: { id: 'c' }, agent: 'GABRIEL', companies: [], log: [], evidence: [], kbConsulted: false } as any;
  const nomes = Object.keys(assessorTools(ctx));
  for (const n of ['avisar_dono', 'diagnostico_maquina', 'minha_mensalidade', 'catalogo_girakids', 'check_customer_status']) expect(nomes).toContain(n);
  for (const n of ['search_knowledge_base', 'report_knowledge_gap', 'request_handoff', 'schedule_meeting', 'approve_special_condition', 'create_payment_link', 'maquina_conferir', 'maquina_liberar_jogada']) expect(nomes).not.toContain(n);
});

it('Gustavo tem o diagnostico de maquina', () => {
  const ctx = { thread: { id: 't', instance: 'nucleo', facts: {} }, contact: { id: 'c' }, agent: 'GABRIEL', companies: [], log: [], evidence: [], kbConsulted: false } as any;
  expect(Object.keys(assessorTools(ctx))).toContain('diagnostico_maquina');
});

it('acha o ponto pelo nome que o cliente fala', async () => {
  const { acharPonto } = await import('../src/integrations/suporte.js');
  const ms = [{ nome: 'Caixa Shopping Norte' }, { nome: 'Posto Ipiranga - Grua 2' }, { nome: 'Bar do Zé' }];
  expect(acharPonto(ms, 'bar do ze').map((m) => m.nome)).toEqual(['Bar do Zé']);
  expect(acharPonto(ms, 'shopping norte').map((m) => m.nome)).toEqual(['Caixa Shopping Norte']);
  expect(acharPonto(ms, 'ipiranga grua').map((m) => m.nome)).toEqual(['Posto Ipiranga - Grua 2']);
  expect(acharPonto(ms, 'padaria')).toEqual([]);
  expect(acharPonto(ms).length).toBe(3);
});
