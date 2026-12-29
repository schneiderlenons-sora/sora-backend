-- =====================================================================
-- 252 — Veículos no Sora Grow (29/12/2026)
--
-- Sugestão (Fábio): "uma aba para registrar as manutenções realizadas no
-- carro: troca de óleo, pneus, lavagem, peças e acessórios, corretivas e
-- preventivas [...] citando o valor gasto, aonde foi realizada, em qual KM e
-- qual KM será a próxima, peças trocadas [...] inserir as informações do carro
-- (placa, modelo, marca, cor) e mais de um carro, pensando numa família".
--
--   veiculos          — carro/moto do grupo (dono = user_id)
--   veiculo_servicos  — cada manutenção: data, KM, valor, local, peças e a
--                       próxima (por KM e/ou data). `transacao_id` = o gasto
--                       lançado nas finanças por essa manutenção (opcional).
--   grupos.grow_compartilha_veiculos — família vê os carros. Padrão LIGADO
--                       (decisão do dono: carro costuma ser da família).
--
-- Sem esta migration: a aba Veículos mostra "rode a 252" e nada mais muda.
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

create table if not exists public.veiculos (
  id          uuid primary key default gen_random_uuid(),
  grupo_id    uuid not null references public.grupos(id) on delete cascade,
  user_id     uuid references public.users(id) on delete set null,
  tipo        text not null default 'carro' check (tipo in ('carro', 'moto', 'outro')),
  apelido     text check (apelido is null or char_length(apelido) <= 40),
  marca       text check (marca is null or char_length(marca) <= 40),
  modelo      text check (modelo is null or char_length(modelo) <= 60),
  ano         int  check (ano is null or (ano between 1900 and 2100)),
  placa       text check (placa is null or char_length(placa) <= 10),
  cor         text check (cor is null or char_length(cor) <= 30),
  km_atual    int  check (km_atual is null or (km_atual between 0 and 9999999)),
  arquivado   boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (coalesce(apelido, marca, modelo, placa) is not null)
);
create index if not exists veiculos_grupo on public.veiculos (grupo_id, created_at);
create index if not exists veiculos_user  on public.veiculos (user_id);

create table if not exists public.veiculo_servicos (
  id            uuid primary key default gen_random_uuid(),
  veiculo_id    uuid not null references public.veiculos(id) on delete cascade,
  grupo_id      uuid not null references public.grupos(id) on delete cascade,
  user_id       uuid references public.users(id) on delete set null,
  tipo          text not null check (tipo in ('oleo', 'pneus', 'lavagem', 'pecas', 'revisao', 'corretiva', 'preventiva', 'outro')),
  descricao     text check (descricao is null or char_length(descricao) <= 80),
  data          date not null,
  km            int  check (km is null or (km between 0 and 9999999)),
  valor         numeric(12,2) check (valor is null or (valor >= 0 and valor < 100000000)),
  local         text check (local is null or char_length(local) <= 80),
  pecas         text check (pecas is null or char_length(pecas) <= 500),
  observacao    text check (observacao is null or char_length(observacao) <= 500),
  proxima_km    int  check (proxima_km is null or (proxima_km between 0 and 9999999)),
  proxima_data  date,
  transacao_id  uuid references public.transacoes(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (proxima_data is null or proxima_data >= data)
);
create index if not exists veiculo_servicos_veiculo on public.veiculo_servicos (veiculo_id, data desc);
create index if not exists veiculo_servicos_grupo   on public.veiculo_servicos (grupo_id);
-- O "on delete set null" consulta esta coluna a cada transação apagada.
create index if not exists veiculo_servicos_tx on public.veiculo_servicos (transacao_id) where transacao_id is not null;

alter table public.veiculos enable row level security;
alter table public.veiculo_servicos enable row level security;
revoke all on public.veiculos, public.veiculo_servicos from anon, authenticated;
grant all on public.veiculos, public.veiculo_servicos to service_role;

alter table public.grupos add column if not exists grow_compartilha_veiculos boolean not null default true;

notify pgrst, 'reload schema';
