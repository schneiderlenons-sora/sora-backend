// =============================================================================
// EVAL: frase com valor em dinheiro não vai pro Grow (lista de compras).
//
// ESCRITO A PARTIR DE UM BUG REAL (Ademir, 30/12/2026): por áudio, "compra no
// cartão elite, parada obrigatória lanches, 40 reais" virou o item "lanche" na
// lista de compras, e "compra na farmácia satélite, 10 reais e 90, remédio pra
// pressão" virou "médico-pressão". Nenhum gasto foi lançado.
//
// Rodar:  node evals/valorNaFrase.eval.js
// =============================================================================
const { temValorEmDinheiro } = require('../src/services/valorNaFrase');

let n = 0, f = 0;
const ok = (t, c) => { n++; if (!c) { f++; console.log('✗', t); } };

const comValor = [
  'compra no cartão elite, parada obrigatória lanches, 40 reais',
  'Compra na farmácia Satélite, 10 reais e 90, remédio pra pressão.',
  'paguei R$ 25,90 no uber',
  'r$40 mercado',
  'gastei 2 mil reais no conserto',
  'lanche 15 conto',
  'quarenta reais de gasolina',
  'recebi 1.500 reais do freela',
  'almoço 32,50 reais',
];
const semValor = [
  'comprar pão, leite e café',
  'tô precisando comprar 2 caixas de leite',
  'fiz academia',
  'me sinto bem',
  'marca dentista dia 10 às 15h',
  'tarefa ligar pro contador',
  'o real problema é o sono',
  'lista de compras',
  'tomei 3 copos de água',
  'novo hábito ler 10 páginas',
];

for (const m of comValor) ok(`com valor: ${m}`, temValorEmDinheiro(m));
for (const m of semValor) ok(`sem valor: ${m}`, !temValorEmDinheiro(m));
ok('vazio', !temValorEmDinheiro('') && !temValorEmDinheiro(null));

console.log(`${n} verificações · ${f ? `${f} FALHAS` : 'todas ok'}`);
if (f) process.exit(1);
