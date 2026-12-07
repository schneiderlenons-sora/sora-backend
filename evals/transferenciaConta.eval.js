// EVAL: transferência entre contas (as DUAS pontas) e a conta citada no WhatsApp.
// Relatos do Tiago, 06/12/2026. Sem banco. Rodar: npm run eval:transferencia-conta
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso';
const T = require('../src/services/transferenciaConta');
const { contaCitada } = require('../src/services/contaCitada');
const { carteiraDoExtrato, movimentosDaConta } = require('../src/handlers/extratoConta');

const falhas = []; let n = 0;
const eq = (a, b, m) => { n++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m}: esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)}`); };
const W = [['PagBank Empresa', 'Corrente'], ['Nubank Pessoal Crédito', 'Crédito'], ['Caixa em dinheiro', 'Dinheiro'],
  ['Nubank Empresa', 'Corrente'], ['Neon', 'Corrente'], ['Nubank Empresa Crédito', 'Crédito'], ['Neon Crédito', 'Crédito'],
  ['C6', 'Corrente'], ['C6 Crédito', 'Crédito'], ['Inter', 'Corrente'], ['Inter Crédito', 'Crédito'], ['Nubank Pessoal', 'Corrente'],
].map(([nome, tipo]) => ({ id: nome, nome, tipo }));
const tx = (x = {}) => ({ tipo: 'Transferência', valor: 50, pago: true, carteira_nome: 'Nubank Empresa', observacao: 'Nubank Empresa → C6', transferencia: true, ...x });
const d = (a, b, w = W) => Object.fromEntries(T.ajustesDaTransferencia(a, b, w).map((x) => [x.carteira.id, x.delta]));

(async () => {
  // 1. Excluir devolve à origem e tira do destino
  eq(d(tx(), null), { 'Nubank Empresa': 50, C6: -50 }, '1 excluir');
  eq(d(tx({ observacao: 'Nubank Empresa → Conta Excluída' }), null), { 'Nubank Empresa': 50 }, '1 destino não existe mais');
  eq(d(tx({ carteira_nome: 'C6' }), null), {}, '1 origem = destino se anula');
  eq(d(tx({ tipo: 'Gasto' }), null), {}, '1 pagamento de fatura não passa aqui');
  eq(d(tx({ valor: 110, valor_moeda: 200 }), null), { 'Nubank Empresa': 200, C6: -200 }, '1 usa o valor nativo');
  // 2. Editar
  eq(d(tx(), tx({ valor: 80 })), { 'Nubank Empresa': -30, C6: 30 }, '2 valor 50 para 80');
  eq(d(tx(), tx({ carteira_nome: 'Neon' })), { 'Nubank Empresa': 50, Neon: -50 }, '2 troca a origem');
  eq(d(tx(), tx({ data: 'x' })), {}, '2 só a data não mexe em saldo');
  eq(T.patchDaTransferencia(tx(), { tipo: 'Gasto', pago: false, valor: 50, observacao: 'Nubank Empresa → C6' }),
    { tipo: 'Transferência', pago: true, valor: 50, observacao: 'Nubank Empresa → C6' }, '2 formulário não vira gasto');
  const nota = T.patchDaTransferencia(tx(), { observacao: 'reserva' }).observacao;
  eq(nota, 'Nubank Empresa → C6 · reserva', '2 descrição vira nota');
  eq(T.destinoDaTransferencia(nota, W)?.id, 'C6', '2 destino achado com nota');
  eq(T.patchDaTransferencia(tx({ observacao: nota }), { observacao: nota }).observacao, nota, '2 nota não duplica');
  // 3. Destino: nome inteiro, nunca pedaço
  eq(T.destinoDaTransferencia('X → C6 Crédito', W)?.id, 'C6 Crédito', '3 cartão');
  eq(T.destinoDaTransferencia('X → C6 Bank', W), null, '3 parecido não serve');
  // 4. Renomear
  eq(T.renomearNaRota('A → C6', 'C6', 'C6 Novo'), 'A → C6 Novo', '4 destino');
  eq(T.renomearNaRota('C6 → A · x', 'a', 'B'), 'C6 → B · x', '4 com nota');
  eq(T.renomearNaRota('A → C6 Crédito', 'C6', 'Z'), 'A → C6 Crédito', '4 outra conta fica');

  // 5. Conta citada no zap
  const c = async (dito, w = W) => { const r = await contaCitada('g', dito, w); return r.conta ? r.conta.nome : r.duvida.map((x) => x.nome); };
  for (const [dito, quer] of [['nubank empresa', 'Nubank Empresa'], ['c6', 'C6'], ['neon', 'Neon'], ['pagbank', 'PagBank Empresa'],
    ['inter', 'Inter'], ['conta inter', 'Inter'], ['c6 crédito', 'C6 Crédito'], ['caixa em dinheiro', 'Caixa em dinheiro'],
    ['nubank', ['Nubank Empresa', 'Nubank Pessoal']], ['bradesco', []], ['joão', []]]) eq(await c(dito), quer, `5 "${dito}"`);
  eq(await c('nubank', [{ id: 1, nome: 'Nubank Crédito', tipo: 'Crédito' }]), [], '5 só tem cartão: não mexe nele');
  eq(await c('nubank crédito', [{ id: 1, nome: 'Nubank', tipo: 'Corrente' }]), [], '5 pediu cartão: não mexe na conta');

  // 6. Extrato
  const e = async (mensagem, termo) => (await carteiraDoExtrato({ grupoId: 'g', termo, mensagem, carteiras: W }))?.nome || null;
  eq(await e('extrato c6', 'c6'), 'C6', '6 c6');
  eq(await e('Extrato do Nubank Empresa?', 'nubank empresa'), 'Nubank Empresa', '6 nubank empresa');
  eq(await e('extrato da caixa em dinheiro', 'caixa dinheiro'), 'Caixa em dinheiro', '6 nome com "em"');
  eq(await e('extrato pagbank', 'pagbank'), 'PagBank Empresa', '6 parte do nome');
  eq(await e('extrato nubank', 'nubank'), null, '6 ambíguo pergunta');
  const linhas = [tx(), { tipo: 'Gasto', valor: 9, pago: true, carteira_nome: 'C6' }, { tipo: 'Gasto', valor: 7, pago: false, carteira_nome: 'C6' }];
  const mov = (nome, x = {}) => movimentosDaConta(linhas, { ...W.find((w) => w.nome === nome), ...x }, W).map((m) => m.valor);
  eq(mov('C6'), [50, -9], '6 destino vê a entrada');
  eq(mov('Nubank Empresa'), [-50], '6 origem vê a saída');
  eq(mov('C6', { of_conta_id: 'x' }), [-9], '6 conta do banco não repete');

  if (falhas.length) { console.error(falhas.join('\n')); process.exit(1); }
  console.log(`OK transferenciaConta: ${n} verificações`); process.exit(0);
})();
