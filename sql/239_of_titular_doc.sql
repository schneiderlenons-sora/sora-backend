-- =============================================================================
-- 239 · Open Finance: quem é o titular da conexão (dez/2026)
--
-- O banco às vezes chama de "transferência entre contas próprias" um Pix de
-- OUTRA pessoa (caso do dono no Mercado Pago: Pix de terceiros e liberações de
-- venda sumiam das receitas). Pra conferir, o sync compara o documento da
-- contraparte com o do titular — e a Celcoin não devolve o CPF do titular.
--
-- `titular_doc_hash` = HMAC-SHA256 do CPF (só dígitos), com segredo do servidor
-- (services/titularConta.js). NUNCA o número: só serve pra comparar igualdade.
-- Vem do CPF digitado ao conectar, ou é aprendido nos lançamentos (cofrinho,
-- nome completo). Nulo = regra antiga (confia no banco).
--
-- Aditiva. Sem ela, conectar e sincronizar seguem iguais (o titular é
-- reaprendido a cada sync, quando dá).
-- =============================================================================

alter table public.of_conexoes add column if not exists titular_doc_hash text;

notify pgrst, 'reload schema';
