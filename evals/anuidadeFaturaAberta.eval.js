// =============================================================================
// EVAL — três defeitos das faturas QUE VÊM, achados ao medir as compras
// parceladas (15/12/2026):
//   1. anuidade do banco é cobrada mês a mês, não é compra parcelada;
//   2. ciclo que ainda não fechou não empurra linha pra lugar nenhum;
//   3. limite usado não vira "valor da fatura" quando há parcela de fatura
//      seguinte dentro dele.
// Rodar:  npm run eval:anuidade-fatura-aberta
// =============================================================================
const { ehAnuidadeDoCartao } = require('../src/services/anuidade');
const { normalizeTxCartao } = require('../src/services/polpCelcoinSync');
const { projetar } = require('../src/services/parcelasPrevistas');
const { linhasDoCiclo } = require('../src/services/faturaRollover');
const { valorExibido } = require('../src/services/faturaVista');
const { cicloPorCompetencia, competenciaAtual, competenciaVizinha, hojeSP } = require('../src/services/cicloFatura');

const falhas = []; let n = 0;
const ok = (c, m) => { n++; if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`);

(async () => {
  // ── 1. anuidade ──
  for (const d of ['ANUIDADE DIFERENCI08/12', 'ANUIDADE NAC DIFERENCIADA', 'ANUIDADE DIFERENCIADA', 'Anuidade Internacional 2/12']) ok(ehAnuidadeDoCartao(d), `é tarifa do banco: ${d}`);
  for (const d of ['Oab anuidade ', 'Anuidade do Cartão Caixa ', 'Anuidade', 'LOJA X 2/12', '', null]) ok(!ehAnuidadeDoCartao(d), `NÃO é tarifa do banco: ${d}`);
  ok(ehAnuidadeDoCartao('QUALQUER', 'ANUIDADE'), 'fee_type do banco vale');

  const tx = (o) => ({ id: 'x', transaction_name: 'ANUIDADE DIFERENCIADA', amount: 96.25, brazilian_amount: 96.25, credit_debit_type: 'DEBITO', charge_identificator: 8, charge_number: 12, transaction_date_time: '2026-10-05T15:00:00Z', bill_post_date: '2026-10-05', ...o });
  const a = normalizeTxCartao(tx({}), '2026-12-15');
  eq([a.data.slice(0, 10), a.pago, a.parcelaNum, a.redistribuida, a.cobrancaMensal], ['2026-10-05', true, 8, false, true], 'anuidade 8/12 fica no mês em que foi cobrada');
  const b = normalizeTxCartao(tx({ transaction_name: 'LOJA X' }), '2026-12-15');
  eq([b.data.slice(0, 10), b.pago, b.redistribuida, b.cobrancaMensal], ['2027-05-05', false, true, false], 'compra parcelada continua indo pro mês dela');

  const cartao = { id: 'c', dia_fechamento: 10, dia_vencimento: 20 };
  const plano = (description, purchasedAt) => ({ description, amount: 96.25, totalInstallments: 12, purchasedAt });
  eq(projetar([plano('ANUIDADE DIFERENCIADA', '2026-10-05'), plano('ANUIDADE DIFERENCIADA', '2026-11-05')], cartao, '2026-12-15').length, 0, 'anuidade não é projetada');
  ok(projetar([plano('LOJA X', '2026-10-05')], cartao, '2026-12-15').length >= 9, 'compra parcelada segue projetada');

  // O sync DEVOLVE ao mês certo a anuidade que já tinha sido deslocada — e só ela.
  {
    const db = require('path').resolve(__dirname, '../src/db/supabase.js'), sy = require('path').resolve(__dirname, '../src/services/polpCelcoinSync.js');
    const linhas = [
      { id: 'anu', of_tx_id: 'A', grupo_id: 'G', data: '2027-05-05', pago: false, data_travada: false, categoria: 'Minha categoria' },
      { id: 'loja', of_tx_id: 'L', grupo_id: 'G', data: '2027-05-05', pago: false, data_travada: false },
      { id: 'trav', of_tx_id: 'T', grupo_id: 'G', data: '2026-11-20', pago: true, data_travada: true },
    ];
    const from = () => { const fl = []; let patch = null; const api = {
      select: () => api, update: (p) => { patch = p; return api; }, is: () => api,
      eq: (c, v) => { fl.push((r) => r[c] === v); return api; }, in: (c, v) => { fl.push((r) => v.includes(r[c])); return api; },
      then: (r, e) => { const x = linhas.filter((l) => fl.every((g) => g(l))); if (patch) x.forEach((l) => Object.assign(l, patch)); return Promise.resolve({ data: x.map((l) => ({ ...l })), error: null }).then(r, e); } }; return api; };
    const antes = [require.cache[db], require.cache[sy]];
    require.cache[db] = { id: db, filename: db, loaded: true, exports: { from } }; delete require.cache[sy];
    const S2 = require(sy);
    const lote = [tx({ id: 'A' }), tx({ id: 'L', transaction_name: 'LOJA X' }), tx({ id: 'T' })].map((t) => S2.normalizeTxCartao(t, '2026-12-15'));
    eq(await S2.reconciliarParcelas('G', lote), 1, 'só uma linha muda');
    eq([linhas[0].data.slice(0, 10), linhas[0].pago, linhas[0].categoria], ['2026-10-05', true, 'Minha categoria'], 'anuidade volta pro mês cobrado, com a categoria da pessoa');
    eq([linhas[1].data, linhas[2].data], ['2027-05-05', '2026-11-20'], 'compra parcelada e data corrigida à mão ficam como estão');
    eq(await S2.reconciliarParcelas('G', lote), 0, 'rodar de novo não muda nada');
    [require.cache[db], require.cache[sy]] = antes; if (!antes[0]) delete require.cache[db];
  }

  // ── 2. ciclo aberto não empurra (datas relativas a hoje) ──
  const hoje = hojeSP();
  const prox = competenciaVizinha(cartao, competenciaAtual(cartao, hoje), 2);
  const ciclo = cicloPorCompetencia(cartao, prox), ant = cicloPorCompetencia(cartao, competenciaVizinha(cartao, prox, -1));
  const L = (data, post, v) => ({ data, of_bill_post_date: post, valor: v, tipo: 'Gasto', parcela_num: 2 });
  const l = [L(ciclo.ini, ciclo.ini, 10), L(ciclo.fim, null, 90)];
  eq(linhasDoCiclo(l, ciclo, ant, ciclo.ini).length, 2, 'parcela futura sem post_date fica na fatura dela');
  const pas = competenciaVizinha(cartao, competenciaAtual(cartao, hoje), -3);
  const cp = cicloPorCompetencia(cartao, pas), ca = cicloPorCompetencia(cartao, competenciaVizinha(cartao, pas, -1)), cs = cicloPorCompetencia(cartao, competenciaVizinha(cartao, pas, 1));
  const lp = [{ ...L(cp.ini, cp.fim, 10), parcela_num: null }, { ...L(cp.fim, null, 90), parcela_num: null }];
  eq([linhasDoCiclo(lp, cp, ca, cp.fim).length, linhasDoCiclo(lp, cs, cp, cp.fim).length], [1, 1], 'ciclo FECHADO segue empurrando pra seguinte (relato de set/2026)');

  // ── 3. limite usado ──
  const comp = competenciaAtual(cartao);
  const c3 = { ...cartao, of_conta_id: 'x', saldo: -7160.7, of_limite_usado: 7160.7, of_solto_em: null };
  const st = { fatura: 0, pago: 0, restante: 0, ciclo: cicloPorCompetencia(cartao, comp) };
  const ver = (prev, extra = {}, s = st) => valorExibido({ ...c3, ...extra }, comp, s, {
    faturasBanco: async () => [], ehMercadoPago: async () => false, pagamentosDoCartao: async () => [],
    parcelasPrevistas: async () => ({ linhas: [], total: prev.nesta }), previstasDesde: async () => prev,
  });
  eq((await ver({ nesta: 529.15, depois: 6631.55 })).fatura, 529.15, 'parcelas seguintes cabem no usado: não é a fatura');
  eq((await ver({ nesta: 0, depois: 0 })).fatura, 7160.7, 'sem parcela nenhuma: vale o número do banco');
  eq((await ver({ nesta: 7160.77, depois: 0 })).fatura, 7160.7, 'só a parcela desta fatura: vale o número do banco');
  eq((await ver({ nesta: 5000, depois: 5000 })).fatura, 7160.7, 'projeção maior que o usado está velha: vale o banco');
  eq((await ver({ nesta: 529.15, depois: 6631.55 }, { of_limite_usado: 9000 })).fatura, 7160.7, 'simulado diferente do usado: regra não se aplica');

  if (falhas.length) { console.error(`✗ ${falhas.length} falha(s):`); falhas.forEach((f) => console.error('  ·', f)); process.exit(1); }
  console.log(`✓ anuidade, ciclo aberto e limite usado: ${n} casos passaram`);
  process.exit(0);
})();
