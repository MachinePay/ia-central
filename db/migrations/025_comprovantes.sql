-- Comprovantes de pagamento que os clientes mandam no WhatsApp da Girakids (o pedido a que se referem e se ja foi
-- expedido). Todo dia as 10h o Joao manda a lista dos pagos que ainda nao foram para a expedicao.
CREATE TABLE IF NOT EXISTS app.comprovantes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id     uuid NOT NULL UNIQUE,
  thread_id      uuid NOT NULL,
  contact_id     uuid,
  instance       text NOT NULL,
  valor          numeric(12,2),
  pedido_id      text,
  pedido_numero  text,
  pedido_total   numeric(12,2),
  como           text NOT NULL,          -- link | conversa | cadastro | nao_achou
  recebido_em    timestamptz NOT NULL,
  fechado_em     timestamptz,            -- expedido, cancelado ou vencido: sai da lista
  fechado_por    text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comprovantes_abertos ON app.comprovantes (recebido_em) WHERE fechado_em IS NULL;
