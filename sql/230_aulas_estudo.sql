-- =============================================================================
-- 230 — ESTUDOS: aulas (ou tópicos) dentro dos módulos e disciplinas
--
-- Sugestão de cliente: ao registrar um curso ou concurso, poder cadastrar os
-- módulos e as aulas, com a duração de cada uma, e ver o progresso ao marcar.
--
-- O módulo do curso é a própria `disciplinas` (é ela que o registro de estudo já
-- usa). A aula é de um módulo ou, num curso sem módulos, direto do curso.
--
-- `sessao_id`: o tempo de estudo que nasceu ao marcar a aula. Desmarcar tira só
-- esse registro; o que a pessoa registrou à mão nunca é apagado.
--
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =============================================================================
alter table public.disciplinas add column if not exists ordem integer;
alter table public.cursos      add column if not exists aulas_contam_tempo boolean not null default true;

create table if not exists public.aulas_estudo (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.users(id) on delete cascade,
  curso_id      uuid references public.cursos(id) on delete cascade,
  disciplina_id uuid references public.disciplinas(id) on delete cascade,
  titulo        text not null check (char_length(titulo) between 1 and 200),
  duracao_min   integer check (duracao_min between 1 and 1440),
  ordem         integer not null default 0,
  concluida_em  date,
  sessao_id     uuid references public.sessoes_estudo(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint aulas_estudo_tem_dono check (num_nonnulls(curso_id, disciplina_id) >= 1)
);
create index if not exists aulas_estudo_user_curso on public.aulas_estudo (user_id, curso_id);
create index if not exists aulas_estudo_curso      on public.aulas_estudo (curso_id);
create index if not exists aulas_estudo_disciplina on public.aulas_estudo (disciplina_id);
create index if not exists aulas_estudo_sessao     on public.aulas_estudo (sessao_id) where sessao_id is not null;

alter table public.aulas_estudo enable row level security;
revoke all on public.aulas_estudo from anon, authenticated;
grant all on public.aulas_estudo to service_role;

notify pgrst, 'reload schema';
