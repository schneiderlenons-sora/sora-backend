-- =============================================================================
-- 245 — Conta fixa de APORTE (pedido do Fabricio, 24/12/2026)
--
-- Uma conta fixa pode dizer "isto é um aporte em <investimento | meta>". Quando
-- a vez do mês é PAGA, a Sora:
--   · marca o lançamento como transferência (sai dos gastos do resumo), e
--   · soma o valor no investimento ou na meta escolhida.
--
-- O aporte gerado guarda o `transacao_id` do lançamento: é a chave que impede
-- somar duas vezes e que permite desfazer quando a pessoa exclui o lançamento
-- ou diz "ainda não paguei" (services/aporteContaFixa.js).
--
-- Aditiva: nenhuma linha existente muda.
-- =============================================================================

alter table recorrencias add column if not exists aporte_destino_tipo text;
alter table recorrencias add column if not exists aporte_destino_id   uuid;

do $$ begin
  alter table recorrencias add constraint recorrencias_aporte_destino_tipo_check
    check (aporte_destino_tipo is null or aporte_destino_tipo in ('investimento', 'meta'));
exception when duplicate_object then null; end $$;

do $$ begin
  alter table recorrencias add constraint recorrencias_aporte_destino_par_check
    check ((aporte_destino_tipo is null) = (aporte_destino_id is null));
exception when duplicate_object then null; end $$;

alter table aportes      add column if not exists transacao_id uuid;
alter table meta_aportes add column if not exists transacao_id uuid;

-- Um lançamento gera no máximo UM aporte (trava contra soma em dobro).
create unique index if not exists aportes_transacao_id_uniq
  on aportes (transacao_id) where transacao_id is not null;
create unique index if not exists meta_aportes_transacao_id_uniq
  on meta_aportes (transacao_id) where transacao_id is not null;
