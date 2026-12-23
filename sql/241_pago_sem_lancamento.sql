-- =============================================================================
-- 241 · Conta fixa PAGA SEM LANÇAMENTO em conta conectada ao Open Finance
-- (pedido do dono, 23/12/2026)
--
-- Numa conta conectada, quem registra o gasto é o BANCO. "Marcar como paga"
-- criava um lançamento novo ao lado da cobrança que o banco traz: o mesmo gasto
-- contava duas vezes (caso do dono: Claude R$ 110 manual × R$ 113,85 do banco).
-- Agora, nessas contas, "marcar como paga" só marca o MÊS como pago: grava um
-- ajuste `status = 'pago'` (data do pagamento em `nova_data`, valor em
-- `novo_valor`) e não cria transação nem mexe em saldo.
--
-- ⚠️ O CHECK É RECRIADO COM TODOS OS VALORES JÁ EM USO ('pulado', 'movido',
-- 'valor'); perder um invalidaria linhas existentes.
--
-- Aditiva. Sem ela, "marcar como paga" numa conta conectada responde que a
-- atualização está pendente (409) e NÃO cria lançamento.
-- =============================================================================

alter table public.previsao_ajustes
  drop constraint if exists previsao_ajustes_status_check;

alter table public.previsao_ajustes
  add constraint previsao_ajustes_status_check
  check (status in ('pulado', 'movido', 'valor', 'pago'));

notify pgrst, 'reload schema';
