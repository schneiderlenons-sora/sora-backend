-- =====================================================================
-- 248 — Editar e excluir aporte/resgate de investimento (25/12/2026)
--
-- Relato (Cesar): "Na parte dos aportes, não é possível editar ou apagar os
-- mesmos. Caso lance errado ou queira alterar, não tem o que fazer."
--
-- Pra desfazer um aporte direito a linha precisa lembrar o que mexeu:
--   quantidade  — cotas que o aporte somou (ou o resgate tirou)
--   custo       — quanto o RESGATE tirou do valor aportado (o abatimento é
--                 proporcional, então não dá pra recalcular depois)
--   conta_tx_id — o lançamento em Transações que descontou/creditou a conta.
--                 ⚠️ NÃO é `transacao_id`: essa é da conta fixa (245) e o
--                 conferidor de hora em hora desfaz aporte sem conta fixa nela.
--
-- Sem esta migration: excluir aporte continua funcionando (só não apaga o
-- lançamento da conta nem desfaz cotas); resgate não se exclui.
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

alter table public.aportes add column if not exists quantidade numeric;
alter table public.aportes add column if not exists custo numeric;
alter table public.aportes add column if not exists conta_tx_id uuid
  references public.transacoes(id) on delete set null;

-- O "on delete set null" consulta esta coluna a cada transação apagada.
create index if not exists aportes_conta_tx_idx
  on public.aportes(conta_tx_id) where conta_tx_id is not null;

notify pgrst, 'reload schema';
