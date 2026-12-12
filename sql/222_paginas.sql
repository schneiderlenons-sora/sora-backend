-- =============================================================================
-- 222 — PÁGINAS no Drive (sugestão de cliente: "uma página, além das notas,
-- tipo como existe no Notion, porém simples").
--
-- Uma página é uma lista de blocos (título, texto, checklist, lista, destaque,
-- divisória) e pode ter outras páginas dentro (`pai_id`). Apagar uma página
-- apaga as de dentro. Dado da PESSOA, como as notas: grupo_id não filtra nada.
--
--   versao  trava quando a mesma página está aberta em dois aparelhos
--   busca   título + texto sem acento, pra procurar sem baixar o conteúdo
--
-- Sem esta migration a aba mostra "ainda está sendo liberada".
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =============================================================================
create table if not exists public.paginas (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.users(id) on delete cascade,
  grupo_id   uuid references public.grupos(id) on delete set null,
  pai_id     uuid references public.paginas(id) on delete cascade,
  titulo     text not null default '',
  icone      text,
  blocos     jsonb not null default '[]'::jsonb,
  resumo     text not null default '',
  busca      text not null default '',
  itens      integer not null default 0,  -- quantos itens de checklist
  feitos     integer not null default 0,
  fixada     boolean not null default false,
  versao     integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint paginas_nao_e_pai_de_si check (pai_id is null or pai_id <> id)
);
create index if not exists paginas_user on public.paginas (user_id, updated_at desc);
create index if not exists paginas_pai  on public.paginas (pai_id);

alter table public.paginas enable row level security;
revoke all on public.paginas from anon, authenticated;
grant all on public.paginas to service_role;

notify pgrst, 'reload schema';
