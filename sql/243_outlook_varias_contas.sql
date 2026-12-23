-- =============================================================================
-- 243 — AGENDA DO OUTLOOK EM MAIS DE UMA CONTA MICROSOFT (pedido de cliente,
-- dez/2026: conectou a do trabalho e queria a pessoal também).
--
-- Até a 240 era UMA conexão por cliente (chave = user_id). Agora a chave é
-- (user_id, calendario_id): cada conta Microsoft tem o próprio calendário
-- "Sora", e o mesmo conteúdo vai para todas. O limite (3) fica no código.
--
-- Os gatilhos da 240 não mudam: já marcam TODAS as conexões do cliente
-- (`where user_id = dono`).
--
-- O código novo funciona com e sem esta migration (sem ela, só não deixa
-- conectar a 2ª conta). ADITIVA. Rodar de novo é seguro.
-- =============================================================================
do $$
begin
  -- A chave antiga (só user_id) impede a 2ª linha.
  if exists (
    select 1 from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.outlook_agenda_conexoes'::regclass and c.contype = 'p'
    group by c.conname having count(*) = 1
  ) then
    alter table public.outlook_agenda_conexoes drop constraint outlook_agenda_conexoes_pkey;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.outlook_agenda_conexoes'::regclass and contype = 'p'
  ) then
    alter table public.outlook_agenda_conexoes add primary key (user_id, calendario_id);
  end if;
end $$;

notify pgrst, 'reload schema';
