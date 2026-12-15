import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/db.js', () => ({ q: async () => [] }));
vi.mock('../src/delivery.js', () => ({ notifyInstanceOwner: async () => 'id' }));
const { textoResumoNoite } = await import('../src/owner/gustavo-noite.js');

const c = (o: Record<string, unknown>) => ({ nome: 'Marcos', telefone: '5511999990000', ultimaCliente: 'oi', ultimaGustavo: 'oi, aqui é o Gustavo', paraConfirmar: false, respondida: true, ...o }) as any;

describe('resumo da noite do Gustavo', () => {
  it('noite sem conversa nao manda nada', () => {
    expect(textoResumoNoite('Gustavo', [])).toBeUndefined();
  });
  it('separa o que o Leo precisa confirmar, o que foi atendido e o que ficou sem resposta', () => {
    const t = textoResumoNoite('Gustavo', [
      c({ nome: 'Ana', ultimaCliente: 'posso passar amanha 10h pra falar com o Leo?', paraConfirmar: true }),
      c({ nome: 'Bruno', ultimaCliente: 'minha maquina ta offline', ultimaGustavo: 'Ela voltou a ficar online agora' }),
      c({ nome: null, telefone: '5511888880000', ultimaCliente: 'boa noite', respondida: false }),
    ])!;
    expect(t).toContain('3 conversas');
    expect(t).toMatch(/Para você confirmar[^]*Ana \(5511999990000\): "posso passar amanha 10h/);
    expect(t).toMatch(/Atendidas:\n• Bruno[^]*→ Ela voltou a ficar online agora/);
    expect(t).toMatch(/sem resposta:\n• 5511888880000: "boa noite"/);
    expect(t).not.toMatch(/Atendidas:[^]*Ana/);
  });
  it('corta mensagem longa', () => {
    const t = textoResumoNoite('Gustavo', [c({ ultimaCliente: 'x'.repeat(500), paraConfirmar: true })])!;
    expect(t).toContain('…');
    expect(t.length).toBeLessThan(300);
  });
});
