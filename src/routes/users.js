const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { enviarBoasVindas } = require('../services/welcome');
const norm     = p => p?.replace(/\D/g, '');

// POST /api/user/update-plan — chamado pelo Stripe webhook
router.post('/update-plan', auth, async (req, res) => {
  try {
    const { phone, email, plano, intervalo, valido_ate } = req.body;
    if (!phone) return res.status(400).json({ erro: 'phone obrigatório' });
    await supabase.from('users').upsert(
      { phone: norm(phone), email, plano, intervalo, valido_ate },
      { onConflict: 'phone' }
    );
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// =====================================================================
// POST /api/user/welcome
// Dispara mensagem de boas-vindas no WhatsApp do usuário.
// Chamado pelo frontend logo após o usuário vincular o número
// em /vincular-whatsapp. Idempotente (não reenvia se welcomed_at != null).
//
// Body:
//   { user_id, phone, nome?, force? }
// =====================================================================
router.post('/welcome', auth, async (req, res) => {
  try {
    const { phone, nome, force } = req.body;
    // Vincula sempre ao usuário AUTENTICADO (nunca a um user_id do body).
    const user_id = req.authUser?.id;
    if (!user_id || !phone) {
      return res.status(400).json({ erro: 'phone obrigatório' });
    }

    const resultado = await enviarBoasVindas({
      user_id,
      phone: norm(phone),
      nome,
      force: !!force,
    });

    // Número já vinculado a OUTRA conta → 409 pro frontend bloquear o cadastro
    // com mensagem clara (em vez de seguir pro pagamento com a conta quebrada).
    if (resultado.motivo === 'phone_em_uso') {
      return res.status(409).json({
        erro: 'Esse WhatsApp já está vinculado a outra conta. Faça login nessa conta ou use outro número.',
        motivo: 'phone_em_uso',
      });
    }

    res.json(resultado);
  } catch (err) {
    console.error('[/api/user/welcome] erro:', err);
    res.status(500).json({ erro: err.message });
  }
});

// =====================================================================
// Resumos proativos (semanal/mensal) — preferência do usuário logado.
// GET  /api/user/resumos        → { semanal, mensal }
// POST /api/user/resumos { semanal?, mensal? }
// =====================================================================
router.get('/resumos', auth, async (req, res) => {
  try {
    const user_id = req.authUser?.id;
    const { data, error } = await supabase
      .from('users').select('resumo_semanal, resumo_mensal').eq('id', user_id).maybeSingle();
    if (error) throw error; // coluna pode não existir antes da migration 044
    res.json({ semanal: data?.resumo_semanal ?? true, mensal: data?.resumo_mensal ?? true });
  } catch {
    res.json({ semanal: true, mensal: true }); // default tolerante
  }
});

router.post('/resumos', auth, async (req, res) => {
  try {
    const user_id = req.authUser?.id;
    const patch = {};
    if (typeof req.body?.semanal === 'boolean') patch.resumo_semanal = req.body.semanal;
    if (typeof req.body?.mensal === 'boolean') patch.resumo_mensal = req.body.mensal;
    if (Object.keys(patch).length) await supabase.from('users').update(patch).eq('id', user_id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// =====================================================================
// Painel personalizado (migration 232) — a arrumação do dashboard.
// GET  /api/user/painel            → { layout, salvo }
// POST /api/user/painel { layout } → { ok, salvo }   (null volta ao padrão)
// ⚠️ `salvo: false` = a coluna ainda não existe. Não é erro: a tela guarda no
//    aparelho e segue.
// =====================================================================
const semColuna = (e) => /dash_layout/i.test(e?.message || '');

router.get('/painel', auth, async (req, res) => {
  const { data, error } = await supabase
    .from('users').select('dash_layout').eq('id', req.authUser?.id).maybeSingle();
  if (error && !semColuna(error)) return res.status(500).json({ erro: error.message });
  res.json({ layout: data?.dash_layout ?? null, salvo: !error });
});

router.post('/painel', auth, async (req, res) => {
  const { limparLayout } = require('../services/painelLayout');
  const layout = limparLayout(req.body?.layout);
  if (layout === undefined) return res.status(400).json({ erro: 'Arrumação inválida.' });
  const { error } = await supabase
    .from('users').update({ dash_layout: layout }).eq('id', req.authUser?.id);
  if (error && !semColuna(error)) return res.status(500).json({ erro: error.message });
  res.json({ ok: true, salvo: !error });
});

// =====================================================================
// GET  /api/user/avisos → todas as preferências de aviso (central de avisos)
// POST /api/user/avisos { ...campos } → atualiza as enviadas
// =====================================================================
const COLS_AVISOS = [
  'avisos_ativos', 'resumo_semanal', 'resumo_mensal',
  'habito_lembrete_ativo', 'habito_lembrete_horario',
  'tarefa_lembrete_ativo', 'tarefa_lembrete_horario',
  'agenda_briefing_ativo', 'agenda_briefing_horario',
  'lembretes_ativos', 'lembretes_dividas',
];
const DEFAULTS_AVISOS = {
  avisos_ativos: true, resumo_semanal: true, resumo_mensal: true,
  habito_lembrete_ativo: false, habito_lembrete_horario: '21:00',
  // Migration 177. Nasce desligado; 08:00 porque tarefa em aberto se resolve
  // DURANTE o dia (o checkup de hábitos, ao contrário, é de noite).
  tarefa_lembrete_ativo: false, tarefa_lembrete_horario: '08:00',
  agenda_briefing_ativo: false, agenda_briefing_horario: '07:00',
  lembretes_ativos: true, lembretes_dividas: true,
};
const horarioOk = (h) => typeof h === 'string' && /^\d{2}:\d{2}$/.test(h);

router.get('/avisos', auth, async (req, res) => {
  try {
    const user_id = req.authUser?.id;
    // select('*') em vez de listar as colunas: se UMA coluna de aviso ainda não
    // existe no banco (migration não rodada), o select por lista falhava inteiro
    // e caía no catch → devolvia TODOS os defaults (togglava tudo pra off, mesmo
    // salvo). Com '*', a coluna ausente só não vem e usamos o default só dela.
    const { data, error } = await supabase
      .from('users').select('*').eq('id', user_id).maybeSingle();
    if (error) throw error;
    const out = { ...DEFAULTS_AVISOS };
    for (const c of COLS_AVISOS) if (data?.[c] != null) out[c] = data[c];
    res.json(out);
  } catch {
    res.json({ ...DEFAULTS_AVISOS }); // tolerante a colunas ausentes
  }
});

router.post('/avisos', auth, async (req, res) => {
  try {
    const user_id = req.authUser?.id;
    const b = req.body || {};
    const patch = {};
    for (const c of ['avisos_ativos', 'resumo_semanal', 'resumo_mensal',
                     'habito_lembrete_ativo', 'tarefa_lembrete_ativo', 'agenda_briefing_ativo',
                     'lembretes_ativos', 'lembretes_dividas']) {
      if (typeof b[c] === 'boolean') patch[c] = b[c];
    }
    if (horarioOk(b.habito_lembrete_horario)) patch.habito_lembrete_horario = b.habito_lembrete_horario;
    if (horarioOk(b.tarefa_lembrete_horario)) patch.tarefa_lembrete_horario = b.tarefa_lembrete_horario;
    if (horarioOk(b.agenda_briefing_horario)) patch.agenda_briefing_horario = b.agenda_briefing_horario;
    if (!Object.keys(patch).length) return res.json({ ok: true });

    let { error } = await supabase.from('users').update(patch).eq('id', user_id);

    // ⚠️ UM CAMPO NOVO NÃO PODE DERRUBAR O SALVAMENTO DOS ANTIGOS. O update é
    // atômico: se `tarefa_lembrete_*` ainda não existe (migration 177 pendente),
    // o Postgres recusa o patch INTEIRO e as outras preferências que a pessoa
    // mexeu no mesmo toque se perdem — com a tela dizendo que salvou.
    // Então: tira só os campos que o banco não conhece e grava o resto.
    if (error && /tarefa_lembrete/.test(error.message || '')) {
      const { tarefa_lembrete_ativo, tarefa_lembrete_horario, ...resto } = patch;
      if (Object.keys(resto).length) {
        ({ error } = await supabase.from('users').update(resto).eq('id', user_id));
      } else { error = null; }
      // E DIZ que faltou — responder `ok` deixaria o toggle voltando sozinho
      // no próximo carregamento, sem ninguém entender por quê.
      return res.json({ ok: true, aviso: 'Rode a migration 177 (tarefa_lembrete).' });
    }

    if (error && 'avisos_ativos' in patch) { // pré-migration 055: salva o resto
      const { avisos_ativos, ...resto } = patch;
      if (Object.keys(resto).length) await supabase.from('users').update(resto).eq('id', user_id);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// =====================================================================
// POST /api/user/resetar — limpa os dados da conta por MÓDULO, sem excluir
// a conta (mantém login/plano/WhatsApp). Chama a RPC resetar_conta.
//
// Body: { financas?, negocios?, grow?, colecoes? } (booleans)
//
// Segurança:
//   • Escopo SEMPRE pelo usuário autenticado (grupo_ativo + id) — nunca body.
//   • Finanças/Negócios são por grupo (compartilhados). Se a conta for
//     COMPARTILHADA (grupo com >1 membro), bloqueia esses módulos (409) pra
//     não apagar dados do parceiro/família. Grow (por user_id) segue liberado.
//   • Coleções são por grupo → só entram se o grupo for solo.
// =====================================================================
router.post('/resetar', auth, async (req, res) => {
  try {
    const user_id  = req.authUser?.id;
    const grupo_id = req.authUser?.grupoAtivo;
    if (!user_id)  return res.status(401).json({ erro: 'Não autenticado' });
    if (!grupo_id) return res.status(400).json({ erro: 'Grupo ativo não encontrado.' });

    const b = req.body || {};
    const financas = !!b.financas;
    const negocios = !!b.negocios;
    const grow     = !!b.grow;
    if (!financas && !negocios && !grow) {
      return res.status(400).json({ erro: 'Escolha ao menos um módulo pra resetar.' });
    }

    // Conta compartilhada? (grupo com mais de um membro)
    const { count: numMembros } = await supabase
      .from('grupo_membros')
      .select('id', { count: 'exact', head: true })
      .eq('grupo_id', grupo_id);
    const compartilhada = (numMembros || 0) > 1;

    if (compartilhada && (financas || negocios)) {
      return res.status(409).json({
        erro: 'Conta compartilhada: saia do grupo (ou peça pra removerem você) antes de resetar Finanças ou Negócios — senão apagaria os dados dos outros membros. O Sora Grow pode ser resetado normalmente.',
        motivo: 'grupo_compartilhado',
      });
    }

    // Coleções são compartilhadas por grupo → só reseta junto com Grow em grupo solo.
    const colecoes = grow && !compartilhada;

    const { error } = await supabase.rpc('resetar_conta', {
      p_grupo_id: grupo_id,
      p_user_id:  user_id,
      p_financas: financas,
      p_negocios: negocios,
      p_grow:     grow,
      p_colecoes: colecoes,
    });
    if (error) return res.status(500).json({ erro: `Falha ao resetar: ${error.message}` });

    // Ciclo, sintomas e cuidados (migration 216) não estão na função da 093.
    if (grow) {
      const r = await supabase.rpc('apagar_saude_intima', { p_user_id: user_id, p_tudo: true });
      // PGRST202 = a função ainda não existe (216 não rodada): não há o que apagar.
      if (r.error && r.error.code !== 'PGRST202') return res.status(500).json({ erro: `Falha ao apagar a Saúde: ${r.error.message}` });
      // Metas de vida (221) também não estão na função da 093.
      const mv = await supabase.from('metas_vida').delete().eq('user_id', user_id);
      if (mv.error && !require('../services/metaVida').tabelaFaltando(mv.error)) {
        return res.status(500).json({ erro: `Falha ao apagar as metas de vida: ${mv.error.message}` });
      }
      // Mapa dos sonhos (255): fotos (arquivos inclusive) e a palavra do ano.
      try { await require('../services/mapaSonhos').apagarTudo(supabase, user_id); }
      catch (e) { return res.status(500).json({ erro: `Falha ao apagar o mapa dos sonhos: ${e.message}` }); }
    }

    res.json({ ok: true, resetado: { financas, negocios, grow, colecoes } });
  } catch (err) {
    console.error('[/api/user/resetar] erro:', err);
    res.status(500).json({ erro: err.message });
  }
});

// GET /api/user/:phone — POR ÚLTIMO: rota curinga (:phone casa qualquer
// segmento). Se vier antes, captura /resumos, /avisos, etc. e quebra tudo.
router.get('/:phone', auth, async (req, res) => {
  try {
    const { data: user } = await supabase.from('users')
      .select('*, grupos!fk_users_grupo_ativo(id, nome)')
      .eq('id', req.authUser?.id || '__none__').single();
    if (!user) return res.status(404).json({ erro: 'Usuário não encontrado' });
    res.json(user);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;