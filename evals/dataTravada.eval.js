// =============================================================================
// EVAL — o que o sync NÃO pode desfazer e a marcação que ele TEM de acompanhar
// (relato do Breno, 14/12/2026, Mercado Pago).
//
// 1. Data editada à mão numa linha do banco fica travada (services/dataTravada.js)
//    e a reconciliação de parcelas não a reescreve.
// 2. A fatura conferida pelo limite (marcaDoBanco.js) com a marcação CONGELADA
//    × a marcação ATUAL do banco, no caso real do relato.
//
// Rodar:  npm run eval:data-travada
// =============================================================================
const { travarSeMudouData, faltaColunaTravada, semTrava } = require('../src/services/dataTravada');
const { patchReconciliacaoParcela } = require('../src/services/polpCelcoinSync');
const { faturaConferidaPeloLimite } = require('../src/services/marcaDoBanco');

const falhas = [];
const ok = (c, m) => { if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`);

console.log('── 1. a trava da data ──');
{
  const doBanco = { id: 'x', data: '2027-02-04', of_tx_id: 'OF1' };
  eq(travarSeMudouData(doBanco, { data: '2027-01-04' }), { data: '2027-01-04', data_travada: true }, 'mudou a data de linha do banco: trava');
  eq(travarSeMudouData(doBanco, { data: '2027-01-04T12:00:00' }), { data: '2027-01-04T12:00:00', data_travada: true }, 'data com hora também trava');
  eq(travarSeMudouData(doBanco, { data: '2027-02-04', categoria: 'Uber' }), { data: '2027-02-04', categoria: 'Uber' }, 'o formulário manda a MESMA data: não trava');
  eq(travarSeMudouData(doBanco, { categoria: 'Uber' }), { categoria: 'Uber' }, 'sem data no patch: não trava');
  eq(travarSeMudouData({ data: '2027-02-04' }, { data: '2027-01-04' }), { data: '2027-01-04' }, 'linha manual (sem of_tx_id): o sync nunca a toca, não trava');
  eq(travarSeMudouData(null, { data: '2027-01-04' }), { data: '2027-01-04' }, 'sem a linha de antes: patch intacto');
  eq(travarSeMudouData(doBanco, { data: 'lixo' }), { data: 'lixo' }, 'data inválida: não trava');
  ok(faltaColunaTravada({ message: 'column "data_travada" of relation "transacoes" does not exist' }) && !faltaColunaTravada({ message: 'outro erro' }) && !faltaColunaTravada(null), 'reconhece só o erro da coluna ausente');
  eq(semTrava({ data: '2027-01-04', data_travada: true }), { data: '2027-01-04' }, 'semTrava tira só a trava');

  // O sync: a parcela 3/6 calculada pra 04/02; a pessoa a moveu pra 04/01.
  const calculada = { data: '2027-02-04', pago: false, parcelaNum: 3, parcelaTotal: 6, parcelaGrupo: 'G' };
  ok(patchReconciliacaoParcela({ data: '2027-01-04', pago: false }, calculada) !== null, 'SEM a trava o sync reescreveria (o defeito do relato)');
  eq(patchReconciliacaoParcela({ data: '2027-01-04', pago: false, data_travada: true }, calculada), null, 'COM a trava o sync não mexe');
}
console.log('  ok');

console.log('── 2. fatura conferida: marcação congelada × atual (MP do relato) ──');
{
  // Linhas SEM bill_id do cartão, como no banco de dados em 14/12/2026.
  const G = (v, fc, observacao = 'COMPRA') => ({ tipo: 'Gasto', valor: v, of_bill_forecast: fc, observacao });
  const C = (v, fc, observacao, categoria = 'Reembolso') => ({ tipo: 'Recebimento', valor: v, of_bill_forecast: fc, observacao, categoria });
  const comuns = [
    G(4.5, '2027-01'), G(25.9, '2027-01'), G(5.52, '2027-01'), G(19.95, '2027-01'), G(7.95, '2027-01'),
    G(20.23, '2027-01'), G(10.86, '2027-01'), G(25.78, '2027-01'), G(50.67, '2027-01'), G(150, '2027-01'),
    C(51.85, '2027-01', 'MERCADOLIVRE*MERCADOLI'), C(27.28, '2027-01', 'MERCADOLIVRE*MERCADOLIVRE'),
    C(1240.34, '2027-01', 'Pagamento da fatura', 'Pagamento Cartão de Credito'),
    G(5.49, '2027-02'), G(19.94, '2027-02'), G(20.23, '2027-02'), G(10.86, '2027-02'), G(150, '2027-02'), G(25.78, '2027-02'),
    G(19.94, '2027-03'), G(5.49, '2027-03'), G(19.94, '2027-04'), G(5.49, '2027-04'),
  ];
  // Congelada: a corrida de 31,00 em 2026-12 e a compra de 12,39 espalhada mês a mês.
  const congelada = [...comuns, G(31, '2026-12'), G(12.39, '2027-01'), G(12.39, '2027-02'), G(12.39, '2027-03'), G(12.39, '2027-04'), G(12.39, '2027-05')];
  // Atual (o que o banco diz hoje): a corrida em 2027-01; 12,39 de 2/6 a 5/6 em 2027-01, 6/6 em 2027-02.
  const atual = [...comuns, G(31, '2027-01'), G(12.39, '2027-01'), G(12.39, '2027-01'), G(12.39, '2027-01'), G(12.39, '2027-01'), G(12.39, '2027-02')];
  const usados = [618.34];
  const abertas = (ls) => ls.filter((t) => t.of_bill_forecast >= '2027-01');
  eq(faturaConferidaPeloLimite({ linhas: abertas(congelada), competencia: '2027-01', usados }), null, 'congelada: não confere (a tela caía no limite usado, 618,34)');
  const conf = faturaConferidaPeloLimite({ linhas: abertas(atual), competencia: '2027-01', usados });
  eq(conf && conf.valor, 322.79, 'atual: confere AO CENTAVO com o limite e a fatura aberta é 322,79');
  eq(conf && conf.futuras, 295.55, 'o resto (fev–mai) fica fora da fatura aberta');
}
console.log('  ok');

console.log('');
if (falhas.length) {
  console.error(`✗ ${falhas.length} falha(s):`);
  falhas.forEach((f) => console.error('  ·', f));
  process.exit(1);
}
console.log('✓ data travada e marcação do banco: todos os casos passaram');
