-- =============================================================================
-- 223 — SUBTAREFAS (da tarefa e do compromisso) e ARQUIVOS da tarefa
--
-- Sugestão de cliente: "que as tarefas e compromissos tivessem subtarefas, e
-- que essas subtarefas também fossem editáveis com datas, observações, anexos".
--
-- subtarefas: de UMA tarefa ou de UM compromisso (nunca os dois). Some junto
-- com o dono.
--
-- tarefa_anexos: arquivo de uma tarefa ou de uma subtarefa, no bucket privado
-- `dados-arquivos` (conta na cota de 500 MB). Mesma ideia da 219:
-- ⚠️ `user_id` sem chave estrangeira e o dono vira NULL ao ser apagado, de
-- propósito: a linha precisa sobreviver pra limpeza (JOB 2A) saber qual arquivo
-- tirar do storage.
--
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =============================================================================
create table if not exists public.subtarefas (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.users(id) on delete cascade,
  tarefa_id      uuid references public.tarefas(id) on delete cascade,
  compromisso_id uuid references public.compromissos(id) on delete cascade,
  titulo         text not null,
  observacao     text,
  data           date,
  hora           text,
  concluida      boolean not null default false,
  ordem          integer not null default 0,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint subtarefas_um_dono check (num_nonnulls(tarefa_id, compromisso_id) = 1),
  constraint subtarefas_hora_formato check (hora is null or hora ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  constraint subtarefas_hora_com_data check (hora is null or data is not null)
);
create index if not exists subtarefas_user        on public.subtarefas (user_id);
create index if not exists subtarefas_tarefa      on public.subtarefas (tarefa_id);
create index if not exists subtarefas_compromisso on public.subtarefas (compromisso_id);

create table if not exists public.tarefa_anexos (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null,
  tarefa_id    uuid references public.tarefas(id) on delete set null,
  subtarefa_id uuid references public.subtarefas(id) on delete set null,
  path         text not null unique,
  nome         text not null,
  tamanho      bigint,
  pronto       boolean not null default false, -- true depois que o arquivo subiu
  created_at   timestamptz not null default now()
);
create index if not exists tarefa_anexos_user      on public.tarefa_anexos (user_id);
create index if not exists tarefa_anexos_tarefa    on public.tarefa_anexos (tarefa_id);
create index if not exists tarefa_anexos_subtarefa on public.tarefa_anexos (subtarefa_id);

alter table public.subtarefas    enable row level security;
alter table public.tarefa_anexos enable row level security;
revoke all on public.subtarefas, public.tarefa_anexos from anon, authenticated;
grant all on public.subtarefas, public.tarefa_anexos to service_role;

notify pgrst, 'reload schema';
