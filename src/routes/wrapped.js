// ─────────────────────────────────────────────────────────────────────────
// Sora Wrapped — agregação de dados pros resumos (Finance + Grow).
// Disponível só com ~30 dias de uso E dados suficientes no período.
// Suporta período mensal (YYYY-MM) e anual (YYYY).
// ─────────────────────────────────────────────────────────────────────────
const express  = require('express');
const { ehPagamentoFatura, ehPagamentoFaturaLegado, ehAjusteSaldo } = require('../services/categorizar');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { exigirPlano } = require('../middlewares/plano');
const X = require('../services/wrappedExtras');

// ⚠️ O WRAPPED NÃO TINHA CHECAGEM DE PLANO NENHUMA — só `auth` e os mínimos
// de volume de dados. Enquanto `inativo` era a única alternativa a pagar, o
// `PaywallRedirect` do painel cobria; com o modo manual (migration 156) isso
// deixou de bastar, e sem isto um `gratis` puxaria a retrospectiva pela API
// mesmo com a aba escondida.
//
// Lista explícita em vez de "premium pra cima": Básico e Kit têm Wrapped
// hoje, e tirar deles seria regressão em cima de quem paga.
const PLANOS_WRAPPED = ['basico', 'kit', 'premium', 'platinum'];

const MES_NOMES = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];

// Mínimos pra liberar o Wrapped
const MIN_DIAS_USO      = 30;
const MIN_LANCAMENTOS   = 12;  // finance
const MIN_ATIVIDADE_GROW = 15; // checks de hábito + tarefas

function norm(phone) { return String(phone || '').replace(/\D/g, ''); }

async function getUser(req) {
  const { data } = await supabase.from('users')
    .select('id, grupo_ativo, created_at').eq('id', req.authUser?.id || '__none__').maybeSingle();
  return data;
}

// Resolve o período: { anual, inicio (YYYY-MM-DD), fim (exclusivo), label, periodo }
function resolverPeriodo(param) {
  const hoje = new Date();
  if (param && /^\d{4}$/.test(param)) {
    const ano = +param;
    return { anual: true, inicio: `${ano}-01-01`, fim: `${ano + 1}-01-01`, label: `${ano}`, periodo: String(ano) };
  }
  const ym = (param && /^\d{4}-\d{2}$/.test(param)) ? param : hoje.toISOString().slice(0, 7);
  const [a, m] = ym.split('-').map(Number);
  const fimDate = new Date(a, m, 1); // m é 1-based → primeiro dia do mês seguinte
  return {
    anual: false,
    inicio: `${ym}-01`,
    fim: fimDate.toISOString().slice(0, 10),
    label: `${MES_NOMES[m - 1]} ${a}`,
    periodo: ym,
  };
}

function diasDeUso(user) {
  if (!user?.created_at) return 999;
  return Math.floor((Date.now() - new Date(user.created_at).getTime()) / 86400000);
}

// ─── FINANCE ──────────────────────────────────────────────────────────────
router.get('/financas/:phone', auth, exigirPlano(...PLANOS_WRAPPED), async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const P = resolverPeriodo(req.query.periodo);
    // `ignorar_em` ("não considerar" e a conta da empresa) fica fora como em
    // todo total pessoal. Tolerante: sem a coluna, repete sem ela.
    const consulta = (cols) => supabase.from('transacoes').select(cols)
      .eq('grupo_id', user.grupo_ativo).gte('data', P.inicio).lt('data', P.fim);
    let { data: txs, error: eTx } = await consulta('tipo, valor, categoria, data, transferencia, ignorar_em');
    if (eTx && /ignorar_em/i.test(eTx.message || '')) ({ data: txs } = await consulta('tipo, valor, categoria, data, transferencia'));

    const lista = txs || [];
    let receitas = 0, gastos = 0;
    const linhasGasto = [];
    const diasSet = new Set();
    let maiorGasto = null;
    for (const t of lista) {
      const v = Number(t.valor) || 0;
      const ehGasto = /gasto/i.test(t.tipo || '');
      // Transferência (ex: pagamento de fatura = quitação de dívida) não é
      // consumo: as compras do cartão já contam nas categorias reais — incluir
      // dobraria os valores (movimentado, gastos, vilão, maior gasto). Match
      // por categoria é rede de segurança pra linhas sem a flag.
      // Ajuste de saldo idem: acertar o saldo com o banco não é gasto do mês
      // (nem "vilão" nem "maior gasto" da retrospectiva).
      if (t.ignorar_em) continue;
      if (t.transferencia || ehPagamentoFatura(t.categoria) || ehPagamentoFaturaLegado(t.categoria) || ehAjusteSaldo(t.categoria)) { if (t.data) diasSet.add(t.data.slice(0, 10)); continue; }
      if (ehGasto) {
        gastos += v;
        const c = t.categoria || 'Outros';
        linhasGasto.push({ categoria: c, valor: v, data: t.data });
        if (!maiorGasto || v > maiorGasto.valor) maiorGasto = { valor: v, categoria: c, data: t.data };
      } else receitas += v;
      if (t.data) diasSet.add(t.data.slice(0, 10));
    }
    const movimentado = receitas + gastos;
    const topCats = require('../services/porCategoria').somarPorCategoria(linhasGasto).slice(0, 4)
      .map(({ categoria, total }) => ({ categoria, total, pct: gastos ? Math.round((total / gastos) * 100) : 0 }));

    // delta vs período anterior (movimentado)
    let deltaMov = null;
    if (!P.anual) {
      const dAnt = new Date(P.inicio); dAnt.setMonth(dAnt.getMonth() - 1);
      const iniAnt = dAnt.toISOString().slice(0, 10);
      const { data: txAnt } = await supabase.from('transacoes')
        .select('valor').eq('grupo_id', user.grupo_ativo).gte('data', iniAnt).lt('data', P.inicio);
      const movAnt = (txAnt || []).reduce((s, t) => s + (Number(t.valor) || 0), 0);
      if (movAnt > 0) deltaMov = Math.round(((movimentado - movAnt) / movAnt) * 100);
    }

    const dias = diasDeUso(user);
    const disponivel = dias >= MIN_DIAS_USO && lista.length >= MIN_LANCAMENTOS;

    // Os números "de história" dos slides novos (services/wrappedExtras.js).
    const { serie, pico } = X.ritmo(linhasGasto, P);

    res.json({
      disponivel, periodo: P.periodo, periodo_label: P.label, anual: P.anual,
      inicio: P.inicio, fim: P.fim,
      ritmo: serie, dia_mais_caro: pico,
      dia_semana: X.diaDaSemana(linhasGasto),
      favorito: X.favorito(linhasGasto),
      dias_ativos: X.calendario(diasSet),
      maior_sequencia: X.maiorSequencia(diasSet),
      movimentado, receitas, gastos, economia: receitas - gastos,
      n_lancamentos: lista.length, dias_registrando: diasSet.size,
      delta_movimentado_pct: deltaMov,
      top_categorias: topCats,
      vilao: topCats[0] || null,
      maior_gasto: maiorGasto,
      faltam: {
        dias: Math.max(0, MIN_DIAS_USO - dias),
        lancamentos: Math.max(0, MIN_LANCAMENTOS - lista.length),
      },
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─── GROW ───────────────────────────────────────────────────────────────────
router.get('/grow/:phone', auth, exigirPlano(...PLANOS_WRAPPED), async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const P = resolverPeriodo(req.query.periodo);
    // Grow é pessoal (hábitos/tarefas/humor por user_id) — o Wrapped é do
    // próprio usuário, não do grupo. Finanças seguem por grupo em outra rota.
    const uid = user.id;

    // Estudos, treinos, metas de vida e emoções entraram em dez/2026. Cada
    // consulta é tolerante: tabela ou coluna que não existe vira lista vazia
    // (o `error` do Supabase é lido e só some o slide daquela parte).
    const lerOuVazio = async (q, nome) => {
      const { data, error } = await q;
      if (error) { console.warn(`[wrapped] ${nome}: ${error.message}`); return []; }
      return data || [];
    };
    const fimTs = `${P.fim}T03:00:00Z`, iniTs = `${P.inicio}T03:00:00Z`; // meia-noite de São Paulo
    const [regs, habitos, tarefas, humoresComEmocao, estudos, aulas, treinos, metas] = await Promise.all([
      lerOuVazio(supabase.from('registros_habito').select('habito_id, data, concluido').eq('user_id', uid).gte('data', P.inicio).lt('data', P.fim), 'habitos'),
      lerOuVazio(supabase.from('habitos').select('id, nome, icone').eq('user_id', uid), 'habitos'),
      lerOuVazio(supabase.from('tarefas').select('id, concluida, updated_at, created_at').eq('user_id', uid), 'tarefas'),
      lerOuVazio(supabase.from('registros_humor').select('humor, data, emocoes').eq('user_id', uid).gte('data', P.inicio).lt('data', P.fim), 'humor'),
      lerOuVazio(supabase.from('sessoes_estudo').select('duracao_min, data').eq('user_id', uid).gte('data', P.inicio).lt('data', P.fim), 'estudos'),
      lerOuVazio(supabase.from('aulas_estudo').select('id').eq('user_id', uid).gte('concluida_em', P.inicio).lt('concluida_em', P.fim), 'aulas'),
      lerOuVazio(supabase.from('treino_registros').select('duracao_min, data, treino_nome').eq('user_id', uid).gte('data', P.inicio).lt('data', P.fim), 'treinos'),
      lerOuVazio(supabase.from('metas_vida').select('titulo, icone, concluida_em').eq('user_id', uid).gte('concluida_em', iniTs).lt('concluida_em', fimTs), 'metas'),
    ]);
    // Sem a coluna `emocoes` (migration 217), repete só com o humor.
    const humores = humoresComEmocao.length ? humoresComEmocao
      : await lerOuVazio(supabase.from('registros_humor').select('humor, data').eq('user_id', uid).gte('data', P.inicio).lt('data', P.fim), 'humor');

    const feitos = regs.filter(r => r.concluido);
    const habitosConcluidos = feitos.length;

    // top hábitos
    const porHab = {};
    const diasSet = new Set();
    for (const r of feitos) {
      porHab[r.habito_id] = (porHab[r.habito_id] || 0) + 1;
      if (r.data) diasSet.add(r.data.slice(0, 10));
    }
    const mapHab = Object.fromEntries((habitos || []).map(h => [h.id, h]));
    const topVal = Math.max(1, ...Object.values(porHab));
    const topHabitos = Object.entries(porHab).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([id, total]) => ({
      nome: mapHab[id]?.nome || 'Hábito', icone: mapHab[id]?.icone || '🎯',
      total, pct: Math.round((total / topVal) * 100),
    }));

    const maiorStreak = X.maiorSequencia(diasSet);

    // Estudo e treino: tempo somado e quantas vezes.
    const minutosEstudo = estudos.reduce((s, e) => s + (Number(e.duracao_min) || 0), 0);
    const minutosTreino = treinos.reduce((s, t) => s + (Number(t.duracao_min) || 0), 0);
    const porTreino = {};
    for (const t of treinos) { const n = (t.treino_nome || '').trim(); if (n) porTreino[n] = (porTreino[n] || 0) + 1; }
    const treinoTop = Object.entries(porTreino).sort((a, b) => b[1] - a[1])[0] || null;

    // A emoção que mais apareceu no Bem-estar.
    const porEmocao = {};
    for (const h of humores) for (const e of (h.emocoes || [])) { const k = String(e || '').trim(); if (k) porEmocao[k] = (porEmocao[k] || 0) + 1; }
    const emocaoTop = Object.entries(porEmocao).sort((a, b) => b[1] - a[1])[0] || null;

    // tarefas concluídas no período (por updated_at, fallback created_at)
    const tarefasConcluidas = (tarefas || []).filter(t => {
      if (!t.concluida) return false;
      const d = (t.updated_at || t.created_at || '').slice(0, 10);
      return d >= P.inicio && d < P.fim;
    }).length;

    const humorMedio = humores.length
      ? Math.round(((humores.reduce((s, h) => s + (Number(h.humor) || 0), 0)) / humores.length) * 10) / 10
      : null;

    const atividade = habitosConcluidos + tarefasConcluidas + estudos.length + treinos.length;
    const dias = diasDeUso(user);
    const disponivel = dias >= MIN_DIAS_USO && atividade >= MIN_ATIVIDADE_GROW;

    res.json({
      disponivel, periodo: P.periodo, periodo_label: P.label, anual: P.anual,
      inicio: P.inicio, fim: P.fim,
      habitos_concluidos: habitosConcluidos,
      maior_streak: maiorStreak,
      tarefas_concluidas: tarefasConcluidas,
      humor_medio: humorMedio,
      top_habitos: topHabitos,
      dias_ativos: X.calendario(diasSet),
      estudo: estudos.length ? { minutos: minutosEstudo, sessoes: estudos.length, aulas: aulas.length } : null,
      treino: treinos.length ? { vezes: treinos.length, minutos: minutosTreino, favorito: treinoTop ? treinoTop[0] : null } : null,
      metas_concluidas: metas.map(m => ({ titulo: m.titulo, icone: m.icone || '🎯' })),
      emocao_top: emocaoTop ? { nome: emocaoTop[0], vezes: emocaoTop[1] } : null,
      faltam: {
        dias: Math.max(0, MIN_DIAS_USO - dias),
        atividade: Math.max(0, MIN_ATIVIDADE_GROW - atividade),
      },
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

module.exports = router;
