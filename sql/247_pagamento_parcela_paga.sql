-- =====================================================================
-- 247 — Parcela "já paga" ao lançar deixa a fatura dela paga (25/12/2026)
--
-- Relato (Antonio): lançou compras parceladas antigas num cartão novo,
-- marcou as parcelas já pagas e mesmo assim as faturas de novembro e
-- dezembro ficaram ATRASADAS, com aviso de "fatura vencida" no WhatsApp.
--
-- O lançamento parcelado agora registra o valor de cada parcela paga como
-- pagamento da fatura dela, quando essa fatura já venceu
-- (services/parcelaPagaAoLancar.js). Esta coluna prende o pagamento à
-- parcela: excluir a compra apaga o pagamento junto (on delete cascade).
--
-- Sem esta migration o código não grava nada (comportamento de antes).
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

alter table public.pagamentos_fatura
  add column if not exists parcela_tx_id uuid
  references public.transacoes(id) on delete cascade;

-- Uma parcela, um pagamento: nem dois toques nem duas rotas contam em dobro.
-- (É também o índice que o cascade usa a cada transação apagada.)
create unique index if not exists pagamentos_fatura_parcela_tx_uniq
  on public.pagamentos_fatura(parcela_tx_id)
  where parcela_tx_id is not null;

notify pgrst, 'reload schema';
