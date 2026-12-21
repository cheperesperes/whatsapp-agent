-- Owner 2026-12-21: "can we arrange a WhatsApp text as well?" — a WhatsApp
-- notice to the owner for every new paid order, next to the store's email.
-- One row per order: the primary key is the claim that stops a second send.
CREATE TABLE IF NOT EXISTS operator_order_alerts (
  order_id   UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  status     TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  wamid      TEXT,
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE operator_order_alerts ENABLE ROW LEVEL SECURITY;
-- No policies: only the service role (server) reads/writes this table.
