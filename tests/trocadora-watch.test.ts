import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/delivery.js', () => ({ notifyInstanceOwner: async () => 'id' }));
vi.mock('../src/integrations/agarramais.js', () => ({ agarramais: async () => ({}), agarramaisLigada: () => false }));
vi.mock('../src/integrations/suporte.js', () => ({ maquinasAgarraMais: async () => [], OFFLINE_KEY: 'k', offlineDesde: async () => undefined }));
vi.mock('../src/lib/redis.js', () => ({ redis: {} }));
vi.mock('../src/lib/logger.js', () => ({ logger: { warn: () => undefined } }));
vi.mock('../src/lib/owners.js', () => ({ ownPhone: async () => undefined }));
vi.mock('../src/lib/env.js', () => ({ centralInstance: () => undefined, instanceRoles: () => new Map() }));
const { situacaoTrocadora } = await import('../src/workers/machine-watch.js');

describe('trocadora: o mesmo selo da tela', () => {
  it('pronta so com o display PRONTA e online', () => {
    expect(situacaoTrocadora({ id: '1', trocadora: { status: 'ONLINE' }, estado: { lcd: 'PRONTA: Aguardando Venda', pronta: true } }).pronta).toBe(true);
  });
  it('qualquer outra coisa nao e pronta', () => {
    expect(situacaoTrocadora({ id: '1', reinicio: { emAndamento: true }, estado: { pronta: true } }).texto).toBe('reiniciando');
    expect(situacaoTrocadora({ id: '1', erro: 'timeout' }).texto).toBe('sem leitura');
    expect(situacaoTrocadora({ id: '1', trocadora: { status: 'OFFLINE' }, estado: { pronta: false } }).texto).toBe('offline');
    expect(situacaoTrocadora({ id: '1', trocadora: { status: 'ONLINE' }, estado: { lcd: 'SEM FICHAS', pronta: false } }).texto).toBe('display: "SEM FICHAS"');
  });
});
