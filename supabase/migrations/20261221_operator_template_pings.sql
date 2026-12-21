-- Owner 2026-12-21: order notices and hand-off alerts must reach the owner even
-- when his 24-hour WhatsApp window is closed. When Meta rejects an alert for
-- that reason, Sol sends the matching approved template. One row per rejected
-- alert: the primary key is the claim that stops a second template.
CREATE TABLE IF NOT EXISTS operator_template_pings (
  alert_wamid TEXT PRIMARY KEY,
  template    TEXT NOT NULL,
  result      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE operator_template_pings ENABLE ROW LEVEL SECURITY;
-- No policies: only the service role (server) reads/writes this table.
