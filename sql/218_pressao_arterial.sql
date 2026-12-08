-- =====================================================================
-- 218 — Saúde: PRESSÃO ARTERIAL (medidas feitas em casa)
--
-- Várias medidas por dia. Valores em mmHg (12/8 é gravado como 120/80).
-- Dado da PESSOA (`user_id`), nunca do grupo: só o backend lê e grava.
--
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================
create table if not exists public.pressao_registros (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  data        date not null,
  hora        time,
  sistolica   int  not null check (sistolica between 50 and 300),
  diastolica  int  not null check (diastolica between 30 and 200),
  pulso       int  check (pulso between 25 and 250),
  observacao  text,
  created_at  timestamptz not null default now(),
  check (sistolica > diastolica)
);
create index if not exists pressao_registros_user on public.pressao_registros (user_id, data desc);

alter table public.pressao_registros enable row level security;
revoke all on public.pressao_registros from anon, authenticated;
grant all on public.pressao_registros to service_role;

-- "Resetar conta" com o Grow marcado apaga a pressão também (216 + esta tabela).
create or replace function public.apagar_saude_intima(p_user_id uuid, p_tudo boolean default false)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.ciclo_dias      where user_id = p_user_id;
  delete from public.ciclo_menstrual where user_id = p_user_id;
  delete from public.ciclo_config    where user_id = p_user_id;
  if p_tudo then
    delete from public.sintomas          where user_id = p_user_id;
    delete from public.cuidados_saude    where user_id = p_user_id;
    delete from public.pressao_registros where user_id = p_user_id;
  end if;
end $$;
revoke all on function public.apagar_saude_intima(uuid, boolean) from public, anon, authenticated;
grant execute on function public.apagar_saude_intima(uuid, boolean) to service_role;

notify pgrst, 'reload schema';
