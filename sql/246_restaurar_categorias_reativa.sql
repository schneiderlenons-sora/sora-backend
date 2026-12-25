-- =============================================================================
-- 246 — "Restaurar categorias padrão" passa a TRAZER DE VOLTA as excluídas
-- (relato do Cesar, 25/12/2026)
--
-- Excluir categoria não apaga: marca `ativa = false`. As funções da 087
-- (criar_cat_v4 / criar_sub_v4) acham a linha excluída, consideram que ela "já
-- existe" e não fazem nada — então "Restaurar padrão" não restaurava. Medido:
-- 6.193 categorias excluídas em 173 grupos.
--
-- ⚠️ SÓ O RESTAURAR REATIVA. As duas funções passam a olhar a chave de sessão
-- `sora.reativar_categorias`, ligada apenas por `restaurar_categorias_padrao`.
-- Criação de grupo novo e qualquer outro chamador seguem exatamente como antes
-- (uma exclusão feita pela pessoa não volta sozinha).
--
-- Corpo das funções = o da 087, mais o bloco de reativação.
-- =============================================================================

create or replace function public.criar_cat_v4(p_grupo uuid, p_nome text, p_icone text, p_tipo text)
returns uuid language plpgsql as $$
declare v_id uuid;
begin
  select id into v_id from public.categorias
   where grupo_id = p_grupo and parent_id is null and lower(btrim(nome)) = lower(btrim(p_nome))
   limit 1;
  if v_id is not null then
    if current_setting('sora.reativar_categorias', true) = 'on' then
      update public.categorias set ativa = true where id = v_id and ativa = false;
    end if;
    return v_id;
  end if;
  insert into public.categorias (grupo_id, nome, parent_id, icone, cor, tipo, ativa)
  values (p_grupo, p_nome, null, p_icone, '#808080', p_tipo, true) returning id into v_id;
  return v_id;
end; $$;

create or replace function public.criar_sub_v4(p_grupo uuid, p_parent uuid, p_nome text, p_icone text, p_tipo text default 'despesa')
returns void language plpgsql as $$
begin
  if p_parent is null then return; end if;
  if exists (select 1 from public.categorias
              where grupo_id = p_grupo and parent_id = p_parent
                and lower(btrim(nome)) = lower(btrim(p_nome))) then
    if current_setting('sora.reativar_categorias', true) = 'on' then
      update public.categorias set ativa = true
       where grupo_id = p_grupo and parent_id = p_parent
         and lower(btrim(nome)) = lower(btrim(p_nome)) and ativa = false;
    end if;
    return;
  end if;
  insert into public.categorias (grupo_id, nome, parent_id, icone, cor, tipo, ativa)
  values (p_grupo, p_nome, p_parent, p_icone, '#808080', p_tipo, true);
end; $$;

-- Chamada pelo botão "Restaurar categorias padrão" (routes/categorias.js).
-- `set_config(..., true)` vale só nesta transação.
create or replace function public.restaurar_categorias_padrao(p_grupo_id uuid)
returns void language plpgsql as $$
begin
  perform set_config('sora.reativar_categorias', 'on', true);
  perform public.criar_categorias_padrao(p_grupo_id);
  perform set_config('sora.reativar_categorias', 'off', true);
end; $$;
