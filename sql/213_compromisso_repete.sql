-- =============================================================================
-- 213 — COMPROMISSO que se REPETE a cada X dias (Renato, dez/2026)
--
-- Um compromisso de 01/12 a 30/12 aparecia (e era avisado no resumo da manhã)
-- todos os dias. Agora dá pra dizer "a cada 14 dias": só 01/12, 15/12 e 29/12.
--
-- compromissos.intervalo_dias: de quantos em quantos dias, de `data` até
--   `data_fim`. Nulo = como sempre foi (um dia, ou dias seguidos).
-- compromissos.lembrete_proximo: a próxima data que ainda falta avisar no
--   WhatsApp (só em compromisso que se repete). O JOB 1J avança depois de avisar.
--
-- ADITIVA: colunas novas e vazias; nenhum compromisso existente muda.
-- =============================================================================
alter table public.compromissos
  add column if not exists intervalo_dias   int,
  add column if not exists lembrete_proximo date;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'compromissos_intervalo_check'
  ) then
    alter table public.compromissos
      add constraint compromissos_intervalo_check
      check (intervalo_dias is null or (intervalo_dias between 2 and 180 and data_fim is not null));
  end if;
end $$;

notify pgrst, 'reload schema';
