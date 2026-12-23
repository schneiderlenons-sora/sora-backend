// =====================================================================
// Agenda do Outlook (migration 240): a Sora grava num calendário "Sora" que
// ela mesma cria na conta Microsoft do cliente (Outlook.com, Hotmail, Live ou
// conta de trabalho/escola). MÃO ÚNICA. É irmã do Google Agenda
// (services/googleAgenda.js): o que vai para o calendário sai do MESMO
// `montarEventos`/`planejar` (googleAgendaEventos.js), só o envio muda.
//
// Diferenças do Google que moldam este arquivo:
//  - A Microsoft não tem permissão "só o calendário que o app criou": pedimos
//    `Calendars.ReadWrite` e só mexemos no calendário cujo id guardamos.
//  - O id do evento é DELA (não dá pra escolher). Guardamos `ids`
//    {chave: id}; cada evento leva a chave numa propriedade estendida, e é por
//    ela que achamos o evento quando o servidor caiu antes de anotar o id.
//  - O refresh token troca a cada uso e expira após 90 dias parado: guardamos
//    o novo sempre, e renovamos a cada 30 dias mesmo sem mudança.
//  - Um aviso por evento só (o Outlook não tem vários): o mais próximo.
//
// Variáveis no Render: OUTLOOK_AGENDA_CLIENT_ID, OUTLOOK_AGENDA_CLIENT_SECRET
// (o "valor" do segredo, não o id dele). Opcionais: OUTLOOK_AGENDA_ENC_KEY
// (padrão: a do Google; ⚠️ trocar derruba todas as conexões),
// OUTLOOK_AGENDA_TENANT (padrão `common`), OUTLOOK_AGENDA_REDIRECT.
// LIBERADA A TODOS (23/12/2026, testada pelo dono com o Outlook dele). Para
// esconder de novo sem deploy: OUTLOOK_AGENDA_LIBERADA=0, e aí só
// OUTLOOK_AGENDA_TESTADORES (padrão: a conta de testes) veem.
// =====================================================================
const crypto = require('crypto');
const E = require('./googleAgendaEventos');
const P = require('./compromissoPeriodo');

const ESCOPO = 'https://graph.microsoft.com/Calendars.ReadWrite';
const API = 'https://graph.microsoft.com/v1.0';
const FUSO = 'E. South America Standard Time';
// Propriedade estendida com a chave do item da Sora (GUID fixo, nosso).
const PROP = 'String {6f1c2b7e-5a3d-4e8f-9b21-50a7c3d9e4f1} Name soraChave';
const DIAS_ATRAS = 7, DIAS_FRENTE = 366, DIAS_CONTAS = 60;
const MAX_OPERACOES = 150;
const MIN = 60000;
const RENOVAR_TOKEN_DIAS = 30;
const TABELA = 'outlook_agenda_conexoes';
// Mais de uma conta Microsoft por cliente (migration 243): a chave da conexão é
// (user_id, calendario_id) e o mesmo conteúdo vai para todas. Sem a 243 a 2ª
// conta só não entra (a chave antiga é user_id).
const MAX_CONTAS = 3;
/** Id curto e estável da conexão para a tela (o calendario_id é enorme). */
const idDaConta = (con) => crypto.createHash('sha256').update(String(con.calendario_id)).digest('hex').slice(0, 16);
const mesmoEmail = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

/** Todas as conexões do cliente, a mais antiga primeiro. */
async function contasDe(userId, campos, db) {
  const { data, error } = await db.from(TABELA).select(campos).eq('user_id', userId).order('created_at');
  if (error) throw new Error(error.message);
  return data || [];
}

/** Uma conexão: a do id pedido, ou a única que existe. */
function escolherConta(contas, contaId) {
  if (contaId) return contas.find((c) => idDaConta(c) === contaId) || null;
  if (contas.length > 1) {
    const e = new Error('escolha a conta');
    e.escolher = true;
    throw e;
  }
  return contas[0] || null;
}

const banco = () => require('../db/supabase');
const env = (k) => String(process.env[k] || '').trim();
const retorno = () => env('OUTLOOK_AGENDA_REDIRECT') || 'https://www.forsora.com/api/outlook-agenda/callback';
const tenant = () => env('OUTLOOK_AGENDA_TENANT') || 'common';
const segredoBase = () => env('OUTLOOK_AGENDA_ENC_KEY') || env('GOOGLE_AGENDA_ENC_KEY');

const configurado = () => !!env('OUTLOOK_AGENDA_CLIENT_ID') && !!env('OUTLOOK_AGENDA_CLIENT_SECRET')
  && segredoBase().length >= 32;

/** A pessoa pode ver a opção? Sem configuração, ninguém (e sem ir ao banco). */
async function liberadoPara(userId, db = banco()) {
  if (!configurado()) return false;
  if (env('OUTLOOK_AGENDA_LIBERADA') !== '0') return true;
  const lista = (env('OUTLOOK_AGENDA_TESTADORES') || 'comercialsora@gmail.com').toLowerCase().split(/[,;\s]+/);
  const { data } = await db.from('users').select('email').eq('id', userId).maybeSingle();
  return !!data?.email && lista.includes(data.email.toLowerCase());
}

// ── Segredos (mesma receita do Google, com uso próprio) ──────────────
const chave = (uso) => crypto.createHash('sha256').update(`outlook-${uso}:${segredoBase()}`).digest();

function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', chave('token'), iv);
  const ct = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

function decifrar(s) {
  const [v, iv, tag, ct] = String(s).split('.');
  if (v !== 'v1') throw new Error('token em formato desconhecido');
  const d = crypto.createDecipheriv('aes-256-gcm', chave('token'), Buffer.from(iv, 'base64url'), { authTagLength: 16 });
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
}

const assinar = (corpo) => crypto.createHmac('sha256', chave('state')).update(corpo).digest('base64url');

function criarState(userId, agora = Date.now()) {
  const dados = { u: userId, e: agora + 15 * MIN, n: crypto.randomBytes(8).toString('hex') };
  const corpo = Buffer.from(JSON.stringify(dados)).toString('base64url');
  return `${corpo}.${assinar(corpo)}`;
}

function lerState(state, agora = Date.now()) {
  const [corpo, ass] = String(state || '').split('.');
  if (!corpo || !ass) return null;
  const a = Buffer.from(ass), b = Buffer.from(assinar(corpo));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const j = JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8'));
    return j.e > agora ? j.u : null;
  } catch { return null; }
}

const ESCOPOS = `openid email profile offline_access ${ESCOPO}`;

function urlDeConexao(userId) {
  return `https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/authorize?${new URLSearchParams({
    client_id: env('OUTLOOK_AGENDA_CLIENT_ID'),
    redirect_uri: retorno(),
    response_type: 'code',
    response_mode: 'query',
    scope: ESCOPOS,
    prompt: 'select_account',
    state: criarState(userId),
  })}`;
}

// ── Do formato do Google para o do Outlook (puro) ────────────────────
/** O corpo que `montarEventos` faz (formato Google) vira um evento do Graph. */
function paraOutlook(c, chaveSora) {
  const diaInteiro = !!c.start.date;
  const inicio = diaInteiro ? `${c.start.date}T00:00:00` : c.start.dateTime;
  const fim = diaInteiro ? `${c.end.date}T00:00:00` : c.end.dateTime;
  const avisos = (c.reminders?.overrides || []).map((o) => o.minutes);
  let recurrence = null;
  const m = /FREQ=DAILY;INTERVAL=(\d+);COUNT=(\d+)/.exec((c.recurrence || [])[0] || '');
  if (m) {
    recurrence = {
      pattern: { type: 'daily', interval: Number(m[1]) },
      range: { type: 'numbered', startDate: inicio.slice(0, 10), numberOfOccurrences: Number(m[2]), recurrenceTimeZone: FUSO },
    };
  }
  return {
    subject: c.summary,
    body: { contentType: 'text', content: c.description || '' },
    start: { dateTime: inicio, timeZone: FUSO },
    end: { dateTime: fim, timeZone: FUSO },
    isAllDay: diaInteiro,
    location: { displayName: c.location || '' },
    showAs: c.transparency === 'opaque' ? 'busy' : 'free',
    // O Outlook guarda UM aviso por evento: fica o mais perto do compromisso.
    isReminderOn: avisos.length > 0,
    reminderMinutesBeforeStart: avisos.length ? Math.min(...avisos) : 0,
    recurrence,
    singleValueExtendedProperties: [{ id: PROP, value: chaveSora }],
  };
}

// ── Microsoft ────────────────────────────────────────────────────────
class ErroOutlook extends Error {
  constructor(status, motivo) {
    super(`Outlook ${status} ${motivo || ''}`.trim());
    this.status = status;
    this.motivo = motivo || '';
  }

  get passageiro() {
    return this.status === 0 || this.status === 429 || this.status >= 500
      || /Throttl|ServiceNotAvailable|MailboxConcurrency|temporarily_unavailable/i.test(this.motivo);
  }
}

async function http(url, opcoes) {
  let r;
  try {
    r = await fetch(url, { ...opcoes, signal: AbortSignal.timeout(15000) });
  } catch (e) { throw new ErroOutlook(0, e.name); }
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new ErroOutlook(r.status, typeof j?.error === 'string' ? j.error : j?.error?.code);
  return j;
}

const pedirToken = (campos) => http(`https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/token`, {
  method: 'POST',
  body: new URLSearchParams({
    client_id: env('OUTLOOK_AGENDA_CLIENT_ID'), client_secret: env('OUTLOOK_AGENDA_CLIENT_SECRET'), ...campos,
  }),
});

const acessoRetirado = (e) => e instanceof ErroOutlook && /invalid_grant|interaction_required|consent_required/.test(e.motivo);

/**
 * Token de acesso a partir do guardado. A Microsoft devolve um refresh token
 * NOVO a cada uso: ele é gravado na hora e `con.refresh_token` passa a ser ele.
 */
async function tokenDeAcesso(con, db) {
  const t = await pedirToken({ grant_type: 'refresh_token', refresh_token: decifrar(con.refresh_token), scope: ESCOPOS });
  if (t.refresh_token && db) {
    const novo = cifrar(t.refresh_token);
    const { error } = await db.from(TABELA).update({ refresh_token: novo, token_em: new Date().toISOString() })
      .eq('user_id', con.user_id).eq('calendario_id', con.calendario_id).eq('refresh_token', con.refresh_token);
    if (!error) con.refresh_token = novo;
  }
  return t.access_token;
}

const api = (token) => (metodo, caminho, corpo) => http(API + caminho, {
  method: metodo,
  headers: { Authorization: `Bearer ${token}`, ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
  ...(corpo ? { body: JSON.stringify(corpo) } : {}),
});

const sumiu = (e) => e instanceof ErroOutlook && (e.status === 404 || e.status === 410);
const cal = (id) => `/me/calendars/${encodeURIComponent(id)}`;
const ev = (id) => `/me/events/${encodeURIComponent(id)}`;

async function calendarioExiste(g, id) {
  try {
    await g('GET', `${cal(id)}?$select=id`);
    return true;
  } catch (e) {
    if (sumiu(e)) return false;
    throw e;
  }
}

/** Acha, pela chave da Sora, um evento que já está lá (queda do servidor, calendário reaproveitado). */
async function acharId(g, calendario, chaveSora) {
  const filtro = `singleValueExtendedProperties/Any(ep: ep/id eq '${PROP}' and ep/value eq '${chaveSora.replace(/'/g, "''")}')`;
  const r = await g('GET', `${cal(calendario)}/events?$filter=${encodeURIComponent(filtro)}&$select=id&$top=1`);
  return r?.value?.[0]?.id || null;
}

/** Cria ou altera. Devolve o id do evento no Outlook. */
async function gravarEvento(g, calendario, id, corpo) {
  if (id) {
    try {
      await g('PATCH', ev(id), corpo);
      return id;
    } catch (e) {
      // Recusou a mudança (ex.: virar repetição): apaga e cria de novo.
      if (e.status === 400) await g('DELETE', ev(id)).catch((x) => { if (!sumiu(x)) throw x; });
      else if (!sumiu(e)) throw e;
    }
  }
  return (await g('POST', `${cal(calendario)}/events`, corpo)).id;
}

/** Cria o calendário "Sora"; se já existe um com esse nome (desconectou e manteve), usa ele. */
async function criarCalendario(g) {
  try {
    return { id: (await g('POST', '/me/calendars', { name: 'Sora', color: 'lightGreen' })).id, adotado: false };
  } catch (e) {
    if (e.status !== 409) throw e;
    const r = await g('GET', `/me/calendars?$filter=${encodeURIComponent("name eq 'Sora'")}&$select=id`);
    const id = r?.value?.[0]?.id;
    if (!id) throw e;
    return { id, adotado: true };
  }
}

// ── Conectar / desconectar ───────────────────────────────────────────
/** @returns {Promise<'ok'|'expirado'|'sem-permissao'|'limite'|'erro'>} */
async function concluirConexao({ code, state }, db = banco()) {
  if (!configurado()) return 'erro';
  const userId = lerState(state);
  if (!userId || !code) return 'expirado';
  const t = await pedirToken({ grant_type: 'authorization_code', code: String(code), redirect_uri: retorno(), scope: ESCOPOS });
  if (!/calendars\.readwrite/i.test(String(t.scope || ''))) return 'sem-permissao';
  if (!t.refresh_token) return 'erro';
  let email = null;
  try {
    const j = JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url').toString('utf8'));
    email = j.email || j.preferred_username || null;
  } catch { /* só exibição */ }

  const contas = await contasDe(userId, 'calendario_id, email_outlook, opcoes', db);
  const g = api(t.access_token);
  const agora = new Date().toISOString();
  const linha = {
    user_id: userId, email_outlook: email, refresh_token: cifrar(t.refresh_token), token_em: agora,
    status: 'ativa', sync_em: agora, ultimo_erro: null,
  };
  // A MESMA conta Microsoft (reconectar) é achada pelo e-mail; sem e-mail
  // guardado, pelo calendário "Sora" dela, que é reaproveitado logo abaixo.
  let alvo = contas.find((c) => mesmoEmail(c.email_outlook, email)) || null;
  if (!alvo && contas.length >= MAX_CONTAS) return 'limite';
  let criado = false;
  if (alvo && await calendarioExiste(g, alvo.calendario_id)) {
    // Reconectou: segue no calendário (e nos ids) que já existem.
    linha.calendario_id = alvo.calendario_id;
  } else {
    const c = await criarCalendario(g);
    criado = !c.adotado;
    linha.calendario_id = c.id;
    linha.eventos = {};
    // Calendário reaproveitado: os eventos de antes são achados pela chave.
    linha.ids = c.adotado ? { __procurar: true } : {};
    alvo = alvo || contas.find((x) => x.calendario_id === c.id) || null;
  }
  let eGravar;
  if (alvo) {
    ({ error: eGravar } = await db.from(TABELA).update(linha).eq('user_id', userId).eq('calendario_id', alvo.calendario_id));
  } else {
    // Conta nova: as opções (o que enviar) são as mesmas das outras contas.
    if (contas[0]?.opcoes) linha.opcoes = contas[0].opcoes;
    ({ error: eGravar } = await db.from(TABELA).insert({ eventos: {}, ids: {}, ...linha }));
  }
  if (eGravar) {
    // (Sem a 243, a 2ª conta cai aqui: a chave ainda é só user_id.)
    if (criado) await g('DELETE', cal(linha.calendario_id)).catch(() => {});
    throw new Error(eGravar.message);
  }
  return 'ok';
}

/**
 * Apaga a conexão (e o calendário, se pedido). A Microsoft não tem como o app
 * revogar o próprio acesso: a pessoa tira em account.live.com/consent/Manage.
 */
async function desconectar(userId, apagarCalendario, db = banco(), contaId = null) {
  const con = escolherConta(await contasDe(userId, 'user_id, refresh_token, calendario_id', db), contaId);
  if (!con) return { apagado: false };
  let apagado = false;
  if (apagarCalendario) {
    try {
      await api(await tokenDeAcesso(con, null))('DELETE', cal(con.calendario_id));
      apagado = true;
    } catch (e) {
      if (sumiu(e)) apagado = true;
      else if (e.passageiro) throw e;
    }
  }
  const { error: eDel } = await db.from(TABELA).delete().eq('user_id', userId).eq('calendario_id', con.calendario_id);
  if (eDel) throw new Error(eDel.message);
  return { apagado };
}

/** O que está DE VERDADE em cada calendário "Sora" (suporte e teste). Só leitura. */
async function conferir(userId, db = banco()) {
  const contas = await contasDe(userId, 'user_id, refresh_token, calendario_id, email_outlook', db);
  if (!contas.length) return null;
  const r = [];
  for (const con of contas) r.push({ conta: idDaConta(con), email: con.email_outlook, eventos: await eventosDoCalendario(con, db) });
  return r;
}

async function eventosDoCalendario(con, db) {
  const g = api(await tokenDeAcesso(con, db));
  const eventos = [];
  let url = `${cal(con.calendario_id)}/events?$top=500&$select=subject,start,end,isAllDay,recurrence,isReminderOn,reminderMinutesBeforeStart`;
  while (url) {
    const r = await g('GET', url);
    for (const e of r.value || []) {
      eventos.push({
        titulo: e.subject, inicio: e.start?.dateTime, fim: e.end?.dateTime, diaInteiro: e.isAllDay,
        repete: e.recurrence ? `${e.recurrence.pattern?.interval}d x${e.recurrence.range?.numberOfOccurrences}` : null,
        aviso: e.isReminderOn ? e.reminderMinutesBeforeStart : null,
      });
    }
    url = r['@odata.nextLink'] ? r['@odata.nextLink'].replace(API, '') : '';
  }
  return eventos;
}

// ── Sincronizar UM cliente ───────────────────────────────────────────
/** @returns os campos a gravar na conexão; `em` = minutos até a próxima. */
async function sincronizar(con, { db = banco(), feed = null, agora = Date.now() } = {}) {
  const G = require('./googleAgenda');
  const { data: u, error } = await db.from('users')
    .select('id, grupo_ativo, plano, plano_grow, grow_trial_fim').eq('id', con.user_id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!G.temAgenda(u)) return { em: 24 * 60 };

  const hoje = P.hojeSP(new Date(agora));
  const de = P.somarDias(hoje, -DIAS_ATRAS), ate = P.somarDias(hoje, DIAS_FRENTE);
  const opcoes = E.lerOpcoes(con.opcoes);
  // ⚠️ Leitura ESTRITA (a mesma do Google): erro PARA, nunca vira "apague tudo".
  const fontes = await G.lerAgenda(db, con.user_id, opcoes, de, ate);
  let fmt = null;
  if (opcoes.contas && u.grupo_ativo) {
    const montar = feed || require('./agendaFeed').montarFeed;
    const eventos = await montar(u.grupo_ativo, hoje, P.somarDias(hoje, DIAS_CONTAS), { userId: con.user_id });
    fontes.contas = eventos.filter(E.ehContaAPagar);
    if (opcoes.valores) fmt = await require('./moeda').formatadorDoGrupo(u.grupo_ativo);
  }
  const pagas = new Set((fontes.contas || []).filter((e) => e.pago).map((e) => e.id));
  const antes = con.eventos || {};
  const plano = E.planejar(antes, E.montarEventos(fontes, { de, ate, opcoes, fmt }),
    { de, hoje, agora, contasLigadas: opcoes.contas, pagas });
  const mapa = plano.mapa;
  let proxima = 24 * 60;
  if (opcoes.contas) proxima = plano.aguardando ? 65 : 180;

  const tokenVelho = !con.token_em || agora - Date.parse(con.token_em) > RENOVAR_TOKEN_DIAS * 1440 * MIN;
  // O que já passou sai do mapa e fica no Outlook: o id não serve mais.
  const ids = {};
  for (const [k, v] of Object.entries(con.ids || {})) if (k === '__procurar' || mapa[k]) ids[k] = v;
  if (!plano.gravar.length && !plano.apagar.length && !tokenVelho) return { em: proxima, eventos: mapa, ids, ok: true };

  let token;
  try {
    token = await tokenDeAcesso(con, db);
  } catch (e) {
    if (acessoRetirado(e)) return { status: 'reconectar', ultimo_erro: 'acesso retirado na Microsoft', em: 0 };
    throw e;
  }
  if (!plano.gravar.length && !plano.apagar.length) return { em: proxima, eventos: mapa, ids, ok: true };
  const g = api(token);
  const procurarTodos = !!ids.__procurar;

  // Anota ANTES o que vai criar (hash vazio): se o servidor cair no meio, a
  // chave fica conhecida e o evento é achado pela propriedade estendida.
  const gravar = plano.gravar.slice(0, MAX_OPERACOES), apagar = plano.apagar.slice(0, MAX_OPERACOES);
  for (const op of gravar) if (!mapa[op.chave]) mapa[op.chave] = ['', op.fim];
  const { error: eMapa } = await db.from(TABELA).update({ eventos: mapa })
    .eq('user_id', con.user_id).eq('calendario_id', con.calendario_id);
  if (eMapa) throw new Error(eMapa.message);

  const idDe = async (chaveSora) => {
    if (ids[chaveSora]) return ids[chaveSora];
    const pendente = antes[chaveSora] && !antes[chaveSora][0];
    return pendente || procurarTodos ? acharId(g, con.calendario_id, chaveSora) : null;
  };

  let feitas = 0, parou = null;
  for (const op of [...apagar.map((a) => ({ ...a, fora: true })), ...gravar]) {
    try {
      if (op.fora) {
        const id = await idDe(op.chave);
        if (id) { try { await g('DELETE', ev(id)); } catch (e) { if (!sumiu(e)) throw e; } }
        delete mapa[op.chave];
        delete ids[op.chave];
      } else {
        ids[op.chave] = await gravarEvento(g, con.calendario_id, await idDe(op.chave), paraOutlook(op.corpo, op.chave));
        mapa[op.chave] = [op.hash, op.fim];
      }
      feitas++;
    } catch (e) {
      // Um evento que a Microsoft recusa não trava os outros nem fica repetindo.
      if (e.status === 400 && !op.fora) {
        mapa[op.chave] = [op.hash, op.fim];
        console.warn(`📆 Outlook: evento recusado (${op.chave}): ${e.message}`);
        continue;
      }
      parou = e;
      break;
    }
  }

  const falta = plano.gravar.length > gravar.length || plano.apagar.length > apagar.length;
  for (const k of Object.keys(ids)) if (k !== '__procurar' && !mapa[k]) delete ids[k];
  if (!parou && !falta) delete ids.__procurar;

  const base = { eventos: mapa, ids, feitas };
  if (parou && sumiu(parou) && !await calendarioExiste(g, con.calendario_id).catch(() => true)) {
    return { ...base, eventos: {}, ids: {}, status: 'sem_calendario', ultimo_erro: 'calendário apagado no Outlook', em: 0 };
  }
  if (parou) {
    return { ...base, ultimo_erro: String(parou.message).slice(0, 200), em: parou.passageiro || parou.status === 401 ? 5 : 60 };
  }
  return { ...base, em: falta ? 0 : proxima, ok: true };
}

/** O cron: pega quem está na hora. Sem ninguém, é uma consulta pequena. */
async function sincronizarPendentes({ db = banco(), limite = 12 } = {}) {
  if (!configurado()) return { desligado: true };
  const { data: fila, error } = await db.from(TABELA).select('user_id, calendario_id')
    .eq('status', 'ativa').lte('sync_em', new Date().toISOString()).order('sync_em').limit(limite);
  if (error) return { erro: error.message };
  const total = { clientes: 0, operacoes: 0, falhas: 0 };
  // Cada conta Microsoft é uma conexão: sincroniza e reserva uma por vez.
  await require('./emParalelo').mapEmOrdem(fila || [], 3, async ({ user_id, calendario_id }) => {
    const reserva = new Date(Date.now() + 10 * MIN).toISOString();
    const { data: con } = await db.from(TABELA).update({ sync_em: reserva })
      .eq('user_id', user_id).eq('calendario_id', calendario_id).eq('status', 'ativa').lte('sync_em', new Date().toISOString())
      .select('*').maybeSingle();
    if (!con) return;
    let r;
    try {
      r = await sincronizar(con, { db });
    } catch (e) { r = { ultimo_erro: String(e.message).slice(0, 200), em: 10 }; }
    const { em, ok, feitas = 0, ...campos } = r;
    if (ok) Object.assign(campos, { ultima_sync: new Date().toISOString(), ultimo_erro: null });
    if (Object.keys(campos).length) {
      // `con.refresh_token` já é o novo, se a Microsoft trocou no meio.
      await db.from(TABELA).update(campos)
        .eq('user_id', user_id).eq('calendario_id', con.calendario_id).eq('refresh_token', con.refresh_token);
    }
    await db.from(TABELA).update({ sync_em: new Date(Date.now() + em * MIN).toISOString() })
      .eq('user_id', user_id).eq('calendario_id', con.calendario_id).eq('sync_em', reserva);
    total.clientes++;
    total.operacoes += feitas;
    if (campos.ultimo_erro) {
      total.falhas++;
      console.warn(`📆 Outlook: ${user_id}: ${campos.ultimo_erro}`);
    }
  });
  return total;
}

module.exports = {
  ESCOPO, PROP, configurado, liberadoPara, cifrar, decifrar, criarState, lerState, urlDeConexao, paraOutlook,
  concluirConexao, desconectar, conferir, sincronizar, sincronizarPendentes,
  MAX_CONTAS, idDaConta, contasDe,
};
