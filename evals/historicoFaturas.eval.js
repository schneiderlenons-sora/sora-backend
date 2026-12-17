// EVAL: o gráfico "Faturas" usa o valor do card (services/historicoFaturas.js).
// Rodar: npm run eval:historico-faturas
const assert = require('assert');
const { faixaDeOffsets, publicadaPassada } = require('../src/services/historicoFaturas');
let n = 0; const eq = (a, b, m) => { n++; assert.deepStrictEqual(a, b, m); };

eq(faixaDeOffsets(-5, 1), [-5, -4, -3, -2, -1, 0, 1], 'janela do gráfico + a seguinte');
eq(faixaDeOffsets(NaN, NaN), [-5, -4, -3, -2, -1, 0, 1], 'sem parâmetro = a janela padrão');
eq(faixaDeOffsets(-500, 1).length, 8, 'nunca mais que 8 faturas por pedido');
eq(faixaDeOffsets(5, 2), [2], 'de > ate não inverte');
eq(faixaDeOffsets(0, 999).slice(-1), [13], 'teto no futuro');

const F = [
  { competencia: '2026-11', total: 0 }, { competencia: '2026-12', total: '1240.34' },
  { competencia: '2026-10', total: null },
];
eq(publicadaPassada(F, '2026-12', -1), { fatura: 1240.34, do_banco: true }, 'fechada: o total do banco');
eq(publicadaPassada(F, '2026-11', -2), { fatura: 0, do_banco: true }, 'fechada em zero (paga antes) é ZERO, não "sem valor"');
eq(publicadaPassada(F, '2026-10', -3), null, 'publicada sem total: cai na conta do card');
eq(publicadaPassada(F, '2026-12', 0), null, 'a em curso sempre passa pelo valorExibido (tem o restante)');
eq(publicadaPassada([], '2026-12', -1), null, 'cartão manual');
console.log(`historico-faturas: ${n} verificações ok`);
process.exit(0);
