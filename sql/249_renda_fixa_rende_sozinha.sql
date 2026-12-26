-- =====================================================================
-- 249 — Renda fixa a % do CDI/Selic rende sozinha (26/12/2026)
--
-- Relato (Cesar): "No Tesouro Selic eu coloco que ele rende 100% e 0% de
-- taxa e a plataforma acaba calculando como se o ativo sempre rendesse 0%."
--
-- O job da noite (JOB 4a) aplica a taxa diária do Banco Central aos
-- investimentos MANUAIS com indexador CDI/Selic e percentual. Esta coluna é
-- o último dia de taxa já aplicado: o job continua dali, sem pular nem
-- repetir dia (um dia com o Banco Central fora do ar é recuperado no
-- seguinte).
--
-- Nula = ainda não começou. O job marca o começo como "ontem" e NÃO
-- rende o passado (sem retroativo para o que já existia). Cadastro novo
-- com data de compra antiga e o valor igual ao aplicado nasce com o dia
-- anterior à compra, e aí rende desde a compra.
--
-- Sem esta migration: nada quebra; o job só avisa no log e não rende.
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

alter table public.investimentos add column if not exists rendimento_ate date;

comment on column public.investimentos.rendimento_ate is
  'Último dia de taxa do CDI/Selic já aplicado ao valor_atual (renda fixa manual pós-fixada). Nulo = ainda não começou.';
