// =============================================================================
// EVAL — editar e excluir aporte/resgate de investimento (Cesar, 25/12/2026).
// "Na parte dos aportes, não é possível editar ou apagar os mesmos."
//
// Rodar: npm run eval:editar-aporte
// =============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const MI = require('../src/services/editarAporteInvestimento');
const { aplicarAporte } = require('../src/services/aporteInvestimento');
const { aplicarResgate } = require('../src/services/resgateInvestimento');

let ok = 0;
const caso = (nome, fn) => {
  try { fn(); ok++; } catch (e) { console.error(`✗ ${nome}\n  ${e.message}`); process.exitCode = 1; }
};

const CDB  = { id: 'i1', nome: 'CDB', valor_aportado: 1000, valor_atual: 1100, quantidade: 1, ticker: null };
const PETR = { id: 'i2', nome: 'PETR4', valor_aportado: 350, valor_atual: 380, quantidade: 10, ticker: 'PETR4' };
const DO_BANCO = { id: 'i3', nome: 'Caixinha', valor_aportado: 500, valor_atual: 510, of_id: 'x', origem: 'of' };

// ── 1. O que cada linha permite ────────────────────────────────────────────
caso('aporte manual: edita e exclui', () => {
  assert.deepStrictEqual(MI.oQuePode({ tipo: 'aporte' }, CDB), { editar: true, excluir: true, motivo: null });
});
caso('linha antiga sem tipo conta como aporte', () => {
  assert.strictEqual(MI.oQuePode({}, CDB).editar, true);
});
caso('aporte de conta fixa (transacao_id): nada, com motivo', () => {
  const p = MI.oQuePode({ tipo: 'aporte', transacao_id: 't' }, CDB);
  assert.strictEqual(p.editar, false); assert.strictEqual(p.excluir, false);
  assert.match(p.motivo, /conta fixa/);
});
caso('investimento do banco: exclui a linha, não edita', () => {
  const p = MI.oQuePode({ tipo: 'aporte' }, DO_BANCO);
  assert.strictEqual(p.editar, false); assert.strictEqual(p.excluir, true);
  assert.strictEqual(MI.mexeNaPosicao(DO_BANCO), false);
});
caso('investimento apagado: edita e exclui só a linha', () => {
  assert.strictEqual(MI.oQuePode({ tipo: 'aporte' }, null).excluir, true);
  assert.strictEqual(MI.mexeNaPosicao(null), false);
});
caso('resgate novo (com custo): exclui, não edita', () => {
  const p = MI.oQuePode({ tipo: 'resgate', custo: 0 }, CDB);
  assert.strictEqual(p.excluir, true); assert.strictEqual(p.editar, false);
});
caso('resgate antigo (sem custo): nada, explica', () => {
  const p = MI.oQuePode({ tipo: 'resgate', custo: null }, CDB);
  assert.strictEqual(p.excluir, false); assert.match(p.motivo, /antes/);
});
caso('resgate antigo de investimento APAGADO: exclui só a linha (Cesar)', () => {
  const p = MI.oQuePode({ tipo: 'resgate', custo: null }, null);
  assert.strictEqual(p.excluir, true); assert.strictEqual(p.editar, false);
  assert.match(p.motivo, /excluído/);
  assert.strictEqual(MI.mexeNaPosicao(null), false);
  // com o investimento vivo a trava continua
  assert.strictEqual(MI.oQuePode({ tipo: 'resgate', custo: null }, CDB).excluir, false);
});
caso('provento/imposto: nada', () => {
  assert.strictEqual(MI.oQuePode({ tipo: 'provento' }, CDB).excluir, false);
});

// ── 2. Excluir aporte é o inverso exato de lançar ──────────────────────────
caso('aporte sem cotas: excluir volta ao estado de antes', () => {
  const depois = { ...CDB, ...aplicarAporte(CDB, { valor: 250 }).patch };
  const r = MI.desfazerAporte(depois, { valor: 250 });
  assert.strictEqual(r.patch.valor_aportado, 1000);
  assert.strictEqual(r.patch.valor_atual, 1100);
  assert.strictEqual(r.patch.quantidade, undefined);
  assert.strictEqual(r.avisoCotas, false);
});
caso('aporte com cotas guardadas: cotas e PM voltam', () => {
  const ap = aplicarAporte(PETR, { valor: 70, quantidade: 2 });
  const depois = { ...PETR, ...ap.patch };
  assert.strictEqual(depois.quantidade, 12);
  const r = MI.desfazerAporte(depois, { valor: 70, quantidade: 2 });
  assert.strictEqual(r.patch.quantidade, 10);
  assert.strictEqual(r.patch.valor_aportado, 350);
  assert.strictEqual(r.patch.preco_unitario, 35);
  assert.strictEqual(r.avisoCotas, false);
});
caso('aporte antigo em ativo com código: cotas ficam e avisa', () => {
  const r = MI.desfazerAporte(PETR, { valor: 70, quantidade: null });
  assert.strictEqual(r.patch.quantidade, undefined);
  assert.strictEqual(r.avisoCotas, true);
});
caso('nunca fica negativo', () => {
  const r = MI.desfazerAporte({ valor_aportado: 10, valor_atual: 5, quantidade: 1 }, { valor: 50, quantidade: 3 });
  assert.strictEqual(r.patch.valor_aportado, 0);
  assert.strictEqual(r.patch.valor_atual, 0);
  assert.strictEqual(r.patch.quantidade, 0);
  assert.strictEqual(r.patch.preco_unitario, undefined);
});
caso('"Aporte: 2 cotas" na descrição NÃO tira cotas', () => {
  const r = MI.desfazerAporte(PETR, { valor: 70, descricao: 'Aporte: 2 cotas de PETR4' });
  assert.strictEqual(r.patch.quantidade, undefined);
});

// ── 3. Excluir resgate é o inverso exato de resgatar ───────────────────────
caso('resgate parcial: excluir devolve atual, aportado e cotas', () => {
  const calc = aplicarResgate(PETR, 95);   // 25% de 380
  const depois = { ...PETR, ...calc.patch };
  const linha = {
    valor: calc.resgatado,
    custo: Math.round((PETR.valor_aportado - calc.patch.valor_aportado) * 100) / 100,
    quantidade: PETR.quantidade - calc.patch.quantidade,
  };
  const r = MI.desfazerResgate(depois, linha);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.patch.valor_atual, 380);
  assert.strictEqual(r.patch.valor_aportado, 350);
  assert.strictEqual(r.patch.quantidade, 10);
});
caso('resgate total (zerou): excluir devolve tudo', () => {
  const calc = aplicarResgate(CDB, 1100);
  const depois = { ...CDB, ...calc.patch };
  const r = MI.desfazerResgate(depois, { valor: 1100, custo: 1000, quantidade: 1 });
  assert.deepStrictEqual(r.patch, { valor_atual: 1100, valor_aportado: 1000, quantidade: 1 });
});
caso('resgate sem custo guardado: recusa', () => {
  assert.strictEqual(MI.desfazerResgate(CDB, { valor: 100, custo: null }).ok, false);
});
caso('custo 0 com aportado null: não inventa aportado', () => {
  const r = MI.desfazerResgate({ valor_atual: 50, valor_aportado: null }, { valor: 10, custo: 0 });
  assert.strictEqual(r.patch.valor_aportado, undefined);
  assert.strictEqual(r.patch.valor_atual, 60);
});

// ── 4. Editar = desfazer o antigo + lançar o novo ──────────────────────────
caso('editar valor (renda fixa): diferença entra no aportado e no atual', () => {
  const depois = { ...CDB, ...aplicarAporte(CDB, { valor: 500 }).patch };   // lançou 500, era 50
  const r = MI.editarAporte(depois, { valor: 500 }, { valor: 50 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.patch.valor_aportado, 1050);
  assert.strictEqual(r.patch.valor_atual, 1150);
  assert.strictEqual(r.aportado, 50);
});
caso('editar cotas: de 2 para 3 a outro valor', () => {
  const depois = { ...PETR, ...aplicarAporte(PETR, { valor: 70, quantidade: 2 }).patch };
  const r = MI.editarAporte(depois, { valor: 70, quantidade: 2 }, { valor: 105, quantidade: 3 });
  const certo = aplicarAporte(PETR, { valor: 105, quantidade: 3 }).patch;
  assert.strictEqual(r.patch.quantidade, certo.quantidade);
  assert.strictEqual(r.patch.valor_aportado, certo.valor_aportado);
  assert.strictEqual(r.patch.preco_unitario, certo.preco_unitario);
  assert.strictEqual(r.quantidade, 3);
});
caso('editar tirando as cotas: PM sai do que sobrou', () => {
  const depois = { ...PETR, ...aplicarAporte(PETR, { valor: 70, quantidade: 2 }).patch };
  const r = MI.editarAporte(depois, { valor: 70, quantidade: 2 }, { valor: 70 });
  assert.strictEqual(r.patch.quantidade, 10);
  assert.strictEqual(r.patch.valor_aportado, 420);
  assert.strictEqual(r.patch.preco_unitario, 42);
  assert.strictEqual(r.quantidade, null);
});
caso('aporte antigo (cotas desconhecidas): edição não soma cotas novas', () => {
  const r = MI.editarAporte(PETR, { valor: 70 }, { valor: 70, quantidade: 2 });
  assert.strictEqual(r.patch.quantidade, undefined);
  assert.strictEqual(r.patch.valor_aportado, 350);
});
caso('editar para zero ou vazio: recusa', () => {
  assert.strictEqual(MI.editarAporte(CDB, { valor: 10 }, { valor: 0 }).ok, false);
  assert.strictEqual(MI.editarAporte(CDB, { valor: 10 }, { valor: '' }).ok, false);
});

// ── 5. Saldo da conta ligada ───────────────────────────────────────────────
const TX = { tipo: 'Gasto', valor: 500, pago: true };
caso('aporte de 500 vira 50: devolve 450 à conta', () => {
  assert.strictEqual(MI.deltaNoSaldo(TX, 50), 450);
});
caso('aporte de 50 vira 500: desconta mais 450', () => {
  assert.strictEqual(MI.deltaNoSaldo({ ...TX, valor: 50 }, 500), -450);
});
caso('resgate (Recebimento) maior: credita a diferença', () => {
  assert.strictEqual(MI.deltaNoSaldo({ tipo: 'Recebimento', valor: 100, pago: true }, 150), 50);
});
caso('lançamento não pago ou fora do saldo: não mexe', () => {
  assert.strictEqual(MI.deltaNoSaldo({ ...TX, pago: false }, 50), 0);
  assert.strictEqual(MI.estornoNoSaldo({ ...TX, fora_do_saldo: true }), 0);
});
caso('apagar: gasto devolve, recebimento tira, moeda nativa vence', () => {
  assert.strictEqual(MI.estornoNoSaldo(TX), 500);
  assert.strictEqual(MI.estornoNoSaldo({ tipo: 'Recebimento', valor: 100, pago: true }), -100);
  assert.strictEqual(MI.estornoNoSaldo({ ...TX, valor_moeda: 90 }), 90);
});

// ── 6. Estrutura: as rotas usam a regra e o vínculo certo ──────────────────
const rotas = fs.readFileSync(path.join(__dirname, '../src/routes/investimentos.js'), 'utf8');
caso('rotas PUT e DELETE existem e passam pela regra', () => {
  assert.match(rotas, /router\.put\('\/aportes\/:id'/);
  assert.match(rotas, /router\.delete\('\/aportes\/:id'/);
  assert.ok((rotas.match(/MI\.oQuePode\(/g) || []).length >= 3);
});
caso('vínculo com a conta é conta_tx_id, nunca transacao_id (conferidor da 245)', () => {
  const lig = rotas.slice(rotas.indexOf('async function ligarLancamento'), rotas.indexOf('async function lerMovimento'));
  assert.match(lig, /conta_tx_id: txId/);
  assert.doesNotMatch(lig, /transacao_id/);
});
caso('excluir apaga a linha antes de mexer no investimento', () => {
  const del = rotas.slice(rotas.indexOf("router.delete('/aportes/:id'"));
  assert.ok(del.indexOf("from('aportes').delete()") < del.indexOf("from('investimentos')"));
});

console.log(`${ok} ok${process.exitCode ? ' — HÁ FALHAS' : ''}`);
