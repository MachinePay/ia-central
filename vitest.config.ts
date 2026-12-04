import { defineConfig } from 'vitest/config';

// Testes sem rede e sem banco: valores falsos so para o env.ts carregar.
// Nunca le o .env (que aponta para a producao).
export default defineConfig({
  test: {
    dir: 'tests',
    env: {
      DATABASE_URL: 'postgres://teste:teste@127.0.0.1:1/teste',
      EVOLUTION_WEBHOOK_TOKEN: 'token-de-teste-123',
    },
  },
});
