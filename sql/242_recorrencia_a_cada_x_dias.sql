-- =============================================================================
-- 242 · Conta fixa QUINZENAL ou "a cada X dias" (pedido do dono, 23/12/2026)
--
-- Até aqui a conta fixa só sabia ser semanal, mensal ou anual. Barbeiro de 15
-- em 15 dias, diarista quinzenal, remédio a cada 20 dias ficavam de fora.
--
-- `frequencia = 'dias'` + `intervalo_dias` (2 a 365). A ÂNCORA é `data_inicio`:
-- a conta vence nela e depois a cada `intervalo_dias` dias. Quinzenal é só
-- `intervalo_dias = 14` (a tela mostra como "Quinzenal").
--
-- ⚠️ O CHECK É RECRIADO COM OS VALORES JÁ EM USO ('semanal','mensal','anual');
-- perder um invalidaria linhas existentes. Aditiva: nenhuma linha muda.
-- =============================================================================

alter table public.recorrencias
  add column if not exists intervalo_dias smallint;

alter table public.recorrencias
  drop constraint if exists recorrencias_frequencia_check;

alter table public.recorrencias
  add constraint recorrencias_frequencia_check
  check (frequencia in ('semanal', 'mensal', 'anual', 'dias')) not valid;

alter table public.recorrencias
  drop constraint if exists recorrencias_intervalo_dias_check;

alter table public.recorrencias
  add constraint recorrencias_intervalo_dias_check
  check (
    (frequencia = 'dias' and intervalo_dias between 2 and 365 and data_inicio is not null)
    or (frequencia <> 'dias' and intervalo_dias is null)
  ) not valid;

comment on column public.recorrencias.intervalo_dias is
  'Só com frequencia = dias: repete a cada N dias (2 a 365) a partir de data_inicio. 14 = quinzenal.';

notify pgrst, 'reload schema';
