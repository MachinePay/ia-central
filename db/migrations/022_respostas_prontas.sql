-- Respostas prontas: varias versoes (aprendidas das respostas reais da equipe) para as perguntas de sempre
-- (cumprimento, catalogo). Sai sem passar pelo modelo grande; a versao e sorteada e nunca repete a ultima.
CREATE TABLE IF NOT EXISTS app.quick_replies (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance      text NOT NULL,
  intent        text NOT NULL,                       -- saudacao_pergunta, saudacao_simples, catalogo
  periodo       text NOT NULL DEFAULT 'qualquer',    -- manha, tarde, noite, qualquer
  perfil        text NOT NULL DEFAULT 'todos',       -- novo, recorrente, todos (perfil do cliente que recebeu)
  text          text NOT NULL,
  source        text NOT NULL DEFAULT 'aprendido',   -- aprendido (da equipe) ou manual
  vezes_equipe  int NOT NULL DEFAULT 1,              -- quantas vezes a equipe mandou essa resposta
  usos          int NOT NULL DEFAULT 0,              -- quantas vezes a IA usou
  last_used_at  timestamptz,
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (instance, intent, periodo, perfil, text)
);
CREATE INDEX IF NOT EXISTS quick_replies_busca ON app.quick_replies (instance, intent) WHERE active;

-- perfil do cliente: {tipo: novo|recorrente, tom: informal|formal|neutro, mensagens, pedidos, atualizado}
ALTER TABLE app.contacts ADD COLUMN IF NOT EXISTS perfil jsonb NOT NULL DEFAULT '{}'::jsonb;
