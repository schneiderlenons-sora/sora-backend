'use strict';
/**
 * Parcela futura em plástico que o `limits[]` não lista.
 *
 * ⚠️ A FATURA SIMULADA (`used_amount − unbilled_amount`) SÓ FECHA SE O
 * `unbilled_amount` COBRE O CARTÃO INTEIRO. A doc da Celcoin
 * (docs/celcoin/credit-cards__show.txt) define o campo como a soma das
 * transações "com `bill_id` null e `bill_post_date` posterior a
 * `bill_closing_date` + 1 mês, FILTRADAS PELO `identification_number` DO
 * LIMITE". Já o `used_amount` é do cartão consolidado: conta todos os plásticos.
 *
 * Quando o emissor não manda em `limits[]` uma linha pra cada plástico, a
 * parcela futura do plástico ausente ocupa o limite e NÃO é descontada. A
 * fatura simulada sai inflada exatamente por elas.
 *
 * CASO REAL (Ricardo, Itaú Uniclass, 28/12/2026): `limits[]` lista 10
 * plásticos, mas as transações vêm de mais sete (0336, 2067, 2193, 5947,
 * 9141, 9230…). Refeita pela fórmula da doc, a soma dos plásticos LISTADOS
 * dá 5.680,06 + 370,72 = 6.050,78, o `unbilled` do banco ao centavo, e os
 * ausentes somam mais 2.204,65 que ninguém desconta.
 *
 * ⚠️ NÃO DÁ PRA SOMAR O QUE FALTA E SEGUIR COM O SIMULADO. O sync lê 90 dias
 * pela data da COMPRA (`fromDate`) e a Celcoin manda toda parcela com essa
 * data, então parcela de compra antiga não está na mão. E mesmo com a soma
 * completa o limite usado desse cartão não fechou (sobrou ~R$ 1.457 sem
 * explicação). O que dá pra afirmar com certeza é que o dado está
 * INCOMPLETO, e basta: aí o simulado não serve e a fatura em andamento sai
 * do ciclo, como já sai em todo mês futuro.
 *
 * @param {Array} limits  `card.limits` cru
 * @param {Array} txs     transações cruas do cartão
 * @param {Array} bills   faturas cruas (pra achar o último fechamento)
 * @returns {{ plasticos: string[], valor: number }}  vazio = nada provado
 */
const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const ymd = (v) => (v ? String(v).slice(0, 10) : '');

function maisUmMes(dataYmd) {
  const [a, m, d] = dataYmd.split('-').map(Number);
  if (!a || !m || !d) return null;
  // Mesmo dia do mês seguinte, com o dia limitado ao último do mês
  // (31/01 + 1 mês = 28 ou 29/02).
  const ultimo = new Date(Date.UTC(a, m + 1, 0)).getUTCDate();
  const dt = new Date(Date.UTC(a, m, Math.min(d, ultimo)));
  return dt.toISOString().slice(0, 10);
}

function unbilledForaDoLimite(limits, txs, bills) {
  const vazio = { plasticos: [], valor: 0 };
  const linhas = Array.isArray(limits) ? limits.filter(Boolean) : [];
  if (!linhas.length) return vazio;
  // Linha sem plástico pode estar cobrindo o cartão todo: aí não se prova nada.
  if (linhas.some((l) => l.identification_number == null || String(l.identification_number).trim() === '')) return vazio;
  // Só faz sentido se o banco manda o campo: sem `unbilled_amount` não há simulado.
  if (!linhas.some((l) => l.unbilled_amount != null || l.unbilledAmount != null)) return vazio;
  const listados = new Set(linhas.map((l) => String(l.identification_number).trim()));

  const fechamentos = (Array.isArray(bills) ? bills : [])
    .map((b) => ymd(b && b.bill_closing_date)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (!fechamentos.length) return vazio;
  const corte = maisUmMes(fechamentos[fechamentos.length - 1]);
  if (!corte) return vazio;

  const porPlastico = new Map();
  for (const t of Array.isArray(txs) ? txs : []) {
    if (!t || t.bill_id) continue;
    const plast = t.identification_number == null ? '' : String(t.identification_number).trim();
    if (!plast || listados.has(plast)) continue;
    const post = ymd(t.bill_post_date);
    if (!post || post <= corte) continue;
    if (String(t.credit_debit_type || '').toUpperCase() === 'CREDITO') continue;
    const v = Number((t.brazilian_amount && t.brazilian_amount.amount) ?? (t.amount && t.amount.amount));
    if (!Number.isFinite(v) || v <= 0) continue;
    porPlastico.set(plast, cent((porPlastico.get(plast) || 0) + v));
  }
  const valor = cent([...porPlastico.values()].reduce((s, v) => s + v, 0));
  // Folga de R$ 1: arredondamento não prova nada.
  if (valor <= 1) return vazio;
  return { plasticos: [...porPlastico.keys()].sort(), valor };
}

module.exports = { unbilledForaDoLimite, maisUmMes };
