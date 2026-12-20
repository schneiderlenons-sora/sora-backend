// EVAL — quem ainda deve em cada fatura, do jeito que a rota entrega (migration 233).
// Rodar: node evals/parteNaFatura.eval.js   (a comparação com o painel está lá)
const P = require('../src/services/parteNaFatura');
const { montarPessoas } = require('../src/services/divisoesLista');
let ok = 0; const falhas = [];
const eq = (a, b, m) => (JSON.stringify(a) === JSON.stringify(b) ? ok++ : falhas.push(`${m}\n  esperado ${JSON.stringify(b)}\n  veio     ${JSON.stringify(a)}`));
const hoje = '2026-12-12';
const carteiras = [{ id: 'cc', nome: 'Itaú Platinum', tipo: 'Crédito', dia_fechamento: 25, dia_vencimento: 1 }, { id: 'ct', nome: 'Itaú', tipo: 'Corrente' }];
let n = 0;
const tx = (o) => ({ id: `t${++n}`, tipo: 'Gasto', valor: 5000, carteira_nome: 'Itaú Platinum', data: '2026-12-05', ...o });
const linhas = [
  tx({ dividida_com: 'Esposa', parte_outro: 2000 }), tx({ dividida_com: 'esposa', parte_outro: 460 }),
  tx({ dividida_com: 'Mãe', parte_outro: 532 }),
  tx({ dividida_com: 'Esposa', parte_outro: 300, data: '2026-12-28' }),          // outra fatura
  tx({ dividida_com: 'Esposa', parte_outro: 90, carteira_nome: 'Itaú' }),        // gasto de conta
];
const mapa = (acertos) => P.aReceberPorFatura(montarPessoas({ linhas, acertos, carteiras, hoje }));
eq(mapa([]).get('cc:2027-01'), [{ pessoa: 'Esposa', valor: 2460 }, { pessoa: 'Mãe', valor: 532 }], 'soma por pessoa, na fatura certa, sem o gasto de conta');
eq(mapa([]).get('cc:2027-02'), [{ pessoa: 'Esposa', valor: 300 }], 'a fatura seguinte é outra');
const ac = (pessoa, valor) => ({ id: 'a' + valor, pessoa, valor, cartao_id: 'cc', competencia: '2027-01', forma: 'conta', created_at: 'x' });
eq(mapa([ac('Mãe', 532), ac('Esposa', 1000)]).get('cc:2027-01'), [{ pessoa: 'Esposa', valor: 1460 }], 'quem acertou sai, acerto parcial abate');
eq(mapa([ac('Mãe', 532), ac('Esposa', 2460)]).has('cc:2027-01'), false, 'todos acertaram: nada a receber');
eq(P.valorNoPrevisto({ restante: 7700, previstos_minha_parte: true, a_receber: mapa([]).get('cc:2027-01') }), 4708, 'o caso do cliente');
eq(P.valorNoPrevisto({ restante: 7700, a_receber: mapa([]).get('cc:2027-01') }), 7700, 'sem a escolha (ou sem a migration): inteira');
eq(P.aReceberPorFatura([]).size, 0, 'grupo que não divide');
console.log(`parte-na-fatura: ${ok} ok, ${falhas.length} falha(s)`); falhas.forEach((f) => console.log('✗', f)); process.exit(falhas.length ? 1 : 0);
