-- =============================================================================
-- 214 — GOOGLE AGENDA: a Sora espelha a Agenda num calendário do cliente
-- (pedido do Cleiton, dez/2026). Mão única: Sora → Google.
--
-- google_agenda_conexoes: uma linha por cliente que conectou.
--   refresh_token = cifrado pelo servidor (nunca em texto puro).
--   eventos       = o que já está no Google ({ chave: [hash, último dia] }).
--   sync_em       = quando sincronizar de novo. Só o servidor lê e escreve.
--
-- Os gatilhos adiantam o sync_em de QUEM CONECTOU quando a agenda dele muda
-- (painel, WhatsApp ou cron). Quem não conectou: nada acontece. Qualquer erro
-- no gatilho é engolido: ele nunca impede salvar um compromisso.
--
-- ADITIVA. Rodar de novo é seguro.
-- =============================================================================
create table if not exists public.google_agenda_conexoes (
  user_id       uuid primary key references public.users(id) on delete cascade,
  email_google  text,
  refresh_token text not null,
  calendario_id text not null,
  status        text not null default 'ativa' check (status in ('ativa', 'reconectar', 'sem_calendario')),
  opcoes        jsonb not null default '{}'::jsonb,
  eventos       jsonb not null default '{}'::jsonb,
  sync_em       timestamptz not null default now(),
  ultima_sync   timestamptz,
  ultimo_erro   text,
  created_at    timestamptz not null default now()
);

create index if not exists google_agenda_sync_idx
  on public.google_agenda_conexoes (sync_em) where status = 'ativa';

alter table public.google_agenda_conexoes enable row level security;
revoke all on public.google_agenda_conexoes from anon, authenticated;

create or replace function public.google_agenda_marcar() returns trigger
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
    update public.google_agenda_conexoes
       set sync_em = now()
     where user_id = dono and status = 'ativa' and sync_em > now();
  exception when others then
    null;
  end;
  return null;
end $$;

revoke all on function public.google_agenda_marcar() from public, anon, authenticated;

drop trigger if exists google_agenda_compromissos on public.compromissos;
create trigger google_agenda_compromissos
  after insert or delete or update of titulo, descricao, data, data_fim, intervalo_dias, hora, local, lembrete_ativo, lembrete_antecedencia
  on public.compromissos for each row execute function public.google_agenda_marcar();

drop trigger if exists google_agenda_consultas on public.consultas;
create trigger google_agenda_consultas
  after insert or delete or update of profissional, especialidade, data, hora, local, retorno_data, status, lembrete_ativo
  on public.consultas for each row execute function public.google_agenda_marcar();

drop trigger if exists google_agenda_tarefas on public.tarefas;
create trigger google_agenda_tarefas
  after insert or delete or update of titulo, concluida, data_vencimento, hora
  on public.tarefas for each row execute function public.google_agenda_marcar();

drop trigger if exists google_agenda_aniversarios on public.aniversarios;
create trigger google_agenda_aniversarios
  after insert or delete or update of nome, tipo, dia, mes, ano, lembrete_semana, lembrete_dia
  on public.aniversarios for each row execute function public.google_agenda_marcar();

notify pgrst, 'reload schema';
