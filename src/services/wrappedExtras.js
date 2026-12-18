// =============================================================================
// SORA WRAPPED — os números "de história" (dez/2026).
//
// Funções puras, sem banco: recebem as linhas que a rota já leu e devolvem o
// que os slides novos mostram. Eval: evals/wrappedExtras.eval.js.
//
//   ritmo        → gasto por dia (mês) ou por mês (ano) + o pico
//   diaDaSemana  → o dia da semana em que mais saiu dinheiro
//   favorito     → a categoria em que a pessoa MAIS VOLTOU (conta, não soma:
//                  "você pediu iFood 23 vezes" é outra história que o vilão)
//   calendario   → os dias do período com registro, pra acender no slide
//
// ⚠️ As linhas que chegam aqui já são só GASTO de consumo: a rota tira
// transferência, pagamento de fatura, ajuste de saldo e "não considerar"
// antes, como em todo total do Wrapped.
// =============================================================================
const { chaveCategoria } = require('./porCategoria');

const DIAS_SEMANA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

// Categoria genérica demais pra ser "o lugar favorito" de alguém.
const GENERICAS = new Set(['outros', 'outro', 'geral', 'diversos', 'sem categoria', 'transferências', 'transferencias', 'pix']);

const centavos = (v) => Math.round((Number(v) || 0) * 100) / 100;
const dia10 = (d) => String(d || '').slice(0, 10);

/**
 * Gasto por dia (mensal) ou por mês (anual).
 * @param linhas  [{ data: 'YYYY-MM-DD…', valor }]
 * @param periodo { anual, inicio: 'YYYY-MM-DD', fim: 'YYYY-MM-DD' (exclusivo) }
 * @returns { serie: [{ rotulo, total }], pico: { rotulo, total, data? } | null }
 */
function ritmo(linhas, periodo) {
  const [ano, mes] = periodo.inicio.split('-').map(Number);
  let serie;
  if (periodo.anual) {
    serie = MESES_CURTOS.map((rotulo) => ({ rotulo, total: 0 }));
    for (const l of linhas || []) {
      const m = Number(dia10(l.data).slice(5, 7));
      if (m >= 1 && m <= 12) serie[m - 1].total += Number(l.valor) || 0;
    }
  } else {
    const nDias = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    serie = Array.from({ length: nDias }, (_, i) => ({ rotulo: String(i + 1), total: 0 }));
    for (const l of linhas || []) {
      const d = dia10(l.data);
      if (d.slice(0, 7) !== periodo.inicio.slice(0, 7)) continue;
      const i = Number(d.slice(8, 10)) - 1;
      if (i >= 0 && i < nDias) serie[i].total += Number(l.valor) || 0;
    }
  }
  serie = serie.map((s) => ({ rotulo: s.rotulo, total: centavos(s.total) }));

  let pico = null;
  serie.forEach((s, i) => {
    if (s.total > 0 && (!pico || s.total > pico.total)) {
      pico = { rotulo: s.rotulo, total: s.total, indice: i };
    }
  });
  if (pico && !periodo.anual) {
    pico.data = `${periodo.inicio.slice(0, 7)}-${String(pico.indice + 1).padStart(2, '0')}`;
  }
  return { serie, pico };
}

/**
 * O dia da semana em que mais saiu dinheiro, com a fatia do total.
 * Só conta com pelo menos 2 semanas de dados distintos (num período de 5 dias
 * "seu dia de gastar" seria o acaso).
 */
function diaDaSemana(linhas) {
  const soma = [0, 0, 0, 0, 0, 0, 0];
  const datas = new Set();
  let total = 0;
  for (const l of linhas || []) {
    const d = dia10(l.data);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const [a, m, dd] = d.split('-').map(Number);
    const wd = new Date(Date.UTC(a, m - 1, dd)).getUTCDay();
    const v = Number(l.valor) || 0;
    soma[wd] += v;
    total += v;
    datas.add(d);
  }
  if (total <= 0 || datas.size < 8) return null;
  let melhor = 0;
  for (let i = 1; i < 7; i++) if (soma[i] > soma[melhor]) melhor = i;
  return { dia: DIAS_SEMANA[melhor], indice: melhor, total: centavos(soma[melhor]), pct: Math.round((soma[melhor] / total) * 100) };
}

/**
 * A categoria em que a pessoa mais voltou (pelo NÚMERO de lançamentos).
 * Precisa de pelo menos 3 idas; genérica ("Outros") não vale.
 */
function favorito(linhas) {
  const mapa = new Map();
  for (const l of linhas || []) {
    const cat = String(l.categoria || '').trim();
    if (!cat) continue;
    const k = chaveCategoria(cat);
    if (GENERICAS.has(k)) continue;
    const a = mapa.get(k) || mapa.set(k, { vezes: 0, total: 0, grafias: {} }).get(k);
    a.vezes += 1;
    a.total += Number(l.valor) || 0;
    a.grafias[cat] = (a.grafias[cat] || 0) + 1;
  }
  let melhor = null;
  for (const a of mapa.values()) {
    if (!melhor || a.vezes > melhor.vezes || (a.vezes === melhor.vezes && a.total > melhor.total)) melhor = a;
  }
  if (!melhor || melhor.vezes < 3) return null;
  const nome = Object.entries(melhor.grafias).sort((x, y) => y[1] - x[1])[0][0];
  return { categoria: nome, vezes: melhor.vezes, total: centavos(melhor.total) };
}

/** Datas distintas com registro, ordenadas (o slide acende uma bolinha por dia). */
function calendario(datas) {
  return [...new Set([...(datas || [])].map(dia10).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
}

/** Maior sequência de dias consecutivos numa lista de datas 'YYYY-MM-DD'. */
function maiorSequencia(datas) {
  const lista = calendario(datas);
  let melhor = 0, atual = 0, anterior = null;
  for (const d of lista) {
    const t = Date.parse(`${d}T00:00:00Z`);
    atual = anterior !== null && t - anterior === 86400000 ? atual + 1 : 1;
    melhor = Math.max(melhor, atual);
    anterior = t;
  }
  return melhor;
}

module.exports = { ritmo, diaDaSemana, favorito, calendario, maiorSequencia, DIAS_SEMANA };
