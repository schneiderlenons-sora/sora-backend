-- =============================================================================
-- 211 — Gasto de CONTA dividido com outra pessoa (sugestão do Arisson, 06/12/2026)
--
-- A 206 dividiu só compra do cartão, e o acerto ("fulano já pagou") pertence a
-- uma FATURA (cartao_id + competencia). Gasto de conta (boleto, água, luz) não
-- tem fatura: o acerto passa a poder pertencer ao próprio GASTO (gasto_id).
--
-- ⚠️ Cada acerto pertence a UMA coisa só: a uma fatura OU a um gasto (CHECK).
-- ⚠️ ADITIVA: os acertos de fatura que já existem continuam válidos.
-- Sem esta migration: dividir gasto de conta funciona, mas registrar que a
-- pessoa pagou responde "ainda está sendo liberado" (nada quebra).
-- =============================================================================

alter table public.divisoes_acertos
  add column if not exists gasto_id uuid references public.transacoes(id) on delete cascade;

alter table public.divisoes_acertos alter column cartao_id   drop not null;
alter table public.divisoes_acertos alter column competencia drop not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'divisoes_acertos_alvo_check') then
    -- ⚠️ `is not null` explícito: num CHECK, nulo dá "desconhecido" e PASSA.
    alter table public.divisoes_acertos add constraint divisoes_acertos_alvo_check check (
      (cartao_id is not null and competencia is not null and gasto_id is null)
      or (gasto_id is not null and cartao_id is null and competencia is null)
    );
  end if;
end $$;

create index if not exists idx_divisoes_acertos_gasto
  on public.divisoes_acertos (gasto_id) where gasto_id is not null;
