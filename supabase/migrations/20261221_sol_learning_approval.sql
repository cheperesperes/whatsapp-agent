-- Sol's coach proposes one lesson at a time and the owner approves it
-- (owner decision 2026-12-21). Additive: the code already deployed keeps working.

alter table public.sol_learnings drop constraint if exists sol_learnings_status_check;
alter table public.sol_learnings add constraint sol_learnings_status_check
  check (status in ('active','proposed','rejected','retired'));

alter table public.sol_learnings
  add column if not exists scope text not null default 'all' check (scope in ('all','cuba','usa')),
  add column if not exists conversation_id uuid references public.conversations(id) on delete set null,
  add column if not exists customer_said text,
  add column if not exists sol_said text,
  add column if not exists better_reply text,
  add column if not exists decided_at timestamptz;

-- Only one lesson can wait for the owner at a time.
create unique index if not exists sol_learnings_one_proposed
  on public.sol_learnings (status) where status = 'proposed';

-- These two active lessons contradict the Tienda Cuba rules (no [[PAYLINK]] for
-- Cuba; a Cuba-ad customer is assumed to buy for family in Cuba), so they
-- stay active for U.S. chats only.
update public.sol_learnings set scope = 'usa'
  where id in ('ab8cd5f4-3420-43e0-aa75-625f4523d439', 'c56c1abc-7fd4-4918-b126-280f07715b36');

-- One row per coach run, so a run that saves nothing leaves a trace.
create table if not exists public.sol_learning_runs (
  id uuid primary key default gen_random_uuid(),
  ran_at timestamptz not null default now(),
  reviewed int not null default 0,
  too_short int not null default 0,
  failed int not null default 0,
  candidates int not null default 0,
  result text not null,
  error text
);
alter table public.sol_learning_runs enable row level security;
