// =============================================================================
// EVAL: aporte é TRANSFERÊNCIA, não gasto (relato do Fabricio, 24/12/2026).
//
// "Meus aportes aparecem como despesa e inflam o resumo do mês, mas os resgates
// ficam fora." O resgate (creditarConta) já saía com transferencia=true; o
// aporte (debitarConta) saía como Gasto comum. Aqui:
//   §1 a regra de quando o débito é transferência;
//   §2 os 3 caminhos de aporte pedem a marca (investimento novo, aporte, meta);
//   §3 o pote de guardar da divisão da renda continua medindo o aporte.
//
// Rodar: node evals/aporteTransferencia.eval.js
// =============================================================================
const fs = require('fs');
const path = require('path');
const { debitoEhTransferencia } = require('../src/services/contaDebito');
const { aportesForaDoResumo, montarDivisao } = require('../src/services/divisaoRenda');
const { ehTransferencia } = require('../src/services/resumoTransacoes');

const falhas = [];
const ok = (c, m) => { if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`);

// §1 — quando o débito sai marcado.
console.log('§1 regra do débito');
ok(debitoEhTransferencia({ categoria: 'Investimentos', movimentacao: true }), '§1 aporte em investimento é transferência');
ok(debitoEhTransferencia({ categoria: 'Metas', movimentacao: true }), '§1 aporte em meta é transferência');
ok(debitoEhTransferencia({ categoria: 'Fatura' }), '§1 pagamento de fatura continua transferência');
ok(!debitoEhTransferencia({ categoria: 'Moradia' }), '§1 pagar dívida/gasto comum continua gasto');
ok(!debitoEhTransferencia({ categoria: 'Investimentos' }), '§1 sem o pedido explícito, nada muda (só quem chama decide)');
ok(!debitoEhTransferencia({ categoria: 'Investimentos', movimentacao: 'sim' }), '§1 só true vale');
// E a linha marcada sai mesmo do resumo do mês.
if (typeof ehTransferencia === 'function') {
  ok(ehTransferencia({ tipo: 'Gasto', categoria: 'Investimentos', transferencia: true }), '§1 o resumo tira a linha marcada');
  ok(!ehTransferencia({ tipo: 'Gasto', categoria: 'Investimentos', transferencia: false }), '§1 linha antiga sem marca ainda conta (backfill à parte)');
}
console.log('  ok');

// §2 — os caminhos que debitam por aporte pedem a marca.
console.log('§2 caminhos de aporte');
const ler = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const chamadas = (src) => src.split('debitarConta({').slice(1).map((s) => s.slice(0, s.indexOf('})')));
const inv = chamadas(ler('src/routes/investimentos.js'));
eq(inv.length, 2, '§2 investimentos.js tem 2 débitos (cadastro com aporte e aporte)');
ok(inv.every((c) => /movimentacao:\s*true/.test(c)), '§2 os 2 débitos de investimento pedem transferência');
const met = chamadas(ler('src/routes/metas.js'));
eq(met.length, 1, '§2 metas.js tem 1 débito (aporte)');
ok(met.every((c) => /movimentacao:\s*true/.test(c)), '§2 o débito da meta pede transferência');
// Pagar dívida NÃO é aporte: continua gasto.
ok(chamadas(ler('src/routes/dividas.js')).every((c) => !/movimentacao/.test(c)), '§2 dívida não pede a marca');
console.log('  ok');

// §3 — pote de guardar.
console.log('§3 pote de guardar');
const cats = [
  { id: 'i', nome: 'Investimentos', parent_id: null },
  { id: 'cdb', nome: 'CDB', parent_id: 'i' },
  { id: 'l', nome: 'Lazer', parent_id: null },
];
const rows = [
  { tipo: 'Gasto', categoria: 'Investimentos', valor: 500, transferencia: true },   // aporte pela tela
  { tipo: 'Gasto', categoria: 'CDB', valor: 200, transferencia: true },             // subcategoria
  { tipo: 'Gasto', categoria: 'Metas', valor: 100, transferencia: true },           // meta
  { tipo: 'Gasto', categoria: 'Transferências', valor: 900, transferencia: true },  // Pix pra si: fora
  { tipo: 'Gasto', categoria: 'Fatura', valor: 800, transferencia: true }, // fatura: fora
  { tipo: 'Recebimento', categoria: 'Investimentos', valor: 300, transferencia: true }, // resgate: fora
  { tipo: 'Gasto', categoria: 'Investimentos', valor: 50, transferencia: true, ignorar_em: '2026-12-01' }, // "não considerar"
];
const ap = aportesForaDoResumo(rows, cats);
eq(ap.reduce((s, a) => s + a.total, 0), 800, '§3 soma só aportes (500 + 200 + 100)');
ok(!ap.some((a) => /transfer|fatura/i.test(a.categoria)), '§3 Pix pra si e fatura não entram');
const plano = {
  modo: 'valor', base: 'fixa', renda_fixa: 5000,
  potes: [
    { id: 'g', nome: 'Guardar', valor: 1000, tipo: 'guardar', categorias: ['Investimentos', 'Metas'] },
    { id: 'r', nome: 'Gastos do mês', valor: 4000, resto: true, categorias: [] },
  ],
};
const d = montarDivisao({ plano, renda: { receitas: 5000 }, gastos: [{ categoria: 'Lazer', total: 120 }, ...ap], cats });
const guardar = d.potes.find((p) => p.id === 'g');
const resto = d.potes.find((p) => p.id === 'r');
eq(guardar.usado, 800, '§3 o pote de guardar mede os aportes marcados');
eq(resto.usado, 120, '§3 o pote do resto não engole transferência');
console.log('  ok');

if (falhas.length) {
  console.error(`\n✗ ${falhas.length} falha(s):`);
  falhas.forEach((f) => console.error('  ·', f));
  process.exit(1);
}
console.log('\n✓ aporte como transferência: todos os casos passaram');
