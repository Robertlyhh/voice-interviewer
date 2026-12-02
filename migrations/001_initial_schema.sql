-- 001: the schema from voice_interviewer_brief.md, unchanged.
create table studies (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  goal text not null,
  created_at timestamptz not null default now()
);
create table guide_questions (
  id uuid primary key default gen_random_uuid(),
  study_id uuid not null references studies(id) on delete cascade,
  position int not null check (position >= 1),
  text text not null,
  unique (study_id, position)
);
create table participants (
  id uuid primary key default gen_random_uuid(),
  study_id uuid not null references studies(id),
  first_name text not null,
  consent_at timestamptz not null
);
create table participant_contacts (
  participant_id uuid primary key references participants(id) on delete cascade,
  email text
);
create table interviews (
  id uuid primary key default gen_random_uuid(),
  study_id uuid not null references studies(id),
  participant_id uuid not null references participants(id),
  status text not null default 'live' check (status in ('live','completed','abandoned')),
  current_question int not null default 1 check (current_question >= 1),
  followups_used int not null default 0 check (followups_used between 0 and 1),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  check (ended_at is null or ended_at >= started_at)
);
create table turns (
  id bigint generated always as identity primary key,
  interview_id uuid not null references interviews(id) on delete cascade,
  seq int not null check (seq >= 0),
  speaker text not null check (speaker in ('agent','participant')),
  text text not null,
  question_position int,
  created_at timestamptz not null default now(),
  unique (interview_id, seq)
);
create table agent_events (
  id bigint generated always as identity primary key,
  interview_id uuid not null references interviews(id) on delete cascade,
  turn_id bigint references turns(id) on delete set null,
  kind text not null check (kind in ('llm_call','tool_call','stt','tts','error')),
  payload jsonb not null default '{}',
  latency_ms int check (latency_ms >= 0),
  created_at timestamptz not null default now()
);
create table themes (
  id uuid primary key default gen_random_uuid(),
  study_id uuid not null references studies(id) on delete cascade,
  label text not null,
  unique (study_id, label)
);
create table turn_themes (
  turn_id bigint not null references turns(id) on delete cascade,
  theme_id uuid not null references themes(id) on delete cascade,
  primary key (turn_id, theme_id)
);
