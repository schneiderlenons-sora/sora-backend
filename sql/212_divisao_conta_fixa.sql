-- =============================================================================
-- 212 — CONTA FIXA dividida com outra pessoa (Arisson, 06/12/2026)
--
-- A 211 deixou dividir um gasto de conta, mas a conta fixa (água, luz,
-- internet) tinha de ser dividida mês a mês. Agora a própria conta fixa guarda
-- a divisão, e o JOB 1W (services/divisaoFixa.js) divide cada lançamento dela.
--
-- recorrencias.dividida_com / divisao_modo / divisao_valor: a divisão.
-- recorrencias.divisao_desde ('AAAA-MM'): a partir de que mês vale — os meses
--   anteriores nunca são tocados.
-- transacoes.divisao_fixa_aplicada: o lançamento JÁ passou pela regra (dividido
--   ou deixado de propósito). Sem ela, quem tirasse a divisão de um mês a veria
--   voltar sozinha no próximo ciclo do job.
--
-- ⚠️ ADITIVA: colunas novas e vazias. Sem esta migration nada muda — o job não
-- encontra as colunas e não faz nada, e a tela não mostra a opção.
-- =============================================================================

alter table public.recorrencias add column if not exists dividida_com  text;
alter table public.recorrencias add column if not exists divisao_modo  text;
alter table public.recorrencias add column if not exists divisao_valor numeric(14, 2);
alter table public.recorrencias add column if not exists divisao_desde text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'recorrencias_divisao_check') then
    -- ⚠️ `is not null` explícito: num CHECK, nulo dá "desconhecido" e PASSA.
    alter table public.recorrencias add constraint recorrencias_divisao_check check (
      (dividida_com is null and divisao_modo is null and divisao_valor is null and divisao_desde is null)
      or (
        dividida_com is not null and char_length(dividida_com) between 1 and 60
        and divisao_desde is not null and divisao_desde ~ '^\d{4}-\d{2}$'
        and (
          (divisao_modo = 'metade' and divisao_valor is null)
          or (divisao_modo = 'valor' and divisao_valor is not null and divisao_valor > 0)
        )
      )
    );
  end if;
end $$;

-- Coluna sem valor padrão: no Postgres isso é instantâneo, mesmo numa tabela grande.
alter table public.transacoes add column if not exists divisao_fixa_aplicada boolean;

create index if not exists idx_recorrencias_dividida
  on public.recorrencias (grupo_id) where dividida_com is not null;
