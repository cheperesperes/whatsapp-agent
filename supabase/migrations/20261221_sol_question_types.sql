-- What customers ask, by type, and whether Sol answered it (owner 2026-12-21).
-- Written by the daily coach. Additive.
alter table public.sol_interaction_reviews
  add column if not exists questions jsonb not null default '[]'::jsonb;
