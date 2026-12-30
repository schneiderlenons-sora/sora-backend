-- =====================================================================
-- 253 — Conta convênio (30/12/2026)
--
-- Pedido do dono, a partir do caso do Ademir: quem compra no convênio
-- (farmácia, mercado da empresa, posto) assina a nota e paga tudo junto num
-- dia do mês. O convênio é guardado como um CARTÃO MANUAL (tipo 'Crédito')
-- com esta marca: ganha de graça o ciclo de fechamento/vencimento, a conta
-- única do mês, o "Paguei", o aviso de atraso e o "fatura do X" no WhatsApp.
-- A marca só muda a cara (aba Contas, rótulo "Convênio", sem limite nem
-- bandeira) e deixa o WhatsApp entender "comprei 50 no convênio".
--
-- Sem esta migration: a opção Convênio da aba Contas responde "rode a 253"
-- e nada mais muda.
-- Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =====================================================================

alter table public.wallets
  add column if not exists convenio boolean not null default false;

comment on column public.wallets.convenio is
  'Convênio (cartão manual com conta única no mês). Só vale com tipo = Crédito.';
