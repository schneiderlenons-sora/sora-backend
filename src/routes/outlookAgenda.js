// Agenda do Outlook (migration 240) — ver services/outlookAgenda.js. Espelho de routes/googleAgenda.js.
const express = require('express');
const router = express.Router();
const supabase = require('../db/supabase');
const auth = require('../middlewares/auth');
const G = require('../services/outlookAgenda');
const { lerOpcoes, OPCOES_PADRAO } = require('../services/googleAgendaEventos');

const TABELA = 'outlook_agenda_conexoes';
const ERRO = 'Não consegui falar com a Microsoft agora. Tente de novo em instantes.';

/** Sem configuração, sem a 240 ou fora do teste: { disponivel: false } e o card não aparece. */
router.get('/status', auth, async (req, res) => {
  try {
    if (!await G.liberadoPara(req.authUser.id)) return res.json({ disponivel: false });
    // Mais de uma conta Microsoft (243). Os campos soltos são os da 1ª conta
    // (tela antiga em cache); `contas` é a lista.
    const { data: lista, error } = await supabase.from(TABELA)
      .select('calendario_id, email_outlook, status, opcoes, ultima_sync').eq('user_id', req.authUser.id).order('created_at');
    if (error) return res.json({ disponivel: false });
    const data = (lista || [])[0];
    res.json({
      disponivel: true, conectado: !!data, status: data?.status || null, email: data?.email_outlook || null,
      opcoes: lerOpcoes(data?.opcoes), ultima_sync: data?.ultima_sync || null,
      contas: (lista || []).map((c) => ({ id: G.idDaConta(c), email: c.email_outlook || null, status: c.status, ultima_sync: c.ultima_sync || null })),
      max_contas: G.MAX_CONTAS,
    });
  } catch { res.json({ disponivel: false }); }
});

async function exigir(req, res, next) {
  try {
    if (await G.liberadoPara(req.authUser.id)) return next();
    res.status(404).json({ erro: 'A conexão com a agenda do Outlook ainda está sendo liberada.' });
  } catch { res.status(500).json({ erro: ERRO }); }
}

router.post('/conectar', auth, exigir, async (req, res) => {
  try {
    const { data: u } = await supabase.from('users')
      .select('plano, plano_grow, grow_trial_fim').eq('id', req.authUser.id).maybeSingle();
    if (!require('../services/googleAgenda').temAgenda(u)) return res.status(403).json({ erro: 'A Agenda não está disponível no seu plano.' });
    res.json({ url: G.urlDeConexao(req.authUser.id) });
  } catch { res.status(500).json({ erro: ERRO }); }
});

// Chamada pelo retorno da Microsoft (Next: app/api/outlook-agenda/callback). Sem
// login de propósito: quem prova de quem é a conexão é o `state` assinado.
router.post('/callback', async (req, res) => {
  try {
    res.json({ resultado: await G.concluirConexao({ code: req.body?.code, state: req.body?.state }) });
  } catch (e) {
    console.error('📆 Outlook: conexão falhou —', e.message);
    res.json({ resultado: 'erro' });
  }
});

router.put('/opcoes', auth, exigir, async (req, res) => {
  try {
    // As opções valem para todas as contas conectadas.
    const { data: lista, error } = await supabase.from(TABELA).select('opcoes').eq('user_id', req.authUser.id).order('created_at').limit(1);
    const data = (lista || [])[0];
    if (error || !data) return res.status(404).json({ erro: 'Conecte a agenda do Outlook primeiro.' });
    const opcoes = lerOpcoes(data.opcoes);
    for (const k of Object.keys(OPCOES_PADRAO)) if (typeof req.body?.[k] === 'boolean') opcoes[k] = req.body[k];
    const { error: e2 } = await supabase.from(TABELA)
      .update({ opcoes, sync_em: new Date().toISOString() }).eq('user_id', req.authUser.id);
    if (e2) return res.status(500).json({ erro: 'Não consegui salvar. Tente de novo.' });
    res.json({ opcoes });
  } catch { res.status(500).json({ erro: 'Não consegui salvar. Tente de novo.' }); }
});

// O que está no Outlook agora, só da própria pessoa logada (suporte e teste).
router.get('/conferir', auth, async (req, res) => {
  try {
    const contas = await G.conferir(req.authUser.id);
    res.json({ eventos: contas ? contas[0].eventos : null, contas });
  } catch (e) { res.status(502).json({ erro: ERRO, motivo: e.motivo || null }); }
});

// Sem `exigir`: quem conectou sempre pode desconectar.
router.delete('/', auth, async (req, res) => {
  try {
    const conta = typeof req.body?.conta === 'string' ? req.body.conta : null;
    res.json({ ok: true, ...await G.desconectar(req.authUser.id, req.body?.apagar === true, undefined, conta) });
  } catch (e) {
    if (e.escolher) return res.status(400).json({ erro: 'Escolha qual conta desconectar.' });
    console.error('📆 Outlook: desconectar falhou —', e.message);
    res.status(502).json({ erro: ERRO });
  }
});

module.exports = router;
