-- =============================================================================
-- 255 — MAPA DOS SONHOS (Grow → Metas de vida → Mapa dos sonhos)
--
-- Pedido do dono (30/12/2026): um mural onde a pessoa põe fotos das metas e
-- objetivos e as fotos se encaixam sozinhas, com cantos arredondados.
--
-- mapa_sonhos_fotos: cada foto tem DOIS arquivos no bucket privado
-- `dados-arquivos`: a grande (`path`, ~1600 px, usada no modo apresentação e
-- no papel de parede) e a pequena (`path_mini`, ~640 px, usada no mosaico).
-- Os dois contam no espaço do Drive (services/espacoDrive.js, decisão do dono).
-- Caminho sempre `{pessoa}/mapa-…`. `pronto` vira true depois que os dois
-- arquivos subiram; linha não pronta há mais de 24h é limpa (arquivo + linha).
--
-- A foto pode ser ligada a UMA meta: de vida (metas_vida) ou de dinheiro
-- (metas, do grupo). Apagar a meta só desliga a foto.
--
-- mapa_sonhos: a "palavra do ano" da pessoa.
--
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =============================================================================
create table if not exists public.mapa_sonhos_fotos (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.users(id) on delete cascade,
  path          text not null unique,
  path_mini     text not null unique,
  tamanho       bigint,
  largura       integer not null check (largura between 1 and 10000),
  altura        integer not null check (altura between 1 and 10000),
  cor           text check (cor is null or cor ~ '^#[0-9a-f]{6}$'),
  frase         text check (frase is null or char_length(frase) <= 90),
  area          text check (area is null or area in ('carreira', 'estudos', 'saude', 'viagens', 'casa', 'familia', 'financas', 'outros')),
  meta_vida_id  uuid references public.metas_vida(id) on delete set null,
  meta_id       uuid references public.metas(id) on delete set null,
  ordem         integer not null default 0,
  pronto        boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint mapa_sonhos_uma_meta check (num_nonnulls(meta_vida_id, meta_id) <= 1)
);
create index if not exists mapa_sonhos_fotos_user on public.mapa_sonhos_fotos (user_id, pronto);

create table if not exists public.mapa_sonhos (
  user_id     uuid primary key references public.users(id) on delete cascade,
  palavra     text check (palavra is null or char_length(palavra) <= 30),
  updated_at  timestamptz not null default now()
);

alter table public.mapa_sonhos_fotos enable row level security;
alter table public.mapa_sonhos       enable row level security;
revoke all on public.mapa_sonhos_fotos, public.mapa_sonhos from anon, authenticated;
grant all on public.mapa_sonhos_fotos, public.mapa_sonhos to service_role;

notify pgrst, 'reload schema';
