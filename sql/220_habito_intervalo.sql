-- =====================================================================
-- 220 — Hábitos: repetir A CADA X DIAS (10, 15, 30…), além dos dias da semana
--
-- intervalo_dias   : NULL = hábito por dia da semana, como sempre foi.
-- intervalo_inicio : a primeira vez (ou a "próxima vez" escolhida na edição).
-- intervalo_desde  : só preenchido na EDIÇÃO da data. Marcações anteriores a
--                    ele não empurram a próxima vez (a data escolhida vale).
--
-- Regra em services/habitoIntervalo.js (porte em lib/habito-intervalo.ts).
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================
alter table public.habitos add column if not exists intervalo_dias   smallint;
alter table public.habitos add column if not exists intervalo_inicio date;
alter table public.habitos add column if not exists intervalo_desde  date;

alter table public.habitos drop constraint if exists habitos_intervalo_dias_check;
alter table public.habitos add constraint habitos_intervalo_dias_check
  check (intervalo_dias is null or intervalo_dias between 2 and 365);

notify pgrst, 'reload schema';
