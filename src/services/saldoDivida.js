// =============================================================================
// saldoDivida — quanto ainda falta pagar de uma dívida MANUAL, contando o que
// foi pago a mais ou a menos que a parcela.
//
// RELATO (Tatiane, dez/2026): parcelamento de R$ 387 em 2× de R$ 193,50. Ela
// pagou R$ 200 na 1ª. O saldo seguia "R$ 193,50" (= parcelas que faltam ×
// parcela) e a próxima parcela também; o certo é R$ 187. A conta antiga só
// olhava `parcelas_pagas`, nunca o VALOR pago.
//
// ── A REGRA ─────────────────────────────────────────────────────────────────
//   saldo = parcelas que faltam × parcela − Σ (valor pago − parcela)
// somando só os pagamentos que andaram uma parcela (`parcela`, `antecipacao`).
// Pagou a mais, o saldo desce; pagou a menos, sobe. A próxima parcela passa a
// ser o menor entre a parcela e o saldo (a última é "o que sobrou").
//
// ── ONDE VALE (e onde NÃO) ──────────────────────────────────────────────────
// Só no PARCELAMENTO manual: compra parcelada sem juros, com pessoa ou loja.
// Ali o que se paga a mais é abatimento.
//   · ⚠️ Dívida do OPEN FINANCE (`of_id`) ou com `saldo_devedor` (o saldo do
//     BANCO, migration 155): NUNCA. O número é o do banco e o sync o
//     reescreve; somar o que a pessoa digitou criaria uma segunda verdade.
//   · Empréstimo/financiamento/consórcio manuais: NÃO. Ali a diferença paga
//     costuma ser juros do dia, IOF ou seguro (o BB cobra 727,12 numa parcela
//     de 720,34 — ver baixaDivida.js), não amortização.
// Medido antes de ligar (05/12/2026): 3 parcelamentos ativos em todo o banco
// têm pagamento diferente da parcela; nenhum outro número muda.
//
// Pura (as funções de conta) — travada em `eval:saldo-divida`. O helper com
// banco (`ajustePorDivida`) só busca pagamentos das dívidas em que a regra vale.
// =============================================================================

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const TIPOS_QUE_ABATEM = new Set(['parcelamento']);
const TIPOS_QUE_ANDAM = new Set(['parcela', 'antecipacao']);

/** A regra do valor pago vale para esta dívida? */
function usaValorPago(d) {
  return !!d && !d.of_id && d.saldo_devedor == null && TIPOS_QUE_ABATEM.has(d.tipo)
    && Number(d.valor_parcela) > 0 && Number(d.parcelas_total) > 0;
}

/** Σ (valor pago − parcela) dos pagamentos que andaram parcela. 0 fora da regra. */
function ajusteDosPagamentos(d, pagamentos) {
  if (!usaValorPago(d)) return 0;
  const parcela = Number(d.valor_parcela) || 0;
  return cent((pagamentos || [])
    .filter((p) => (!p.divida_id || p.divida_id === d.id) && TIPOS_QUE_ANDAM.has(p.tipo || 'parcela'))
    .reduce((s, p) => s + ((Number(p.valor) || 0) - parcela), 0));
}

/**
 * Quanto falta pagar. `ajuste` = `ajusteDosPagamentos` (ou `d.ajuste_pagamentos`,
 * que a rota anexa). Sem ajuste, é EXATAMENTE a conta antiga:
 * saldo do banco › parcelas que faltam × parcela › valor total.
 */
function saldoDaDivida(d, ajuste = d?.ajuste_pagamentos) {
  if (!d) return 0;
  if (d.saldo_devedor != null) return Number(d.saldo_devedor);
  const restantes = Math.max(0, (Number(d.parcelas_total) || 0) - (Number(d.parcelas_pagas) || 0));
  const porParcelas = restantes * (Number(d.valor_parcela) || 0);
  if (!porParcelas) return Number(d.valor_total) || 0;
  if (!usaValorPago(d) || !Number(ajuste)) return porParcelas;
  return Math.max(0, cent(porParcelas - Number(ajuste)));
}

/** Valor da próxima parcela: a parcela, ou o que sobrou se for menos. */
function proximaParcela(d, ajuste = d?.ajuste_pagamentos) {
  const parcela = Number(d?.valor_parcela) || 0;
  if (!usaValorPago(d) || !Number(ajuste)) return parcela;
  const saldo = saldoDaDivida(d, ajuste);
  return cent(Math.min(parcela, saldo));
}

/**
 * Busca os pagamentos e devolve `{ [divida_id]: ajuste }` só das dívidas em que
 * a regra vale (as outras nem entram na consulta). Erro de leitura → `{}`:
 * o saldo volta à conta antiga, nunca quebra a tela.
 */
// ⚠️ `supabase` vem de QUEM CHAMA (a rota/handler já tem o seu). Exigido aqui
// dentro, na hora da chamada, escapava do banco falso dos evals de rota
// (categoriaDivida.eval travava indo à rede de verdade).
async function ajustePorDivida(dividas, { supabase } = {}) {
  const alvo = (dividas || []).filter(usaValorPago);
  if (!alvo.length) return {};
  supabase = supabase || require('../db/supabase');
  const { data, error } = await supabase.from('divida_pagamentos')
    .select('divida_id, valor, tipo').in('divida_id', alvo.map((d) => d.id));
  if (error) { console.warn('[saldoDivida] pagamentos:', error.message); return {}; }
  const mapa = {};
  for (const d of alvo) {
    const aj = ajusteDosPagamentos(d, (data || []).filter((p) => p.divida_id === d.id));
    if (aj) mapa[d.id] = aj;
  }
  return mapa;
}

/** Anexa `ajuste_pagamentos` em cada dívida (0 quando a regra não vale). */
async function anexarAjuste(dividas, opts = {}) {
  const mapa = await ajustePorDivida(dividas, opts);
  for (const d of dividas || []) d.ajuste_pagamentos = mapa[d.id] || 0;
  return dividas;
}

module.exports = { usaValorPago, ajusteDosPagamentos, saldoDaDivida, proximaParcela, ajustePorDivida, anexarAjuste };
