-- =====================================================================
-- 227 — Despensa com QUANTIDADE (pedido do Heraldo, dez/2026)
--
-- despensa_itens.quantidade : quantos tem em casa. NULL = item que não é
--                             contado (só Tem/Acabando/Acabou, como sempre foi).
-- despensa_itens.minimo     : com este tanto OU MENOS, o item vira "acabando" e
--                             entra na lista de compras. 0 = só quando acabar.
-- despensa_itens.ideal      : quanto costuma ter; a lista pede o que falta.
-- itens_lista_compras.reposto : quanto a compra somou na despensa. É o que
--                             permite desmarcar sem deixar quantidade sobrando.
--
-- Regra em src/services/despensa.js (porte em lib/despensa.ts).
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================
alter table public.despensa_itens add column if not exists quantidade numeric(10,3);
alter table public.despensa_itens add column if not exists minimo     numeric(10,3);
alter table public.despensa_itens add column if not exists ideal      numeric(10,3);
alter table public.itens_lista_compras add column if not exists reposto numeric(10,3);

alter table public.despensa_itens drop constraint if exists despensa_itens_quantidade_check;
alter table public.despensa_itens add constraint despensa_itens_quantidade_check
  check (coalesce(quantidade, 0) >= 0 and coalesce(minimo, 0) >= 0 and coalesce(ideal, 0) >= 0);

notify pgrst, 'reload schema';
