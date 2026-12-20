-- Owner 2026-12-20: reply to a WhatsApp customer without a computer. The owner
-- tells Claude the reply in chat; Claude adds a row here and the cron
-- /api/cron/operator-outbox sends it (every minute) and records the result.
CREATE TABLE IF NOT EXISTS operator_outbox (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id),
  body            TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 1500),
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS operator_outbox_pending_idx
  ON operator_outbox (created_at) WHERE status = 'pending';
ALTER TABLE operator_outbox ENABLE ROW LEVEL SECURITY;
-- No policies: only the service role (server) reads/writes this table.
