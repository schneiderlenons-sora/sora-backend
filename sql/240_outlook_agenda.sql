-- =============================================================================
-- 240 — AGENDA DO OUTLOOK: a Sora espelha a Agenda num calendário "Sora" da
-- conta Microsoft do cliente (pedido de cliente, dez/2026). Mão única, igual
-- ao Google Agenda (214). Ver services/outlookAgenda.js.
--
-- outlook_agenda_conexoes: uma linha por cliente que conectou.
--   refresh_token = cifrado pelo servidor (a Microsoft troca a cada uso).
--   token_em      = quando o token foi renovado (expira após 90 dias parado).
--   eventos       = o que já está lá ({ chave: [hash, último dia] }).
--   ids           = { chave: id do evento na Microsoft } (o id é dela).
--
-- Gatilhos PRÓPRIOS (os da 214 só tocam a tabela do Google), nas mesmas
-- tabelas e colunas. Erro no gatilho é engolido: nunca impede salvar.
--
-- ADITIVA. Rodar de novo é seguro.
-- =============================================================================
create table if not exists public.outlook_agenda_conexoes (
  user_id       uuid primary key references public.users(id) on delete cascade,
  email_outlook text,
  refresh_token text not null,
  token_em      timestamptz,
  calendario_id text not null,
  status        text not null default 'ativa' check (status in ('ativa', 'reconectar', 'sem_calendario')),
  opcoes        jsonb not null default '{}'::jsonb,
  eventos       jsonb not null default '{}'::jsonb,
  ids           jsonb not null default '{}'::jsonb,
  sync_em       timestamptz not null default now(),
  ultima_sync   timestamptz,
  ultimo_erro   text,
  created_at    timestamptz not null default now()
);

create index if not exists outlook_agenda_sync_idx
  on public.outlook_agenda_conexoes (sync_em) where status = 'ativa';

alter table public.outlook_agenda_conexoes enable row level security;
revoke all on public.outlook_agenda_conexoes from anon, authenticated;

create or replace function public.outlook_agenda_marcar() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  dono uuid;
begin
  begin
    if tg_op = 'DELETE' then
      dono := old.user_id;
    else
      dono := new.user_id;
    end if;
    update public.outlook_agenda_conexoes
       set sync_em = now()
     where user_id = dono and status = 'ativa' and sync_em > now();
  exception when others then
    null;
  end;
  return null;
end $$;

revoke all on function public.outlook_agenda_marcar() from public, anon, authenticated;

drop trigger if exists outlook_agenda_compromissos on public.compromissos;
create trigger outlook_agenda_compromissos
  after insert or delete or update of titulo, descricao, data, data_fim, intervalo_dias, hora, local, lembrete_ativo, lembrete_antecedencia
  on public.compromissos for each row execute function public.outlook_agenda_marcar();

drop trigger if exists outlook_agenda_consultas on public.consultas;
create trigger outlook_agenda_consultas
  after insert or delete or update of profissional, especialidade, data, hora, local, retorno_data, status, lembrete_ativo
  on public.consultas for each row execute function public.outlook_agenda_marcar();

drop trigger if exists outlook_agenda_tarefas on public.tarefas;
create trigger outlook_agenda_tarefas
  after insert or delete or update of titulo, concluida, data_vencimento, hora
  on public.tarefas for each row execute function public.outlook_agenda_marcar();

drop trigger if exists outlook_agenda_aniversarios on public.aniversarios;
create trigger outlook_agenda_aniversarios
  after insert or delete or update of nome, tipo, dia, mes, ano, lembrete_semana, lembrete_dia
  on public.aniversarios for each row execute function public.outlook_agenda_marcar();

notify pgrst, 'reload schema';
