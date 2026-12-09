-- =====================================================================
-- 221 — Grow: METAS DE VIDA (além de guardar dinheiro)
--
-- Sugestão da Tatiane (25/11/2026): "300 dias de treino vinculado a um
-- hábito, emagrecer 10 kg, e assim por diante".
--
-- tipo = 'habito'   → conta os dias em que o hábito foi feito desde `inicio`
--                     (registros_habito). `alvo` = quantas vezes.
-- tipo = 'peso'     → vai de `peso_inicial` até `alvo` (kg), lendo a tabela
--                     `pesos`. Perder ou ganhar sai da comparação dos dois.
-- tipo = 'contagem' → a pessoa soma à mão (`atual`), em `unidade` (livros, km…);
--                     `base` = o que já tinha ao criar (não entra no ritmo).
--
-- Dado da PESSOA (`user_id`), nunca do grupo: só o backend lê e grava.
-- Regra do progresso em services/metaVida.js (eval:meta-vida).
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================
create table if not exists public.metas_vida (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.users(id) on delete cascade,
  grupo_id      uuid references public.grupos(id) on delete set null,
  tipo          text not null check (tipo in ('habito', 'peso', 'contagem')),
  titulo        text not null check (char_length(titulo) between 1 and 80),
  icone         text,
  cor           text,
  alvo          numeric not null check (alvo > 0 and alvo < 1000000),
  atual         numeric not null default 0 check (atual >= 0 and atual < 1000000),
  base          numeric not null default 0 check (base >= 0),   -- contagem: o que já tinha ao criar (fora do ritmo)
  unidade       text check (unidade is null or char_length(unidade) <= 20),
  habito_id     uuid references public.habitos(id) on delete set null,
  peso_inicial  numeric check (peso_inicial is null or (peso_inicial > 0 and peso_inicial < 600)),
  inicio        date not null default current_date,
  prazo         date,
  concluida_em  timestamptz,
  ordem         int not null default 0,
  created_at    timestamptz not null default now(),
  -- `habito_id` vira NULL se o hábito for apagado de vez: o backend exige o
  -- hábito só na criação, e o card avisa "o hábito foi apagado".
  check (tipo <> 'peso' or (peso_inicial is not null and alvo < 600)),
  check (prazo is null or prazo >= inicio)
);
create index if not exists metas_vida_user on public.metas_vida (user_id, created_at);
create index if not exists metas_vida_habito on public.metas_vida (habito_id) where habito_id is not null;

alter table public.metas_vida enable row level security;
revoke all on public.metas_vida from anon, authenticated;
grant all on public.metas_vida to service_role;

notify pgrst, 'reload schema';
