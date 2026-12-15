import { expect, it, vi } from 'vitest';

vi.mock('../src/lib/db.js', () => ({ q: async () => [], one: async () => undefined }));
vi.mock('../src/lib/redis.js', () => ({ redis: { set: async () => 'OK' }, keys: {}, connection: {} }));
vi.mock('../src/lib/queues.js', () => ({ outboundQueue: {}, mediaQueue: {}, respondQueue: {} }));

const { assessorTools } = await import('../src/tools/index.js');

it('Gustavo: suporte MachinePay, catalogo e aviso aos donos; sem base, sem agendar, sem passar para outro agente', () => {
  const ctx = { thread: { id: 't', instance: 'nucleo', facts: {} }, contact: { id: 'c' }, agent: 'GABRIEL', companies: [], log: [], evidence: [], kbConsulted: false } as any;
  const nomes = Object.keys(assessorTools(ctx));
  for (const n of ['avisar_dono', 'maquina_conferir', 'maquina_liberar_jogada', 'minha_mensalidade', 'catalogo_girakids', 'check_customer_status']) expect(nomes).toContain(n);
  for (const n of ['search_knowledge_base', 'report_knowledge_gap', 'request_handoff', 'schedule_meeting', 'approve_special_condition', 'create_payment_link']) expect(nomes).not.toContain(n);
});

it('Gustavo acha as maquinas do cliente pelo telefone', () => {
  const ctx = { thread: { id: 't', instance: 'nucleo', facts: {} }, contact: { id: 'c' }, agent: 'GABRIEL', companies: [], log: [], evidence: [], kbConsulted: false } as any;
  expect(Object.keys(assessorTools(ctx))).toContain('minhas_maquinas');
});
