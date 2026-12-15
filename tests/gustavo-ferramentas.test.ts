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

it('busca com arredondamento: conta e ponto parecidos', async () => {
  const { notaNome, maisParecidos, acharPonto } = await import('../src/integrations/suporte.js');
  expect(notaNome('AgarraMais', 'Agarra Mais')).toBe(1);
  expect(notaNome('agara mais', 'Agarra Mais')).toBeGreaterThanOrEqual(0.75);
  expect(notaNome('AgarraMais', 'Mais Saúde')).toBeLessThan(0.75);
  expect(maisParecidos(['Agarra Mais', 'Agarra Mais Eventos', 'Bar do Zé'], (c) => notaNome('agarra mais', c))).toEqual(['Agarra Mais']);
  const ms = [{ nome: 'Shop. Tatuapé - Grua 1' }, { nome: 'Shop. Tatuapé - Take Ball' }, { nome: 'Take Ball GRU T1' }, { nome: 'Boulevard Tatuape Grua' }];
  expect(acharPonto(ms, 'tatuape').length).toBe(3);
  expect(acharPonto(ms, 'shopping tatuape').map((m) => m.nome)).toEqual(['Shop. Tatuapé - Grua 1', 'Shop. Tatuapé - Take Ball', 'Boulevard Tatuape Grua']);
  expect(acharPonto(ms, 'take bal gru').map((m) => m.nome)).toContain('Take Ball GRU T1');
  expect(acharPonto(ms, 'padaria')).toEqual([]);
});

it('mensalidade do Gustavo aceita a conta do cliente (com confirmacao)', async () => {
  const { assessorTools } = await import('../src/tools/index.js');
  const t: any = assessorTools({ thread: { id: 't', instance: 'nucleo', company_slug: 'x' }, contact: { id: 'c' }, agent: 'CLARA' } as any);
  const shape = t.minha_mensalidade.inputSchema.shape;
  expect(Object.keys(shape)).toEqual(expect.arrayContaining(['conta', 'confirmado']));
  expect(t.minha_mensalidade.description).toContain('R$ 40 por máquina');
});

it('diagnostico serve para quem joga (pelo local) e para o dono do ponto', async () => {
  const { assessorTools } = await import('../src/tools/index.js');
  const t: any = assessorTools({ thread: { id: 't', instance: 'nucleo', company_slug: 'x' }, contact: { id: 'c' }, agent: 'CLARA' } as any);
  expect(Object.keys(t.diagnostico_maquina.inputSchema.shape)).toEqual(expect.arrayContaining(['local', 'conta', 'ponto', 'horario', 'valor']));
});

it('horario dito: "3 e meia" de tarde e 15:30', async () => {
  const { horarioDito } = await import('../src/integrations/suporte.js');
  const agora = new Date('2026-12-15T16:00:00-03:00').getTime();
  const hora = (t?: number) => (t ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', day: '2-digit' }).format(new Date(t)) : t);
  expect(hora(horarioDito('umas 3 e meia', agora))).toBe('15, 15:30');
  expect(hora(horarioDito('15:30', agora))).toBe('15, 15:30');
  expect(hora(horarioDito('10h', agora))).toBe('15, 10:00');
  expect(hora(horarioDito('9 da noite', agora))).toBe('14, 21:00');
});

it('quem joga: "maquina de pegar bichinho no tatuape" acha as gruas do tatuape', async () => {
  const { notaNome, maisParecidos } = await import('../src/integrations/suporte.js');
  const ms = ['Shop. Tatuapé - Grua Stitch', 'Shop. Tatuapé - Take Ball', 'Grua 01 Pokemon GRU - Mezanino', 'Boulevard Tatuape Grua Vingadores'];
  const onde = 'shopping tatuape maquina de pegar bichinho grua';
  expect(maisParecidos(ms, (n) => notaNome(onde, n))).toEqual(['Shop. Tatuapé - Grua Stitch', 'Boulevard Tatuape Grua Vingadores']);
  expect(maisParecidos(ms, (n) => notaNome('tatuape grua stitch', n))).toEqual(['Shop. Tatuapé - Grua Stitch']);
});

it('"grua grande" acha a Grua Gigante', async () => {
  const { notaNome, maisParecidos } = await import('../src/integrations/suporte.js');
  const ms = ['Grua Gigante GRU - Mezanino', 'Grua 01 Pokemon GRU - Mezanino', 'Take Ball GRU T1'];
  expect(maisParecidos(ms, (n) => notaNome('gru aeroporto grua gigante', n))).toEqual(['Grua Gigante GRU - Mezanino']);
});
