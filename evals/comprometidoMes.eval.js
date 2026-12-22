// =============================================================================
// "Já comprometido no mês que vem" (services/comprometidoMes.js).
//
//   §1 só entra o que vence NO mês; soma por origem bate com o total;
//   §2 fatura quitada/zerada/negativa não entra; aberta vai marcada;
//   §3 sem valor fica fora do total e é contado; fatura em outra moeda converte,
//      e sem câmbio fica fora do total (nunca somada como se fosse da base);
//   §4 conta fixa num cartão NÃO entra como fixa (vai pela fatura);
//   §5 ordem por data, fatura antes das outras no mesmo dia.
//
// Rodar: node evals/comprometidoMes.eval.js
// =============================================================================
const { resumirComprometido, semFixasDeCartao, mesSeguinte, ultimoDiaDoMes } = require('../src/services/comprometidoMes');

const falhas = [];
let total = 0;
const ok = (c, msg) => { total += 1; if (!c) falhas.push(msg); };

const MES = '2027-01';
const r1 = resumirComprometido([
  { data: '2027-01-10', descricao: 'Fatura Nubank', origem: 'fatura', valor: 1234.56, moeda: 'BRL', aberta: true, fecha: '2027-01-03' },
  { data: '2027-01-05', descricao: 'Aluguel', origem: 'fixa', valor: 1500 },
  { data: '2027-01-15', descricao: 'Empréstimo', origem: 'divida', valor: 300.1, detalhe: 'parcela 3/10' },
  { data: '2027-01-20', descricao: 'IPVA', origem: 'agendado', valor: 800 },
  { data: '2027-02-01', descricao: 'Fora do mês', origem: 'fixa', valor: 999 },
  { data: '2026-12-30', descricao: 'Antes do mês', origem: 'fixa', valor: 999 },
], { mes: MES, base: 'BRL' });

// §1
ok(r1.total === 3834.66, `§1 total ${r1.total}`);
ok(r1.itens.length === 4, `§1 itens ${r1.itens.length}`);
const soma = Object.values(r1.por_origem).reduce((s, v) => s + v, 0);
ok(Math.abs(soma - r1.total) < 0.005, '§1 por_origem soma o total');
ok(r1.por_origem.fatura === 1234.56 && r1.por_origem.fixa === 1500 && r1.por_origem.divida === 300.1 && r1.por_origem.agendado === 800, '§1 por origem');

// §2
ok(r1.faturas_abertas === 1 && r1.itens.find((i) => i.origem === 'fatura').fecha === '2027-01-03', '§2 aberta marcada com o fechamento');
const r2 = resumirComprometido([
  { data: '2027-01-10', descricao: 'Fatura zerada', origem: 'fatura', valor: 0 },
  { data: '2027-01-10', descricao: 'Fatura com estorno', origem: 'fatura', valor: -50 },
  { data: '2027-01-10', descricao: 'Fatura fechada', origem: 'fatura', valor: 100, aberta: false },
], { mes: MES, base: 'BRL' });
ok(r2.itens.length === 1 && r2.total === 100, `§2 zerada/negativa fora (${r2.itens.length})`);
ok(r2.faturas_abertas === 0 && !('aberta' in r2.itens[0]), '§2 fechada não é aberta');

// §3
const r3 = resumirComprometido([
  { data: '2027-01-08', descricao: 'Luz', origem: 'fixa', valor: null, variavel: true },
  { data: '2027-01-12', descricao: 'Fatura USD', origem: 'fatura', valor: 100, moeda: 'USD' },
  { data: '2027-01-12', descricao: 'Fatura EUR', origem: 'fatura', valor: 100, moeda: 'EUR' },
  { data: '2027-01-12', descricao: 'Fatura em real', origem: 'fatura', valor: 10, moeda: 'brl' },
], { mes: MES, base: 'BRL', paraBase: (v, m) => (m === 'USD' ? v * 5.5 : null) });
ok(r3.sem_valor === 1, '§3 sem valor contado');
ok(r3.sem_cambio === 1, '§3 sem câmbio contado');
ok(r3.total === 560, `§3 total só com o que converte (${r3.total})`);
const usd = r3.itens.find((i) => i.descricao === 'Fatura USD');
ok(usd.valor === 550 && usd.valor_moeda === 100 && usd.moeda === 'USD', '§3 guarda o valor original');
ok(r3.itens.find((i) => i.descricao === 'Fatura EUR').valor === null, '§3 sem câmbio fica sem valor');
ok(!('moeda' in r3.itens.find((i) => i.descricao === 'Fatura em real')), '§3 moeda da base em minúscula não é "fora"');
ok(r3.itens.find((i) => i.descricao === 'Luz').variavel === true, '§3 variável marcada');

// §4
const fixas = semFixasDeCartao(
  [{ id: 1, carteira: 'Nubank ' }, { id: 2, carteira: 'Itaú' }, { id: 3, carteira: null }, { id: 4, carteira: 'nubank' }],
  [{ nome: 'Nubank' }],
);
ok(fixas.map((r) => r.id).join(',') === '2,3', `§4 fixa no cartão sai (${fixas.map((r) => r.id)})`);
ok(semFixasDeCartao([{ id: 1, carteira: 'X' }], []).length === 1, '§4 sem cartão nada sai');

// §5
ok(r1.itens.map((i) => i.descricao).join('|') === 'Aluguel|Fatura Nubank|Empréstimo|IPVA', `§5 ordem ${r1.itens.map((i) => i.descricao)}`);
const r5 = resumirComprometido([
  { data: '2027-01-10', descricao: 'Aluguel', origem: 'fixa', valor: 1 },
  { data: '2027-01-10', descricao: 'Fatura', origem: 'fatura', valor: 1 },
], { mes: MES, base: 'BRL' });
ok(r5.itens[0].origem === 'fatura', '§5 fatura primeiro no mesmo dia');

// datas
ok(mesSeguinte('2026-12') === '2027-01' && mesSeguinte('2027-01') === '2027-02', 'mesSeguinte');
ok(ultimoDiaDoMes('2027-02') === '2027-02-28' && ultimoDiaDoMes('2028-02') === '2028-02-29', 'ultimoDiaDoMes');
ok(resumirComprometido([], { mes: MES }).total === 0, 'vazio');

if (falhas.length) {
  console.log(`❌ comprometidoMes: ${falhas.length} de ${total} falharam`);
  falhas.forEach((f) => console.log('  -', f));
  process.exit(1);
}
console.log(`✅ comprometidoMes: ${total} ok`);
