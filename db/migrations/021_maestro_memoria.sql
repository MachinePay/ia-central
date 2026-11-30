-- Memoria permanente do Maestro: o que os donos ensinaram ("Leo Chefe = 11 97117-9038", "Clube Kids = cliente Livia").
-- instance NULL = vale para todos os donos; com numero = so daquele dono.
CREATE TABLE IF NOT EXISTS app.owner_memory (
  id          bigserial PRIMARY KEY,
  instance    text,
  fact        text NOT NULL,
  source      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Pedidos agendados ao Maestro ("toda segunda as 8h me manda as maquinas offline do Clube Kids")
CREATE TABLE IF NOT EXISTS app.maestro_schedules (
  id          bigserial PRIMARY KEY,
  instance    text NOT NULL,                 -- numero do dono que pediu (responde no "Voce" dele)
  request     text NOT NULL,                 -- o pedido, como sera feito na hora
  repeat      text NOT NULL DEFAULT 'uma_vez', -- uma_vez | diario | dias_uteis | semanal | mensal
  weekdays    int[] NOT NULL DEFAULT '{}',   -- semanal: 0=domingo ... 6=sabado
  time_local  text,                          -- HH:MM (hora local)
  next_at     timestamptz NOT NULL,
  last_run_at timestamptz,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS maestro_schedules_due_idx ON app.maestro_schedules (next_at) WHERE active;
