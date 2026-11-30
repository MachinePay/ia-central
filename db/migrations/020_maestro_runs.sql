-- Cada pedido feito ao Maestro: o que pediram, o que ele fez, erros, tempo e custo (tela "O que o Maestro fez")
CREATE TABLE IF NOT EXISTS app.maestro_runs (
  id          bigserial PRIMARY KEY,
  instance    text NOT NULL,              -- numero de quem pediu (gabriel, nucleo...)
  request     text NOT NULL,
  reply       text,
  actions     jsonb NOT NULL DEFAULT '[]', -- o que ele fez de fato (ferramentas que deram certo)
  tools       jsonb NOT NULL DEFAULT '[]', -- ferramentas chamadas, na ordem
  errors      jsonb NOT NULL DEFAULT '[]', -- erros das ferramentas ou da IA
  status      text NOT NULL,              -- ok | parcial | erro
  latency_ms  integer,
  cost_usd    numeric(10, 5),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS maestro_runs_created_idx ON app.maestro_runs (created_at DESC);
