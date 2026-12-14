-- =============================================================================
-- 224 — PLANILHA DE PARCELAS DA DÍVIDA (importada do PDF do banco)
--
-- Pedido de cliente: financiamento com parcela que muda todo mês (SAC). O banco
-- entrega a lista inteira (número, vencimento, valor e saldo devedor de cada
-- parcela) e a pessoa quer guardá-la na Sora e ir registrando os pagamentos.
--
-- divida_parcelas: uma linha por parcela. Some junto com a dívida.
-- dividas.cronograma_em: quando a planilha foi importada (null = sem planilha).
--   É o marcador que evita consultar a tabela nova em toda dívida.
--
-- Nada é calculado aqui: a próxima parcela e o saldo continuam nas colunas
-- `valor_parcela`, `saldo_devedor` e `proximo_vencimento` da dívida, que a Sora
-- atualiza a partir da planilha a cada pagamento.
--
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =============================================================================
create table if not exists public.divida_parcelas (
  divida_id     uuid not null references public.dividas(id) on delete cascade,
  numero        integer not null check (numero between 1 and 1000),
  vencimento    date not null,
  valor         numeric(14,2) not null check (valor >= 0),
  saldo         numeric(14,2) check (saldo is null or saldo >= 0), -- saldo devedor DEPOIS desta parcela
  importado_em  timestamptz not null default now(),
  primary key (divida_id, numero)
);

alter table public.dividas add column if not exists cronograma_em timestamptz;

alter table public.divida_parcelas enable row level security;
revoke all on public.divida_parcelas from anon, authenticated;
grant all on public.divida_parcelas to service_role;

notify pgrst, 'reload schema';
