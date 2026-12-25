// =============================================================================
// EVAL — parcela "já paga" ao lançar deixa a fatura dela paga (25/12/2026).
// Relato do Antonio: compras parceladas antigas num cartão novo, parcelas
// marcadas como pagas, e mesmo assim faturas ATRASADAS + aviso de "vencida".
//
// Rodar: node evals/parcelaPagaAoLancar.eval.js
// =============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const P = require('../src/services/parcelaPagaAoLancar');
const { situacaoDaFatura } = require('../src/services/faturaAtrasada');

let ok = 0;
const caso = (nome, fn) => { fn(); ok++; };
const casoAsync = async (nome, fn) => { await fn(); ok++; };

// Cartão do relato: fecha 19, vence 23, manual, na moeda do grupo.
const ATACADAO = { id: 'c1', nome: 'Atacadão', tipo: 'Crédito', of_conta_id: null, dia_fechamento: 19, dia_vencimento: 23, moeda: null };
const HOJE = '2026-12-25';
const parcela = (over = {}) => ({ id: 't1', tipo: 'Gasto', pago: true, carteira_nome: 'Atacadão', valor: 38.17, data: '2026-11-10T15:00:00.000Z', parcela_grupo: 'PX', ...over });

// ── 1. Quando a parcela gera pagamento ──────────────────────────────────────
caso('parcela paga em fatura vencida (novembro) registra', () => {
  const d = P.pagamentoDesejado({ tx: parcela(), cartao: ATACADAO, hoje: HOJE });
  assert.deepStrictEqual(d, { competencia: '2026-11', valor: 38.17, venc: '2026-11-23' });
});
caso('dezembro (venceu 23/12) também', () => {
  const d = P.pagamentoDesejado({ tx: parcela({ data: '2026-12-10T15:00:00.000Z' }), cartao: ATACADAO, hoje: HOJE });
  assert.strictEqual(d.competencia, '2026-12');
});
caso('compra depois do fechamento cai na fatura de janeiro, que não venceu: nada', () => {
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela({ data: '2026-12-21T15:00:00.000Z' }), cartao: ATACADAO, hoje: HOJE }), null);
});
caso('fatura que vence HOJE não conta como vencida', () => {
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela({ data: '2026-12-10T15:00:00.000Z' }), cartao: ATACADAO, hoje: '2026-12-23' }), null);
  assert.ok(P.pagamentoDesejado({ tx: parcela({ data: '2026-12-10T15:00:00.000Z' }), cartao: ATACADAO, hoje: '2026-12-24' }));
});
caso('parcela desmarcada (pago false) não gera', () => {
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela({ pago: false }), cartao: ATACADAO, hoje: HOJE }), null);
});
caso('não é gasto, valor zero ou outro cartão: nada', () => {
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela({ tipo: 'Receita' }), cartao: ATACADAO, hoje: HOJE }), null);
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela({ valor: 0 }), cartao: ATACADAO, hoje: HOJE }), null);
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela({ carteira_nome: 'Nubank' }), cartao: ATACADAO, hoje: HOJE }), null);
});
caso('nome do cartão com caixa/espaço diferentes ainda casa', () => {
  assert.ok(P.pagamentoDesejado({ tx: parcela({ carteira_nome: ' atacadão ' }), cartao: ATACADAO, hoje: HOJE }));
});
caso('cartão do banco, sem vencimento, conta comum ou outra moeda: nada', () => {
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela(), cartao: { ...ATACADAO, of_conta_id: 'of1' }, hoje: HOJE }), null);
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela(), cartao: { ...ATACADAO, dia_vencimento: null }, hoje: HOJE }), null);
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela(), cartao: { ...ATACADAO, tipo: 'Corrente' }, hoje: HOJE }), null);
  assert.strictEqual(P.pagamentoDesejado({ tx: parcela(), cartao: ATACADAO, hoje: HOJE, mesmaMoeda: false }), null);
});
caso('cartão sem dia de fechamento usa o mês-calendário', () => {
  const sem = { ...ATACADAO, dia_fechamento: null, dia_vencimento: 10 };
  const d = P.pagamentoDesejado({ tx: parcela({ data: '2026-10-05T15:00:00.000Z' }), cartao: sem, hoje: HOJE });
  assert.deepStrictEqual(d, { competencia: '2026-10', valor: 38.17, venc: '2026-10-10' });
});
caso('caso do Antonio: as duas parcelas de novembro somam a fatura inteira', () => {
  const a = P.pagamentoDesejado({ tx: parcela({ valor: 38.17, data: '2026-10-28T15:00:00.000Z' }), cartao: ATACADAO, hoje: HOJE });
  const b = P.pagamentoDesejado({ tx: parcela({ valor: 89.38, data: '2026-11-05T15:00:00.000Z' }), cartao: ATACADAO, hoje: HOJE });
  assert.strictEqual(a.competencia, '2026-11');
  assert.strictEqual(b.competencia, '2026-11');
  assert.strictEqual(Math.round((a.valor + b.valor) * 100) / 100, 127.55);
});

// ── 2. Edição: acompanha ou sai, nunca cria ─────────────────────────────────
const EX = { id: 'p1', cartao_id: 'c1', competencia: '2026-11', valor: 38.17 };
caso('sem pagamento ligado: nada (edição nunca cria)', () => {
  assert.strictEqual(P.planoDaEdicao({ existente: null, desejado: { competencia: '2026-11', valor: 1, cartao_id: 'c1' } }), 'nada');
});
caso('deixou de ser paga: apaga', () => {
  assert.strictEqual(P.planoDaEdicao({ existente: EX, desejado: null }), 'apagar');
});
caso('mudou de cartão: apaga', () => {
  assert.strictEqual(P.planoDaEdicao({ existente: EX, desejado: { competencia: '2026-11', valor: 38.17, cartao_id: 'c2' } }), 'apagar');
});
caso('igual: nada; valor ou fatura mudou: atualiza', () => {
  assert.strictEqual(P.planoDaEdicao({ existente: EX, desejado: { competencia: '2026-11', valor: 38.17, cartao_id: 'c1' } }), 'nada');
  assert.deepStrictEqual(P.planoDaEdicao({ existente: EX, desejado: { competencia: '2026-11', valor: 40, cartao_id: 'c1' } }), { atualizar: { competencia: '2026-11', valor: 40 } });
  assert.deepStrictEqual(P.planoDaEdicao({ existente: EX, desejado: { competencia: '2026-10', valor: 38.17, cartao_id: 'c1' } }), { atualizar: { competencia: '2026-10', valor: 38.17 } });
});

// ── 3. Selo da fatura: histórico de antes do cartão não é "atrasada" ───────
caso('fatura que terminou antes de o cartão existir: em aberto, não atrasada', () => {
  assert.strictEqual(situacaoDaFatura({ venc: '2026-11-23', hoje: HOJE, restante: 127.55, antesDoCartao: true }), 'em_aberto');
  assert.strictEqual(situacaoDaFatura({ venc: '2026-11-23', hoje: HOJE, restante: 127.55 }), 'atrasada');
  assert.strictEqual(situacaoDaFatura({ venc: '2026-11-23', hoje: HOJE, restante: 0, antesDoCartao: true }), 'paga');
});
caso('o job do aviso tem a mesma parada pela data de criação do cartão', () => {
  const job = fs.readFileSync(path.join(__dirname, '../src/jobs/index.js'), 'utf8');
  assert.ok(/\(cicloVencido\.ultimo \|\| cicloVencido\.fim\) < criadoEm\) continue;/.test(job));
  assert.ok(/of_conta_id, moeda, created_at'\)/.test(job), 'o select dos cartões do job precisa trazer created_at');
});

// ── 4. Banco (falso): grava certo, tolera a 247 pendente ────────────────────
function bancoFalso({ erroInsert = null, existentes = [], erroSelect = null, cartoes = [ATACADAO] } = {}) {
  const log = [];
  const from = (tabela) => {
    const op = { tabela, filtros: [] };
    const b = {
      insert(rows) { op.tipo = 'insert'; op.rows = rows; log.push(op); return Promise.resolve({ error: erroInsert }); },
      select() { if (!op.tipo) op.tipo = 'select'; return b; },
      update(patch) { op.tipo = 'update'; op.patch = patch; log.push(op); return b; },
      delete() { op.tipo = 'delete'; log.push(op); return b; },
      eq(c, v) { op.filtros.push([c, v]); return b; },
      in(c, v) { op.filtros.push([c, v]); return b; },
      then(res, rej) {
        let out = { data: null, error: null };
        if (op.tipo === 'select' && tabela === 'pagamentos_fatura') out = { data: erroSelect ? null : existentes, error: erroSelect };
        if (op.tipo === 'select' && tabela === 'wallets') out = { data: cartoes, error: null };
        return Promise.resolve(out).then(res, rej);
      },
    };
    return b;
  };
  return { supabase: { from }, log };
}

(async () => {
  await casoAsync('lançamento grava um pagamento por parcela paga vencida, preso à parcela', async () => {
    const { supabase, log } = bancoFalso();
    const parcelas = [
      parcela({ id: 'a', valor: 38.17, data: '2026-10-28T15:00:00.000Z', parcela_num: 1 }),
      parcela({ id: 'b', valor: 38.17, data: '2026-11-28T15:00:00.000Z', parcela_num: 2 }),
      parcela({ id: 'c', valor: 38.17, data: '2026-12-28T15:00:00.000Z', parcela_num: 3, pago: false }),
      parcela({ id: undefined, valor: 38.17, data: '2026-09-28T15:00:00.000Z' }),
    ];
    const r = await P.registrarNoLancamento({ grupoId: 'g', userId: 'u', cartao: ATACADAO, parcelas, hoje: HOJE }, { supabase });
    assert.strictEqual(r.registrados, 2);
    assert.deepStrictEqual(r.faturas, ['2026-11', '2026-12']);
    const ins = log.find((o) => o.tipo === 'insert');
    assert.strictEqual(ins.tabela, 'pagamentos_fatura');
    assert.deepStrictEqual(ins.rows.map((x) => [x.parcela_tx_id, x.competencia, x.valor, x.data, x.transacao_id, x.cartao_id]), [
      ['a', '2026-11', 38.17, '2026-11-23', null, 'c1'],
      ['b', '2026-12', 38.17, '2026-12-23', null, 'c1'],
    ]);
  });
  await casoAsync('sem parcela paga vencida: não toca no banco', async () => {
    const { supabase, log } = bancoFalso();
    const r = await P.registrarNoLancamento({ grupoId: 'g', cartao: ATACADAO, parcelas: [parcela({ pago: false })], hoje: HOJE }, { supabase });
    assert.strictEqual(r.registrados, 0);
    assert.strictEqual(log.length, 0);
  });
  await casoAsync('247 pendente: não grava nada e avisa', async () => {
    const { supabase } = bancoFalso({ erroInsert: { message: 'column "parcela_tx_id" of relation "pagamentos_fatura" does not exist' } });
    const r = await P.registrarNoLancamento({ grupoId: 'g', cartao: ATACADAO, parcelas: [parcela()], hoje: HOJE }, { supabase });
    assert.deepStrictEqual(r, { registrados: 0, faturas: [], semMigracao: true });
  });
  await casoAsync('erro qualquer no insert: não lança (a compra já foi gravada)', async () => {
    const { supabase } = bancoFalso({ erroInsert: { message: 'duplicate key' } });
    const r = await P.registrarNoLancamento({ grupoId: 'g', cartao: ATACADAO, parcelas: [parcela()], hoje: HOJE }, { supabase });
    assert.strictEqual(r.registrados, 0);
  });

  await casoAsync('edição: parcela desmarcada apaga o pagamento dela', async () => {
    const { supabase, log } = bancoFalso({ existentes: [EX] });
    const r = await P.sincronizarParcela('g', parcela({ pago: false }), { supabase, hoje: HOJE });
    assert.strictEqual(r, 'apagar');
    const del = log.find((o) => o.tipo === 'delete');
    assert.deepStrictEqual(del.filtros, [['grupo_id', 'g'], ['parcela_tx_id', 't1']]);
  });
  await casoAsync('edição: valor novo atualiza o pagamento', async () => {
    const { supabase, log } = bancoFalso({ existentes: [EX] });
    const r = await P.sincronizarParcela('g', parcela({ valor: 50 }), { supabase, hoje: HOJE });
    assert.strictEqual(r, 'atualizar');
    const up = log.find((o) => o.tipo === 'update');
    assert.deepStrictEqual(up.patch, { competencia: '2026-11', valor: 50 });
    assert.deepStrictEqual(up.filtros, [['id', 'p1'], ['grupo_id', 'g']]);
  });
  await casoAsync('edição sem pagamento ligado, ou sem a 247: nada', async () => {
    let b = bancoFalso({ existentes: [] });
    assert.strictEqual(await P.sincronizarParcela('g', parcela(), { supabase: b.supabase, hoje: HOJE }), 'nada');
    assert.strictEqual(b.log.length, 0);
    b = bancoFalso({ erroSelect: { message: 'column pagamentos_fatura.parcela_tx_id does not exist' } });
    assert.strictEqual(await P.sincronizarParcela('g', parcela(), { supabase: b.supabase, hoje: HOJE }), 'nada');
    assert.strictEqual(b.log.length, 0);
  });
  await casoAsync('transação que não é parcela: nem consulta', async () => {
    const { supabase, log } = bancoFalso({ existentes: [EX] });
    assert.strictEqual(await P.sincronizarParcela('g', parcela({ parcela_grupo: null }), { supabase, hoje: HOJE }), 'nada');
    assert.strictEqual(log.length, 0);
  });
  await casoAsync('linha duplicada da mesma parcela: a sobra sai', async () => {
    const { supabase, log } = bancoFalso({ existentes: [EX, { ...EX, id: 'p2' }] });
    await P.sincronizarParcela('g', parcela(), { supabase, hoje: HOJE });
    const del = log.find((o) => o.tipo === 'delete');
    assert.deepStrictEqual(del.filtros, [['id', ['p2']], ['grupo_id', 'g']]);
  });

  console.log(`OK parcelaPagaAoLancar: ${ok} casos — parcela paga em fatura vencida deixa a fatura paga, presa à parcela`);
})().catch((e) => { console.error('FALHOU:', e.message); process.exit(1); });
