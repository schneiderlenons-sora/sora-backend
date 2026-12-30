// eval:pagar-depois — "comprei agora, pago depois" (Ademir, 29/12/2026).
// Regra pura em services/pagarDepois.js. Roda: node evals/pagarDepois.eval.js
const assert = require('assert');
const { detectarPagarDepois, respostaDoDia, limparPrazo, vencimentoDoDia } = require('../src/services/pagarDepois');

let falhas = 0;
const eq = (got, exp, nome) => {
  try { assert.deepStrictEqual(got, exp); }
  catch { falhas++; console.log(`✗ ${nome}\n   esperado ${JSON.stringify(exp)}\n   veio     ${JSON.stringify(got)}`); }
};
const HOJE = '2026-12-29';
const det = (t, legenda = false) => detectarPagarDepois(t, { hoje: HOJE, legenda });

// ── 1. COM DIA → vencimento ─────────────────────────────────────────────────
eq(det('gastei 100 no mercado, vence dia 10'), { vencimento: '2027-01-10' }, '§1 dia que já passou cai no mês que vem (e vira o ano)');
eq(det('comprei 100 no mercado pra pagar dia 10'), { vencimento: '2027-01-10' }, '§1 pra pagar dia 10');
eq(det('gastei 80 na farmácia, vencimento 10'), { vencimento: '2027-01-10' }, '§1 vencimento 10');
eq(det('gastei 80 na farmácia para pagar em 05/02'), { vencimento: '2027-02-05' }, '§1 data com mês');
eq(det('gastei 80 na farmacia, vence 30'), { vencimento: '2026-12-30' }, '§1 dia ainda por vir fica neste mês');
eq(det('gastei 80 na farmacia, vence hoje dia 29'), null, '§1 "vence hoje dia 29" não casa o padrão com dia (sem gatilho)');
eq(det('gastei 80 na farmacia, vence dia 29'), { vencimento: '2026-12-29' }, '§1 o próprio dia de hoje vale hoje');
eq(det('gastei 80 na farmacia, vence dia 30 do mes que vem'), { vencimento: '2027-01-30' }, '§1 "do mês que vem" força o mês seguinte');
eq(det('convênio, vence dia 10', true), { vencimento: '2027-01-10' }, '§1 legenda típica do Ademir');
eq(det('pagamento dia 15', true), { vencimento: '2027-01-15' }, '§1 legenda "pagamento dia 15"');
eq(det('vence dia 31 de fevereiro'), { vencimento: '2026-12-31' }, '§1 só o dia numérico conta ("de fevereiro" é ignorado)');
eq(vencimentoDoDia(31, '2027-02-10'), '2027-02-28', '§1 dia 31 em fevereiro vira o último dia');
eq(vencimentoDoDia(10, '2026-12-29', { mes: 12 }), '2027-12-10', '§1 10/12 já passou → ano que vem');
eq(vencimentoDoDia(40, HOJE), null, '§1 dia impossível');
eq(det('gastei 50, vence dia 45'), null, '§1 dia impossível não vira nada');

// ── 2. SEM DIA → pergunta ───────────────────────────────────────────────────
eq(det('gastei 100 no mercado no convênio'), { semDia: true }, '§2 no convênio');
eq(det('gastei 100 no mercado fiado'), { semDia: true }, '§2 fiado');
eq(det('gastei 100 no mercado a prazo'), { semDia: true }, '§2 a prazo');
eq(det('comprei 40 na padaria, vou pagar depois'), { semDia: true }, '§2 vou pagar depois');
eq(det('gastei 30 no bar, pendurei'), { semDia: true }, '§2 pendurei');
eq(det('gastei 100 no mercado, pagar mês que vem'), { semDia: true }, '§2 pagar mês que vem (sem dia)');
eq(det('convênio', true), { semDia: true }, '§2 legenda só "convênio"');
eq(det('Convenio', true), { semDia: true }, '§2 legenda sem acento e maiúscula');

// ── 3. NÃO PODE DISPARAR ────────────────────────────────────────────────────
eq(det('gastei 50 no mercado'), null, '§3 gasto comum');
eq(det('gastei 50 no mercado dia 10'), null, '§3 data passada comum continua como era');
eq(det('gastei 50 no mercado pago dia 10'), null, '§3 Mercado Pago não é prazo');
eq(det('paguei 300 do convênio'), null, '§3 plano de saúde no texto');
eq(det('paguei o convênio médico 300'), null, '§3 convênio médico');
eq(det('gastei 300 no convenio medico'), null, '§3 "no convênio médico" é saúde');
eq(det('convênio médico', true), null, '§3 legenda de plano de saúde');
eq(det('gastei 500 na consulta pelo convênio'), { semDia: true }, '§3b "pelo convênio" sem saúde depois ainda pergunta (a pessoa responde "já paguei")');
eq(det('salvar no drive', true), null, '§3 legenda do Drive');
eq(det(''), null, '§3 vazio');
eq(det(null), null, '§3 nulo');
eq(det('gastei 50 no prazo'), null, '§3 "no prazo" não é "a prazo"');

// ── 4. RESPOSTA A "QUAL DIA VENCE?" ─────────────────────────────────────────
eq(respostaDoDia('10', HOJE), { vencimento: '2027-01-10' }, '§4 só o número');
eq(respostaDoDia('dia 10', HOJE), { vencimento: '2027-01-10' }, '§4 dia 10');
eq(respostaDoDia('Dia 30', HOJE), { vencimento: '2026-12-30' }, '§4 dia por vir');
eq(respostaDoDia('10/01', HOJE), { vencimento: '2027-01-10' }, '§4 data');
eq(respostaDoDia('vence dia 5', HOJE), { vencimento: '2027-01-05' }, '§4 vence dia 5');
eq(respostaDoDia('dia 30 do mês que vem', HOJE), { vencimento: '2027-01-30' }, '§4 do mês que vem');
eq(respostaDoDia('já paguei', HOJE), { jaPago: true }, '§4 já paguei');
eq(respostaDoDia('paguei', HOJE), { jaPago: true }, '§4 paguei');
eq(respostaDoDia('cancela', HOJE), { cancelar: true }, '§4 cancela');
eq(respostaDoDia('gastei 50 no mercado', HOJE), null, '§4 outra mensagem segue o fluxo');
eq(respostaDoDia('quanto gastei esse mês?', HOJE), null, '§4 pergunta segue o fluxo');
eq(respostaDoDia('50', HOJE), null, '§4 50 não é dia');

// ── 5. DESCRIÇÃO SEM A FRASE DE PRAZO ───────────────────────────────────────
eq(limparPrazo('mercado pra pagar'), 'mercado', '§5 pra pagar');
eq(limparPrazo('mercado fiado'), 'mercado', '§5 fiado');
eq(limparPrazo('mercado a prazo'), 'mercado', '§5 a prazo');
eq(limparPrazo('Mercado no convênio, vence dia 10'), 'Mercado', '§5 convênio + vence');
eq(limparPrazo('Supermercado Pão de Açúcar'), 'Supermercado Pão de Açúcar', '§5 nome de loja fica igual');
eq(limparPrazo('convênio'), '', '§5 só a frase sobra vazio (o handler mantém a original)');

// ── 6. FRASES NOVAS (30/12/2026) ────────────────────────────────────────────
eq(det('comprei 100 no mercado vencendo dia 10'), { vencimento: '2027-01-10' }, '§6 vencendo dia 10');
eq(det('comprei 100 no mercado venc. 10'), { vencimento: '2027-01-10' }, '§6 venc. 10');
eq(det('comprei 100 no mercado pagamento para dia 10'), { vencimento: '2027-01-10' }, '§6 pagamento para dia 10');
eq(det('comprei 100 no mercado, só pago dia 10'), { vencimento: '2027-01-10' }, '§6 só pago dia 10');
eq(det('comprei 100 no mercado e pago dia 10'), { vencimento: '2027-01-10' }, '§6 e pago dia 10');
eq(det('comprei tenis 100 reais vencimento dia 10'), { vencimento: '2027-01-10' }, '§6 frase do dono');
eq(det('gastei 100 no mercado pago dia 10'), null, '§6 "mercado pago dia 10" continua sendo a conta');
eq(det('paguei o boleto dia 10'), null, '§6 boleto pago não vira conta a pagar');
eq(det('comprei 100 no mercado pra dia 10'), null, '§6 "pra dia 10" sozinho é solto demais (reserva, festa)');
eq(limparPrazo('mercado e pago'), 'mercado', '§6 descrição sem "e pago"');
eq(limparPrazo('mercado vencendo'), 'mercado', '§6 descrição sem "vencendo"');
eq(limparPrazo('vence'), '', '§6 "vence" sozinho some (era tomado por nome de conta)');

if (falhas) { console.log(`\n✗ pagarDepois: ${falhas} falha(s)`); process.exit(1); }
console.log('OK pagarDepois: prazo com dia, sem dia (pergunta), resposta do dia e descrição limpa');
