-- =====================================================================
-- 219 — Agenda: ARQUIVOS ANEXADOS ao compromisso (até 5 por compromisso)
--
-- O arquivo fica no bucket privado `dados-arquivos` (o do Drive) e conta na
-- cota de 500 MB da pessoa. Some 90 dias depois do compromisso, a não ser que
-- ela guarde no Drive. A limpeza é do JOB 2A (services/anexosAgenda.js).
--
-- ⚠️ De propósito: `user_id` sem chave estrangeira e `compromisso_id` vira
-- NULL ao apagar o compromisso. A linha precisa sobreviver pra limpeza saber
-- qual arquivo apagar do storage.
--
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================
create table if not exists public.compromisso_anexos (
  id             uuid primary key default gen_random_uuid(),
  compromisso_id uuid references public.compromissos(id) on delete set null,
  user_id        uuid not null,
  path           text not null unique,
  nome           text not null,
  tamanho        bigint,
  pronto         boolean not null default false, -- true depois que o arquivo subiu
  created_at     timestamptz not null default now()
);
create index if not exists compromisso_anexos_comp on public.compromisso_anexos (compromisso_id);
create index if not exists compromisso_anexos_user on public.compromisso_anexos (user_id);

alter table public.compromisso_anexos enable row level security;
revoke all on public.compromisso_anexos from anon, authenticated;
grant all on public.compromisso_anexos to service_role;

notify pgrst, 'reload schema';
