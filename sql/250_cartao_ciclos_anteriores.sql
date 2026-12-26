-- =====================================================================
-- 250 — Trocar o dia de fechamento/vencimento não mexe nas faturas antigas
--       (26/12/2026)
--
-- Relato (Arisson): "quando muda a data de fechamento e vencimento do
-- cartão bagunça todas as faturas para trás. Minha fatura atual fechou
-- 25/12 e vence 01/01; mudei e agora fecha 29/01 e vence 05/02. É pra
-- continuar do jeito que tá para trás e só mudar a partir da atual."
--
-- A Sora calculava TODAS as faturas com os dias de hoje do cartão. Esta
-- coluna guarda os dias antigos e até qual fechamento eles valeram:
--
--   [{ "ate": "2026-12-25", "fechamento": 25, "vencimento": 1 }, ...]
--
-- `ate` = o último fechamento que já tinha passado quando a pessoa trocou.
-- Faturas que fecharam até ali usam os dias antigos; a fatura aberta e as
-- seguintes usam os dias do cartão (services/cicloFatura.js).
--
-- Nula ou vazia = nunca trocou: conta exatamente como antes.
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

alter table public.wallets add column if not exists ciclos_anteriores jsonb;

comment on column public.wallets.ciclos_anteriores is
  'Dias de fechamento/vencimento antigos do cartão: [{ate: AAAA-MM-DD (último fechamento com estes dias), fechamento, vencimento}]. Nulo = nunca trocou.';
