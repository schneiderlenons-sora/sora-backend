-- =====================================================================
-- 226 — SEGURANÇA: a pessoa só altera os campos dela que a tela edita.
--
-- A política de `users` deixava cada um alterar a própria linha INTEIRA pela
-- API do banco (chave pública + login). Medido em 13/12/2026 na conta de testes:
-- dava pra trocar `plano`, `vitalicio` e `of_conexoes_pagas` sem pagar nada.
--
-- Agora o navegador só grava os campos da lista abaixo (os que as telas
-- gravam: Configurações, Contas, onboarding e vincular WhatsApp). Todo o resto
-- é só pelo servidor (service role), que não é afetado por isto.
--
-- ⚠️ Campo novo que a TELA precise gravar direto em `users`: acrescentar aqui,
-- nunca um de plano, cobrança, grupo ou PIN. O normal é gravar pelo backend.
--
-- Idempotente. Aplicar: Supabase Dashboard → SQL Editor → Run.
-- =====================================================================

begin;

revoke insert, update, delete, truncate on public.users from anon, authenticated;

grant update (
  name, phone,
  avatar_url, avatar_preset, avatar_cor,
  wallet_padrao_id,
  perfil_uso, objetivo_principal, onboarding_step, onboarding_completed
) on public.users to authenticated;

commit;

-- Conferir: a 1ª e a 2ª têm de voltar false, e a 3ª true.
select has_column_privilege('authenticated', 'public.users', 'plano', 'update')     as muda_plano,
       has_column_privilege('authenticated', 'public.users', 'vitalicio', 'update') as muda_vitalicio,
       has_column_privilege('authenticated', 'public.users', 'name', 'update')      as muda_nome;
