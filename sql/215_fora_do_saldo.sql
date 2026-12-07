-- 215: lançamento importado que NÃO entrou no saldo da conta (07/12/2026)
--
-- Importar extrato não soma no saldo, mas EXCLUIR o importado estornava como se
-- tivesse somado: importar, apagar e importar de novo deixava o saldo errado.
-- true = não entrou no saldo, então excluir ou editar também não mexe nele.
-- Nulo = lançamento comum. Seguro rodar mais de uma vez.

alter table public.transacoes add column if not exists fora_do_saldo boolean;

-- Os importados até hoje (todos têm `fitid` e nenhum somou no saldo).
-- 'DEMO-' é a conta de demonstração, não é importação.
update public.transacoes
   set fora_do_saldo = true
 where fitid is not null
   and fitid not like 'DEMO-%'
   and of_tx_id is null
   and pluggy_tx_id is null
   and fora_do_saldo is null
   and created_at < '2026-12-08 03:00:00+00';

notify pgrst, 'reload schema';
