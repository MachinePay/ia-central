-- Revisao diaria das conversas da IA: erros achados (e a regra para nao repetir)
CREATE TABLE IF NOT EXISTS app.ai_audits (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id  uuid NOT NULL,
  instance   text NOT NULL,
  dia        date NOT NULL,
  tipo       text NOT NULL,
  gravidade  text NOT NULL,
  o_que      text NOT NULL,
  regra      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_audits_dia ON app.ai_audits (instance, dia);
