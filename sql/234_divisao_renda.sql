-- =============================================================================
-- 234 · Divisão da renda em potes (dez/2026, sugestão de cliente)
--
-- A pessoa divide a renda do mês em potes ("50% gastos do mês, 15% viagem,
-- 20% investimentos, 10% poupança, 5% imprevistos") e acompanha quanto usou de
-- cada um. Fica na aba Limites, como "Pela renda".
--
-- UMA LINHA POR GRUPO. Os potes ficam num jsonb porque o plano é salvo inteiro
-- de uma vez: a soma tem de fechar 100%, e gravar pote a pote deixaria o plano
-- pela metade se uma escrita falhasse. A validação mora no backend
-- (services/divisaoRenda.js → limparPlano).
--
-- Não muda nenhum número que já existe: é só um plano por cima dos lançamentos.
-- Sem esta migration a aba abre, mas não salva (a tela avisa).
-- =============================================================================
create table if not exists public.divisao_renda (
  grupo_id         uuid primary key references public.grupos(id) on delete cascade,
  -- 'pct' = cada pote é uma porcentagem da renda (soma 100%);
  -- 'valor' = cada pote é um valor fixo em dinheiro.
  modo             text not null default 'pct' check (modo in ('pct', 'valor')),
  -- 'automatica' = receitas do mês + receitas fixas que ainda vêm;
  -- 'fixa' = um valor que a pessoa digita.
  base             text not null default 'automatica' check (base in ('automatica', 'fixa')),
  renda_fixa       numeric(14,2) check (renda_fixa is null or renda_fixa >= 0),
  potes            jsonb not null default '[]'::jsonb check (jsonb_typeof(potes) = 'array'),
  alerta_ativo     boolean not null default true,
  -- {"2026-12": {"<id do pote>": 80 | 100}}: um aviso por nível, por pote, por mês.
  alertas_enviados jsonb not null default '{}'::jsonb,
  criado_em        timestamptz not null default now(),
  atualizado_em    timestamptz not null default now()
);

comment on table public.divisao_renda is
  'Divisão da renda do mês em potes (aba Limites → Pela renda). Uma linha por grupo.';

-- Só o backend (service role) lê e grava. Sem política: o navegador não alcança.
alter table public.divisao_renda enable row level security;

-- O PostgREST enxerga a tabela na hora, sem esperar o cache virar.
notify pgrst, 'reload schema';
