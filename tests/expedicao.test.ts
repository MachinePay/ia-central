import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/db.js', () => ({ one: async () => undefined }));
const { ehSemResposta, expedicaoAberta, fechouEm, MARCA_AVISO, notaExpedicaoFechada, quandoAbre } = await import('../src/support/expedicao.js');

const t = (s: string) => new Date(`${s}-03:00`);

describe('expedicao da Girakids: seg a sex, 9h as 18h', () => {
  it('aberta so no horario de dia util', () => {
    expect(expedicaoAberta(t('2026-12-15T09:00:00'))).toBe(true);   // terca
    expect(expedicaoAberta(t('2026-12-15T17:59:00'))).toBe(true);
    expect(expedicaoAberta(t('2026-12-15T18:00:00'))).toBe(false);
    expect(expedicaoAberta(t('2026-12-15T08:59:00'))).toBe(false);
    expect(expedicaoAberta(t('2026-12-19T10:00:00'))).toBe(false);  // sabado
    expect(expedicaoAberta(t('2026-12-20T10:00:00'))).toBe(false);  // domingo
  });
  it('quando abre de novo', () => {
    expect(quandoAbre(t('2026-12-14T23:30:00'))).toBe('amanhã');               // segunda a noite (Ibrael)
    expect(quandoAbre(t('2026-12-15T07:00:00'))).toBe('hoje a partir das 9h');
    expect(quandoAbre(t('2026-12-18T19:00:00'))).toBe('na segunda');           // sexta a noite
    expect(quandoAbre(t('2026-12-19T10:00:00'))).toBe('na segunda');           // sabado
    expect(quandoAbre(t('2026-12-20T10:00:00'))).toBe('amanhã');               // domingo
  });
  it('o aviso vale desde o ultimo fechamento (18h do ultimo dia util)', () => {
    expect(fechouEm(t('2026-12-14T23:30:00')).toISOString()).toBe(t('2026-12-14T18:00:00').toISOString());
    expect(fechouEm(t('2026-12-15T07:00:00')).toISOString()).toBe(t('2026-12-14T18:00:00').toISOString());
    expect(fechouEm(t('2026-12-21T08:00:00')).toISOString()).toBe(t('2026-12-18T18:00:00').toISOString()); // segunda cedo -> sexta
  });
  it('a nota pede a marca do aviso e, depois de avisar, o silencio', () => {
    expect(notaExpedicaoFechada(false, t('2026-12-14T23:30:00'))).toMatch(/confirma com eles amanhã/);
    expect(notaExpedicaoFechada(true, t('2026-12-14T23:30:00'))).toMatch(/SEM_RESPOSTA/);
    expect(MARCA_AVISO.test('A expedição funciona de segunda a sexta, das 9h às 18h. Amanhã confirmo com eles!')).toBe(true);
    expect(MARCA_AVISO.test('De segunda a sexta das 9 às 18h, amanhã te falo')).toBe(true);
  });
  it('reconhece o "nao responder"', () => {
    expect(ehSemResposta('SEM_RESPOSTA')).toBe(true);
    expect(ehSemResposta(' [SEM_RESPOSTA] ')).toBe(true);
    expect(ehSemResposta('Amanhã confirmo')).toBe(false);
  });
});
