-- =====================================================================
-- 231 — Renovação de assinatura recusada: aviso pelo WhatsApp
--
-- O Stripe tenta cobrar a renovação 9 vezes em 14 dias antes de cancelar
-- (medido em 18/12/2026), mas o plano vira `inativo` já na 1ª recusa e a
-- pessoa não recebia aviso nenhum — 6 das assinaturas canceladas no 1º mês
-- foram cartão recusado, não desistência.
--
-- O webhook do Stripe (frontend) marca `cobranca_pendente_em` na 1ª recusa e
-- de novo perto do fim das tentativas; o cron do backend manda o aviso
-- (template `lembretes_gerais`) e limpa a marca. `cobranca_avisos` conta os
-- avisos da recusa atual (no máximo 2) e zera quando a renovação passa.
--
-- Aditiva. Sem grant de UPDATE pro navegador: a 226 só libera as colunas que
-- lista, então estas nascem fechadas (só service role grava).
-- =====================================================================

alter table public.users add column if not exists cobranca_pendente_em timestamptz;
alter table public.users add column if not exists cobranca_avisos int not null default 0;

create index if not exists users_cobranca_pendente_idx
  on public.users (cobranca_pendente_em)
  where cobranca_pendente_em is not null;
