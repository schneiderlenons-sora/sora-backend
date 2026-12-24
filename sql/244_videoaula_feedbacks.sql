-- =============================================================================
-- 244 — AVALIAÇÃO DAS VIDEOAULAS (Ajuda → Videoaulas, dez/2026).
--
-- Depois de assistir, o cliente dá uma nota de 1 a 5 e, se quiser, um
-- comentário. UMA avaliação por cliente e aula: avaliar de novo SUBSTITUI a
-- anterior (upsert pela chave única). O dono lê tudo no admin → Videoaulas.
--
-- `aula` é o identificador da aula em lib/videoaulas.ts (ex.: 'contas-fixas'),
-- não o id do YouTube: trocar o vídeo não apaga as avaliações da aula.
--
-- RLS ligada e SEM política: só o service role (backend e rotas do admin) lê
-- e grava. ADITIVA. Rodar de novo é seguro.
-- =============================================================================
create table if not exists public.videoaula_feedbacks (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  aula        text not null check (char_length(aula) between 1 and 80),
  nota        smallint not null check (nota between 1 and 5),
  comentario  text check (comentario is null or char_length(comentario) <= 2000),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (user_id, aula)
);

create index if not exists videoaula_feedbacks_recentes
  on public.videoaula_feedbacks (updated_at desc);

alter table public.videoaula_feedbacks enable row level security;
