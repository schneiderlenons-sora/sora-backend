-- =============================================================================
-- 232 · Painel personalizado (dez/2026)
--
-- Guarda a arrumação do dashboard que a própria pessoa montou: quais cards, em
-- que ordem e de que tamanho, uma lista pro computador e outra pro celular.
--
-- É do USUÁRIO, não do grupo: num grupo compartilhado cada um arruma o seu.
-- NULL = nunca personalizou (vê o painel padrão). Formato em
-- sora-frontend/lib/painel-layout.ts; quem grava é POST /api/user/painel.
--
-- Sem esta migration tudo funciona: a arrumação fica só no aparelho.
-- =============================================================================
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS dash_layout jsonb;

COMMENT ON COLUMN public.users.dash_layout IS
  'Arrumação do dashboard: {v, pc:[{id,t}], cel:[{id,t}]}. NULL = padrão.';

-- O PostgREST enxerga a coluna na hora, sem esperar o cache virar.
NOTIFY pgrst, 'reload schema';
