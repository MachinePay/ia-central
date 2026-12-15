import { describe, expect, it, vi } from 'vitest';

// Gustavo, assessor do Leo (15/12): no numero do Leo a IA segue so o roteiro e o que os donos ensinaram
const consultas: string[] = [];
vi.mock('../src/lib/db.js', () => ({
  q: async (sql: string) => { consultas.push(sql); return sql.includes('owner_memory') ? [{ id: 1, instance: 'nucleo', fact: 'Quando pedirem o financeiro, passar o WhatsApp 11 90000-0000', updated_at: new Date() }] : []; },
  one: async () => undefined,
}));
const knowledgeFor = vi.fn(async () => ({ text: 'BASE: catálogo https://exemplo', evidence: ['base'] }));
const styleFor = vi.fn(async () => 'jeito do Léo');
vi.mock('../src/memory/style.js', () => ({ knowledgeFor, styleFor, ownMessagesTo: async () => [] }));
vi.mock('../src/tools/index.js', () => ({ toolsFor: () => ({}), assessorTools: () => ({}) }));
vi.mock('../src/lib/llm.js', () => ({ withFallback: async () => { throw new Error('sem IA no teste'); } }));

const { personaAtendimento, roteiroDo, numeroDoAssessor } = await import('../src/agents/roteiro.js');
const { systemPrompt } = await import('../src/agents/run.js');

const pack = (instance: string, role = 'LEAD') => ({
  thread: { id: 't1', instance, channel: 'WHATSAPP', company_slug: null, facts: {}, summary: null } as any,
  contact: { id: 'c1', role, name: 'Cliente', phone: '5511999990000', treatment: 'chama de "meu chapa"', tags: [] } as any,
  recent: [], block: [], blockText: 'quero fazer um pedido', companies: [],
});

describe('Gustavo no numero do Leo', () => {
  it('anotacao de contato do Maestro nao vai para o assessor', async () => {
    const { semContatos } = await import('../src/agents/run.js');
    expect(semContatos('- Leonardo Costa = 11 97117-3117\n- Desconto = sem autonomia\n- Comercial 1 = (11) 94205-8445 para pedidos')).toBe('- Desconto = sem autonomia\n- Comercial 1 = (11) 94205-8445 para pedidos');
  });
  it('o numero do Leo tem roteiro e quem fala e o Gustavo', () => {
    expect(roteiroDo('nucleo')?.prompt).toBe('gustavo');
    expect(roteiroDo('joao')).toBeUndefined();
    expect(numeroDoAssessor()).toBe('nucleo');
    expect(personaAtendimento('nucleo')).toEqual({ name: 'Gustavo', about: 'assessor do Léo (Leonardo)' });
  });

  it('nao usa a base nem o jeito aprendido; usa o roteiro e o que foi ensinado', async () => {
    knowledgeFor.mockClear(); styleFor.mockClear();
    const s = await systemPrompt('GABRIEL', pack('nucleo') as any, '');
    expect(knowledgeFor).not.toHaveBeenCalled();
    expect(styleFor).not.toHaveBeenCalled();
    expect(s.text).toContain('Você é Gustavo (assessor do Léo (Leonardo))');
    expect(s.text).toContain('(11) 99531-9977');
    expect(s.text).toContain('www.girakids.com');
    expect(s.text).toContain('O QUE O LÉO E O GABRIEL TE ENSINARAM');
    expect(s.text).toContain('(11) 94205-8445');
    expect(s.text).toContain('Quando pedirem o financeiro, passar o WhatsApp 11 90000-0000');
    expect(s.text).toContain('das 6h às 19h');
    expect(s.text).not.toContain('24 horas por dia');
    expect(s.text).not.toContain('meu chapa'); // jeito do Leo com o contato nao passa para o assessor
    expect(s.text).not.toContain('BASE:');
    // roteiro e regras ensinadas valem como fonte para o verificador (telefones, site)
    expect(s.evidence.join('\n')).toContain('(11) 97117-4080');
    expect(s.evidence.join('\n')).toContain('11 90000-0000');
  });

  it('os outros numeros continuam com a base e o jeito aprendido', async () => {
    knowledgeFor.mockClear();
    const s = await systemPrompt('JOAO', pack('joao') as any, '');
    expect(knowledgeFor).toHaveBeenCalled();
    expect(s.text).toContain('BASE: catálogo');
    expect(s.text).toContain('24 horas por dia');
    expect(s.text).not.toContain('assessor do Léo');
  });
});
