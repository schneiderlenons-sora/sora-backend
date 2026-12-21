-- =============================================================================
-- 235 · Itens do orçamento de uma meta (dez/2026, sugestão de cliente)
--
-- "Meta Viagem: hospedagem, refeições, lazer, cada um com um valor, e no final
-- o orçamento geral." Os itens ficam aqui; quando existem, o valor da meta é a
-- soma deles (o backend recalcula ao gravar — services/itensMeta.js).
--
-- Aditiva: meta sem itens continua igual. Sem esta migration a meta funciona,
-- só não salva itens (a tela avisa).
-- =============================================================================
alter table public.metas
  add column if not exists itens jsonb not null default '[]'::jsonb
  check (jsonb_typeof(itens) = 'array');

comment on column public.metas.itens is
  'Itens do orçamento da meta: [{id, nome, valor}]. Com itens, valor_objetivo = soma.';

notify pgrst, 'reload schema';
