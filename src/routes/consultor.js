// ─────────────────────────────────────────────────────────────────────────────
// Consultor financeiro com IA — /api/consultor (migration 236).
//
// GET  /estado     → liberado?, saldo de créditos e a conversa
// POST /mensagem   → { texto } → resposta + créditos gastos + saldo
// DELETE /conversa → apaga a conversa (o extrato de créditos fica)
//
// Fase de teste: só as contas de EMAILS_TESTE (config/iaConectada.js).
// `CONSULTOR_ABERTO=1` no Render abre pra todos; `CONSULTOR_ATIVO=0` desliga.
// Créditos: services/consultorCreditos.js. Agente: services/consultorIa.js.
// ─────────────────────────────────────────────────────────────────────────────
const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { getInterno } = require('../services/chamadaInterna');
const { moedaBaseDoGrupo } = require('../services/moeda');
const { EMAILS_TESTE } = require('../config/iaConectada');
const cred = require('../services/consultorCreditos');
const { responder } = require('../services/consultorIa');

const ativo  = () => process.env.CONSULTOR_ATIVO !== '0';
const aberto = () => process.env.CONSULTOR_ABERTO === '1';
const MAX_TEXTO = 1000;
const HISTORICO = 12; // mensagens anteriores que vão de contexto (6 idas e voltas)
const LIBERANDO = 'O Consultor ainda está sendo liberado. Tente de novo em alguns minutos.';
const ocupados = new Set(); // uma pergunta por vez por pessoa

const hojeSP = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

async function pessoa(req) {
  const { data, error } = await supabase.from('users')
    .select('id, name, email, plano, plano_valido_ate, vitalicio')
    .eq('id', req.authUser.id).maybeSingle();
  if (error) throw error;
  return data;
}

function liberadoPara(u) {
  if (!ativo() || !u) return false;
  return aberto() || EMAILS_TESTE.includes(String(u.email || '').trim().toLowerCase());
}

const doGrupo = (q, grupoId) => (grupoId ? q.eq('grupo_id', grupoId) : q.is('grupo_id', null));

router.get('/estado', auth, async (req, res) => {
  try {
    const u = await pessoa(req);
    if (!liberadoPara(u)) return res.json({ liberado: false });
    let saldo;
    try { saldo = await cred.saldo(u.id, u); } catch (e) {
      if (cred.semTabela(e)) return res.json({ liberado: true, liberando: true });
      throw e;
    }
    const { data, error } = await doGrupo(supabase.from('consultor_mensagens')
      .select('id, papel, texto, creditos, created_at').eq('user_id', u.id), req.authUser.grupoAtivo)
      .order('created_at', { ascending: false }).limit(40);
    if (error) throw error;
    res.json({ liberado: true, saldo, mensagens: (data || []).reverse() });
  } catch (e) {
    console.error('[consultor] estado:', e.message);
    res.status(500).json({ erro: 'Não consegui abrir o Consultor agora.' });
  }
});

router.post('/mensagem', auth, async (req, res) => {
  const texto = String(req.body?.texto || '').trim();
  if (!texto) return res.status(400).json({ erro: 'Escreva sua pergunta.' });
  if (texto.length > MAX_TEXTO) return res.status(400).json({ erro: 'A pergunta passou de 1.000 caracteres. Tente resumir.' });
  let u;
  try { u = await pessoa(req); } catch (e) {
    console.error('[consultor] pessoa:', e.message);
    return res.status(500).json({ erro: 'Não consegui abrir o Consultor agora.' });
  }
  if (!liberadoPara(u)) return res.status(403).json({ erro: 'O Consultor ainda não está disponível na sua conta.' });
  if (ocupados.has(u.id)) return res.status(429).json({ erro: 'Espere a resposta anterior terminar.' });
  ocupados.add(u.id);
  try {
    let saldo;
    try { saldo = await cred.saldo(u.id, u); } catch (e) {
      if (cred.semTabela(e)) return res.status(503).json({ erro: LIBERANDO });
      throw e;
    }
    if (saldo.total < 1) {
      return res.status(402).json({ erro: 'Seus créditos do Consultor acabaram.', codigo: 'SEM_CREDITO', saldo });
    }

    const grupoId = req.authUser.grupoAtivo;
    const { data: ant, error: eHist } = await doGrupo(supabase.from('consultor_mensagens')
      .select('papel, texto').eq('user_id', u.id), grupoId)
      .order('created_at', { ascending: false }).limit(HISTORICO);
    if (eHist) throw eHist;
    let moeda = 'BRL';
    try { if (grupoId) moeda = (await moedaBaseDoGrupo(grupoId)) || 'BRL'; } catch { /* BRL */ }
    const hoje = hojeSP();
    const ctx = { get: (c) => getInterno(u.id, c), hoje, mesAtual: hoje.slice(0, 7), moeda };

    let r;
    try {
      r = await responder({ ctx, nome: u.name, historico: (ant || []).reverse(), pergunta: texto });
    } catch (e) {
      console.error('[consultor] IA:', e.status || '', e.message);
      return res.status(502).json({ erro: 'Não consegui responder agora e nenhum crédito foi usado. Tente de novo em instantes.' });
    }

    // Resposta vazia não é cobrada: a pessoa não recebeu nada.
    const cobrar = r.vazia ? 0 : cred.creditosDaMensagem(r.custoUsd);
    const depois = await cred.usarCreditos(u.id, u, cobrar);

    const { error: eMsg } = await supabase.from('consultor_mensagens').insert([
      { user_id: u.id, grupo_id: grupoId, papel: 'pessoa', texto },
      { user_id: u.id, grupo_id: grupoId, papel: 'sora', texto: r.texto, creditos: depois.usou },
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
    res.json({
      texto: r.texto,
      creditos: depois.usou,
      saldo: {
        total, do_plano: depois.saldo_plano || 0, comprados: depois.saldo_comprado || 0,
        mensal: depois.mensal || 0, media, rende: cred.mensagensQueRendem(total, media), vitalicio: !!u.vitalicio,
      },
    });
  } catch (e) {
    console.error('[consultor] mensagem:', e.message);
    res.status(500).json({ erro: 'Não consegui responder agora. Tente de novo em instantes.' });
  } finally {
    ocupados.delete(u.id);
  }
});

router.delete('/conversa', auth, async (req, res) => {
  try {
    const { error } = await doGrupo(supabase.from('consultor_mensagens').delete()
      .eq('user_id', req.authUser.id), req.authUser.grupoAtivo);
    if (error && !cred.semTabela(error)) throw error;
    res.json({ ok: true });
  } catch (e) {
    console.error('[consultor] apagar:', e.message);
    res.status(500).json({ erro: 'Não consegui apagar a conversa agora.' });
  }
});

module.exports = router;
