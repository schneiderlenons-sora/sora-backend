// =============================================================================
// EVAL das VEZES de uma conta fixa no mês (semanal, "a cada X dias").
// Pedido do dono (23/12/2026): barbeiro R$ 40 quinzenal = R$ 80 no mês, e
// "Paguei" na 1ª deixa "R$ 40 de 80 pagos". Rodar: node evals/vezesDoMes.eval.js
// =============================================================================
const { datasDoMes, estadoDasVezes, resumoDasVezes } = require('../src/services/vezesDoMes');

const falhas = [];
const eq = (a, b, m) => {
  const A = JSON.stringify(a), B = JSON.stringify(b);
  if (A !== B) falhas.push(`${m}\n      esperado: ${B}\n      recebido: ${A}`);
};
const estados = (vs) => vs.map((v) => `${v.data.slice(8)}:${v.estado}`);

const q = { frequencia: 'dias', intervalo_dias: 14, data_inicio: '2027-01-06', valor: 40 };
const sem = { frequencia: 'semanal', dia_semana: 1, valor: 100 };   // segundas

console.log('§1 datas do mês');
eq(datasDoMes(q, '2027-01'), ['2027-01-06', '2027-01-20'], 'quinzenal em janeiro');
eq(datasDoMes(q, '2026-12'), [], 'antes da âncora não cai');
eq(datasDoMes(sem, '2027-03').length, 5, 'março/2027 tem 5 segundas');
eq(datasDoMes({ frequencia: 'mensal', dia_vencimento: 31 }, '2027-02'), ['2027-02-28'], 'mensal também funciona (clamp)');

console.log('§2 sem nada: R$ 80, tudo em aberto');
{
  const vs = estadoDasVezes(q, '2027-01', {});
  eq(estados(vs), ['06:aberta', '20:aberta'], 'duas abertas');
  eq(resumoDasVezes(vs, 40), { total: 80, pago: 0, aberto: 80, nPagas: 0, nContam: 2, nVezes: 2, proxima: '2027-01-06' }, 'resumo');
}

console.log('§3 um pagamento: R$ 40 de 80, próxima é a do dia 20');
{
  const vs = estadoDasVezes(q, '2027-01', { transacoes: [{ id: 't1', pago: true, valor: 40 }] });
  eq(estados(vs), ['06:paga', '20:aberta'], 'a 1ª ficou paga');
  const r = resumoDasVezes(vs, 40);
  eq([r.pago, r.aberto, r.total, r.proxima], [40, 40, 80, '2027-01-20'], '40 de 80');
}

console.log('§4 o pagamento ocupa a vez mais antiga, na ordem de criação');
{
  const vs = estadoDasVezes(q, '2027-01', { transacoes: [
    { id: 'b', pago: true, valor: 42, created_at: '2027-01-21T10:00:00Z' },
    { id: 'a', pago: false, valor: 40, created_at: '2027-01-06T11:00:00Z' },
  ] });
  eq(vs.map((v) => [v.data.slice(8), v.estado, v.transacaoId, v.valor]), [['06', 'lancada', 'a', 40], ['20', 'paga', 'b', 42]], 'pendente do dia 06 + pago depois');
  const r = resumoDasVezes(vs, 40);
  eq([r.pago, r.aberto, r.proxima], [42, 40, '2027-01-06'], 'a pendente segue em aberto e é a próxima a quitar');
}

console.log('§5 pular só uma vez');
{
  const vs = estadoDasVezes(q, '2027-01', { ajustes: [{ competencia: '2027-01-06', status: 'pulado' }] });
  eq(estados(vs), ['06:pulada', '20:aberta'], 'a do dia 06 pulada');
  eq(resumoDasVezes(vs, 40).total, 40, 'pulada não pesa');
  // Pulada não recebe pagamento: ele vai pra próxima aberta.
  const vs2 = estadoDasVezes(q, '2027-01', { transacoes: [{ id: 't', pago: true }], ajustes: [{ competencia: '2027-01-06', status: 'pulado' }] });
  eq(estados(vs2), ['06:pulada', '20:paga'], 'pagamento vai pra do dia 20');
}

console.log('§6 pular o mês inteiro');
{
  const vs = estadoDasVezes(q, '2027-01', { ajustes: [{ competencia: '2027-01', status: 'pulado' }] });
  eq(estados(vs), ['06:pulada', '20:pulada'], 'as duas puladas');
  eq(resumoDasVezes(vs, 40), { total: 0, pago: 0, aberto: 0, nPagas: 0, nContam: 0, nVezes: 2, proxima: null }, 'mês zerado');
  // O que já foi pago antes de pular o mês continua pago.
  const vs2 = estadoDasVezes(q, '2027-01', { transacoes: [{ id: 't', pago: true }], ajustes: [{ competencia: '2027-01', status: 'pulado' }] });
  eq(estados(vs2), ['06:paga', '20:pulada'], 'paga fica paga');
}

console.log('§7 conta conectada: pago sem lançamento por dia; valor ajustado');
{
  const vs = estadoDasVezes(q, '2027-01', { ajustes: [
    { competencia: '2027-01-20', status: 'pago', novo_valor: 45 },
    { competencia: '2027-01-06', status: 'valor', novo_valor: 50 },
  ] });
  eq(vs.map((v) => [v.data.slice(8), v.estado, v.valor, v.semLancamento]), [['06', 'aberta', 50, false], ['20', 'paga', 45, true]], 'estados');
  eq(resumoDasVezes(vs, 40), { total: 95, pago: 45, aberto: 50, nPagas: 1, nContam: 2, nVezes: 2, proxima: '2027-01-06' }, 'valores');
}

console.log('§8 bordas');
{
  // Ajuste de outro mês ou de dia em que a conta não cai: ignorado.
  const vs = estadoDasVezes(q, '2027-01', { ajustes: [
    { competencia: '2027-02-03', status: 'pulado' }, { competencia: '2027-01-07', status: 'pulado' },
  ] });
  eq(estados(vs), ['06:aberta', '20:aberta'], 'ajustes de fora não valem');
  // Mais pagamentos que vezes: a sobra não inventa vez.
  const vs2 = estadoDasVezes(q, '2027-01', { transacoes: [{ id: 1 }, { id: 2 }, { id: 3 }] });
  eq(estados(vs2), ['06:paga', '20:paga'], 'sobra ignorada');
  // `pago` ausente (leitura só do vínculo) conta como pago.
  eq(estadoDasVezes(q, '2027-01', { transacoes: [{}] })[0].estado, 'paga', 'sem pago = paga');
  eq(estadoDasVezes(q, '', {}), [], 'sem competência');
}

console.log('§9 widget: as vezes resolvidas não "vêm mais" no mês');
{
  const { previstosRestantesDoMes } = require('../src/services/aindaVemMes');
  const agora = new Date('2027-01-05T15:00:00Z');   // 05/01 em São Paulo
  const rec = { id: 'r', tipo: 'Gasto', valor: 40, ativa: true, ...q, dia_vencimento: null };
  const total = (extra) => { const l = previstosRestantesDoMes({ recorrencias: [{ ...rec, ...extra }], agora }); return l.length ? l[0] : null; };
  eq(total({})?.vezes, 2, 'sem nada: as duas vezes vêm');
  eq(total({ vezes_no_mes: [{ data: '2027-01-06', estado: 'paga' }, { data: '2027-01-20', estado: 'aberta' }] })?.vezes, 1, 'a do dia 06 paga: só 1 vem');
  eq(total({ vezes_no_mes: [{ data: '2027-01-06', estado: 'lancada' }, { data: '2027-01-20', estado: 'pulada' }] }), null, 'as duas resolvidas: nada vem');
  eq(total({ vezes_no_mes: [{ data: '2027-01-04', estado: 'paga' }] })?.vezes, 2, 'vez de antes de hoje não desconta do que vem');
}

console.log('');
if (falhas.length) {
  console.error(`✗ ${falhas.length} falha(s):`);
  falhas.forEach((f) => console.error('  ·', f));
  process.exit(1);
}
console.log('✓ vezes do mês: todos os casos passaram');
