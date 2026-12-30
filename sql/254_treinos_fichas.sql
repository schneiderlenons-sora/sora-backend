-- =====================================================================
-- 254 — Aba Treinos: fichas, séries e exercícios próprios (30/12/2026)
--
-- Pedido do dono: os treinos saem da Saúde e viram uma aba própria no Grow,
-- com fichas (Treino A/B/C com exercícios, séries, repetições, carga e
-- descanso), modo treino ao vivo (cronômetro, descanso, "da última vez") e
-- histórico. Fase 1.
--
--   treino_fichas           — a ficha (Treino A…), com os dias da semana.
--                             `treino_id` = a modalidade do catálogo antigo
--                             ("Musculação"): é o que liga a sessão ao hábito
--                             e às metas de vida, que já usam esse catálogo.
--   treino_ficha_itens      — os exercícios da ficha, na ordem.
--   treino_exercicios       — exercícios criados pela pessoa (a biblioteca
--                             padrão mora no código, não no banco).
--   treino_series           — cada série feita numa sessão (carga × reps).
--   treino_registros        — a SESSÃO continua aqui (a tabela de sempre):
--                             ganha ficha, início/fim, volume e recordes.
--
-- Exercício é identificado por `exercicio_ref`: o id da biblioteca padrão
-- ("supino-reto-barra") ou "c:<uuid>" do exercício próprio. Nome e músculo
-- vão copiados junto, pro histórico sobreviver a renomear/apagar.
--
-- Sem esta migration: a aba Treinos mostra "está sendo preparada" e o resto
-- da Sora segue igual (as sessões antigas continuam na tabela de sempre).
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

create table if not exists public.treino_fichas (
  id          uuid primary key default gen_random_uuid(),
  grupo_id    uuid not null references public.grupos(id) on delete cascade,
  user_id     uuid not null references public.users(id) on delete cascade,
  treino_id   uuid references public.treinos(id) on delete set null,
  nome        text not null check (char_length(nome) between 1 and 60),
  cor         text not null default '#c2410c',
  dias        smallint[] not null default '{}',   -- 0 = domingo … 6 = sábado
  ordem       int not null default 0,
  observacao  text check (observacao is null or char_length(observacao) <= 500),
  ativo       boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists idx_treino_fichas_user on public.treino_fichas(user_id, ativo, ordem);

create table if not exists public.treino_ficha_itens (
  id             uuid primary key default gen_random_uuid(),
  ficha_id       uuid not null references public.treino_fichas(id) on delete cascade,
  user_id        uuid not null references public.users(id) on delete cascade,
  ordem          int not null default 0,
  exercicio_ref  text not null check (char_length(exercicio_ref) between 1 and 80),
  exercicio_nome text not null check (char_length(exercicio_nome) between 1 and 80),
  musculo        text,
  series         smallint not null default 3 check (series between 1 and 20),
  reps           text not null default '10' check (char_length(reps) between 1 and 10),
  carga          numeric(7,2) check (carga is null or (carga >= 0 and carga <= 2000)),
  descanso_s     smallint not null default 90 check (descanso_s between 0 and 900),
  observacao     text check (observacao is null or char_length(observacao) <= 300)
);
create index if not exists idx_treino_ficha_itens_ficha on public.treino_ficha_itens(ficha_id, ordem);

create table if not exists public.treino_exercicios (
  id          uuid primary key default gen_random_uuid(),
  grupo_id    uuid not null references public.grupos(id) on delete cascade,
  user_id     uuid not null references public.users(id) on delete cascade,
  nome        text not null check (char_length(nome) between 1 and 80),
  musculo     text not null default 'outro',
  equipamento text,
  created_at  timestamptz not null default now()
);
create index if not exists idx_treino_exercicios_user on public.treino_exercicios(user_id);

alter table public.treino_registros add column if not exists ficha_id      uuid references public.treino_fichas(id) on delete set null;
alter table public.treino_registros add column if not exists iniciado_em   timestamptz;
alter table public.treino_registros add column if not exists finalizado_em timestamptz;
alter table public.treino_registros add column if not exists volume_kg     numeric(10,2);
alter table public.treino_registros add column if not exists series_feitas int;
alter table public.treino_registros add column if not exists recordes      int;

create table if not exists public.treino_series (
  id              uuid primary key default gen_random_uuid(),
  registro_id     uuid not null references public.treino_registros(id) on delete cascade,
  grupo_id        uuid not null references public.grupos(id) on delete cascade,
  user_id         uuid not null references public.users(id) on delete cascade,
  data            date not null,
  exercicio_ref   text not null,
  exercicio_nome  text not null,
  musculo         text,
  ordem_exercicio smallint not null default 0,
  n               smallint not null default 1,
  carga           numeric(7,2) check (carga is null or (carga >= 0 and carga <= 2000)),
  reps            smallint check (reps is null or (reps >= 0 and reps <= 999)),
  created_at      timestamptz not null default now()
);
create index if not exists idx_treino_series_registro on public.treino_series(registro_id);
create index if not exists idx_treino_series_user_ex  on public.treino_series(user_id, exercicio_ref, data desc);

alter table public.treino_fichas      enable row level security;
alter table public.treino_ficha_itens enable row level security;
alter table public.treino_exercicios  enable row level security;
alter table public.treino_series      enable row level security;
revoke all on public.treino_fichas, public.treino_ficha_itens, public.treino_exercicios, public.treino_series from anon, authenticated;
grant all on public.treino_fichas, public.treino_ficha_itens, public.treino_exercicios, public.treino_series to service_role;
