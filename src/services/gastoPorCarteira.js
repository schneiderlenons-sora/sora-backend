// =============================================================================
// CONTA × CARTÃO — em que carteira cada gasto do mês caiu.
//
// Pedido do Breno (18/12/2026): ver "Despesas (sem cartão)" e "Gasto no cartão"
// como dois números. Antes o painel mostrava o total somado de um lado e, do
// outro, só a MAIOR fatura: não havia como ler a linha de cards como uma conta.
//
// ⚠️ É O MESMO "Gastos do mês", só repartido: conta + cartão = total, sempre. A
//    data é a da COMPRA (como no resumo), não a do vencimento da fatura. Por
//    isso o número daqui NÃO é a fatura, e as telas dizem "compras", não
//    "fatura".
// ⚠️ A transação liga à carteira pelo NOME (não existe `wallet_id` nela). Nome
//    que não casa com cartão nenhum (carteira apagada, "Sem conta") é CONTA.
//
// Puro. Espelho em sora-frontend/lib/gasto-por-carteira.ts (eval dos dois lados).
// =============================================================================
const chave = (nome) => String(nome || '').trim().toLowerCase();

/**
 * @param {Array<{valor, carteira_nome}>} gastos  já sem transferência/fatura
 * @param {Array<string>} nomesDeCartao
 * @returns {{ gastos_conta: number, gastos_cartao: number,
 *             por_carteira: Array<{ nome: string, total: number, cartao: boolean }> }}
 */
function repartirPorCarteira(gastos, nomesDeCartao) {
  const cartoes = new Set((nomesDeCartao || []).map(chave));
  const mapa = new Map();
  let conta = 0;
  let cartao = 0;
  for (const g of gastos || []) {
    const v = Number(g.valor) || 0;
    const nome = String(g.carteira_nome || '').trim() || 'Sem conta';
    const k = chave(nome);
    const ehCartao = cartoes.has(k);
    if (ehCartao) cartao += v; else conta += v;
    const a = mapa.get(k) || mapa.set(k, { nome, total: 0, cartao: ehCartao }).get(k);
    a.total += v;
  }
  return {
    gastos_conta: conta,
    gastos_cartao: cartao,
    por_carteira: [...mapa.values()].sort((a, b) => b.total - a.total),
  };
}

module.exports = { repartirPorCarteira };
