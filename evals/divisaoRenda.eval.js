// EVAL — divisão da renda em potes (migration 234, services/divisaoRenda.js).
// Rodar: node evals/divisaoRenda.eval.js
const D = require('../src/services/divisaoRenda');
let ok = 0; const falhas = [];
const eq = (a, b, m) => (JSON.stringify(a) === JSON.stringify(b) ? ok++ : falhas.push(`${m}\n  esperado ${JSON.stringify(b)}\n  veio     ${JSON.stringify(a)}`));

// ── O pedido do cliente ─────────────────────────────────────────────────────
const pote = (id, nome, valor, o = {}) => ({ id, nome, valor, tipo: 'gasto', categorias: [], ...o });
const doCliente = {
  modo: 'pct', base: 'automatica',
  potes: [
    pote('mes', 'Gastos do mês', 50, { categorias: ['Moradia', 'Alimentação', 'Lazer', 'Transporte'] }),
    pote('via', 'Viagem', 15, { categorias: ['Viagem'] }),
    pote('inv', 'Investimentos', 20, { tipo: 'guardar', categorias: ['Investimentos'] }),
    pote('pou', 'Poupança', 10, { tipo: 'guardar', categorias: ['Metas'] }),
    pote('imp', 'Imprevistos', 5, { resto: true }),
  ],
};
const limpo = D.limparPlano(doCliente);
eq(limpo.erro, undefined, 'o plano do cliente é aceito');
eq(limpo.plano.potes.map((p) => p.id), ['mes', 'via', 'inv', 'pou', 'imp'], 'ids preservados, na ordem');

// Taxonomia: Viagem e Cinema são filhas de Lazer; Mercado é filha de Alimentação.
const cats = [
  { id: 1, nome: '🎮 Lazer' }, { id: 2, nome: 'Viagem', parent_id: 1 }, { id: 3, nome: 'Cinema', parent_id: 1 },
  { id: 4, nome: 'Alimentação' }, { id: 5, nome: 'Mercado', parent_id: 4 }, { id: 6, nome: 'Saúde' },
];
const gastos = [
  { categoria: 'Mercado', total: 900 }, { categoria: 'alimentacao', total: 100 },
  { categoria: 'Viagem', total: 1600 }, { categoria: 'Cinema', total: 80 },
  { categoria: 'Investimentos', total: 2000 }, { categoria: 'Metas', total: 300 },
  { categoria: 'Saúde', total: 250 },
];
const div = D.montarDivisao({ plano: limpo.plano, renda: { receitas: 8000, aReceber: 2000 }, gastos, cats });
eq(div.renda.valor, 10000, 'renda automática = receitas do mês + receitas fixas que ainda vêm');
eq(div.potes.map((p) => p.planejado), [5000, 1500, 2000, 1000, 500], 'cada pote recebe a sua porcentagem');
eq(div.distribuido, 10000, 'a soma dos potes fecha a renda');
eq(div.sem_pote, 0, '100% distribuído: nada sem pote');
eq(div.potes.map((p) => p.usado), [1080, 1600, 2000, 300, 250],
  'Viagem vai pro próprio pote (mais específico vence); Cinema e Mercado sobem pra mãe; Saúde cai no resto');
eq(div.potes[1].restante, -100, 'pote estourado fica negativo');
eq(div.potes[1].pct_usado, 106.7, 'percentual usado com uma casa');
eq(div.fora.total, 0, 'com pote de resto, nada fica fora');
eq(div.potes[0].detalhe[0], { categoria: 'Mercado', total: 900 }, 'detalhe do pote, maior primeiro');

// Sem pote de resto, o que não tem dono aparece como "fora dos potes".
const semResto = D.limparPlano({ ...doCliente, potes: doCliente.potes.map((p) => (p.id === 'imp' ? { ...p, resto: false } : p)) }).plano;
const d2 = D.montarDivisao({ plano: semResto, renda: { receitas: 10000 }, gastos, cats });
eq(d2.fora, { total: 250, categorias: [{ categoria: 'Saúde', total: 250 }] }, 'sem resto: Saúde fica fora');

// ── Validação ───────────────────────────────────────────────────────────────
const comValores = (...vs) => ({ modo: 'pct', potes: vs.map((v, i) => pote(`p${i}`, `Pote ${i}`, v)) });
eq(D.limparPlano(comValores(50, 45)).erro, 'Faltam 5% para fechar 100%.', 'soma 95%');
eq(D.limparPlano(comValores(60, 45)).erro, 'A soma passou 5% de 100%.', 'soma 105%');
eq(D.limparPlano(comValores(33.33, 33.33, 33.34)).erro, undefined, 'decimais que fecham 100% passam');
eq(D.limparPlano(comValores(33.3, 33.3, 33.3)).erro, 'Faltam 0,1% para fechar 100%.', 'decimal em vírgula na mensagem');
eq(D.limparPlano({ ...comValores(50, 50), potes: [pote('a', 'A', 50, { categorias: ['Lazer'] }), pote('b', 'B', 50, { categorias: ['🎮 lazer'] })] }).erro,
  '"🎮 lazer" está em dois potes ("A" e "B"). Deixe em um só.', 'mesma categoria em dois potes (emoji e caixa não enganam)');
eq(D.limparPlano({ modo: 'pct', potes: [pote('a', 'A', 100, { categorias: ['Lazer', 'lazer', ' Lazer '] })] }).plano.potes[0].categorias,
  ['Lazer'], 'repetida no mesmo pote só some');
eq(D.limparPlano({ modo: 'pct', potes: [pote('a', 'A', 50, { resto: true }), pote('b', 'B', 50, { resto: true })] }).erro,
  'Só um pote pode receber o resto dos gastos.', 'dois potes de resto');
eq(D.limparPlano({ modo: 'pct', potes: [pote('a', 'A', 100, { tipo: 'guardar', resto: true })] }).plano.potes[0].resto,
  false, 'pote de guardar não recebe resto de gasto');
eq(D.limparPlano({ modo: 'pct', base: 'fixa', potes: [pote('a', 'A', 100)] }).erro,
  'Digite a renda do mês para usar um valor fixo.', 'renda fixa sem valor');
eq(D.limparPlano({ modo: 'valor', potes: [pote('a', 'A', 0)] }).erro, 'Coloque um valor em pelo menos um pote.', 'modo valor zerado');
eq(D.limparPlano({ modo: 'pct', potes: [] }).erro, 'Crie pelo menos um pote.', 'sem potes');
eq(D.limparPlano({ modo: 'pct', potes: Array.from({ length: 13 }, (_, i) => pote(`p${i}`, 'x', 1)) }).erro,
  'O plano aceita até 12 potes.', 'potes demais');
eq(D.limparPlano({ modo: 'pct', potes: [pote('a', '  ', 100)] }).erro, 'Dê um nome ao pote 1.', 'nome vazio');
eq(D.limparPlano({ modo: 'pct', potes: [pote('a', 'A', 120)] }).erro, 'O pote "A" passa de 100%.', 'pote acima de 100%');
eq(D.limparPlano({ modo: 'pct', potes: [pote('a', 'A', -1)] }).erro, 'O valor do pote "A" não é válido.', 'valor negativo');
eq(D.limparPlano({ modo: 'pct', potes: [pote('x y', 'A', 50), pote('x y', 'B', 50)] }).plano.potes.every((p) => /^[A-Za-z0-9_-]+$/.test(p.id)),
  true, 'id inválido é trocado');
eq(D.limparPlano({ modo: 'pct', potes: [pote('a', 'A', 100, { cor: 'red;x', icone: '<b>' })] }).plano.potes[0].cor, null, 'cor só em hex');

// ── Modo valor e renda fixa ─────────────────────────────────────────────────
const emValor = D.limparPlano({ modo: 'valor', base: 'fixa', renda_fixa: '10000', potes: [pote('a', 'A', 3000), pote('b', 'B', 2000.555)] }).plano;
const d3 = D.montarDivisao({ plano: emValor, renda: { receitas: 99999, aReceber: 5 }, gastos: [], cats: [] });
eq(d3.renda.valor, 10000, 'renda fixa ignora as receitas lançadas');
eq(d3.potes.map((p) => p.planejado), [3000, 2000.56], 'modo valor: o pote é o próprio valor');
eq(d3.sem_pote, 4999.44, 'modo valor: mostra a renda que ficou sem pote');
eq(d3.potes.map((p) => p.pct_renda), [30, 20.01], 'quanto cada valor é da renda');

const d4 = D.montarDivisao({ plano: limpo.plano, renda: { receitas: 0, aReceber: 0 }, gastos: [{ categoria: 'Viagem', total: 50 }], cats });
eq(d4.potes[1].planejado, 0, 'sem renda nenhuma, o pote vale zero');
eq(d4.potes[1].pct_usado, 100, 'gasto num pote de zero mostra cheio, não infinito');
eq(d4.potes[1].pct_renda, 15, 'sem renda, a porcentagem do plano continua aparecendo');

// ── Alerta: 80% e 100%, uma vez por nível ───────────────────────────────────
const p = (usado, o = {}) => ({ tipo: 'gasto', planejado: 1000, usado, ...o });
eq(D.nivelParaAvisar(p(799), undefined), null, '79,9%: ainda não');
eq(D.nivelParaAvisar(p(800), undefined), 80, '80%: avisa');
eq(D.nivelParaAvisar(p(900), 80), null, '80% já avisado');
eq(D.nivelParaAvisar(p(1300), 80), 100, 'passou de 100%: avisa de novo');
eq(D.nivelParaAvisar(p(1300), undefined), 100, 'pulou direto pra 100%: um aviso só, o de 100');
eq(D.nivelParaAvisar(p(1300), 100), null, '100% já avisado');
eq(D.nivelParaAvisar(p(5000, { tipo: 'guardar' }), undefined), null, 'guardar não avisa (encher é bom)');
eq(D.nivelParaAvisar(p(50, { planejado: 0 }), undefined), null, 'pote de zero não avisa');

// ── Propriedade: nenhum gasto some nem conta duas vezes ─────────────────────
let rnd = 7; const r = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647);
const nomes = ['Lazer', 'Viagem', 'Cinema', 'Alimentação', 'Mercado', 'Saúde', 'Outros', 'Investimentos', 'Pet'];
let quebrou = 0;
for (let i = 0; i < 3000; i++) {
  const potes = [];
  const livres = [...nomes];
  const n = 1 + Math.floor(r() * 4);
  for (let k = 0; k < n; k++) {
    const minhas = livres.filter(() => r() < 0.3);
    minhas.forEach((c) => livres.splice(livres.indexOf(c), 1));
    potes.push(pote(`p${k}`, `P${k}`, 100 / n, { categorias: minhas, resto: k === 0 && r() < 0.5 }));
  }
  const gs = nomes.filter(() => r() < 0.7).map((c) => ({ categoria: c, total: Math.round(r() * 100000) / 100 }));
  const dd = D.distribuirGastos({ potes, gastos: gs, cats });
  const soma = Object.values(dd.usado).reduce((s, v) => s + v, 0) + dd.fora.total;
  const total = gs.reduce((s, g) => s + g.total, 0);
  if (Math.abs(soma - total) > 0.011) quebrou++;
}
eq(quebrou, 0, '3000 planos aleatórios: potes + fora = total gasto');

console.log(`divisao-renda: ${ok} ok, ${falhas.length} falha(s)`); falhas.forEach((f) => console.log('✗', f)); process.exit(falhas.length ? 1 : 0);
