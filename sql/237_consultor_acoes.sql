-- =============================================================================
-- 237 · Consultor com IA: mudanças na conta com confirmação e desfazer (dez/2026)
--
-- A IA só PROPÕE: cada proposta vira uma linha aqui, com exatamente o que será
-- executado (`params`) e o texto que a pessoa viu (`resumo`). Quem executa é o
-- servidor, depois do "Confirmar" — e executa o que está gravado, não o que a
-- IA disser depois. `desfazer` guarda como voltar atrás (vale 24 h).
-- Regras em services/consultorAcoes.js (com eval).
--
-- Aditiva. Sem ela o Consultor continua só consultando.
-- =============================================================================

create table if not exists public.consultor_acoes (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.users(id) on delete cascade,
  grupo_id     uuid,
  tipo         text not null check (tipo in ('lancar', 'editar_lancamento', 'apagar_lancamento', 'criar_meta')),
  params       jsonb not null,
  resumo       text not null,
  estado       text not null default 'pendente'
               check (estado in ('pendente', 'executando', 'feita', 'cancelada', 'desfeita', 'erro')),
  desfazer     jsonb,
  erro         text,
  canal        text not null default 'painel' check (canal in ('painel', 'whatsapp')),
  created_at   timestamptz not null default now(),
  expira_em    timestamptz not null default (now() + interval '30 minutes'),
  executada_em timestamptz,
  desfeita_em  timestamptz
);
create index if not exists consultor_acoes_user_idx on public.consultor_acoes (user_id, created_at desc);
alter table public.consultor_acoes enable row level security;

-- A resposta da Sora lembra quais propostas fez (a tela mostra os botões nela).
alter table public.consultor_mensagens add column if not exists acao_ids uuid[];

notify pgrst, 'reload schema';
