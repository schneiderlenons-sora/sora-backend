// =============================================================================
// Excluir investimento devolvendo o dinheiro à conta (Antonio, 29/12/2026).
//
// "Fiz o investimento e descontou certinho no banco, mas coloquei o valor
// errado [...] fui excluir pra voltar o saldo, mas não voltou, apenas sumiu o
// valor. Talvez ao excluir deveria perguntar se desejo retornar o saldo."
//
// Excluir com "devolver" desfaz os lançamentos que o PRÓPRIO investimento fez
// na conta: o valor inicial (investimentos.conta_tx_id, migration 251) e cada
// aporte/resgate (aportes.conta_tx_id, 248). É o "nunca aconteceu" de um
// cadastro errado. Fechar uma aplicação de verdade é Resgatar, não excluir.
//
// Puro (sem banco). Eval: evals/excluirInvestimento.eval.js
// =============================================================================
const { estornoNoSaldo } = require('./editarAporteInvestimento');

// Janela em volta do cadastro em que o débito "Aporte: <nome>" nasce. O POST
// grava o débito logo depois do investimento; o WhatsApp pergunta antes de
// descontar, então pode levar alguns minutos.
const ANTES_MS = 60 * 1000;
const DEPOIS_MS = 10 * 60 * 1000;

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/** Janela de busca do débito inicial pelo nome (investimento sem a 251). */
function janelaDoDebitoInicial(inv) {
  const t0 = Date.parse(inv && inv.created_at);
  if (!Number.isFinite(t0)) return null;
  return { de: new Date(t0 - ANTES_MS).toISOString(), ate: new Date(t0 + DEPOIS_MS).toISOString() };
}

/**
 * O lançamento do valor inicial entre os candidatos, pra investimento cadastrado
 * antes da 251 (sem `conta_tx_id`). Só devolve com UM casamento exato: mesmo
 * texto "Aporte: <nome>", Gasto de Investimentos, nascido na janela do cadastro.
 * Dois ou mais = ambíguo = nada (melhor não devolver do que apagar o errado).
 * Medido em 29/12/2026: 7 de 311 investimentos manuais casam, 0 ambíguos.
 */
function debitoInicialPorNome(inv, candidatos, idsExcluidos = []) {
  const jan = janelaDoDebitoInicial(inv);
  if (!jan || !inv.nome || !Array.isArray(candidatos)) return null;
  const de = Date.parse(jan.de), ate = Date.parse(jan.ate);
  const fora = new Set(idsExcluidos);
  const alvo = `Aporte: ${inv.nome}`;
  const casam = candidatos.filter((tx) => {
    if (!tx || fora.has(tx.id)) return false;
    if (tx.tipo !== 'Gasto' || tx.observacao !== alvo) return false;
    if (tx.categoria && tx.categoria !== 'Investimentos') return false;
    const t = Date.parse(tx.created_at);
    return Number.isFinite(t) && t >= de && t <= ate;
  });
  return casam.length === 1 ? casam[0] : null;
}

/**
 * O que "excluir e devolver" desfaz.
 *   movimentos: [{ aporteId, tx }] — aportes/resgates do investimento com vínculo
 *   inicial:    tx do valor inicial (ou null)
 * Cada lançamento aparece uma vez (o mesmo tx em dois lugares não estorna 2×).
 * `delta` é quanto o saldo da conta anda: + volta dinheiro (desfaz débito),
 * − sai dinheiro (desfaz um resgate que tinha creditado).
 */
function planoDeDevolucao({ inicial = null, movimentos = [] } = {}) {
  const itens = [];
  const vistos = new Set();
  const add = (tx, aporteId) => {
    if (!tx || !tx.id || vistos.has(tx.id)) return;
    vistos.add(tx.id);
    itens.push({ tx, aporteId: aporteId || null, delta: round2(estornoNoSaldo(tx)) });
  };
  for (const m of movimentos || []) add(m && m.tx, m && m.aporteId);
  add(inicial, null);

  const porConta = new Map();
  for (const i of itens) {
    const conta = i.tx.carteira_nome || '';
    porConta.set(conta, round2((porConta.get(conta) || 0) + i.delta));
  }
  return {
    itens,
    porConta: [...porConta].map(([conta, delta]) => ({ conta, delta })),
  };
}

module.exports = { janelaDoDebitoInicial, debitoInicialPorNome, planoDeDevolucao, ANTES_MS, DEPOIS_MS };
