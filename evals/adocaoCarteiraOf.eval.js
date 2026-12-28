// =============================================================================
// EVAL: reconectar o banco adota a carteira antiga em vez de criar outra
// (dez/2026, caso Bruno: "Nubank (OF)" e "Nubank Croma 6470" ao lado das
// antigas, 296 transações em dobro). Rodar: node evals/adocaoCarteiraOf.eval.js
// =============================================================================
const { escolherCarteiraOrfa } = require('../src/services/adocaoCarteiraOf');

const P = 'polp-celcoin';
const VELHO = 'consent-velho', NOVO = 'consent-novo';
const conta = (o) => ({ nome: 'Nubank', tipo: 'Corrente', of_conta_id: 'c-velha', of_provider: P,
  of_consent_id: VELHO, arquivada: false, ultimos4: null, ...o });
const cartao = (o) => conta({ nome: 'Nubank Croma', tipo: 'Crédito', of_conta_id: 'k-velho', ultimos4: '6470', ...o });
const base = { externalId: 'c-nova', consentId: NOVO, provider: P, consentsVivos: [NOVO] };

const falhas = [];
const eq = (r, esperado, msg) => {
  const id = r ? r.of_conta_id : null;
  if (id !== esperado) falhas.push(`${msg} (esperado ${esperado}, veio ${id})`);
};

console.log('── 1. caso real: conta e cartão do Nubank reconectados ──');
const doBruno = [conta(), cartao()];
eq(escolherCarteiraOrfa({ ...base, carteiras: doBruno, nome: 'Nubank', tipo: 'Corrente' }), 'c-velha', '⚠️ conta corrente adota a antiga');
eq(escolherCarteiraOrfa({ ...base, externalId: 'k-novo', carteiras: doBruno, nome: 'Nubank Croma', tipo: 'Crédito', ultimos4: '6470' }), 'k-velho', '⚠️ cartão adota o antigo (mesmos 4 dígitos)');
eq(escolherCarteiraOrfa({ ...base, carteiras: doBruno, nome: 'nubank ', tipo: 'Corrente' }), 'c-velha', 'maiúscula/espaço não importam');
console.log('  ok');

console.log('── 2. ⚠️ conexão antiga ainda VIVA: não adota (são duas conexões) ──');
eq(escolherCarteiraOrfa({ ...base, consentsVivos: [NOVO, VELHO], carteiras: doBruno, nome: 'Nubank', tipo: 'Corrente' }), null, 'consent antigo vivo');
eq(escolherCarteiraOrfa({ ...base, carteiras: [conta({ of_consent_id: NOVO })], nome: 'Nubank', tipo: 'Corrente' }), null, 'mesmo consentimento (é reprocesso, não reconexão)');
eq(escolherCarteiraOrfa({ ...base, carteiras: [conta({ of_consent_id: null })], nome: 'Nubank', tipo: 'Corrente' }), null, 'sem of_consent_id não prova que morreu');
console.log('  ok');

console.log('── 3. não é a mesma conta: não adota ──');
eq(escolherCarteiraOrfa({ ...base, carteiras: doBruno, nome: 'Inter', tipo: 'Corrente' }), null, 'outro nome');
eq(escolherCarteiraOrfa({ ...base, carteiras: doBruno, nome: 'Nubank', tipo: 'Poupança' }), null, 'outro tipo');
eq(escolherCarteiraOrfa({ ...base, externalId: 'k-novo', carteiras: doBruno, nome: 'Nubank Croma', tipo: 'Crédito', ultimos4: '1234' }), null, 'cartão com outros 4 dígitos');
eq(escolherCarteiraOrfa({ ...base, carteiras: [conta({ of_provider: 'pluggy' })], nome: 'Nubank', tipo: 'Corrente' }), null, 'outro provedor');
eq(escolherCarteiraOrfa({ ...base, carteiras: [conta({ arquivada: true })], nome: 'Nubank', tipo: 'Corrente' }), null, 'carteira arquivada');
eq(escolherCarteiraOrfa({ ...base, carteiras: [conta({ of_conta_id: null })], nome: 'Nubank', tipo: 'Corrente' }), null, 'manual (é a outra adoção, por nome)');
console.log('  ok');

console.log('── 4. ⚠️ ambíguo: duas candidatas → cria como antes ──');
eq(escolherCarteiraOrfa({ ...base, carteiras: [conta(), conta({ of_conta_id: 'c-outra', of_consent_id: 'consent-3' })], nome: 'Nubank', tipo: 'Corrente' }), null, 'duas órfãs iguais');
console.log('  ok');

console.log('── 5. cartão sem dígitos de um dos lados ainda adota ──');
eq(escolherCarteiraOrfa({ ...base, externalId: 'k-novo', carteiras: [cartao({ ultimos4: null })], nome: 'Nubank Croma', tipo: 'Crédito', ultimos4: '6470' }), 'k-velho', 'antigo sem dígitos');
eq(escolherCarteiraOrfa({ ...base, externalId: 'k-novo', carteiras: [cartao()], nome: 'Nubank Croma', tipo: 'Crédito', ultimos4: null }), 'k-velho', 'novo sem dígitos');
console.log('  ok');

console.log('── 6. sem consentimento atual: não adota ──');
eq(escolherCarteiraOrfa({ ...base, consentId: null, carteiras: doBruno, nome: 'Nubank', tipo: 'Corrente' }), null, 'consentId null');
console.log('  ok');

console.log(`\n${falhas.length ? `${falhas.length} FALHA(S) ❌` : 'tudo passou ✅'}`);
if (falhas.length) { falhas.forEach((f) => console.log('  · ' + f)); process.exit(1); }

// ── As duas travas que tornam a adoção segura (dez/2026) ─────────────────────
const { faturasSubstituidas } = require('../src/services/faturasBanco');
const { planejarPagamentosOF } = require('../src/services/faturaRollover');
const falhas2 = [];
const ok2 = (cond, msg) => { if (!cond) falhas2.push(msg); };

console.log('── 7. fatura com id novo substitui a velha da MESMA competência ──');
const guardadas = [
  { of_bill_id: 'velha-11', competencia: '2026-11' },
  { of_bill_id: 'velha-12', competencia: '2026-12' },
  { of_bill_id: 'velha-2025-10', competencia: '2025-10' },
];
const lote = [{ of_bill_id: 'nova-11', competencia: '2026-11' }, { of_bill_id: 'nova-12', competencia: '2026-12' }];
const sai = faturasSubstituidas(guardadas, lote);
ok2(sai.length === 2 && sai.includes('velha-11') && sai.includes('velha-12'), '⚠️ as duas velhas cobertas saem');
ok2(!sai.includes('velha-2025-10'), 'histórico que o banco não manda mais FICA');
ok2(faturasSubstituidas([{ of_bill_id: 'a', competencia: '2026-03' }, { of_bill_id: 'b', competencia: '2026-03' }],
  [{ of_bill_id: 'a', competencia: '2026-03' }, { of_bill_id: 'b', competencia: '2026-03' }]).length === 0,
  '⚠️ banco mandando DUAS faturas no mês (43 casos): não apaga nenhuma');
ok2(faturasSubstituidas(guardadas, []).length === 0, 'lote vazio não apaga nada');
console.log('  ok');

console.log('── 8. pagamento de fatura: religa o órfão em vez de duplicar ──');
const novosPg = [
  { competencia: '2026-12', valor: 5288.57, data: '2026-12-09', transacao_id: 'tx-nova-12' },
  { competencia: '2026-11', valor: 3630.1, data: '2026-11-09', transacao_id: 'tx-nova-11' },
];
const p1 = planejarPagamentosOF(novosPg, [{ id: 'pg-orfao-12', competencia: '2026-12', valor: 5288.57, data: '2026-12-09' }]);
ok2(p1.religar.length === 1 && p1.religar[0].id === 'pg-orfao-12' && p1.religar[0].transacao_id === 'tx-nova-12', '⚠️ órfão igual é religado');
ok2(p1.inserir.length === 1 && p1.inserir[0].transacao_id === 'tx-nova-11', 'sem órfão, entra novo');
const p2 = planejarPagamentosOF([novosPg[0], { ...novosPg[0], transacao_id: 'tx-outra' }],
  [{ id: 'o1', competencia: '2026-12', valor: 5288.57, data: '2026-12-09' }]);
ok2(p2.religar.length === 1 && p2.inserir.length === 1, '1 órfão religa 1 só (casamento 1-a-1)');
ok2(planejarPagamentosOF(novosPg, [{ id: 'x', competencia: '2026-12', valor: 5288.56, data: '2026-12-09' }]).religar.length === 0, 'centavo diferente não religa');
ok2(planejarPagamentosOF(novosPg, [{ id: 'x', competencia: '2026-12', valor: 5288.57, data: '2026-12-10' }]).religar.length === 0, 'dia diferente não religa');
console.log('  ok');

console.log(`\n${falhas2.length ? `${falhas2.length} FALHA(S) ❌ nas travas` : 'travas: tudo passou ✅'}`);
if (falhas2.length) { falhas2.forEach((f) => console.log('  · ' + f)); process.exit(1); }
