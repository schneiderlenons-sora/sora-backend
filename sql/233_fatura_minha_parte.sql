-- =============================================================================
-- 233 · Só a minha parte da fatura nos Previstos (dez/2026)
--
-- Pra quem divide compras do cartão: nos Previstos, contar a fatura inteira ou
-- só o que a própria pessoa vai pagar (fatura menos o que os outros ainda devem).
--
-- É POR CARTÃO. O padrão é a fatura inteira, como sempre foi: ninguém vê número
-- diferente sem escolher. Não muda fatura, pagamento nem relatório.
--
-- Sem esta migration tudo funciona, mas a escolha não é salva (a tela avisa).
-- =============================================================================
ALTER TABLE public.wallets
  ADD COLUMN IF NOT EXISTS previstos_minha_parte boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.wallets.previstos_minha_parte IS
  'Cartão com compras divididas: true = os Previstos contam só a parte da pessoa.';

-- O PostgREST enxerga a coluna na hora, sem esperar o cache virar.
NOTIFY pgrst, 'reload schema';
