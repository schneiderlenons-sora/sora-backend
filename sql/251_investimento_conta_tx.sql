-- =====================================================================
-- 251 — Excluir investimento devolvendo o dinheiro à conta (29/12/2026)
--
-- Relato (Antonio): "fiz o investimento e descontou certinho no banco, mas
-- coloquei o valor errado [...] fui excluir pra voltar o saldo, mas não voltou,
-- apenas sumiu o valor. Talvez ao excluir deveria perguntar se desejo retornar
-- o saldo pra conta ou não."
--
-- O cadastro com "de qual conta saiu" grava um lançamento "Aporte: <nome>" e
-- tira o valor do saldo, mas o investimento não guardava QUAL lançamento foi.
--   conta_tx_id — o lançamento em Transações do valor inicial (o dos aportes
--                 e resgates seguintes já fica em aportes.conta_tx_id, 248).
--
-- Sem esta migration: excluir com "devolver" ainda acha o lançamento pelo nome
-- e pela hora do cadastro (services/excluirInvestimento.js); só deixa de achar
-- se o investimento for renomeado.
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

alter table public.investimentos add column if not exists conta_tx_id uuid
  references public.transacoes(id) on delete set null;

-- O "on delete set null" consulta esta coluna a cada transação apagada.
create index if not exists investimentos_conta_tx_idx
  on public.investimentos(conta_tx_id) where conta_tx_id is not null;

notify pgrst, 'reload schema';
