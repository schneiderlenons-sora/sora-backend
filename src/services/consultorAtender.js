// ─────────────────────────────────────────────────────────────────────────────
// Consultor com IA: atender UMA pergunta — o mesmo caminho pro painel
// (routes/consultor.js) e pro WhatsApp (routes/webhook.js, ação 'conversa').
//
// Créditos → histórico → agente → cobra o custo real → grava a conversa.
// Resposta vazia ou erro da IA não cobra.
// ─────────────────────────────────────────────────────────────────────────────
const supabase = require('../db/supabase');
const { getInterno } = require('./chamadaInterna');
const { moedaBaseDoGrupo, formatadorDoGrupo } = require('./moeda');
const { EMAILS_TESTE } = require('../config/iaConectada');
const cred = require('./consultorCreditos');
const acoes = require('./consultorAcoes');
const { responder } = require('./consultorIa');

const HISTORICO = 12; // mensagens anteriores de contexto (6 idas e voltas)
const ocupados = new Set(); // uma pergunta por vez por pessoa

const ativo  = () => process.env.CONSULTOR_ATIVO !== '0';
// Aberto pra todos desde 21/12/2026 (OK do dono). `CONSULTOR_ABERTO=0` no Render volta ao teste fechado.
const aberto = () => process.env.CONSULTOR_ABERTO !== '0';
const hojeSP = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

/** O Consultor está liberado pra esta pessoa? `u` = linha de `users` (com email). */
function liberadoPara(u) {
  if (!ativo() || !u) return false;
  return aberto() || EMAILS_TESTE.includes(String(u.email || '').trim().toLowerCase());
}

// Mudanças na conta dependem da migration 237. Uma vez visto que existe, não
// pergunta mais; se faltar, pergunta de novo em 5 minutos.
let escritaOk = false; let escritaVistoEm = 0;
async function escritaDisponivel() {
  if (escritaOk) return true;
  if (Date.now() - escritaVistoEm < 5 * 60_000) return false;
  escritaVistoEm = Date.now();
  const { error } = await supabase.from('consultor_acoes').select('id', { head: true, count: 'exact' }).limit(1);
  escritaOk = !error;
  return escritaOk;
}

const doGrupo = (q, grupoId) => (grupoId ? q.eq('grupo_id', grupoId) : q.is('grupo_id', null));

/**
 * Atende uma pergunta. `u` = linha de `users` (id, name, email, phone, plano,
 * plano_valido_ate, vitalicio, wallet_padrao_id).
 * Devolve { status, erro?, codigo?, texto?, creditos?, saldo?, acoes? }.
 */
async function atender({ u, grupoId, texto, canal = 'painel' }) {
  if (ocupados.has(u.id)) return { status: 429, erro: 'Espere a resposta anterior terminar.' };
  ocupados.add(u.id);
  try {
    let saldo;
    try { saldo = await cred.saldo(u.id, u); } catch (e) {
      if (cred.semTabela(e)) return { status: 503, erro: 'O Consultor ainda está sendo liberado. Tente de novo em alguns minutos.' };
      throw e;
    }
    if (saldo.total < 1) return { status: 402, erro: 'Seus créditos do Consultor acabaram.', codigo: 'SEM_CREDITO', saldo };

    const { data: ant, error: eHist } = await doGrupo(supabase.from('consultor_mensagens')
      .select('*').eq('user_id', u.id), grupoId)
      .order('created_at', { ascending: false }).limit(HISTORICO);
    if (eHist) throw eHist;
    const historico = await comEstadoDasPropostas((ant || []).reverse(), u.id);
    let moeda = 'BRL';
    try { if (grupoId) moeda = (await moedaBaseDoGrupo(grupoId)) || 'BRL'; } catch { /* BRL */ }
    const hoje = hojeSP();
    const get = (c) => getInterno(u.id, c);
    const ctx = { get, hoje, mesAtual: hoje.slice(0, 7), moeda, comIds: true };
    if (grupoId && await escritaDisponivel()) {
      const fmt = await formatadorDoGrupo(grupoId);
      ctx.acoes = {
        userId: u.id, grupoId, phone: u.phone || null, carteiraPadraoId: u.wallet_padrao_id || null,
        canal, hoje, fmt, get, propostas: [], pergunta: texto,
      };
    }

    let r;
    try {
      r = await responder({ ctx, nome: u.name, historico, pergunta: texto });
    } catch (e) {
      console.error('[consultor] IA:', e.status || '', e.message);
      return { status: 502, erro: 'Não consegui responder agora e nenhum crédito foi usado. Tente de novo em instantes.' };
    }

    const cobrar = r.vazia || r.semCobrar ? 0 : cred.creditosDaMensagem(r.custoUsd);
    const depois = await cred.usarCreditos(u.id, u, cobrar);
    const ids = r.propostas || [];

    const { error: eMsg } = await supabase.from('consultor_mensagens').insert([
      { user_id: u.id, grupo_id: grupoId, papel: 'pessoa', texto },
      { user_id: u.id, grupo_id: grupoId, papel: 'sora', texto: r.texto, creditos: depois.usou, ...(ids.length ? { acao_ids: ids } : {}) },
    ]);
    if (eMsg) console.error('[consultor] gravar conversa:', eMsg.message);
    const { error: eUso } = await supabase.from('consultor_uso').insert({
      user_id: u.id, grupo_id: grupoId, creditos: -depois.usou, motivo: 'mensagem',
      modelo: r.modelo, tokens_entrada: r.uso.entrada, tokens_cache: r.uso.cacheLido + r.uso.cacheEscrito,
      tokens_saida: r.uso.saida, custo_usd: r.custoUsd, ferramentas: r.ferramentas, ms: r.ms,
    });
    if (eUso) console.error('[consultor] gravar uso:', eUso.message);

    const media = await cred.mediaDaPessoa(u.id).catch(() => saldo.media);
    const total = (depois.saldo_plano || 0) + (depois.saldo_comprado || 0);
    return {
      status: 200,
      texto: r.texto,
      creditos: depois.usou,
      acoes: ids.length ? await acoes.resumoDasAcoes(ids, u.id) : [],
      saldo: {
        total, do_plano: depois.saldo_plano || 0, comprados: depois.saldo_comprado || 0,
        mensal: depois.mensal || 0, media, rende: cred.mensagensQueRendem(total, media), vitalicio: !!u.vitalicio,
      },
    };
  } finally {
    ocupados.delete(u.id);
  }
}

// A IA só vê o texto que ela escreveu ("toque em Confirmar…"); sem o estado de
// agora, ela acha que tudo segue pendente: repete a proposta ou propõe lançar de
// novo em vez de editar. Anexa o que aconteceu com cada proposta.
const ESTADO_PRA_IA = {
  pendente: 'ainda aguardando a pessoa confirmar', executando: 'sendo feita agora',
  feita: 'CONFIRMADA pela pessoa e FEITA', cancelada: 'a pessoa CANCELOU de propósito: não quer essa mudança (nada mudou)',
  desfeita: 'feita e depois a pessoa DESFEZ de propósito: não quer mais essa mudança, assunto encerrado', erro: 'deu erro (nada mudou)', expirada: 'venceu sem confirmação (nada mudou)',
};
async function comEstadoDasPropostas(msgs, userId) {
  const ids = [...new Set(msgs.flatMap((m) => m.acao_ids || []))];
  if (!ids.length) return msgs;
  const estados = await acoes.resumoDasAcoes(ids, userId).catch(() => []);
  const porId = new Map(estados.map((a) => [a.id, a]));
  return msgs.map((m) => {
    const lista = (m.acao_ids || []).map((i) => porId.get(i)).filter(Boolean);
    if (!lista.length) return m;
    const nota = lista.map((a) => `- ${a.resumo} → ${ESTADO_PRA_IA[a.estado] || a.estado}`).join('\n');
    return { ...m, texto: `${m.texto}\n\n[Situação das propostas desta resposta, agora:\n${nota}]` };
  });
}

/** Mensagens da conversa + as ações de cada resposta (pra tela). */
async function conversa(u, grupoId, limite = 40) {
  const { data, error } = await doGrupo(supabase.from('consultor_mensagens')
    .select('*').eq('user_id', u.id), grupoId)
    .order('created_at', { ascending: false }).limit(limite);
  if (error) throw error;
  const msgs = (data || []).reverse();
  const ids = [...new Set(msgs.flatMap((m) => m.acao_ids || []))];
  const estados = ids.length ? await acoes.resumoDasAcoes(ids, u.id).catch(() => []) : [];
  const porId = new Map(estados.map((a) => [a.id, a]));
  return msgs.map((m) => ({
    id: m.id, papel: m.papel, texto: m.texto, creditos: m.creditos,
    ...(m.acao_ids?.length ? { acoes: m.acao_ids.map((i) => porId.get(i)).filter(Boolean) } : {}),
  }));
}

module.exports = { atender, conversa, liberadoPara, escritaDisponivel, doGrupo };
