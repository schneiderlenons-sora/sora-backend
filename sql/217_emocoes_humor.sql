-- =====================================================================
-- 217 — Bem-estar: EMOÇÕES no registro de humor, ligadas ao diário de sintomas
--
-- Pedido da Tatiane (25/11/2026): registrar ansiedade, irritação, tristeza…
-- junto dos sintomas físicos e cruzar os dois.
--
-- `emocoes`: null = não respondeu; {} = respondeu "nenhuma".
-- `sintomas.origem = 'humor'`: marcado no registro de humor e ainda sem detalhe
-- (só esses o registro de humor pode tirar ou mudar de dia).
--
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================
alter table public.registros_humor add column if not exists emocoes text[];
alter table public.sintomas        add column if not exists origem  text;
create index if not exists registros_humor_user_data on public.registros_humor (user_id, data desc);
create index if not exists sintomas_user_data        on public.sintomas (user_id, data desc);
notify pgrst, 'reload schema';
