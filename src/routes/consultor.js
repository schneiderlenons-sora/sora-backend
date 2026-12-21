// ─────────────────────────────────────────────────────────────────────────────
// Consultor financeiro com IA — /api/consultor (migrations 236 e 237).
//
// GET    /estado                 → liberado?, saldo de créditos e a conversa
// POST   /mensagem               → { texto } → resposta + créditos + propostas
// POST   /acoes/:id/confirmar    → executa uma proposta (a IA nunca executa)
// POST   /acoes/:id/cancelar
// POST   /acoes/:id/desfazer     → volta atrás (até 24 h)
// DELETE /conversa               → apaga a conversa (o extrato de créditos fica)
//
// Fase de teste: só as contas de EMAILS_TESTE (config/iaConectada.js).
// `CONSULTOR_ABERTO=1` no Render abre pra todos; `CONSULTOR_ATIVO=0` desliga.
// Atender: services/consultorAtender.js. Propostas: services/consultorAcoes.js.
// ─────────────────────────────────────────────────────────────────────────────
const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const cred = require('../services/consultorCreditos');
const acoes = require('../services/consultorAcoes');
const { atender, conversa, liberadoPara } = require('../services/consultorAtender');

const MAX_TEXTO = 1000;

async function pessoa(req) {
  const { data, error } = await supabase.from('users')
    .select('id, name, email, phone, plano, plano_valido_ate, vitalicio, wallet_padrao_id')
    .eq('id', req.authUser.id).maybeSingle();
  if (error) throw error;
  return data;
}

router.get('/estado', auth, async (req, res) => {
  try {
    const u = await pessoa(req);
    if (!liberadoPara(u)) return res.json({ liberado: false });
    let saldo;
    try { saldo = await cred.saldo(u.id, u); } catch (e) {
      if (cred.semTabela(e)) return res.json({ liberado: true, liberando: true });
      throw e;
    }
    res.json({ liberado: true, saldo, mensagens: await conversa(u, req.authUser.grupoAtivo) });
  } catch (e) {
    console.error('[consultor] estado:', e.message);
    res.status(500).json({ erro: 'Não consegui abrir o Consultor agora.' });
  }
});

router.post('/mensagem', auth, async (req, res) => {
  const texto = String(req.body?.texto || '').trim();
  if (!texto) return res.status(400).json({ erro: 'Escreva sua pergunta.' });
  if (texto.length > MAX_TEXTO) return res.status(400).json({ erro: 'A pergunta passou de 1.000 caracteres. Tente resumir.' });
  try {
    const u = await pessoa(req);
    if (!liberadoPara(u)) return res.status(403).json({ erro: 'O Consultor ainda não está disponível na sua conta.' });
    const { status, ...corpo } = await atender({ u, grupoId: req.authUser.grupoAtivo, texto, canal: 'painel' });
    res.status(status).json(corpo);
  } catch (e) {
    console.error('[consultor] mensagem:', e.message);
    res.status(500).json({ erro: 'Não consegui responder agora. Tente de novo em instantes.' });
  }
});

// Confirmar / cancelar / desfazer uma proposta. Não gastam crédito (não chamam a IA).
for (const [rota, fn] of [['confirmar', acoes.confirmar], ['cancelar', acoes.cancelar], ['desfazer', acoes.desfazer]]) {
  router.post(`/acoes/:id/${rota}`, auth, async (req, res) => {
    try {
      const u = await pessoa(req);
      if (!liberadoPara(u)) return res.status(403).json({ erro: 'O Consultor ainda não está disponível na sua conta.' });
      const r = await fn(req.params.id, u.id);
      const [acao] = await acoes.resumoDasAcoes([req.params.id], u.id).catch(() => []);
      res.status(r.ok ? 200 : 409).json({ ok: r.ok, texto: r.texto, ...(r.ok ? {} : { erro: r.texto }), acao: acao || null });
    } catch (e) {
      console.error(`[consultor] ${rota}:`, e.message);
      res.status(500).json({ erro: 'Não consegui fazer isso agora. Tente de novo em instantes.' });
    }
  });
}

router.delete('/conversa', auth, async (req, res) => {
  try {
    const { doGrupo } = require('../services/consultorAtender');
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
