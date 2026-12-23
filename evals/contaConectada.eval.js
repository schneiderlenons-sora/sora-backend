// =============================================================================
// EVAL — conta conectada ao Open Finance (pedido do dono, 23/12/2026).
//
// Trava a régua pura que o cron, a quitação e o WhatsApp usam:
//   1. conta com `of_conta_id` = conectada (grafia/caixa não importam);
//   2. conta fixa em conta conectada é SÓ LEMBRETE no cron, seja qual for o
//      modo gravado ('lancar', 'prever', 'nao_lancar');
//   3. conta manual mantém o modo gravado (inclusive o 'prever' antigo);
//   4. o mês "pago sem lançamento" (ajuste 'pago', migration 241) conta como
//      PAGO nas ocorrências (Extrato, a pagar, agenda) e não some como pulado.
//
// Rodar:  node evals/contaConectada.eval.js
// =============================================================================
const { ehConectada, nomeConectado, modoEfetivo, acharCarteira } = require('../src/services/contaConectada');
const { ocorrenciasDeFixas } = require('../src/services/ocorrenciasFixas');

const falhas = [];
const eq = (a, b, m) => { if (a !== b) falhas.push(`${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`); };

const wallets = [
  { nome: 'Nubank', of_conta_id: 'acc-1' },
  { nome: 'Inter', of_conta_id: null },
  { nome: 'Dinheiro' },
];

console.log('── 1. o que é conta conectada ──');
eq(ehConectada(wallets[0]), true, 'of_conta_id preenchido');
eq(ehConectada(wallets[1]), false, 'of_conta_id null');
eq(ehConectada(null), false, 'sem carteira');
eq(nomeConectado(wallets, '  NUBANK '), true, 'grafia/caixa/espaço');
eq(nomeConectado(wallets, 'Nubank Crédito'), false, 'nome parecido NÃO é a mesma conta');
eq(nomeConectado(wallets, null), false, 'sem nome');
eq(acharCarteira(wallets, 'inter')?.nome, 'Inter', 'acha a manual');

console.log('── 2. modo efetivo no cron ──');
for (const m of ['lancar', 'prever', 'nao_lancar', undefined]) {
  eq(modoEfetivo({ carteira: 'Nubank', modo_lancamento: m }, wallets), 'nao_lancar', `⚠️ conectada + ${m}: só lembra`);
}
eq(modoEfetivo({ carteira: 'Inter', modo_lancamento: 'prever' }, wallets), 'prever', 'manual + prever: segue igual (decisão: não converter)');
eq(modoEfetivo({ carteira: 'Inter' }, wallets), 'lancar', 'manual sem modo: lancar');
eq(modoEfetivo({ carteira: null }, wallets), 'lancar', 'sem conta: Dinheiro (manual)');
eq(modoEfetivo({ carteira: 'Nubank', modo_lancamento: 'lancar' }, []), 'lancar', '⚠️ leitura de carteiras falhou: comportamento antigo');

console.log('── 3. ajuste "pago" nas ocorrências ──');
const rec = { id: 'r1', tipo: 'Gasto', valor: 110, dia_vencimento: 10, frequencia: 'mensal', ativa: true };
const base = (ajustes) => ocorrenciasDeFixas({ recorrencias: [rec], vinculadas: [], ajustes }, { de: '2026-12-01', ate: '2026-12-31' });
eq(base([]).length, 1, 'sem ajuste: aberta');
eq(base([])[0]?.estado, 'aberta', 'estado aberta');
const pago = base([{ recorrencia_id: 'r1', competencia: '2026-12', status: 'pago', nova_data: '2026-12-09', novo_valor: 113.85 }]);
eq(pago.length, 1, '⚠️ pago sem lançamento NÃO some (não é pulado)');
eq(pago[0]?.estado, 'paga', '⚠️ e aparece como paga');
eq(base([{ recorrencia_id: 'r1', competencia: '2026-12', status: 'pulado' }]).length, 0, 'pulado continua sumindo');

console.log(`\n${falhas.length ? `${falhas.length} FALHA(S) ❌` : 'tudo passou ✅'}`);
if (falhas.length) { falhas.forEach((x) => console.log('  · ' + x)); process.exit(1); }
