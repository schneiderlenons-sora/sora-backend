// =============================================================================
// EVAL — saldo da dívida manual contando o valor pago (services/saldoDivida.js).
//
// Relato (Tatiane, dez/2026): parcelamento "Óculos" de R$ 387 em 2× de
// R$ 193,50; pagou R$ 200 na 1ª e o saldo seguia R$ 193,50 (certo: R$ 187).
//
// ⚠️ O que este eval mais protege: dívida do OPEN FINANCE e empréstimo manual
// NÃO mudam. Lá o saldo é do banco, e a diferença paga é juros/IOF.
//
// Rodar:  node evals/saldoDivida.eval.js
// =============================================================================
const { usaValorPago, ajusteDosPagamentos, saldoDaDivida, proximaParcela } = require('../src/services/saldoDivida');

const falhas = [];
let casos = 0;
const eq = (a, b, m) => { casos++; if (a !== b) falhas.push(`${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`); };

// ── 1. O caso da Tatiane (números reais) ────────────────────────────────────
const oculos = { id: 'o', tipo: 'parcelamento', of_id: null, saldo_devedor: null, valor_total: 387, valor_parcela: 193.5, parcelas_total: 2, parcelas_pagas: 1 };
const pgOculos = [{ divida_id: 'o', valor: 200, tipo: 'parcela' }];
eq(usaValorPago(oculos), true, 'parcelamento manual usa o valor pago');
eq(ajusteDosPagamentos(oculos, pgOculos), 6.5, 'pagou 6,50 a mais');
eq(saldoDaDivida(oculos, 6.5), 187, 'saldo da Tatiane = 187');
eq(proximaParcela(oculos, 6.5), 187, 'a última parcela é o que sobrou (187)');
// Paga os 187: a contagem fecha 2/2 e o saldo zera.
const oculosDepois = { ...oculos, parcelas_pagas: 2 };
const aj2 = ajusteDosPagamentos(oculosDepois, [...pgOculos, { divida_id: 'o', valor: 187, tipo: 'parcela' }]);
eq(aj2, 0, 'depois de pagar os 187, o ajuste zera');
eq(saldoDaDivida(oculosDepois, aj2), 387 /* restantes 0 → valor_total, conta ANTIGA */, 'com 2/2 a conta antiga segue (status quitada cuida do resto)');

// ── 2. Pagou a menos: o saldo SOBE ──────────────────────────────────────────
const menos = { ...oculos, id: 'm' };
const ajMenos = ajusteDosPagamentos(menos, [{ divida_id: 'm', valor: 150, tipo: 'parcela' }]);
eq(ajMenos, -43.5, 'pagou 43,50 a menos');
eq(saldoDaDivida(menos, ajMenos), 237, 'saldo = 193,50 + 43,50');
eq(proximaParcela(menos, ajMenos), 193.5, 'próxima parcela não passa da parcela');

// ── 3. Pagou TUDO de uma vez numa "parcela": saldo 0, nunca negativo ────────
const tudo = { ...oculos, id: 't' };
const ajTudo = ajusteDosPagamentos(tudo, [{ divida_id: 't', valor: 400, tipo: 'parcela' }]);
eq(saldoDaDivida(tudo, ajTudo), 0, 'pagou mais que tudo → saldo 0 (não negativo)');
eq(proximaParcela(tudo, ajTudo), 0, 'nada a pagar na próxima');

// ── 4. Juros de atraso e quitação NÃO entram ────────────────────────────────
const jur = { ...oculos, id: 'j' };
eq(ajusteDosPagamentos(jur, [{ divida_id: 'j', valor: 30, tipo: 'juros_atraso' }, { divida_id: 'j', valor: 999, tipo: 'quitacao' }]), 0,
  'juros de atraso e quitação não abatem');
eq(ajusteDosPagamentos(jur, [{ divida_id: 'j', valor: 250, tipo: 'antecipacao' }]), 56.5, 'antecipação a mais abate');
eq(ajusteDosPagamentos(jur, [{ divida_id: 'OUTRA', valor: 500, tipo: 'parcela' }]), 0, 'pagamento de outra dívida não conta');

// ── 5. ⚠️ OPEN FINANCE: nada muda ────────────────────────────────────────────
const of = { id: 'f', tipo: 'emprestimo', of_id: 'contrato-1', saldo_devedor: 9069.95, valor_total: 30000, valor_parcela: 586.79, parcelas_total: 48, parcelas_pagas: 11 };
const pgOf = [{ divida_id: 'f', valor: 700, tipo: 'parcela' }];
eq(usaValorPago(of), false, 'dívida do Open Finance fica fora');
eq(ajusteDosPagamentos(of, pgOf), 0, 'OF: ajuste 0');
eq(saldoDaDivida(of, 999), 9069.95, 'OF: o saldo é o do BANCO, mesmo com ajuste passado à força');
eq(proximaParcela(of, 999), 586.79, 'OF: próxima parcela = a do banco');
// Parcelamento vindo do banco (tipo forçado) com of_id: fora também.
const ofParc = { ...oculos, id: 'fp', of_id: 'x' };
eq(usaValorPago(ofParc), false, 'parcelamento com of_id fica fora');
eq(saldoDaDivida(ofParc, 6.5), 193.5, 'parcelamento com of_id: conta antiga');
// Saldo do banco presente sem of_id (dívida que já veio do banco): fora.
const comSaldo = { ...oculos, id: 's', saldo_devedor: 150 };
eq(saldoDaDivida(comSaldo, 6.5), 150, 'saldo_devedor manda');
// OF sem saldo_devedor (o sync ainda não trouxe): conta antiga, sem ajuste.
const ofSemSaldo = { ...of, saldo_devedor: null };
eq(saldoDaDivida(ofSemSaldo, 999), 37 * 586.79, 'OF sem saldo do banco: parcelas × parcela, sem ajuste');

// ── 6. Empréstimo/financiamento MANUAL: nada muda (diferença = juros/IOF) ───
for (const tipo of ['emprestimo', 'financiamento', 'consorcio', 'crediario', 'cartao_rotativo', 'outro', 'cheque_especial']) {
  const d = { id: tipo, tipo, of_id: null, saldo_devedor: null, valor_total: 10000, valor_parcela: 720.34, parcelas_total: 20, parcelas_pagas: 5 };
  eq(ajusteDosPagamentos(d, [{ divida_id: tipo, valor: 727.12, tipo: 'parcela' }]), 0, `${tipo} manual: sem ajuste`);
  eq(saldoDaDivida(d, 50), 15 * 720.34, `${tipo} manual: saldo igual à conta antiga`);
}

// ── 7. Sem ajuste = EXATAMENTE a conta antiga ───────────────────────────────
const antiga = (d) => {
  if (d.saldo_devedor != null) return Number(d.saldo_devedor);
  const r = Math.max(0, (d.parcelas_total || 0) - (d.parcelas_pagas || 0));
  return (r * (d.valor_parcela || 0)) || d.valor_total || 0;
};
const variadas = [
  oculos, of, ofSemSaldo, comSaldo,
  { tipo: 'parcelamento', valor_total: 500, valor_parcela: null, parcelas_total: null, parcelas_pagas: 0 },
  { tipo: 'outro', valor_total: 120, valor_parcela: 0, parcelas_total: 0, parcelas_pagas: 0 },
  { tipo: 'parcelamento', valor_total: 600, valor_parcela: 100, parcelas_total: 6, parcelas_pagas: 6 },
  { tipo: 'parcelamento', valor_total: 600, valor_parcela: 100, parcelas_total: 6, parcelas_pagas: 9 },
];
variadas.forEach((d, i) => eq(saldoDaDivida(d, 0), antiga(d), `sem ajuste, caso ${i}: igual à conta antiga`));
variadas.forEach((d, i) => eq(saldoDaDivida({ ...d, ajuste_pagamentos: undefined }), antiga(d), `ajuste ausente, caso ${i}: igual à conta antiga`));
eq(proximaParcela({ ...oculos }, 0), 193.5, 'sem ajuste: próxima = parcela');
// Parcelamento sem parcela definida fica fora (não há "a mais" sem parcela).
eq(usaValorPago({ tipo: 'parcelamento', valor_parcela: null, parcelas_total: null }), false, 'sem parcela definida: fora');

// ── 8. Lê o ajuste anexado pela rota (`ajuste_pagamentos`) ──────────────────
eq(saldoDaDivida({ ...oculos, ajuste_pagamentos: 6.5 }), 187, 'usa ajuste_pagamentos anexado');
eq(proximaParcela({ ...oculos, ajuste_pagamentos: 6.5 }), 187, 'próxima com ajuste anexado');

// ── 9. Saldo devedor INFORMADO pela pessoa (Breno, financiamento SAC) ───────
{
  const { saldoInformado, saldoDepoisDoPagamento } = require('../src/services/saldoDivida');
  // Financiamento imobiliário: 360 parcelas, 60 pagas, banco diz 250.000 hoje.
  const breno = { tipo: 'financiamento', of_id: null, saldo_devedor: 250000, valor_total: 300000,
    valor_parcela: 3300, parcelas_total: 360, parcelas_pagas: 60 };
  eq(saldoInformado(breno), true, 'manual com saldo: informado');
  eq(saldoDaDivida(breno), 250000, 'saldo = o informado, não 300 × 3.300');
  // SAC: amortização constante = 250.000 / 300 = 833,33 por parcela.
  eq(saldoDepoisDoPagamento(breno, 61), 249166.67, 'paga 1: cai 1/300 (amortização do SAC)');
  eq(saldoDepoisDoPagamento(breno, 62), 248333.33, 'antecipa 2: cai 2/300');
  eq(saldoDepoisDoPagamento(breno, 60), null, 'juros de atraso (contagem parada): não mexe');
  eq(saldoDepoisDoPagamento(breno, 360), 0, 'última parcela: zera');
  eq(saldoDepoisDoPagamento(breno, 400), 0, 'contagem passou do total: zera, nunca negativo');
  // SAC de verdade: 120.000 em 120×, tabela do banco mês a mês.
  let d = { ...breno, saldo_devedor: 120000, parcelas_total: 120, parcelas_pagas: 0 };
  for (let k = 1; k <= 120; k++) {
    const novo = saldoDepoisDoPagamento(d, k);
    d = { ...d, saldo_devedor: novo, parcelas_pagas: k };
  }
  eq(d.saldo_devedor, 0, 'SAC 120×: termina em zero');
  d = { ...breno, saldo_devedor: 120000, parcelas_total: 120, parcelas_pagas: 0 };
  for (let k = 1; k <= 30; k++) d = { ...d, saldo_devedor: saldoDepoisDoPagamento(d, k), parcelas_pagas: k };
  eq(Math.abs(d.saldo_devedor - 90000) < 0.05, true, 'SAC: depois de 30 de 120, saldo 90.000 (como no banco)');
  // Fora da regra
  eq(saldoInformado({ ...breno, of_id: 'x' }), false, 'Open Finance: nunca é "informado"');
  eq(saldoDepoisDoPagamento({ ...breno, of_id: 'x' }, 61), null, 'Open Finance: pagamento não mexe no saldo do banco');
  eq(saldoInformado({ ...breno, saldo_devedor: null }), false, 'sem saldo: fora');
  eq(saldoDepoisDoPagamento({ ...breno, saldo_devedor: null }, 61), null, 'sem saldo: não mexe');
  eq(saldoDepoisDoPagamento({ ...breno, parcelas_total: null }, 61), null, 'sem total de parcelas: saldo fica como informado');
  eq(saldoDepoisDoPagamento({ ...breno, parcelas_pagas: 360 }, 361), null, 'já sem parcelas: não mexe');
  // Parcelamento manual com saldo informado: o saldo informado manda e o
  // "pago a mais" (Tatiane) sai de cena, sem dobrar a conta.
  const parc = { ...oculos, saldo_devedor: 150 };
  eq(usaValorPago(parc), false, 'parcelamento com saldo informado: sem ajuste do valor pago');
  eq(saldoDaDivida(parc, 6.5), 150, 'parcelamento com saldo informado: vale o informado');
}

if (falhas.length) {
  console.log(`✗ saldoDivida: ${falhas.length} de ${casos} falharam`);
  falhas.forEach((f) => console.log('  ✗', f));
  process.exit(1);
}
console.log(`✓ saldoDivida: ${casos} casos ok`);
