-- Hand-off reminder (owner choice 2026-12-17: remind after 30 minutes if
-- nobody answered). One reminder per hand-off; this column records it so the
-- 10-minute cron never repeats it. Additive and nullable: nothing else reads it.
ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;
