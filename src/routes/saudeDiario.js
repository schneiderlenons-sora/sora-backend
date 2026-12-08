// ─────────────────────────────────────────────────────────────────
// Saúde: CICLO MENSTRUAL, DIÁRIO DE SINTOMAS e CUIDADOS (migration 216).
// Montado dentro de routes/saude.js, atrás de `auth` + `requireGrow` (Premium,
// Platinum e vitalício).
//
// ⚠️ DADO SENSÍVEL. Toda leitura e escrita filtra por `user_id` (o `dono` daqui),
// nunca por grupo. Nada disto vai pra IA, Google Agenda, MCP ou widget, e nenhum
// log imprime conteúdo. Sem consentimento (`ciclo_config`) o ciclo não grava.
// ─────────────────────────────────────────────────────────────────
const express = require('express');
const supabase = require('../db/supabase');
const C = require('../services/ciclo');
const D = require('../services/saudeDiario');
const P = require('../services/pressao');
const { hojeSP } = require('../services/pesoRegistro');

const router = express.Router();
const FALTA_MIGRATION = new Set(['42P01', '42703', 'PGRST204', 'PGRST205', 'PGRST202']);

class ErroCliente extends Error { constructor(msg, status = 400, extra = {}) { super(msg); this.status = status; this.extra = extra; } }
const ok = ({ data, error }) => { if (error) throw error; return data; };
const rota = (fn) => async (req, res) => {
  try { res.json(await fn(req._user.id, req)); } catch (e) {
    if (e instanceof ErroCliente) return res.status(e.status).json({ erro: e.message, ...e.extra });
    if (FALTA_MIGRATION.has(e.code)) return res.status(503).json({ erro: 'Esta área está sendo ativada. Tente de novo em alguns minutos.', codigo: 'ativando' });
    console.error('[saude-diario]', req.method, req.route?.path, e.code || e.message);
    return res.status(500).json({ erro: 'Não consegui concluir agora. Tente de novo.' });
  }
};
const UUID = /^[0-9a-f-]{36}$/i;
const idDe = (req) => { if (!UUID.test(req.params.id)) throw new ErroCliente('Registro não encontrado.', 404); return req.params.id; };
const exigir = (v) => { if (!v) throw new ErroCliente('Registro não encontrado.', 404); return v; };

// ── CICLO ───────────────────────────────────────────────────────────
async function lerCiclo(dono) {
  const config = ok(await supabase.from('ciclo_config').select('*').eq('user_id', dono).maybeSingle());
  if (!config) return { ativo: false };
  const desde = new Date(Date.now() - 800 * 86400000).toISOString().slice(0, 10);
  const [periodos, dias, registros] = (await Promise.all([
    supabase.from('ciclo_menstrual').select('id, data_inicio, data_fim').eq('user_id', dono).order('data_inicio', { ascending: false }).limit(60),
    supabase.from('ciclo_dias').select('data, fluxo, dor, sintomas, humor, muco, relacao, observacao').eq('user_id', dono).gte('data', desde).order('data', { ascending: false }).limit(1000),
    supabase.from('sintomas').select('data, nome').eq('user_id', dono).gte('data', desde).order('data', { ascending: false }).limit(1000),
  ])).map(ok);
  const { avisos, user_id, ...cfg } = config;
  return { ativo: true, config: cfg, dias, analise: C.analisar({ config, periodos, dias, registros }) };
}
async function exigirAtivo(dono) {
  if (!ok(await supabase.from('ciclo_config').select('user_id').eq('user_id', dono).maybeSingle())) {
    throw new ErroCliente('Ative o acompanhamento do ciclo primeiro.', 409, { codigo: 'ciclo_inativo' });
  }
}
const periodosDe = async (dono) => ok(await supabase.from('ciclo_menstrual').select('id, data_inicio, data_fim').eq('user_id', dono).order('data_inicio', { ascending: false }).limit(200));

router.get('/ciclo', rota(lerCiclo));

// Ativar: só com o aceite explícito. Pode já trazer a última menstruação.
router.post('/ciclo/ativar', rota(async (dono, req) => {
  if (req.body?.consentimento !== true) throw new ErroCliente('É preciso autorizar o uso dos seus dados de saúde para ativar.');
  const v = C.validarConfig(req.body);
  if (v.erro) throw new ErroCliente(v.erro);
  let periodo = null;
  if (req.body.ultima) {
    const outros = await periodosDe(dono);
    periodo = C.validarPeriodo({ data_inicio: req.body.ultima }, outros);
    if (periodo.erro && !periodo.conflito) throw new ErroCliente(periodo.erro);
    if (periodo.erro) periodo = null;    // já registrada: nada a criar
  }
  ok(await supabase.from('ciclo_config').upsert({ user_id: dono, ...v.patch, consentimento_em: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: 'user_id' }));
  if (periodo) ok(await supabase.from('ciclo_menstrual').insert({ user_id: dono, ...periodo }));
  return lerCiclo(dono);
}));

router.put('/ciclo/config', rota(async (dono, req) => {
  const v = C.validarConfig(req.body);
  if (v.erro) throw new ErroCliente(v.erro);
  await exigirAtivo(dono);
  ok(await supabase.from('ciclo_config').update({ ...v.patch, updated_at: new Date().toISOString() }).eq('user_id', dono));
  return lerCiclo(dono);
}));

// Apaga TUDO do ciclo e desliga (a pessoa volta pra tela de ativação).
router.delete('/ciclo', rota(async (dono) => {
  ok(await supabase.rpc('apagar_saude_intima', { p_user_id: dono, p_tudo: false }));
  return { ativo: false };
}));

router.post('/ciclo/periodos', rota(async (dono, req) => {
  await exigirAtivo(dono);
  const v = C.validarPeriodo(req.body, await periodosDe(dono));
  if (v.erro) throw new ErroCliente(v.erro, v.conflito ? 409 : 400);
  ok(await supabase.from('ciclo_menstrual').insert({ user_id: dono, ...v }));
  return lerCiclo(dono);
}));

router.put('/ciclo/periodos/:id', rota(async (dono, req) => {
  const id = idDe(req), todos = await periodosDe(dono);
  const atual = exigir(todos.find((p) => p.id === id));
  const v = C.validarPeriodo({ ...atual, ...req.body }, todos.filter((p) => p.id !== id));
  if (v.erro) throw new ErroCliente(v.erro, v.conflito ? 409 : 400);
  ok(await supabase.from('ciclo_menstrual').update(v).eq('id', id).eq('user_id', dono));
  return lerCiclo(dono);
}));

router.delete('/ciclo/periodos/:id', rota(async (dono, req) => {
  ok(await supabase.from('ciclo_menstrual').delete().eq('id', idDe(req)).eq('user_id', dono));
  return lerCiclo(dono);
}));

// O dia inteiro de uma vez (a folha manda todos os campos). Dia vazio some.
router.put('/ciclo/dias', rota(async (dono, req) => {
  await exigirAtivo(dono);
  const v = C.validarDia(req.body);
  if (v.erro) throw new ErroCliente(v.erro);
  if (v.vazio) ok(await supabase.from('ciclo_dias').delete().eq('user_id', dono).eq('data', v.linha.data));
  else ok(await supabase.from('ciclo_dias').upsert({ user_id: dono, ...v.linha, updated_at: new Date().toISOString() }, { onConflict: 'user_id,data' }));
  return lerCiclo(dono);
}));

// ── SINTOMAS ────────────────────────────────────────────────────────
const CAMPOS_SINT = 'id, data, hora, nome, intensidade, duracao_min, em_curso, tags, remedio, observacao';
router.get('/sintomas', rota(async (dono) => {
  const desde = new Date(Date.now() - 1100 * 86400000).toISOString().slice(0, 10);
  return ok(await supabase.from('sintomas').select(CAMPOS_SINT).eq('user_id', dono).gte('data', desde)
    .order('data', { ascending: false }).order('hora', { ascending: false, nullsFirst: false }).limit(1000));
}));
router.post('/sintomas', rota(async (dono, req) => {
  const v = D.validarSintoma(req.body);
  if (v.erro) throw new ErroCliente(v.erro);
  return ok(await supabase.from('sintomas').insert({ user_id: dono, ...v.linha }).select(CAMPOS_SINT).single());
}));
router.put('/sintomas/:id', rota(async (dono, req) => {
  const v = D.validarSintoma(req.body);
  if (v.erro) throw new ErroCliente(v.erro);
  const s = exigir(ok(await supabase.from('sintomas').update(v.linha).eq('id', idDe(req)).eq('user_id', dono).select(CAMPOS_SINT).maybeSingle()));
  // Detalhado aqui, deixa de ser do registro de humor (217; sem ela, não há o que soltar).
  await supabase.from('sintomas').update({ origem: null }).eq('id', s.id).eq('user_id', dono);
  return s;
}));
router.post('/sintomas/:id/passou', rota(async (dono, req) => {
  const s = exigir(ok(await supabase.from('sintomas').select(CAMPOS_SINT).eq('id', idDe(req)).eq('user_id', dono).maybeSingle()));
  if (!s.em_curso) return s;
  return exigir(ok(await supabase.from('sintomas').update({ em_curso: false, duracao_min: D.duracaoAteAgora(s) })
    .eq('id', s.id).eq('user_id', dono).select(CAMPOS_SINT).maybeSingle()));
}));
router.delete('/sintomas/:id', rota(async (dono, req) => {
  ok(await supabase.from('sintomas').delete().eq('id', idDe(req)).eq('user_id', dono));
  return { ok: true };
}));

// ── PRESSÃO ARTERIAL (migration 218) ────────────────────────────────
async function lerPressao(dono) {
  return P.analisar(ok(await supabase.from('pressao_registros').select('id, data, hora, sistolica, diastolica, pulso, observacao').eq('user_id', dono)
    .order('data', { ascending: false }).order('hora', { ascending: false, nullsFirst: false }).order('created_at', { ascending: false }).limit(1000)));
}
const medida = (req) => { const v = P.validarPressao(req.body); if (v.erro) throw new ErroCliente(v.erro); return v.linha; };
router.get('/pressao', rota(lerPressao));
router.post('/pressao', rota(async (dono, req) => {
  ok(await supabase.from('pressao_registros').insert({ user_id: dono, ...medida(req) }));
  return lerPressao(dono);
}));
router.put('/pressao/:id', rota(async (dono, req) => {
  exigir(ok(await supabase.from('pressao_registros').update(medida(req)).eq('id', idDe(req)).eq('user_id', dono).select('id').maybeSingle()));
  return lerPressao(dono);
}));
router.delete('/pressao/:id', rota(async (dono, req) => {
  ok(await supabase.from('pressao_registros').delete().eq('id', idDe(req)).eq('user_id', dono));
  return lerPressao(dono);
}));

// ── CUIDADOS PERIÓDICOS ─────────────────────────────────────────────
async function lerCuidados(dono) {
  const [cuidados, registros] = (await Promise.all([
    supabase.from('cuidados_saude').select('id, nome, tipo, intervalo, unidade, proxima_data, lembrete_ativo, avisar_dias, observacao').eq('user_id', dono).order('proxima_data', { ascending: true, nullsFirst: false }).limit(200),
    supabase.from('cuidados_registros').select('id, cuidado_id, data, observacao, arquivo_path, arquivo_nome').eq('user_id', dono).order('data', { ascending: false }).limit(1000),
  ])).map(ok);
  return cuidados.map((c) => ({ ...c, registros: registros.filter((r) => r.cuidado_id === c.id) }));
}
const acharCuidado = async (dono, id) => exigir(ok(await supabase.from('cuidados_saude').select('*').eq('id', id).eq('user_id', dono).maybeSingle()));
const datasDe = async (dono, id) => ok(await supabase.from('cuidados_registros').select('data').eq('user_id', dono).eq('cuidado_id', id)).map((r) => r.data);

router.get('/cuidados', rota(lerCuidados));
router.post('/cuidados', rota(async (dono, req) => {
  const v = D.validarCuidado(req.body);
  if (v.erro) throw new ErroCliente(v.erro);
  const c = ok(await supabase.from('cuidados_saude').insert({ user_id: dono, ...v.linha }).select('id').single());
  if (v.ultima) ok(await supabase.from('cuidados_registros').insert({ user_id: dono, cuidado_id: c.id, data: v.ultima }));
  return lerCuidados(dono);
}));
router.put('/cuidados/:id', rota(async (dono, req) => {
  const v = D.validarCuidado({ ...req.body, ultima: null });
  if (v.erro) throw new ErroCliente(v.erro);
  exigir(ok(await supabase.from('cuidados_saude').update(v.linha).eq('id', idDe(req)).eq('user_id', dono).select('id').maybeSingle()));
  return lerCuidados(dono);
}));
router.delete('/cuidados/:id', rota(async (dono, req) => {
  ok(await supabase.from('cuidados_saude').delete().eq('id', idDe(req)).eq('user_id', dono));
  return lerCuidados(dono);
}));

// "Fiz": guarda a data (e o resultado, se anexou) e calcula a próxima.
router.post('/cuidados/:id/feito', rota(async (dono, req) => {
  const c = await acharCuidado(dono, idDe(req));
  const data = C.dataReal(req.body?.data) || hojeSP();
  if (data > hojeSP() || data < '1950-01-01') throw new ErroCliente('A data não pode ser no futuro.');
  const path = req.body?.arquivo_path ? String(req.body.arquivo_path) : null;
  const nome = path ? String(req.body.arquivo_nome || 'arquivo').slice(0, 120) : null;
  if (path) {
    if (!path.startsWith(`${dono}/`) || path.includes('..')) throw new ErroCliente('Arquivo inválido.');
    await require('../services/drive').guardarNoDrive({ userId: dono, path, nome, pasta: 'Saúde', icone: '🩺' });
  }
  ok(await supabase.from('cuidados_registros').insert({
    user_id: dono, cuidado_id: c.id, data, arquivo_path: path, arquivo_nome: nome,
    observacao: String(req.body?.observacao || '').trim().slice(0, 500) || null,
  }));
  ok(await supabase.from('cuidados_saude').update({ proxima_data: D.proximaDepoisDe(c, await datasDe(dono, c.id)) }).eq('id', c.id).eq('user_id', dono));
  return lerCuidados(dono);
}));

// Desfazer um registro. Sem repetição, o cuidado volta a ficar pendente naquela data.
router.delete('/cuidados/registros/:id', rota(async (dono, req) => {
  const r = exigir(ok(await supabase.from('cuidados_registros').delete().eq('id', idDe(req)).eq('user_id', dono).select('cuidado_id, data').maybeSingle()));
  const c = await acharCuidado(dono, r.cuidado_id);
  const proxima = D.proximaDepoisDe(c, await datasDe(dono, c.id)) || String(r.data).slice(0, 10);
  if (c.intervalo || !c.proxima_data) ok(await supabase.from('cuidados_saude').update({ proxima_data: proxima }).eq('id', c.id).eq('user_id', dono));
  return lerCuidados(dono);
}));

module.exports = router;
module.exports.lerCiclo = lerCiclo;
module.exports.periodosDe = periodosDe;
module.exports.lerPressao = lerPressao;
