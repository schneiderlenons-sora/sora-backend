// =============================================================================
// Aba Treinos do Grow (migration 254, 30/12/2026) — fichas, sessões com
// séries, exercícios próprios. Montada em /api/saude/treino pelo saude.js,
// DEPOIS do `requireGrow` de lá (mesmos planos da Saúde): `req._user` chega
// pronto. A regra pura mora em services/treinoCalc.js (eval:treino-calc).
//
// ⚠️ Treino é por PESSOA: toda leitura e escrita filtra por user_id. O grupo
// só vai junto porque as tabelas pedem (e o catálogo de modalidades é dele).
// ⚠️ A SESSÃO é uma linha de `treino_registros` (a tabela de sempre), então o
// painel da Saúde, o Wrapped, as metas e o hábito ligado a treino continuam
// enxergando o treino feito aqui sem mudar nada lá.
// =============================================================================
const express = require('express');
const router = express.Router();
const supabase = require('../db/supabase');
const T = require('../services/treinoCalc');
const pesoReg = require('../services/pesoRegistro');
const { sincronizarHabitoDoTreino } = require('../services/habitoTreino');

const FALTA_254 = /treino_(fichas|series|exercicios|ficha_itens)|ficha_id|volume_kg|series_feitas|iniciado_em|schema cache|does not exist/i;
function responderErro(res, e) {
  if (e && FALTA_254.test(e.message || '')) {
    return res.status(503).json({ erro: 'A aba Treinos está sendo preparada.', codigo: 'migration_254' });
  }
  return res.status(500).json({ erro: (e && e.message) || 'Erro inesperado.' });
}

// "Musculação" do catálogo do grupo (cria se não existir). É o elo com o
// hábito e as metas de vida, que só conhecem o catálogo antigo.
async function modalidadeMusculacao(u) {
  const { data } = await supabase.from('treinos').select('id')
    .eq('grupo_id', u.grupo_ativo).eq('ativo', true).ilike('nome', 'muscula%').limit(1);
  if (data && data[0]) return data[0].id;
  const { data: novo, error } = await supabase.from('treinos').insert({
    grupo_id: u.grupo_ativo, nome: 'Musculação', categoria: 'forca', icone: '🏋️', cor: '#61d17b',
  }).select('id').single();
  if (error) throw error;
  return novo.id;
}

const ordenarItens = (f) => ({ ...f, itens: (f.treino_ficha_itens || []).sort((a, b) => a.ordem - b.ordem), treino_ficha_itens: undefined });

// ── Painel: tudo o que a aba precisa numa ida ───────────────────────────────
router.get('/painel', async (req, res) => {
  try {
    const u = req._user;
    const ini = pesoReg.somarDias(pesoReg.hojeSP(), -400);
    const [fichas, exercicios, series, sessoes] = await Promise.all([
      supabase.from('treino_fichas').select('*, treino_ficha_itens(*)').eq('user_id', u.id).eq('ativo', true).order('ordem').order('created_at'),
      supabase.from('treino_exercicios').select('id, nome, musculo, equipamento').eq('user_id', u.id).order('nome'),
      supabase.from('treino_series').select('registro_id, data, created_at, exercicio_ref, exercicio_nome, n, carga, reps')
        .eq('user_id', u.id).order('data', { ascending: false }).limit(5000),
      supabase.from('treino_registros')
        .select('id, data, hora, duracao_min, treino_nome, treino_id, ficha_id, volume_kg, series_feitas, recordes, intensidade, calorias_kcal, observacao, origem, treinos(nome, icone, cor, categoria)')
        .eq('user_id', u.id).gte('data', ini).order('data', { ascending: false }).order('hora', { ascending: false }),
    ]);
    for (const r of [fichas, exercicios, series, sessoes]) if (r.error) throw r.error;
    res.json({
      fichas: (fichas.data || []).map(ordenarItens),
      exercicios: exercicios.data || [],
      ultimas: T.ultimasPorExercicio(series.data || []),
      recordes: T.recordesPorExercicio(series.data || []),
      sessoes: sessoes.data || [],
    });
  } catch (e) { responderErro(res, e); }
});

// ── Fichas ──────────────────────────────────────────────────────────────────
function limparFicha(b, ordem) {
  const nome = T.texto(b && b.nome, 60);
  if (!nome) return { erro: 'Dê um nome para a ficha.' };
  const itens = (Array.isArray(b.itens) ? b.itens : []).slice(0, 40).map(T.limparItem).filter(Boolean);
  const cor = /^#[0-9a-f]{6}$/i.test(String(b.cor || '')) ? b.cor : '#61d17b';
  return { ficha: { nome, cor, dias: T.limparDias(b.dias), observacao: T.texto(b.observacao, 500), ...(ordem != null ? { ordem } : {}) }, itens };
}

async function gravarItens(u, fichaId, itens) {
  const { error: eDel } = await supabase.from('treino_ficha_itens').delete().eq('ficha_id', fichaId).eq('user_id', u.id);
  if (eDel) throw eDel;
  if (!itens.length) return;
  const { error } = await supabase.from('treino_ficha_itens').insert(itens.map((it, i) => ({ ...it, ordem: i, ficha_id: fichaId, user_id: u.id })));
  if (error) throw error;
}

async function criarFicha(u, b, ordem) {
  const l = limparFicha(b, ordem);
  if (l.erro) { const e = new Error(l.erro); e.status = 400; throw e; }
  const treinoId = await modalidadeMusculacao(u);
  const { data, error } = await supabase.from('treino_fichas')
    .insert({ ...l.ficha, grupo_id: u.grupo_ativo, user_id: u.id, treino_id: treinoId }).select().single();
  if (error) throw error;
  await gravarItens(u, data.id, l.itens);
  return data;
}

async function proximaOrdem(u) {
  const { data } = await supabase.from('treino_fichas').select('ordem').eq('user_id', u.id).eq('ativo', true).order('ordem', { ascending: false }).limit(1);
  return data && data[0] ? data[0].ordem + 1 : 0;
}

router.post('/fichas', async (req, res) => {
  try { res.json(await criarFicha(req._user, req.body, await proximaOrdem(req._user))); }
  catch (e) { if (e.status) return res.status(e.status).json({ erro: e.message }); responderErro(res, e); }
});

// Modelos prontos: várias fichas de uma vez.
router.post('/fichas/lote', async (req, res) => {
  try {
    const lista = (Array.isArray(req.body && req.body.fichas) ? req.body.fichas : []).slice(0, 7);
    if (!lista.length) return res.status(400).json({ erro: 'Nenhuma ficha enviada.' });
    let ordem = await proximaOrdem(req._user);
    const criadas = [];
    for (const f of lista) criadas.push(await criarFicha(req._user, f, ordem++));
    res.json({ criadas: criadas.length });
  } catch (e) { if (e.status) return res.status(e.status).json({ erro: e.message }); responderErro(res, e); }
});

router.put('/fichas/:id', async (req, res) => {
  try {
    const u = req._user;
    const l = limparFicha(req.body);
    if (l.erro) return res.status(400).json({ erro: l.erro });
    const { data, error } = await supabase.from('treino_fichas')
      .update({ ...l.ficha, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('user_id', u.id).eq('ativo', true).select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ erro: 'Ficha não encontrada.' });
    await gravarItens(u, data.id, l.itens);
    res.json(data);
  } catch (e) { responderErro(res, e); }
});

// Ordem das fichas (A, B, C…): lista de ids na ordem nova.
router.put('/fichas-ordem', async (req, res) => {
  try {
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).slice(0, 30).map(String);
    for (let i = 0; i < ids.length; i++) {
      const { error } = await supabase.from('treino_fichas').update({ ordem: i }).eq('id', ids[i]).eq('user_id', req._user.id);
      if (error) throw error;
    }
    res.json({ ok: true });
  } catch (e) { responderErro(res, e); }
});

// Apagar = arquivar: as sessões feitas com ela continuam no histórico.
router.delete('/fichas/:id', async (req, res) => {
  try {
    const { data, error } = await supabase.from('treino_fichas').update({ ativo: false })
      .eq('id', req.params.id).eq('user_id', req._user.id).select('id');
    if (error) throw error;
    if (!data || !data.length) return res.status(404).json({ erro: 'Ficha não encontrada.' });
    res.json({ ok: true });
  } catch (e) { responderErro(res, e); }
});

// ── Exercícios próprios ─────────────────────────────────────────────────────
router.post('/exercicios', async (req, res) => {
  try {
    const nome = T.texto(req.body && req.body.nome, 80);
    if (!nome) return res.status(400).json({ erro: 'Dê um nome ao exercício.' });
    const { data, error } = await supabase.from('treino_exercicios').insert({
      grupo_id: req._user.grupo_ativo, user_id: req._user.id, nome,
      musculo: T.texto(req.body.musculo, 30) || 'outro', equipamento: T.texto(req.body.equipamento, 30),
    }).select('id, nome, musculo, equipamento').single();
    if (error) throw error;
    res.json(data);
  } catch (e) { responderErro(res, e); }
});

router.delete('/exercicios/:id', async (req, res) => {
  try {
    const { error } = await supabase.from('treino_exercicios').delete().eq('id', req.params.id).eq('user_id', req._user.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { responderErro(res, e); }
});

// ── Sessões ─────────────────────────────────────────────────────────────────
const horaSP = (iso) => {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false });
};
const dataSP = (iso) => {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }) : null;
};

router.post('/sessoes', async (req, res) => {
  try {
    const u = req._user;
    const b = req.body || {};
    const series = (Array.isArray(b.series) ? b.series : []).slice(0, 300).map(T.limparSerie).filter(Boolean);
    if (!series.length) return res.status(400).json({ erro: 'Marque pelo menos uma série feita.' });

    let ficha = null;
    if (b.ficha_id) {
      const { data } = await supabase.from('treino_fichas').select('id, nome, treino_id').eq('id', b.ficha_id).eq('user_id', u.id).maybeSingle();
      ficha = data || null;
    }
    const treinoId = (ficha && ficha.treino_id) || await modalidadeMusculacao(u);
    const nome = T.texto(b.nome, 60) || (ficha && ficha.nome) || 'Treino livre';
    const fim = b.finalizado_em || new Date().toISOString();
    const data = dataSP(b.iniciado_em) || pesoReg.hojeSP();

    // Recordes contra o que havia ANTES desta sessão.
    const refs = [...new Set(series.map((s) => s.exercicio_ref))];
    const { data: antes, error: eAntes } = await supabase.from('treino_series')
      .select('exercicio_ref, exercicio_nome, carga, reps').eq('user_id', u.id).in('exercicio_ref', refs);
    if (eAntes) throw eAntes;
    const recordes = T.recordesBatidos(series, antes || []);
    const vol = T.volume(series);
    const intensidade = Number.isInteger(b.intensidade) && b.intensidade >= 1 && b.intensidade <= 5 ? b.intensidade : null;

    const { data: reg, error } = await supabase.from('treino_registros').insert({
      grupo_id: u.grupo_ativo, user_id: u.id, treino_id: treinoId, treino_nome: nome, ficha_id: ficha ? ficha.id : null,
      data, hora: horaSP(b.iniciado_em), duracao_min: T.duracaoMin(b.iniciado_em, fim),
      iniciado_em: b.iniciado_em || null, finalizado_em: fim, intensidade,
      observacao: T.texto(b.observacao, 500), volume_kg: vol, series_feitas: series.length, recordes: recordes.length,
    }).select().single();
    if (error) throw error;

    const { error: eS } = await supabase.from('treino_series').insert(series.map((s) => ({
      ...s, registro_id: reg.id, grupo_id: u.grupo_ativo, user_id: u.id, data,
    })));
    if (eS) {
      // Sem as séries a sessão ficaria pela metade: desfaz e avisa.
      await supabase.from('treino_registros').delete().eq('id', reg.id).eq('user_id', u.id);
      throw eS;
    }
    await sincronizarHabitoDoTreino(u, treinoId, reg).catch(() => {});
    res.json({
      registro: reg,
      resumo: { duracao_min: reg.duracao_min, volume_kg: vol, series_feitas: series.length, exercicios: refs.length, recordes },
    });
  } catch (e) { responderErro(res, e); }
});

router.get('/sessoes/:id/series', async (req, res) => {
  try {
    const { data, error } = await supabase.from('treino_series')
      .select('exercicio_ref, exercicio_nome, musculo, ordem_exercicio, n, carga, reps')
      .eq('registro_id', req.params.id).eq('user_id', req._user.id)
      .order('ordem_exercicio').order('n');
    if (error) throw error;
    res.json(data || []);
  } catch (e) { responderErro(res, e); }
});

router.delete('/sessoes/:id', async (req, res) => {
  try {
    const { data, error } = await supabase.from('treino_registros').delete()
      .eq('id', req.params.id).eq('user_id', req._user.id).select('id');
    if (error) throw error;
    if (!data || !data.length) return res.status(404).json({ erro: 'Sessão não encontrada.' });
    res.json({ ok: true });
  } catch (e) { responderErro(res, e); }
});

module.exports = router;
