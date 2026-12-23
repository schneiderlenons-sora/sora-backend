// =====================================================================
// Google Agenda (migration 214) — MÃO ÚNICA: a Sora grava num calendário
// "Sora" que ela mesma criou na conta Google do cliente.
//
// Permissão mínima (`calendar.app.created`): só enxerga o calendário criado
// por ela, nunca os outros do cliente.
//
// Variáveis no Render: GOOGLE_AGENDA_CLIENT_ID, GOOGLE_AGENDA_CLIENT_SECRET,
// GOOGLE_AGENDA_ENC_KEY (qualquer texto com 32+ caracteres; ⚠️ trocar derruba
// todas as conexões). Aberta a todos só com GOOGLE_AGENDA_LIBERADA=1; até lá,
// só os e-mails de GOOGLE_AGENDA_TESTADORES (padrão: a conta de testes).
// =====================================================================
const crypto = require('crypto');
const E = require('./googleAgendaEventos');
const P = require('./compromissoPeriodo');

const ESCOPO = 'https://www.googleapis.com/auth/calendar.app.created';
const API = 'https://www.googleapis.com/calendar/v3';
const DIAS_ATRAS = 7, DIAS_FRENTE = 366, DIAS_CONTAS = 60;
const MAX_OPERACOES = 150;
const MIN = 60000;
const TABELA = 'google_agenda_conexoes';

const banco = () => require('../db/supabase');
const env = (k) => String(process.env[k] || '').trim();
const retorno = () => env('GOOGLE_AGENDA_REDIRECT') || 'https://www.forsora.com/api/google-agenda/callback';

const configurado = () => !!env('GOOGLE_AGENDA_CLIENT_ID') && !!env('GOOGLE_AGENDA_CLIENT_SECRET')
  && env('GOOGLE_AGENDA_ENC_KEY').length >= 32;

/** A pessoa pode ver a opção? Sem configuração, ninguém (e sem ir ao banco). */
async function liberadoPara(userId, db = banco()) {
  if (!configurado()) return false;
  if (env('GOOGLE_AGENDA_LIBERADA') === '1') return true;
  const lista = (env('GOOGLE_AGENDA_TESTADORES') || 'comercialsora@gmail.com').toLowerCase().split(/[,;\s]+/);
  const { data } = await db.from('users').select('email').eq('id', userId).maybeSingle();
  return !!data?.email && lista.includes(data.email.toLowerCase());
}

// ── Segredos ─────────────────────────────────────────────────────────
const chave = (uso) => crypto.createHash('sha256').update(`${uso}:${env('GOOGLE_AGENDA_ENC_KEY')}`).digest();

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

// O `state` diz DE QUEM é a conexão. Assinado e com validade, sem cookie: no
// app de iPhone o Google abre no Safari, que não tem a sessão da Sora.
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

function urlDeConexao(userId) {
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: env('GOOGLE_AGENDA_CLIENT_ID'),
    redirect_uri: retorno(),
    response_type: 'code',
    scope: `openid email ${ESCOPO}`,
    access_type: 'offline',
    prompt: 'consent select_account',
    state: criarState(userId),
  })}`;
}

// ── Google ───────────────────────────────────────────────────────────
class ErroGoogle extends Error {
  constructor(status, motivo) {
    super(`Google ${status} ${motivo || ''}`.trim());
    this.status = status;
    this.motivo = motivo || '';
  }

  get passageiro() {
    return this.status === 0 || this.status === 429 || this.status >= 500 || /rateLimit|quota/i.test(this.motivo);
  }
}

async function http(url, opcoes) {
  let r;
  try {
    r = await fetch(url, { ...opcoes, signal: AbortSignal.timeout(15000) });
  } catch (e) { throw new ErroGoogle(0, e.name); }
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const motivo = typeof j?.error === 'string' ? j.error : j?.error?.errors?.[0]?.reason || j?.error?.status;
    throw new ErroGoogle(r.status, motivo);
  }
  return j;
}

const pedirToken = (campos) => http('https://oauth2.googleapis.com/token', {
  method: 'POST',
  body: new URLSearchParams({
    client_id: env('GOOGLE_AGENDA_CLIENT_ID'), client_secret: env('GOOGLE_AGENDA_CLIENT_SECRET'), ...campos,
  }),
});

async function tokenDeAcesso(guardado) {
  return (await pedirToken({ grant_type: 'refresh_token', refresh_token: decifrar(guardado) })).access_token;
}

const api = (token) => (metodo, caminho, corpo) => http(API + caminho, {
  method: metodo,
  headers: { Authorization: `Bearer ${token}`, ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
  ...(corpo ? { body: JSON.stringify(corpo) } : {}),
});

const sumiu = (e) => e instanceof ErroGoogle && (e.status === 404 || e.status === 410);
const cal = (id) => `/calendars/${encodeURIComponent(id)}`;

async function calendarioExiste(g, id) {
  try {
    await g('GET', cal(id));
    return true;
  } catch (e) {
    if (sumiu(e)) return false;
    throw e;
  }
}

/** Grava um evento. O id é fixo, então repetir a operação nunca duplica. */
async function gravarEvento(g, calendario, id, corpo, existe) {
  const base = `${cal(calendario)}/events`;
  const alterar = () => g('PUT', `${base}/${id}`, corpo);
  if (existe) {
    try { return await alterar(); } catch (e) { if (!sumiu(e)) throw e; }
  }
  try {
    return await g('POST', base, { id, ...corpo });
  } catch (e) {
    if (e.status !== 409) throw e;
    return alterar();
  }
}

// ── Conectar / desconectar ───────────────────────────────────────────
/** @returns {Promise<'ok'|'expirado'|'sem-permissao'|'erro'>} */
async function concluirConexao({ code, state }, db = banco()) {
  if (!configurado()) return 'erro';
  const userId = lerState(state);
  if (!userId || !code) return 'expirado';
  const t = await pedirToken({ grant_type: 'authorization_code', code: String(code), redirect_uri: retorno() });
  // No Google a pessoa pode desmarcar a permissão e seguir mesmo assim.
  if (!String(t.scope || '').split(' ').includes(ESCOPO)) return 'sem-permissao';
  if (!t.refresh_token) return 'erro';
  let email = null;
  try {
    email = JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url').toString('utf8')).email || null;
  } catch { /* só exibição */ }

  const { data: antiga, error } = await db.from(TABELA).select('calendario_id').eq('user_id', userId).maybeSingle();
  if (error) throw new Error(error.message);
  const g = api(t.access_token);
  const linha = {
    user_id: userId, email_google: email, refresh_token: cifrar(t.refresh_token),
    status: 'ativa', sync_em: new Date().toISOString(), ultimo_erro: null,
  };
  let criado = false;
  // Reconectou a MESMA conta: segue no calendário que já existe.
  if (antiga && await calendarioExiste(g, antiga.calendario_id)) {
    linha.calendario_id = antiga.calendario_id;
  } else {
    const novo = await g('POST', '/calendars', {
      summary: 'Sora', timeZone: 'America/Sao_Paulo',
      description: 'A sua Agenda da Sora (forsora.com). Para mudar um evento, mude na Sora.',
    });
    criado = true;
    linha.calendario_id = novo.id;
    linha.eventos = {};
    await g('PATCH', `/users/me/calendarList/${encodeURIComponent(novo.id)}?colorRgbFormat=true`,
      { backgroundColor: '#61d17b', foregroundColor: '#000000', selected: true }).catch(() => {});
  }
  const { error: eGravar } = await db.from(TABELA).upsert(linha, { onConflict: 'user_id' });
  if (eGravar) {
    if (criado) await g('DELETE', cal(linha.calendario_id)).catch(() => {});
    throw new Error(eGravar.message);
  }
  return 'ok';
}

/** Apaga a conexão (e o calendário, se pedido). Acesso já revogado não impede. */
async function desconectar(userId, apagarCalendario, db = banco()) {
  const { data: con, error } = await db.from(TABELA).select('refresh_token, calendario_id').eq('user_id', userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!con) return { apagado: false };
  let apagado = false;
  if (apagarCalendario) {
    try {
      await api(await tokenDeAcesso(con.refresh_token))('DELETE', cal(con.calendario_id));
      apagado = true;
    } catch (e) {
      if (sumiu(e)) apagado = true;
      // Google fora do ar: mantém a conexão, senão o calendário ficaria lá sem dono.
      else if (e.passageiro) throw e;
    }
  }
  const { error: eDel } = await db.from(TABELA).delete().eq('user_id', userId);
  if (eDel) throw new Error(eDel.message);
  try {
    await http('https://oauth2.googleapis.com/revoke', {
      method: 'POST', body: new URLSearchParams({ token: decifrar(con.refresh_token) }),
    });
  } catch { /* já revogado */ }
  return { apagado };
}

/** O que está DE VERDADE no calendário "Sora" (suporte e teste). Só leitura. */
async function conferir(userId, db = banco()) {
  const { data: con, error } = await db.from(TABELA).select('refresh_token, calendario_id').eq('user_id', userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!con) return null;
  const g = api(await tokenDeAcesso(con.refresh_token));
  const eventos = [];
  let pagina = '';
  do {
    const r = await g('GET', `${cal(con.calendario_id)}/events?maxResults=2500${pagina && `&pageToken=${encodeURIComponent(pagina)}`}`);
    for (const e of r.items || []) {
      eventos.push({
        titulo: e.summary, inicio: e.start?.dateTime || e.start?.date, fim: e.end?.dateTime || e.end?.date,
        repete: e.recurrence?.[0] || null, avisos: (e.reminders?.overrides || []).map((x) => x.minutes),
      });
    }
    pagina = r.nextPageToken || '';
  } while (pagina);
  return eventos;
}

// ── Leitura ESTRITA ──────────────────────────────────────────────────
// ⚠️ NUNCA trocar por montarFeed: ele engole erro e devolve lista vazia, e
// aqui "vazio" quer dizer "apague do Google". Erro tem de PARAR a sincronização.
async function lerTudo(montar) {
  const out = [];
  for (let i = 0; ; i += 1000) {
    const { data, error } = await montar().order('id').range(i, i + 999);
    if (error || !data) throw new Error(`leitura: ${error?.message || 'sem dados'}`);
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

async function lerAgenda(db, userId, o, de, ate) {
  const [compromissos, consultas, tarefas, aniversarios] = await Promise.all([
    lerTudo(() => db.from('compromissos')
      .select('id, titulo, descricao, data, data_fim, intervalo_dias, hora, local, lembrete_ativo, lembrete_antecedencia')
      .eq('user_id', userId).gte('data', P.inicioDaBusca(de)).lte('data', ate)),
    o.consultas ? lerTudo(() => db.from('consultas')
      .select('id, profissional, especialidade, data, hora, local, retorno_data, status, lembrete_ativo')
      .eq('user_id', userId)) : [],
    o.tarefas ? lerTudo(() => db.from('tarefas')
      .select('id, titulo, concluida, data_vencimento, hora')
      .eq('user_id', userId).eq('concluida', false).gte('data_vencimento', de).lte('data_vencimento', ate)) : [],
    o.aniversarios ? lerTudo(() => db.from('aniversarios')
      .select('id, nome, tipo, dia, mes, ano, lembrete_semana, lembrete_dia').eq('user_id', userId)) : [],
  ]);
  return { compromissos, consultas, tarefas, aniversarios };
}

/** Plano com Agenda — mesma regra do requireAgenda (routes/grow.js). */
function temAgenda(u) {
  if (!u || u.plano === 'gratis') return false;
  if (['basico', 'premium', 'platinum'].includes(u.plano)) return true;
  if (['grow_basico', 'grow_premium'].includes(u.plano_grow)) return true;
  return u.plano_grow === 'trial' && !!u.grow_trial_fim && new Date(u.grow_trial_fim) > new Date();
}

// ── Sincronizar UM cliente ───────────────────────────────────────────
/** @returns os campos a gravar na conexão; `em` = minutos até a próxima. */
async function sincronizar(con, { db = banco(), feed = null, agora = Date.now() } = {}) {
  const { data: u, error } = await db.from('users')
    .select('id, grupo_ativo, plano, plano_grow, grow_trial_fim').eq('id', con.user_id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!temAgenda(u)) return { em: 24 * 60 };

  const hoje = P.hojeSP(new Date(agora));
  const de = P.somarDias(hoje, -DIAS_ATRAS), ate = P.somarDias(hoje, DIAS_FRENTE);
  const opcoes = E.lerOpcoes(con.opcoes);
  const fontes = await lerAgenda(db, con.user_id, opcoes, de, ate);
  let fmt = null;
  if (opcoes.contas && u.grupo_ativo) {
    const montar = feed || require('./agendaFeed').montarFeed;
    const eventos = await montar(u.grupo_ativo, hoje, P.somarDias(hoje, DIAS_CONTAS), { userId: con.user_id });
    fontes.contas = eventos.filter(E.ehContaAPagar);
    if (opcoes.valores) fmt = await require('./moeda').formatadorDoGrupo(u.grupo_ativo);
  }
  const pagas = new Set((fontes.contas || []).filter((e) => e.pago).map((e) => e.id));
  const plano = E.planejar(con.eventos || {}, E.montarEventos(fontes, { de, ate, opcoes, fmt }),
    { de, hoje, agora, contasLigadas: opcoes.contas, pagas });
  const mapa = plano.mapa;
  let proxima = 24 * 60;
  if (opcoes.contas) proxima = plano.aguardando ? 65 : 180;
  if (!plano.gravar.length && !plano.apagar.length) return { em: proxima, eventos: mapa, ok: true };

  let token;
  try {
    token = await tokenDeAcesso(con.refresh_token);
  } catch (e) {
    if (e.motivo === 'invalid_grant') return { status: 'reconectar', ultimo_erro: 'acesso retirado no Google', em: 0 };
    throw e;
  }
  const g = api(token);

  // Anota ANTES o que vai criar (hash vazio): se o servidor cair no meio, o
  // evento continua conhecido e pode ser apagado depois.
  const gravar = plano.gravar.slice(0, MAX_OPERACOES), apagar = plano.apagar.slice(0, MAX_OPERACOES);
  for (const op of gravar) if (!mapa[op.chave]) mapa[op.chave] = ['', op.fim];
  const { error: eMapa } = await db.from(TABELA).update({ eventos: mapa })
    .eq('user_id', con.user_id).eq('calendario_id', con.calendario_id);
  if (eMapa) throw new Error(eMapa.message);

  let feitas = 0, parou = null;
  for (const op of [...apagar.map((a) => ({ ...a, fora: true })), ...gravar]) {
    const id = E.idNoGoogle(con.user_id, op.chave);
    try {
      if (op.fora) {
        try { await g('DELETE', `${cal(con.calendario_id)}/events/${id}`); } catch (e) { if (!sumiu(e)) throw e; }
        delete mapa[op.chave];
      } else {
        await gravarEvento(g, con.calendario_id, id, op.corpo, op.existe);
        mapa[op.chave] = [op.hash, op.fim];
      }
      feitas++;
    } catch (e) {
      // Um evento que o Google recusa não trava os outros nem fica repetindo.
      if (e.status === 400 && !op.fora) {
        mapa[op.chave] = [op.hash, op.fim];
        console.warn(`📆 Google Agenda: evento recusado (${op.chave}): ${e.message}`);
        continue;
      }
      parou = e;
      break;
    }
  }

  const base = { eventos: mapa, feitas };
  if (parou && sumiu(parou) && !await calendarioExiste(g, con.calendario_id).catch(() => true)) {
    return { ...base, eventos: {}, status: 'sem_calendario', ultimo_erro: 'calendário apagado no Google', em: 0 };
  }
  if (parou) {
    return { ...base, ultimo_erro: String(parou.message).slice(0, 200), em: parou.passageiro || parou.status === 401 ? 5 : 60 };
  }
  const falta = plano.gravar.length > gravar.length || plano.apagar.length > apagar.length;
  return { ...base, em: falta ? 0 : proxima, ok: true };
}

/** O cron: pega quem está na hora. Sem ninguém, é uma consulta pequena. */
async function sincronizarPendentes({ db = banco(), limite = 12 } = {}) {
  if (!configurado()) return { desligado: true };
  const { data: fila, error } = await db.from(TABELA).select('user_id')
    .eq('status', 'ativa').lte('sync_em', new Date().toISOString()).order('sync_em').limit(limite);
  if (error) return { erro: error.message };
  const total = { clientes: 0, operacoes: 0, falhas: 0 };
  await require('./emParalelo').mapEmOrdem(fila || [], 3, async ({ user_id }) => {
    // Reserva por 10 min. Mudança NO MEIO da sincronização adianta o sync_em
    // pelo gatilho; por isso o fim só grava o próximo horário se ele não mudou.
    const reserva = new Date(Date.now() + 10 * MIN).toISOString();
    const { data: con } = await db.from(TABELA).update({ sync_em: reserva })
      .eq('user_id', user_id).eq('status', 'ativa').lte('sync_em', new Date().toISOString())
      .select('*').maybeSingle();
    if (!con) return;
    let r;
    try {
      r = await sincronizar(con, { db });
    } catch (e) { r = { ultimo_erro: String(e.message).slice(0, 200), em: 10 }; }
    const { em, ok, feitas = 0, ...campos } = r;
    if (ok) Object.assign(campos, { ultima_sync: new Date().toISOString(), ultimo_erro: null });
    if (Object.keys(campos).length) {
      // Quem reconectou no meio tem outro token (e talvez outro calendário):
      // o resultado da sincronização velha não vale pra conexão nova.
      await db.from(TABELA).update(campos)
        .eq('user_id', user_id).eq('calendario_id', con.calendario_id).eq('refresh_token', con.refresh_token);
    }
    await db.from(TABELA).update({ sync_em: new Date(Date.now() + em * MIN).toISOString() })
      .eq('user_id', user_id).eq('sync_em', reserva);
    total.clientes++;
    total.operacoes += feitas;
    if (campos.ultimo_erro) {
      total.falhas++;
      console.warn(`📆 Google Agenda: ${user_id}: ${campos.ultimo_erro}`);
    }
  });
  return total;
}

module.exports = {
  ESCOPO, configurado, liberadoPara, cifrar, decifrar, criarState, lerState, urlDeConexao,
  concluirConexao, desconectar, conferir, sincronizar, sincronizarPendentes, temAgenda, lerAgenda,
};
