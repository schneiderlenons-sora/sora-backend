-- =============================================================================
-- 238 · Consultor com IA: créditos comprados (pacotes mensais no Stripe, dez/2026)
--
-- Cada fatura PAGA de um pacote soma os créditos dele em `saldo_comprado` (não
-- vencem). Quem chama é o webhook do Stripe (sora-frontend, invoice.payment_
-- succeeded). `ref` = id da fatura: o Stripe reenvia avisos, e a mesma fatura
-- nunca pode somar duas vezes — o índice único garante.
--
-- Aditiva. Sem ela a venda não aparece (a rota responde 503).
-- =============================================================================

alter table public.consultor_uso add column if not exists ref text;
create unique index if not exists consultor_uso_ref_uniq on public.consultor_uso (ref) where ref is not null;

-- Soma créditos uma única vez por `p_ref`. Devolve o saldo comprado depois da
-- soma, ou -1 se essa referência já tinha sido creditada.
create or replace function public.consultor_creditar(
  p_user uuid, p_qtd integer, p_ref text, p_motivo text default 'compra'
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_qtd integer := greatest(coalesce(p_qtd, 0), 0);
  v_saldo integer;
begin
  if v_qtd = 0 or p_ref is null or p_motivo not in ('compra', 'ajuste') then
    raise exception 'consultor_creditar: quantidade, referência ou motivo inválidos';
  end if;

  insert into public.consultor_uso (user_id, creditos, motivo, ref)
  values (p_user, v_qtd, p_motivo, p_ref)
  on conflict (ref) where ref is not null do nothing;
  if not found then
    return -1;
  end if;

  -- ciclo '' de propósito: o primeiro uso renova o mês e dá os créditos do plano.
  insert into public.consultor_creditos (user_id, saldo_comprado)
  values (p_user, v_qtd)
  on conflict (user_id) do update
    set saldo_comprado = public.consultor_creditos.saldo_comprado + excluded.saldo_comprado,
        updated_at = now()
  returning saldo_comprado into v_saldo;

  return v_saldo;
end;
$$;

revoke all on function public.consultor_creditar(uuid, integer, text, text) from public, anon, authenticated;
grant execute on function public.consultor_creditar(uuid, integer, text, text) to service_role;

notify pgrst, 'reload schema';
