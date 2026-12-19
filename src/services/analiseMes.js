// =============================================================================
// ANÁLISE DO MÊS — o que a aba Relatórios conta ALÉM do resumo.
//
// O resumo (services/resumoTransacoes.js) diz quanto. Aqui se responde: mudou em
// relação a quê, por causa de quê e como o mês deve fechar. Mesma regra do que
// conta como gasto (`ehTransferencia`), sempre.
//
// ⚠️ COMPARAÇÃO JUSTA. O mês em curso é comparado com o MESMO TRECHO do mês
//    anterior (dia 1 ao dia de hoje). Comparar 19 dias com 30 dava "56% a
//    menos" pra quem estava gastando igual.
//
// ⚠️ PROJEÇÃO. A antiga era (gasto até hoje ÷ dias) × dias do mês, que
//    multiplicava o aluguel pago no dia 5 como se fosse diário. Agora:
//      já lançado + contas fixas e parcelas de dívida ainda abertas
//                 + ritmo do dia a dia × dias que faltam
//    O ritmo do dia a dia é a média dos 3 meses anteriores (sem conta fixa nem
//    parcela); sem histórico, o ritmo do próprio mês. Testado contra out e
//    nov/2026 reais (187 casos grupo × mês), erro mediano:
//      dia 7: 56% → 29% · dia 14: 41% → 23% · dia 21: 25% → 15%.
//    Usar o ritmo do próprio mês (mesmo sem as fixas) ficava no meio: 32% no
//    dia 14. Por isso o histórico manda.
//
// A parte pura (`analisar`) não toca no banco: `eval:analise-mes`.
// =============================================================================
const { somarPorCategoria, chaveCategoria } = require('./porCategoria');
const { ehTransferencia } = require('./resumoTransacoes');

const MESES = 6;          // quantos meses a tela mostra
const MESES_RITMO = 3;    // base do ritmo do dia a dia
const MIN_LINHAS = 8;     // menos que isso não é histórico, é ruído

const cent = (n) => Math.round((Number(n) || 0) * 100) / 100;
const mesDe = (r) => String(r.data).slice(0, 7);
const diaDe = (r) => Number(String(r.data).slice(8, 10)) || 1;
const soma = (l) => l.reduce((s, r) => s + (Number(r.valor) || 0), 0);

function somarMeses(mes, n) {
  const [a, m] = mes.split('-').map(Number);
  const d = new Date(Date.UTC(a, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
/** Gasto somado dia a dia: [dia 1, dias 1+2, …], até `ate` (incluso). */
function acumular(gastos, ate) {
  const dias = new Array(ate).fill(0);
  for (const r of gastos) { const d = diaDe(r); if (d <= ate) dias[d - 1] += Number(r.valor) || 0; }
  let s = 0;
  return dias.map((v) => cent(s += v));
}
function diasNoMes(mes) {
  const [a, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(a, m, 0)).getUTCDate();
}

const ehFixa = (r) => r.recorrente === true || !!r.recorrencia_id;
const ehParcela = (r) => Number(r.parcela_total) > 1;
const tipoDoGasto = (r) => (ehFixa(r) ? 'fixas' : ehParcela(r) ? 'parcelas' : 'dia_a_dia');

/**
 * @param {object} p
 *   linhas  transações dos últimos MESES meses, `mes` inclusive
 *   mes     'YYYY-MM' aberto na tela
 *   hoje    'YYYY-MM-DD' (São Paulo)
 *   abertas [{ valor, origem, descricao }] contas fixas e dívidas que ainda vencem no
 *           mês e NÃO viraram transação; null = não projetar (filtro por membro)
 */
function analisar({ linhas, mes, hoje, abertas = [] }) {
  const validas = (linhas || []).filter((r) => !ehTransferencia(r));
  const porMes = new Map();
  for (let i = MESES - 1; i >= 0; i -= 1) porMes.set(somarMeses(mes, -i), { g: [], r: [] });
  for (const r of validas) {
    const m = porMes.get(mesDe(r));
    if (m) (r.tipo === 'Gasto' ? m.g : m.r).push(r);
  }

  const mesAnt = somarMeses(mes, -1);
  const atual = porMes.get(mes);
  const anterior = porMes.get(mesAnt);
  const emCurso = mes === hoje.slice(0, 7);
  const dia = Number(hoje.slice(8, 10));
  // Último dia do mês em curso = mês inteiro dos dois lados (31 × 30 incluso).
  const trecho = emCurso && dia < diasNoMes(mes) ? dia : null;
  const corte = (l) => (trecho ? l.filter((r) => diaDe(r) <= trecho) : l);

  // ── O que mudou, por categoria, no mesmo trecho ──
  const catAtual = somarPorCategoria(corte(atual.g));
  const catAnt = somarPorCategoria(corte(anterior.g));
  const mapa = new Map(catAtual.map((c) => [chaveCategoria(c.categoria), { categoria: c.categoria, atual: cent(c.total), anterior: 0 }]));
  for (const c of catAnt) {
    const k = chaveCategoria(c.categoria);
    const a = mapa.get(k) || mapa.set(k, { categoria: c.categoria, atual: 0, anterior: 0 }).get(k);
    a.anterior = cent(c.total);
  }
  const categorias = [...mapa.values()]
    .map((c) => ({ ...c, diferenca: cent(c.atual - c.anterior) }))
    .sort((a, b) => Math.abs(b.diferenca) - Math.abs(a.diferenca));

  // ── Contas fixas × parcelas × dia a dia ──
  const composicao = { fixas: 0, parcelas: 0, dia_a_dia: 0 };
  for (const r of atual.g) composicao[tipoDoGasto(r)] += Number(r.valor) || 0;
  for (const k of Object.keys(composicao)) composicao[k] = cent(composicao[k]);

  return {
    mes, mes_anterior: mesAnt,
    em_curso: emCurso,
    comparacao: {
      ate_dia: trecho,
      gastos: cent(soma(corte(atual.g))), gastos_ant: cent(soma(corte(anterior.g))),
      receitas: cent(soma(corte(atual.r))), receitas_ant: cent(soma(corte(anterior.r))),
    },
    categorias,
    // O mês em curso para em hoje; o anterior vai até o fim, pra mostrar o caminho.
    acumulado: {
      atual: acumular(atual.g, emCurso ? dia : diasNoMes(mes)),
      anterior: acumular(anterior.g, diasNoMes(mesAnt)),
    },
    composicao,
    meses: [...porMes.entries()].map(([m, l]) => ({
      mes: m, gastos: cent(soma(l.g)), receitas: cent(soma(l.r)), saldo: cent(soma(l.r) - soma(l.g)),
    })),
    projecao: emCurso && abertas ? projetar({ porMes, mes, dia, abertas }) : null,
  };
}

function projetar({ porMes, mes, dia, abertas }) {
  const dias = diasNoMes(mes);
  const faltam = dias - dia;
  const atual = porMes.get(mes).g;
  const lancado = soma(atual);

  const historico = [];
  for (let i = 1; i <= MESES_RITMO; i += 1) {
    const m = somarMeses(mes, -i);
    const g = porMes.get(m)?.g || [];
    if (g.length < MIN_LINHAS) continue;
    historico.push(soma(g.filter((r) => tipoDoGasto(r) === 'dia_a_dia')) / diasNoMes(m));
  }
  const ritmoDoMes = soma(atual.filter((r) => tipoDoGasto(r) === 'dia_a_dia' && diaDe(r) <= dia)) / dia;
  // Sem histórico e nos 2 primeiros dias, um almoço viraria "R$ 3.000 no mês".
  if (!historico.length && (dia < 3 || !atual.length)) return null;
  const ritmo = historico.length ? historico.reduce((a, b) => a + b, 0) / historico.length : ritmoDoMes;

  const comValor = abertas.filter((a) => Number(a.valor) > 0);
  const emAberto = comValor.reduce((s, a) => s + Number(a.valor), 0);
  return {
    total: cent(lancado + emAberto + ritmo * faltam),
    lancado: cent(lancado),
    em_aberto: cent(emAberto), em_aberto_qtd: comValor.length,
    dia_a_dia: cent(ritmo * faltam),
    ritmo: cent(ritmo), dias_faltam: faltam,
    base: historico.length ? 'historico' : 'mes', meses_base: historico.length,
  };
}

// ── Banco ───────────────────────────────────────────────────────────────────
const COLUNAS = 'data, valor, tipo, categoria, transferencia, ignorar_em, recorrente, recorrencia_id, parcela_total';

async function analiseDoMes({ grupoId, mes, hoje, criadoPorId } = {}) {
  const supabase = require('../db/supabase');
  const { lerTudo } = require('./lerTudo');
  const { proximoMesPrimeiroDia } = require('./resumoTransacoes');
  const emCurso = mes === hoje.slice(0, 7);

  const ler = async () => {
    const arq = await require("./arquivadas").suportado();
    return lerTudo(() => {
      let q = supabase.from('transacoes').select(COLUNAS)
        .eq('grupo_id', grupoId)
        .gte('data', `${somarMeses(mes, -(MESES - 1))}-01`).lt('data', proximoMesPrimeiroDia(mes));
      if (criadoPorId) q = q.eq('criado_por', criadoPorId);
      return arq ? q.is('arquivada_por', null) : q;
    });
  };
  // Contas em aberto: a MESMA lista do "o que tenho pra pagar" do WhatsApp. As
  // agendadas saem (já são transação do mês) e a fatura também (as compras dela
  // já contaram na data de cada uma).
  const lerAbertas = async () => {
    if (!emCurso || criadoPorId) return null;
    try {
      const { coletar, montarItens } = require('./aPagarPeriodo');
      const janela = { de: hoje, ate: `${mes}-${String(diasNoMes(mes)).padStart(2, '0')}` };
      const dados = await coletar(grupoId, janela, { semFaturas: true });
      return montarItens(dados, janela, hoje).filter((i) => i.origem === 'fixa' || i.origem === 'divida');
    } catch { return []; }
  };
  const [linhas, abertas] = await Promise.all([ler(), lerAbertas()]);
  return analisar({ linhas, mes, hoje, abertas });
}

module.exports = { analisar, analiseDoMes, somarMeses, diasNoMes, tipoDoGasto };
