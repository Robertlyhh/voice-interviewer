-- 002: theme analysis (Card 4).
-- Each link between a theme and an answer keeps the quote that supports it: a passage copied
-- word for word from that answer (the server checks this before saving).
alter table turn_themes add column quote text not null check (length(quote) > 0);

-- One row per analysis model call. agent_events cannot hold these: it needs an interview,
-- and an analysis belongs to a study.
create table analysis_runs (
  id bigint generated always as identity primary key,
  study_id uuid not null references studies(id) on delete cascade,
  status text not null check (status in ('saved', 'failed')),
  payload jsonb not null default '{}', -- model, tokens and counts; for a failure, the error
  latency_ms int not null check (latency_ms >= 0), -- the whole model call
  created_at timestamptz not null default now()
);
