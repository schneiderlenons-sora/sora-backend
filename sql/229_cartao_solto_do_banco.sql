-- =====================================================================
-- 229 — "Usar este cartão manualmente" (dez/2026)
--
-- wallets.of_solto_em : dia em que um cartão que vinha do Open Finance passou a
--                       ser manual. Vazio = nunca veio do banco, ou ainda vem.
--
-- Pra que serve: o banco pagava e fechava as faturas até esse dia, e a Sora não
-- tem todos os pagamentos delas. Sem a data, uma fatura antiga já paga no banco
-- apareceria como ATRASADA e viraria aviso no WhatsApp.
--
-- Não muda nenhum dado existente. Regra em src/services/soltarCarteira.js.
-- Aplicar: SQL Editor → Run. Idempotente.
-- =====================================================================
alter table public.wallets add column if not exists of_solto_em date;

notify pgrst, 'reload schema';
