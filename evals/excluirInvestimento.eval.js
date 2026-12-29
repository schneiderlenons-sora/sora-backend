// =============================================================================
// EVAL — excluir investimento devolvendo o dinheiro à conta (Antonio, 29/12/2026).
// "Fui excluir pra voltar o saldo, mas não voltou, apenas sumiu o valor."
//
// Rodar: npm run eval:excluir-investimento
// =============================================================================
const assert = require('assert');
const EI = require('../src/services/excluirInvestimento');

let ok = 0;
const caso = (nome, fn) => {
  try { fn(); ok++; } catch (e) { console.error(`✗ ${nome}\n  ${e.message}`); process.exitCode = 1; }
};

const CRIADO = '2026-12-24T18:03:49.690Z';
const INV = { id: 'i1', nome: 'Caixinha Nubank', created_at: CRIADO };
const mais = (ms) => new Date(Date.parse(CRIADO) + ms).toISOString();
const debito = (extra = {}) => ({
  id: 't1', tipo: 'Gasto', categoria: 'Investimentos', observacao: 'Aporte: Caixinha Nubank',
  valor: 200.68, pago: true, carteira_nome: 'Nubank', created_at: mais(141), ...extra,
});

// ── 1. Achar o débito inicial pelo nome (investimento sem a 251) ──────────
caso('o caso do Antonio: um débito logo depois do cadastro', () => {
  assert.strictEqual(EI.debitoInicialPorNome(INV, [debito()]).id, 't1');
});
caso('dois candidatos = ambíguo = nada', () => {
  assert.strictEqual(EI.debitoInicialPorNome(INV, [debito(), debito({ id: 't2' })]), null);
});
caso('nome diferente não casa (investimento renomeado)', () => {
  assert.strictEqual(EI.debitoInicialPorNome({ ...INV, nome: 'Caixinha' }, [debito()]), null);
});
caso('fora da janela não casa (depois de 10 min)', () => {
  assert.strictEqual(EI.debitoInicialPorNome(INV, [debito({ created_at: mais(11 * 60e3) })]), null);
});
caso('antes do cadastro além de 1 min não casa', () => {
  assert.strictEqual(EI.debitoInicialPorNome(INV, [debito({ created_at: mais(-2 * 60e3) })]), null);
});
caso('WhatsApp: desconto confirmado 4 min depois casa', () => {
  assert.strictEqual(EI.debitoInicialPorNome(INV, [debito({ created_at: mais(4 * 60e3) })]).id, 't1');
});
caso('aporte de META com o mesmo nome não casa', () => {
  assert.strictEqual(EI.debitoInicialPorNome(INV, [debito({ categoria: 'Metas' })]), null);
});
caso('Recebimento não é débito inicial', () => {
  assert.strictEqual(EI.debitoInicialPorNome(INV, [debito({ tipo: 'Recebimento' })]), null);
});
caso('lançamento que já é de um aporte fica de fora', () => {
  assert.strictEqual(EI.debitoInicialPorNome(INV, [debito()], ['t1']), null);
});
caso('sem data de cadastro: nada', () => {
  assert.strictEqual(EI.debitoInicialPorNome({ ...INV, created_at: null }, [debito()]), null);
});

// ── 2. O que a exclusão desfaz ────────────────────────────────────────────
caso('só o valor inicial: R$ 200,68 volta ao Nubank', () => {
  const p = EI.planoDeDevolucao({ inicial: debito() });
  assert.strictEqual(p.itens.length, 1);
  assert.deepStrictEqual(p.porConta, [{ conta: 'Nubank', delta: 200.68 }]);
});
caso('inicial + aporte − resgate na mesma conta: saldo líquido', () => {
  const aporte = { id: 't2', tipo: 'Gasto', valor: 100, pago: true, carteira_nome: 'Nubank' };
  const resgate = { id: 't3', tipo: 'Recebimento', valor: 50.1, pago: true, carteira_nome: 'Nubank' };
  const p = EI.planoDeDevolucao({ inicial: debito(), movimentos: [{ aporteId: 'a1', tx: aporte }, { aporteId: 'a2', tx: resgate }] });
  assert.strictEqual(p.itens.length, 3);
  assert.deepStrictEqual(p.porConta, [{ conta: 'Nubank', delta: 250.58 }]);
  assert.deepStrictEqual(p.itens.map((i) => i.aporteId), ['a1', 'a2', null]);
});
caso('contas diferentes ficam separadas', () => {
  const aporte = { id: 't2', tipo: 'Gasto', valor: 30, pago: true, carteira_nome: 'Inter' };
  const p = EI.planoDeDevolucao({ inicial: debito(), movimentos: [{ aporteId: 'a1', tx: aporte }] });
  assert.deepStrictEqual(p.porConta, [{ conta: 'Inter', delta: 30 }, { conta: 'Nubank', delta: 200.68 }]);
});
caso('o mesmo lançamento em dois lugares estorna uma vez só', () => {
  const p = EI.planoDeDevolucao({ inicial: debito(), movimentos: [{ aporteId: 'a1', tx: debito() }] });
  assert.strictEqual(p.itens.length, 1);
  assert.strictEqual(p.itens[0].aporteId, 'a1');
  assert.deepStrictEqual(p.porConta, [{ conta: 'Nubank', delta: 200.68 }]);
});
caso('aporte cujo lançamento já foi apagado é ignorado', () => {
  const p = EI.planoDeDevolucao({ inicial: null, movimentos: [{ aporteId: 'a1', tx: undefined }] });
  assert.deepStrictEqual(p, { itens: [], porConta: [] });
});
caso('lançamento fora do saldo sai, mas não mexe no saldo', () => {
  const p = EI.planoDeDevolucao({ inicial: debito({ fora_do_saldo: true }) });
  assert.strictEqual(p.itens.length, 1);
  assert.deepStrictEqual(p.porConta, [{ conta: 'Nubank', delta: 0 }]);
});
caso('nada a desfazer: plano vazio (a tela só confirma)', () => {
  assert.deepStrictEqual(EI.planoDeDevolucao({}), { itens: [], porConta: [] });
});

console.log(`excluirInvestimento: ${ok} ok${process.exitCode ? ' (com falhas)' : ''}`);
