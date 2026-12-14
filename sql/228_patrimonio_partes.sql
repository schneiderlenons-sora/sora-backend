-- =====================================================================
-- 228 — Patrimônio total em PARTES (dez/2026)
--
-- patrimonio_historico.em_conta  : dinheiro nas contas da pessoa (sem cartão e
--                                  sem conta "só da empresa"), na moeda base.
-- patrimonio_historico.caixinhas : reservas do banco, fora do saldo da conta.
-- patrimonio_historico.reserva   : investimentos marcados como reserva de
--                                  emergência (JÁ incluídos em `investido`).
--
-- Antes, a foto da noite somava também o saldo dos CARTÕES (dívida) e a do sync
-- não: em 1.190 dias os dois pontos do mesmo dia diziam totais diferentes.
--
-- Histórico: aproveita só o dia em que dá pra separar com certeza. Ficam de fora
-- grupo com caixinha ou conta da empresa, e a foto da noite de quem tem cartão
-- com saldo. Nesses o total começa a partir de hoje (o `investido` continua).
--
-- Regra em src/services/patrimonio.js. Aplicar: SQL Editor → Run. Idempotente.
-- =====================================================================
alter table public.patrimonio_historico add column if not exists em_conta  numeric;
alter table public.patrimonio_historico add column if not exists caixinhas numeric;
alter table public.patrimonio_historico add column if not exists reserva   numeric;

update public.patrimonio_historico h
   set em_conta = round((h.patrimonio_total - h.investido)::numeric, 2)
 where h.em_conta is null
   and h.investido is not null
   and h.patrimonio_total is not null
   and h.data < '2026-12-15'
   and not exists (select 1 from public.of_caixinhas c where c.grupo_id = h.grupo_id)
   and not exists (select 1 from public.contas_negocio n
                     join public.wallets w on w.id = n.wallet_id
                    where w.grupo_id = h.grupo_id
                      and n.ativa is not false and n.fora_do_pessoal is not false)
   and (
     -- foto do sync: nunca somou cartão
     ((h.data at time zone 'UTC')::time between '00:16' and '23:54')
     -- foto da noite: só de quem não tem cartão com saldo
     or not exists (select 1 from public.wallets w
                     where w.grupo_id = h.grupo_id and w.tipo = 'Crédito' and coalesce(w.saldo, 0) <> 0)
   );

notify pgrst, 'reload schema';
