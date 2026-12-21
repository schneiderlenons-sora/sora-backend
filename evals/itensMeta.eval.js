// EVAL — itens do orçamento de uma meta (migration 235, services/itensMeta.js).
// Rodar: node evals/itensMeta.eval.js
const { limparItens, semColunaItens } = require('../src/services/itensMeta');
let ok = 0; const falhas = [];
const eq = (a, b, m) => (JSON.stringify(a) === JSON.stringify(b) ? ok++ : falhas.push(`${m}\n  esperado ${JSON.stringify(b)}\n  veio     ${JSON.stringify(a)}`));

const viagem = limparItens([
  { id: 'a', nome: 'Hospedagem', valor: 2000 }, { id: 'b', nome: ' Refeições ', valor: '800.5' }, { id: 'c', nome: 'Lazer', valor: 500 },
]);
eq(viagem.total, 3300.5, 'o caso do cliente: o orçamento geral é a soma');
eq(viagem.itens.map((i) => i.nome), ['Hospedagem', 'Refeições', 'Lazer'], 'nomes sem espaço sobrando, na ordem');
eq(viagem.itens.map((i) => i.id), ['a', 'b', 'c'], 'ids preservados');

eq(limparItens([{ nome: 'A', valor: 0.1 }, { nome: 'B', valor: 0.2 }]).total, 0.3, 'soma em centavos (sem 0,30000000000000004)');
eq(limparItens([{ nome: 'A', valor: 10.555 }]).itens[0].valor, 10.56, 'valor arredondado ao centavo');
eq(limparItens([{ nome: '', valor: '' }, { nome: 'A', valor: 10 }, { nome: '  ', valor: 0 }]).itens.length, 1, 'linhas vazias somem');
eq(limparItens([]).total, 0, 'sem itens: total zero (a meta usa o valor digitado)');
eq(limparItens([{ nome: 'Passagem', valor: '' }]).itens[0].valor, 0, 'item sem valor ainda vale zero');
eq(limparItens([{ nome: '', valor: 50 }]).erro, 'Dê um nome ao item 1 do orçamento.', 'valor sem nome');
eq(limparItens([{ nome: 'A', valor: -5 }]).erro, 'O valor de "A" não é válido.', 'negativo');
eq(limparItens([{ nome: 'A', valor: 'abc' }]).erro, 'O valor de "A" não é válido.', 'texto no valor');
eq(limparItens(Array.from({ length: 21 }, (_, i) => ({ nome: `I${i}`, valor: 1 }))).erro, 'A meta aceita até 20 itens.', 'itens demais');
eq(limparItens('x').erro, 'A lista de itens não é válida.', 'não é lista');
eq(limparItens([{ id: 'x y', nome: 'A', valor: 1 }, { id: 'x y', nome: 'B', valor: 1 }]).itens.every((i) => /^[A-Za-z0-9_-]+$/.test(i.id)), true, 'id inválido é trocado');
eq(limparItens([{ id: 'k', nome: 'A', valor: 1 }, { id: 'k', nome: 'B', valor: 1 }]).itens[1].id !== 'k', true, 'id repetido é trocado');
eq(limparItens([{ nome: 'x'.repeat(60), valor: 1 }]).itens[0].nome.length, 40, 'nome cortado em 40');

// Propriedade: o total é sempre a soma dos itens gravados, ao centavo.
let rnd = 11; const r = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647);
let quebrou = 0;
for (let k = 0; k < 2000; k++) {
  const lista = Array.from({ length: 1 + Math.floor(r() * 8) }, (_, i) => ({ nome: `I${i}`, valor: Math.round(r() * 1e7) / 100 }));
  const { itens, total } = limparItens(lista);
  const soma = itens.reduce((s, x) => s + Math.round(x.valor * 100), 0) / 100;
  if (total !== soma) quebrou++;
}
eq(quebrou, 0, '2000 listas aleatórias: total = soma dos itens, ao centavo');

eq(semColunaItens({ message: "Could not find the 'itens' column of 'metas' in the schema cache" }), true, 'reconhece a falta da migration');
eq(semColunaItens({ message: 'duplicate key' }), false, 'outro erro não é confundido');

console.log(`itens-meta: ${ok} ok, ${falhas.length} falha(s)`); falhas.forEach((f) => console.log('✗', f)); process.exit(falhas.length ? 1 : 0);
