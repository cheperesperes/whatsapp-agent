-- Owner 2026-12-18: reply to a handed-off customer by swiping "Reply" on the
-- WhatsApp alert. Each operator alert's WhatsApp message id is linked to the
-- customer it is about; a reply to that alert is relayed to the customer.
CREATE TABLE IF NOT EXISTS operator_alert_links (
  alert_wamid    TEXT PRIMARY KEY,
  customer_phone TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Idempotency: Meta can deliver the same webhook more than once; a relayed
-- operator message is recorded so it is never sent to the customer twice.
CREATE TABLE IF NOT EXISTS operator_relays (
  operator_message_id TEXT PRIMARY KEY,
  customer_phone      TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE operator_alert_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_relays ENABLE ROW LEVEL SECURITY;
-- No policies: only the service role (server) reads/writes these tables.
