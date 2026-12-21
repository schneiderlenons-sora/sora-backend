-- =============================================================================
-- 236 · Consultor financeiro com IA: créditos, uso e conversa (dez/2026)
--
-- Créditos por pessoa (não por grupo: o plano é da pessoa).
--   · saldo_plano    = os créditos do mês que o plano mensal inclui. Renovam na
--                      virada do mês (São Paulo) e NÃO acumulam.
--   · saldo_comprado = créditos comprados (pacotes). Não vencem na virada.
-- O uso gasta primeiro o do plano, depois o comprado. Nunca fica negativo.
--
-- Toda a conta de "quanto o plano dá" e "quanto a mensagem custa" mora em
-- services/consultorCreditos.js (com eval). Aqui só a parte que precisa ser
-- atômica: renovar o mês e debitar sem corrida.
--
-- Aditiva. Sem esta migration o consultor responde "ainda sendo liberado".
-- =============================================================================

create table if not exists public.consultor_creditos (
  user_id        uuid primary key references public.users(id) on delete cascade,
  ciclo          text    not null default '',          -- 'AAAA-MM' do saldo do plano
  mensal         integer not null default 0 check (mensal >= 0),          -- quanto o plano deu neste ciclo
  saldo_plano    integer not null default 0 check (saldo_plano >= 0),
  saldo_comprado integer not null default 0 check (saldo_comprado >= 0),
  updated_at     timestamptz not null default now()
);

-- Extrato dos créditos: cada mensagem cobrada, cada compra, cada ajuste.
-- Guarda o custo real da IA pra medir a margem (tokens e dólar).
create table if not exists public.consultor_uso (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references public.users(id) on delete cascade,
  grupo_id       uuid,
  creditos       integer not null,                       -- negativo = gastou
  motivo         text not null check (motivo in ('mensagem', 'compra', 'ajuste')),
  modelo         text,
  tokens_entrada integer,
  tokens_cache   integer,
  tokens_saida   integer,
  custo_usd      numeric(12, 6),
  ferramentas    text[],
  ms             integer,
  created_at     timestamptz not null default now()
);
create index if not exists consultor_uso_user_idx on public.consultor_uso (user_id, created_at desc);

-- A conversa (só o texto; os dados da conta são lidos de novo a cada pergunta).
create table if not exists public.consultor_mensagens (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.users(id) on delete cascade,
  grupo_id   uuid,
  papel      text not null check (papel in ('pessoa', 'sora')),
  texto      text not null,
  creditos   integer,                                    -- só nas respostas da Sora
  created_at timestamptz not null default now()
);
create index if not exists consultor_mensagens_user_idx on public.consultor_mensagens (user_id, grupo_id, created_at desc);

alter table public.consultor_creditos  enable row level security;
alter table public.consultor_uso       enable row level security;
alter table public.consultor_mensagens enable row level security;

-- Renova o mês (se virou) e debita `p_qtd` créditos — tudo numa transação,
-- com a linha travada. `p_qtd = 0` só lê (e renova). Devolve o saldo final.
--   · Subiu de plano no meio do mês: ganha a diferença na hora.
--   · Desceu: fica com o que já tinha até a virada.
create or replace function public.consultor_usar_creditos(
  p_user uuid, p_ciclo text, p_mensal integer, p_qtd integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.consultor_creditos;
  v_qtd integer := greatest(coalesce(p_qtd, 0), 0);
  v_mensal integer := greatest(coalesce(p_mensal, 0), 0);
  usa_plano integer;
  usa_comprado integer;
begin
  insert into public.consultor_creditos (user_id, ciclo, mensal, saldo_plano)
  values (p_user, p_ciclo, v_mensal, v_mensal)
  on conflict (user_id) do nothing;

  select * into r from public.consultor_creditos where user_id = p_user for update;

  if r.ciclo is distinct from p_ciclo then
    r.ciclo := p_ciclo;
    r.mensal := v_mensal;
    r.saldo_plano := v_mensal;
  elsif v_mensal > r.mensal then
    r.saldo_plano := r.saldo_plano + (v_mensal - r.mensal);
    r.mensal := v_mensal;
  end if;

  usa_plano := least(r.saldo_plano, v_qtd);
  usa_comprado := least(r.saldo_comprado, v_qtd - usa_plano);

  update public.consultor_creditos
     set ciclo = r.ciclo,
         mensal = r.mensal,
         saldo_plano = r.saldo_plano - usa_plano,
         saldo_comprado = r.saldo_comprado - usa_comprado,
         updated_at = now()
   where user_id = p_user;

  return jsonb_build_object(
    'usou', usa_plano + usa_comprado,
    'mensal', r.mensal,
    'saldo_plano', r.saldo_plano - usa_plano,
    'saldo_comprado', r.saldo_comprado - usa_comprado
  );
end;
$$;

revoke all on function public.consultor_usar_creditos(uuid, text, integer, integer) from public, anon, authenticated;
grant execute on function public.consultor_usar_creditos(uuid, text, integer, integer) to service_role;

notify pgrst, 'reload schema';
