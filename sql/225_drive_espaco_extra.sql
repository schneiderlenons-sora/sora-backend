-- =====================================================================
-- 225 — Espaço extra do Drive (pacotes pagos de 5, 20 e 50 GB).
--
-- Todo mundo continua com 500 MB. Quem contrata um pacote soma os GB dele.
-- É uma assinatura SEPARADA da do plano, no mesmo desenho da conexão extra
-- do Open Finance (111). Quem grava é o webhook do Stripe.
--
--   drive_gb_extra              GB contratados (0 = só os 500 MB)
--   drive_extra_ate             até quando valem; null = assinatura em dia
--   drive_assinatura_id         assinatura no Stripe
--   drive_assinatura_intervalo  mensal | anual (receita no admin)
--
-- E cada arquivo passa de 10 MB pra 50 MB (o limite fica no bucket).
--
-- Idempotente. Aplicar: Supabase Dashboard → SQL Editor → Run.
-- =====================================================================

alter table public.users
  add column if not exists drive_gb_extra integer not null default 0,
  add column if not exists drive_extra_ate timestamptz,
  add column if not exists drive_assinatura_id text,
  add column if not exists drive_assinatura_intervalo text;

update storage.buckets
   set file_size_limit = 52428800
 where id = 'dados-arquivos';

notify pgrst, 'reload schema';

-- Conferir: tem de voltar 52428800.
select id, file_size_limit from storage.buckets where id = 'dados-arquivos';
