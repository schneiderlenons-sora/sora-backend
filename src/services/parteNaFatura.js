// =============================================================================
// "SÓ A MINHA PARTE" DA FATURA NOS PREVISTOS (sugestão do Arisson, dez/2026)
//
// "Minha fatura é 7.700, mas 2.460 é da minha esposa e 532 é da minha mãe:
// nos previstos devia aparecer 4.708." Opção POR CARTÃO
// (wallets.previstos_minha_parte, migration 233); o padrão é a fatura inteira,
// porque o banco cobra a fatura inteira.
//
// ⚠️ DESCONTA O QUE FALTA RECEBER, nunca a parte toda. Quem já pagou mandou o
// dinheiro pra conta, e ele já está no saldo: descontar de novo contaria duas
// vezes no "vai sobrar". (Quem pagou direto na fatura já baixou o `restante`.)
//
// Só a PREVISÃO muda. Fatura, pagamento, relatórios e a lista de contas a pagar
// seguem com o valor do banco.
//
// Espelho no painel: lib/parte-na-fatura.ts (`eval:ainda-vem-mes-back` compara).
// =============================================================================

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;

/** Quanto os outros ainda vão pagar desta fatura. */
const faltaReceber = (f) => cent(((f && f.a_receber) || []).reduce((s, p) => s + (Number(p.valor) || 0), 0));

/** O previsto desta fatura está usando só a parte da pessoa? */
const usaMinhaParte = (f) => !!f && f.previstos_minha_parte === true && faltaReceber(f) > 0.009;

/** Quanto esta fatura pesa nos previstos. Nunca negativo. */
function valorNoPrevisto(f) {
  const restante = Number(f && f.restante) || 0;
  return usaMinhaParte(f) ? Math.max(0, cent(restante - faltaReceber(f))) : restante;
}

/**
 * Quem ainda deve em cada fatura: Map 'cartao_id:competencia' → [{ pessoa, valor }].
 * @param pessoas saída de divisoesLista.montarPessoas
 */
function aReceberPorFatura(pessoas) {
  const mapa = new Map();
  for (const p of pessoas || []) {
    for (const i of p.itens || []) {
      if (i.tipo !== 'fatura' || !(i.falta > 0.009)) continue;
      const k = `${i.cartao_id}:${i.competencia}`;
      if (!mapa.has(k)) mapa.set(k, []);
      mapa.get(k).push({ pessoa: p.nome, valor: i.falta });
    }
  }
  for (const l of mapa.values()) l.sort((a, b) => b.valor - a.valor);
  return mapa;
}

module.exports = { faltaReceber, usaMinhaParte, valorNoPrevisto, aReceberPorFatura };
