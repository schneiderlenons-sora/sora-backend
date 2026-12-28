// =============================================================================
// EVAL: fatura simulada inflada (dez/2026, caso Ricardo: fevereiro do Itaú com
// R$ 13.923,59 contra R$ 3.187,80 no app do banco).
//   1. o limite usado ainda contém a fatura anterior fechada e não paga;
//   2. o `unbilled_amount` ignora plásticos que o `limits[]` não lista.
// Rodar: node evals/simuladoAnterior.eval.js
// =============================================================================

// Supabase falso: nada aqui pode ler o banco de verdade.
{
  const caminho = require.resolve('../src/db/supabase');
  const vazio = { data: null, error: null };
  const cadeia = () => new Proxy({}, {
    get(_, prop) {
      if (prop === 'then') return (res) => res(vazio);
      if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(vazio);
      return () => cadeia();
    },
  });
  require.cache[caminho] = { id: caminho, filename: caminho, loaded: true, exports: { from: () => cadeia() } };
}
const { valorExibido, simuladoSemAAnterior } = require('../src/services/faturaVista');
const { unbilledForaDoLimite, maisUmMes } = require('../src/services/unbilledForaDoLimite');

const falhas = [];
const ok = (c, m) => { if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(a === b, `${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`);

async function main() {

console.log('── 1. simuladoSemAAnterior (pura) ──');
// Ricardo: usado 19.974,37, simulado 13.923,59, janeiro em aberto 6.573,64.
eq(simuladoSemAAnterior(13923.59, 19974.37, 6573.64, 2765.05), 7349.95, '⚠️ tira a fatura de janeiro que ainda ocupa o limite');
// Nubank do mesmo dia: 2.965,44 com 2.219,53 em aberto; o ciclo soma 745,99.
eq(simuladoSemAAnterior(2965.44, 2996.43, 2219.53, 745.99), 745.91, '⚠️ Nubank cai no que o ciclo soma');
eq(simuladoSemAAnterior(1774.64, 3155.80, 0, 1500), 1774.64, 'sem anterior em aberto: intacto (o caso que criou a regra de ouro)');
eq(simuladoSemAAnterior(499.54, null, 561.75, 37.79), 499.54, '⚠️ Mercado Pago (sem limite usado): intacto');
eq(simuladoSemAAnterior(499.54, 0, 561.75, 37.79), 499.54, 'limite usado 0: intacto');
eq(simuladoSemAAnterior(800, 500, 900, 0), 800, 'anterior maior que o usado já não está nele: intacto');
eq(simuladoSemAAnterior(136.94, 136.94, 136.94, 0), 0, 'simulado era só a anterior → 0 (cai no ciclo)');
eq(simuladoSemAAnterior(10050.22, 19601.25, 9679.93, 5493.14), 0, '⚠️ abaixo das compras que vemos no ciclo → 0 (cai no ciclo)');
eq(simuladoSemAAnterior(1000, 5000, 300, 700.5), 700, 'até R$ 1 abaixo do piso ainda vale (arredondamento)');
console.log('  ok');

console.log('── 2. valorExibido de ponta a ponta (caso Ricardo) ──');
// Cartão Itaú: fecha 25, vence 1. Janeiro publicada (fechou 25/12, vence 04/01).
const CARTAO = { id: 'k', of_conta_id: 'of', dia_fechamento: 25, dia_vencimento: 1, saldo: -13923.59, of_limite_usado: 19974.37 };
const JAN = { competencia: '2027-01', total: 6573.64, pago: 0, fechamento: '2026-12-25', vencimento: '2027-01-04' };
const stFev = { fatura: 2765.05, pago: 0, restante: 2765.05,
  ciclo: { ini: '2026-12-26', fim: '2027-01-25', ultimo: '2027-01-25', venc: '2027-02-01', competencia: '2027-02' } };
const deps = (o = {}) => ({
  faturasBanco: async () => [JAN],
  pagamentosDaFatura: async () => [],
  parcelasPrevistas: async (_id, comp) => ({ total: comp === '2027-02' ? 200.68 : 0 }),
  previstasDesde: async () => ({ nesta: 0, depois: 0 }),
  ehMercadoPago: async () => false,
  ...o,
});
{
  const v = await valorExibido(CARTAO, '2027-02', stFev, deps());
  eq(v.fatura, 7349.95, 'regra 1 sozinha: sai a fatura de janeiro (13.923,59 → 7.349,95)');
  eq(v.fonte, 'simulada', 'ainda é o simulado do banco');

  // Regra 2: o sync descartou o simulado → saldo 0 → soma do ciclo + previstas.
  const v2 = await valorExibido({ ...CARTAO, saldo: 0 }, '2027-02', stFev, deps());
  eq(v2.fatura, 2965.73, '⚠️ com o simulado descartado: ciclo 2.765,05 + previstas 200,68');
  eq(v2.fonte, 'ciclo+previstas', 'fonte: ciclo + previstas');

  // Janeiro (publicada) não muda com nada disso.
  const stJan = { fatura: 4816.02, pago: 0, restante: 4816.02,
    ciclo: { ini: '2026-11-26', fim: '2026-12-25', ultimo: '2026-12-25', venc: '2027-01-01', competencia: '2027-01' } };
  for (const saldo of [-13923.59, 0]) {
    const j = await valorExibido({ ...CARTAO, saldo }, '2027-01', stJan, deps());
    eq(j.fatura, 6573.64, `janeiro segue o total publicado (saldo ${saldo})`);
  }

  // Janeiro paga pela Sora: a anterior não está mais em aberto → nada a tirar.
  const pagos = deps({ pagamentosDaFatura: async (_id, comp) => (comp === '2027-01' ? [{ data: '2027-01-03', valor: 6573.64 }] : []) });
  const v3 = await valorExibido({ ...CARTAO, saldo: -7349.95, of_limite_usado: 13400.73 }, '2027-02', stFev, pagos);
  eq(v3.fatura, 7349.95, 'anterior paga: o simulado vale inteiro');

  // Janeiro paga pelo banco (`pago` na fatura publicada).
  const pagaBanco = deps({ faturasBanco: async () => [{ ...JAN, pago: 6573.64 }] });
  const v4 = await valorExibido({ ...CARTAO, saldo: -7349.95, of_limite_usado: 13400.73 }, '2027-02', stFev, pagaBanco);
  eq(v4.fatura, 7349.95, 'paga segundo o banco: o simulado vale inteiro');

  // Mercado Pago: sem limite usado, o simulado não traz a anterior.
  const v5 = await valorExibido({ ...CARTAO, saldo: -3190, of_limite_usado: null }, '2027-02', stFev, deps());
  eq(v5.fatura, 3190, 'sem limite usado (MP): simulado intacto');

  // Defasagem: o simulado líquido fica abaixo das compras do ciclo → ciclo.
  const v6 = await valorExibido({ ...CARTAO, saldo: -6800 }, '2027-02', stFev, deps());
  eq(v6.fonte, 'ciclo+previstas', 'líquido (226,36) abaixo das compras do ciclo → cai no ciclo');
  eq(v6.fatura, 2965.73, 'e mostra ciclo + previstas');

}
console.log('  ok');

console.log('── 3. unbilledForaDoLimite (pura) ──');
const lim = (p, u) => ({ identification_number: p, credit_line_limit_type: 'LIMITE_CREDITO_TOTAL', used_amount: { amount: '100' }, unbilled_amount: { amount: u } });
const tx = (p, post, v, o = {}) => ({ identification_number: p, bill_id: null, bill_post_date: post,
  credit_debit_type: 'DEBITO', brazilian_amount: { amount: String(v) }, ...o });
const bills = [{ bill_closing_date: '2026-11-24' }, { bill_closing_date: '2026-12-25' }];
{
  const limits = [lim('6269', 5680.06), lim('3267', 370.72)];
  const txs = [
    tx('6269', '2027-02-25', 867.08),          // plástico listado: não conta
    tx('2193', '2027-02-25', 136.33),          // ausente, depois do corte: conta
    tx('2193', '2027-03-25', 136.33),
    tx('9141', '2027-01-25', 386.34),          // no corte (25/01): é de fevereiro, não conta
    tx('9141', '2027-02-25', 231.57),
    tx('5947', '2027-02-25', 20, { bill_id: 'b1' }), // já tem fatura: não conta
    tx('0336', '2027-02-25', 24.91, { credit_debit_type: 'CREDITO' }), // crédito: não conta
  ];
  const r = unbilledForaDoLimite(limits, txs, bills);
  eq(r.valor, 504.23, '⚠️ soma só o ausente, sem fatura, depois de fechamento + 1 mês');
  eq(r.plasticos.join(','), '2193,9141', 'plásticos ausentes');

  eq(unbilledForaDoLimite(limits, [tx('6269', '2027-02-25', 867.08)], bills).valor, 0, 'só plástico listado: nada provado');
  eq(unbilledForaDoLimite([...limits, lim(null, 0)], txs, bills).valor, 0, 'limite sem plástico pode cobrir tudo: nada provado');
  eq(unbilledForaDoLimite(limits, [tx('2193', '2027-02-25', 0.9)], bills).valor, 0, 'até R$ 1 não prova nada');
  eq(unbilledForaDoLimite(limits, txs, []).valor, 0, 'sem fechamento conhecido: nada provado');
  eq(unbilledForaDoLimite([], txs, bills).valor, 0, 'sem limits: nada provado');
  const semCampo = [{ identification_number: '6269', used_amount: { amount: '1' } }];
  eq(unbilledForaDoLimite(semCampo, txs, bills).valor, 0, 'banco sem unbilled_amount: não há simulado a desconfiar');
  eq(maisUmMes('2026-12-25'), '2027-01-25', '+1 mês');
  eq(maisUmMes('2027-01-31'), '2027-02-28', '31/01 + 1 mês = 28/02');
  eq(maisUmMes('2028-01-31'), '2028-02-29', 'ano bissexto');
}
console.log('  ok');

console.log(`\n${falhas.length ? `${falhas.length} FALHA(S) ❌` : 'tudo passou ✅'}`);
if (falhas.length) { falhas.forEach((f) => console.log('  · ' + f)); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
