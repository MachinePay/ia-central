import { describe, expect, it } from 'vitest';
import { AVISO_DO_DIA, avisoValendo } from '../src/support/aviso-do-dia.js';

describe('aviso da confraternizacao (11/12)', () => {
  it('vale so no numero do Joao, hoje ate as 18h', () => {
    expect(avisoValendo('joao', new Date('2026-12-11T10:00:00-03:00'))).toBe(true);
    expect(avisoValendo('joao', new Date('2026-12-11T17:59:00-03:00'))).toBe(true);
    expect(avisoValendo('joao', new Date('2026-12-11T18:00:00-03:00'))).toBe(false);
    expect(avisoValendo('joao', new Date('2026-12-14T09:00:00-03:00'))).toBe(false);
    expect(avisoValendo('suporte', new Date('2026-12-11T10:00:00-03:00'))).toBe(false);
  });
  it('fala da segunda 14/12 e tem a marca usada para nao repetir', () => {
    expect(AVISO_DO_DIA).toMatch(/segunda-feira \(14\/12\)/);
    expect(AVISO_DO_DIA).toMatch(/confraternização de fim de ano/);
  });
});
