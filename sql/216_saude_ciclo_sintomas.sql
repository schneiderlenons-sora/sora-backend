-- =====================================================================
-- 216 — Saúde: CICLO MENSTRUAL, DIÁRIO DE SINTOMAS e CUIDADOS PERIÓDICOS
--
-- Pedido da Tatiane (25/11/2026). `sintomas` e `ciclo_menstrual` existem desde
-- a 013, mas nunca tiveram tela (0 linhas em 07/12/2026).
--
-- ⚠️ DADO SENSÍVEL (LGPD, art. 11). Tudo aqui é da PESSOA (`user_id`), nunca do
-- grupo: nenhuma leitura filtra por grupo, e as tabelas novas nem têm
-- `grupo_id`. Nas duas antigas ele deixa de ser obrigatório e não é mais
-- gravado (apagar um grupo levava junto, em cascata, a saúde da pessoa).
--
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

-- ── Ciclo: períodos (início/fim da menstruação) ─────────────────────
alter table public.ciclo_menstrual alter column grupo_id drop not null;
create unique index if not exists ciclo_menstrual_inicio_unico
  on public.ciclo_menstrual (user_id, data_inicio);

-- ── Ciclo: preferências + consentimento (1 por pessoa) ──────────────
create table if not exists public.ciclo_config (
  user_id             uuid primary key references public.users(id) on delete cascade,
  consentimento_em    timestamptz not null default now(),
  modo                text not null default 'acompanhar'
                      check (modo in ('acompanhar','engravidar','hormonal','pausado')),
  duracao_ciclo       int  not null default 28 check (duracao_ciclo between 15 and 60),
  duracao_menstruacao int  not null default 5  check (duracao_menstruacao between 1 and 15),
  lembrete_ativo      boolean not null default false,
  lembrete_dias       int  not null default 2 check (lembrete_dias between 0 and 7),
  lembrete_discreto   boolean not null default true,
  avisos              jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

-- ── Ciclo: o que a pessoa anotou em cada dia ────────────────────────
create table if not exists public.ciclo_dias (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  data        date not null,
  fluxo       text check (fluxo in ('escape','leve','moderado','intenso')),
  dor         int  check (dor between 0 and 3),
  sintomas    text[] not null default '{}',
  humor       text[] not null default '{}',
  muco        text check (muco in ('seco','pegajoso','cremoso','elastico')),
  relacao     text check (relacao in ('protegida','sem_protecao')),
  observacao  text,
  updated_at  timestamptz not null default now(),
  unique (user_id, data)
);

-- ── Diário de sintomas e crises ─────────────────────────────────────
alter table public.sintomas alter column grupo_id drop not null;
alter table public.sintomas add column if not exists duracao_min int check (duracao_min between 1 and 525600);
alter table public.sintomas add column if not exists em_curso boolean not null default false;
alter table public.sintomas add column if not exists remedio text;

-- ── Cuidados periódicos (vermífugo, exame, dentista, vacina…) ───────
create table if not exists public.cuidados_saude (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.users(id) on delete cascade,
  nome            text not null,
  tipo            text not null default 'outro'
                  check (tipo in ('remedio','exame','consulta','vacina','tratamento','outro')),
  intervalo       int  check (intervalo between 1 and 365),
  unidade         text check (unidade in ('dias','semanas','meses','anos')),
  proxima_data    date,
  lembrete_ativo  boolean not null default true,
  avisar_dias     int not null default 3 check (avisar_dias between 0 and 60),
  observacao      text,
  ultimo_aviso    text,
  created_at      timestamptz not null default now()
);
create index if not exists cuidados_saude_user on public.cuidados_saude (user_id, proxima_data);
create index if not exists cuidados_saude_lembrete on public.cuidados_saude (proxima_data) where lembrete_ativo;

create table if not exists public.cuidados_registros (
  id            uuid primary key default gen_random_uuid(),
  cuidado_id    uuid not null references public.cuidados_saude(id) on delete cascade,
  user_id       uuid not null references public.users(id) on delete cascade,
  data          date not null,
  observacao    text,
  arquivo_path  text,
  arquivo_nome  text,
  created_at    timestamptz not null default now()
);
create index if not exists cuidados_registros_user on public.cuidados_registros (user_id, data desc);

-- ── Só o backend (service_role) lê e grava ──────────────────────────
do $$
declare t text;
begin
  foreach t in array array['ciclo_config','ciclo_dias','cuidados_saude','cuidados_registros','sintomas','ciclo_menstrual']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

-- ── "Resetar conta" (093) com o Grow marcado apaga isto também ──────
-- Função própria, chamada pelo backend logo depois do reset (e pelo botão
-- "Apagar meus dados do ciclo"), sem recriar a função inteira da 093.
create or replace function public.apagar_saude_intima(p_user_id uuid, p_tudo boolean default false)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.ciclo_dias      where user_id = p_user_id;
  delete from public.ciclo_menstrual where user_id = p_user_id;
  delete from public.ciclo_config    where user_id = p_user_id;
  if p_tudo then
    delete from public.sintomas       where user_id = p_user_id;
    delete from public.cuidados_saude where user_id = p_user_id;
  end if;
end $$;
revoke all on function public.apagar_saude_intima(uuid, boolean) from public, anon, authenticated;
grant execute on function public.apagar_saude_intima(uuid, boolean) to service_role;

notify pgrst, 'reload schema';
