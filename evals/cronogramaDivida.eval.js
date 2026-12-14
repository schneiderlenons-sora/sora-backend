// =============================================================================
// EVAL — planilha de parcelas do banco (migration 224).
//   A. contas puras (services/cronogramaDivida.js)
//   B. rotas: importar, pagar, corrigir a contagem, tirar a planilha
//
// O que não pode acontecer:
//   · valor/saldo/data da dívida discordarem da planilha depois de um pagamento;
//   · dívida SEM planilha mudar de comportamento (saldo na proporção de sempre);
//   · dívida do Open Finance ou de outro grupo aceitar planilha;
//   · editar o título desfazer um valor corrigido à mão.
//
// Números inventados no formato do demonstrativo do banco. Rodar:
//   npm run eval:cronograma-divida
// =============================================================================
const Module = require('module');
const path = require('path');
const RAIZ = path.resolve(__dirname, '..');
process.env.SUPABASE_URL = 'http://falso';
process.env.SUPABASE_KEY = 'falso';
const C = require('../src/services/cronogramaDivida');

const falhas = []; let n = 0;
const eq = (a, b, m) => { n++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`); };

const P = (numero, vencimento, valor, saldo) => ({ numero, vencimento, valor, saldo });
const PLAN = [
  P(1, '2098-08-11', 1050.60, 99000), P(2, '2098-09-11', 1045.10, 98000),
  P(3, '2098-10-11', 1040.20, 97000.55), P(4, '2098-11-11', 1035.30, 96000), P(5, '2098-12-11', 1030, 0),
];

// ── A. puras ────────────────────────────────────────────────────────────────
eq(C.estadoNaParcela(PLAN, 2), { valor_parcela: 1040.2, proximo_vencimento: '2098-10-11', saldo_devedor: 98000 }, 'A1. 2 pagas');
eq(C.estadoNaParcela([...PLAN].reverse(), 2).valor_parcela, 1040.2, 'A2. ordem não importa');
eq(C.estadoNaParcela(PLAN, 0), { valor_parcela: 1050.6, proximo_vencimento: '2098-08-11', saldo_devedor: null }, 'A3. nenhuma paga: saldo fica o que era');
eq(C.estadoNaParcela(PLAN, 5), { valor_parcela: null, proximo_vencimento: null, saldo_devedor: 0 }, 'A4. todas pagas');
eq(C.estadoNaParcela([], 1), null, 'A5. sem planilha = null');
const BURACO = [PLAN[0], PLAN[3], PLAN[4]]; // "pula parcela": faltam a 2 e a 3
eq(C.estadoNaParcela(BURACO, 2), { valor_parcela: 1035.3, proximo_vencimento: '2098-11-11', saldo_devedor: 99000 }, 'A6. buraco na numeração');
eq(C.estadoNaParcela([PLAN[0], P(2, '2098-09-11', 0, 99000), PLAN[2]], 1).valor_parcela, 1040.2, 'A7. parcela zerada não vira a próxima');
eq(C.patchDoEstado(null), {}, 'A8. sem planilha não altera nada');
eq(C.patchDoEstado(C.estadoNaParcela(PLAN, 5)), { proximo_vencimento: null, saldo_devedor: 0 }, 'A9. fim: zera saldo e solta a data');
eq(C.diaDoVencimento([P(1, '2027-01-31', 1), P(2, '2027-02-28', 1), P(3, '2027-03-31', 1)]), 31, 'A10. dia 31 sobrevive a fevereiro');
const V = (l) => C.validarParcelas(l);
eq(V(PLAN).ok, true, 'A11. planilha boa');
eq(V([PLAN[1], PLAN[0]]).parcelas[0].numero, 1, 'A12. ordena');
for (const [l, m] of [
  [null, 'nada'], [[PLAN[0]], 'uma só'], [[PLAN[0], PLAN[0]], 'número repetido'],
  [[PLAN[0], P(2, '2098-02-30', 1, 1)], 'data impossível'], [[PLAN[0], P(2, '2098-09-11', 'x', 1)], 'valor texto'],
  [[PLAN[0], P(2, '2098-09-11', -1, 1)], 'valor negativo'], [[PLAN[0], P(2, '2097-09-11', 1, 1)], 'data fora de ordem'],
  [[PLAN[0], P(2.5, '2098-09-11', 1, 1)], 'número quebrado'], [Array.from({ length: 601 }, (_, i) => P(i + 1, '2098-09-11', 1, 1)), 'mais de 600'],
]) eq(V(l).ok, false, `A13. recusa: ${m}`);

// ── B. rotas ────────────────────────────────────────────────────────────────
function banco(t, cfg = {}) {
  const updates = [];
  const from = (nome) => {
    const f = []; let modo = 'select', patch = null, ordem = null, lim = null;
    const roda = () => {
      if (cfg.sem224 && nome === 'divida_parcelas') return { data: null, error: { message: 'relation "divida_parcelas" does not exist' } };
      t[nome] = t[nome] || [];
      let l = t[nome].filter((r) => f.every(([op, c, v]) => ({ eq: r[c] === v, neq: r[c] !== v, gt: r[c] > v, gte: r[c] >= v, lte: r[c] <= v, in: Array.isArray(v) && v.includes(r[c]) })[op]));
      if (modo === 'update') { l.forEach((r) => Object.assign(r, patch)); updates.push(patch); }
      if (modo === 'delete') t[nome] = t[nome].filter((r) => !l.includes(r));
      if (ordem) l = [...l].sort((a, b) => (a[ordem.c] < b[ordem.c] ? -1 : 1) * (ordem.asc ? 1 : -1));
      return { data: lim ? l.slice(0, lim) : l, error: null };
    };
    const um = () => { const r = roda(); return Promise.resolve({ data: r.error ? null : r.data[0] || null, error: r.error }); };
    const q = {
      select: () => q, order: (c, o) => { ordem = { c, asc: o?.ascending !== false }; return q; }, limit: (x) => { lim = x; return q; }, not: () => q,
      update: (p) => { modo = 'update'; patch = p; return q; }, delete: () => { modo = 'delete'; return q; },
      insert: (o) => { (t[nome] = t[nome] || []).push(o); return Promise.resolve({ error: null }); },
      upsert: (ls) => {
        if (cfg.sem224) return Promise.resolve({ error: { message: 'relation "divida_parcelas" does not exist' } });
        t[nome] = t[nome] || [];
        for (const l of ls) { const i = t[nome].findIndex((r) => r.divida_id === l.divida_id && r.numero === l.numero); if (i >= 0) t[nome][i] = l; else t[nome].push(l); }
        return Promise.resolve({ error: null });
      },
      maybeSingle: um, single: um, then: (ok, er) => Promise.resolve(roda()).then(ok, er),
    };
    for (const op of ['eq', 'neq', 'gt', 'gte', 'lte', 'in']) q[op] = (c, v) => { f.push([op, c, v]); return q; };
    return q;
  };
  return { from, updates };
}
async function rota(t, metodo, caminho, corpo, cfg) {
  const db = banco(t, cfg);
  const orig = Module._load;
  Module._load = function (req, pai, m) {
    if (req.endsWith('db/supabase')) return db;
    if (req.endsWith('services/contaDebito')) return { debitarConta: async () => ({ ok: true }) };
    if (req.endsWith('middlewares/auth')) return (a, b, c) => c();
    if (req.endsWith('middlewares/permissao')) return { exigirPermissao: () => (a, b, c) => c() };
    return orig.call(this, req, pai, m);
  };
  for (const k of Object.keys(require.cache)) if (k.includes(path.join('sora-backend', 'src'))) delete require.cache[k];
  const router = require(path.join(RAIZ, 'src/routes/dividas.js'));
  const h = router.stack.find((c) => c.route?.path === caminho && c.route.methods[metodo]).route.stack.at(-1).handle;
  let status = 200, json;
  const res = { status(s) { status = s; return res; }, json(j) { json = j; return res; } };
  await h({ params: { id: 'd1' }, body: corpo || {}, grupoId: 'g1', userId: 'u1', authUser: { id: 'u1' } }, res);
  Module._load = orig;
  return { status, json, updates: db.updates };
}
const DIV = (x = {}) => ({ id: 'd1', grupo_id: 'g1', titulo: 'Apartamento', tipo: 'financiamento', valor_total: 100000, valor_parcela: 900,
  parcelas_total: 10, parcelas_pagas: 0, dia_vencimento: 5, status: 'ativa', of_id: null, saldo_devedor: 50000, cronograma_em: null, taxa_juros: null, ...x });
const users = () => [{ id: 'u1', grupo_ativo: 'g1' }];

(async () => {
  let t = { dividas: [DIV()], users: users() };
  const d = () => t.dividas[0];
  const ret = () => [d().parcelas_pagas, d().valor_parcela, d().saldo_devedor, d().proximo_vencimento, d().status];

  let r = await rota(t, 'put', '/:id/cronograma', { parcelas: PLAN, parcelas_pagas: 2, taxa_juros: 0.8348 });
  eq(r.status, 200, 'B1. importa');
  eq(ret(), [2, 1040.2, 98000, '2098-10-11', 'ativa'], 'B1. a dívida segue a planilha');
  eq([d().parcelas_total, d().dia_vencimento, d().taxa_juros, !!d().cronograma_em, d().valor_total], [5, 11, 0.8348, true, 100000], 'B1. total, dia, juros, marcador; valor total intacto');
  eq(t.divida_parcelas.length, 5, 'B1. grava todas as linhas');

  r = await rota(t, 'post', '/:id/pagar', { valor: 1040.2 });
  eq(ret(), [3, 1035.3, 97000.55, '2098-11-11', 'ativa'], 'B2. pagar anda pela planilha (não pela proporção)');
  r = await rota(t, 'post', '/:id/pagar', { valor: 20, tipo: 'juros_atraso' });
  eq(ret(), [3, 1035.3, 97000.55, '2098-11-11', 'ativa'], 'B3. juros de atraso não anda nada');

  d().valor_parcela = 1111;
  r = await rota(t, 'put', '/:id', { titulo: 'Casa', parcelas_pagas: 3, dia_vencimento: 11 });
  eq([d().titulo, d().valor_parcela, d().proximo_vencimento], ['Casa', 1111, '2098-11-11'], 'B4. editar o título não desfaz o valor corrigido à mão');
  r = await rota(t, 'put', '/:id', { parcelas_pagas: 2, saldo_devedor: 97000.55, valor_parcela: 1111 });
  eq(ret(), [2, 1040.2, 98000, '2098-10-11', 'ativa'], 'B5. voltar uma parcela reposiciona pela planilha');
  r = await rota(t, 'put', '/:id', { parcelas_pagas: 2, dia_vencimento: 20 });
  eq([d().dia_vencimento, d().proximo_vencimento], [20, null], 'B6. mudar o dia solta a data da planilha');

  r = await rota(t, 'get', '/:id/cronograma');
  eq([r.json.parcelas.length, r.json.parcelas[0].numero], [5, 1], 'B7. lista a planilha em ordem');

  r = await rota(t, 'put', '/:id/cronograma', { parcelas: PLAN.slice(0, 4), parcelas_pagas: 2 });
  eq([t.divida_parcelas.length, d().parcelas_total], [4, 4], 'B8. reimportar mais curta tira as sobras');
  await rota(t, 'post', '/:id/pagar', { valor: 1 });
  r = await rota(t, 'post', '/:id/pagar', { valor: 1 });
  eq([r.json.quitada, d().status, d().saldo_devedor, d().proximo_vencimento], [true, 'quitada', 96000, null], 'B9. última parcela quita');
  r = await rota(t, 'put', '/:id', { parcelas_pagas: 3 });
  eq([d().status, d().valor_parcela, d().proximo_vencimento], ['ativa', 1035.3, '2098-11-11'], 'B10. reabrir volta pela planilha');

  r = await rota(t, 'delete', '/:id/cronograma');
  eq([t.divida_parcelas.length, d().cronograma_em, d().proximo_vencimento, d().valor_parcela, d().parcelas_pagas], [0, null, null, 1035.3, 3], 'B11. tirar a planilha mantém a dívida como está');

  // Sem planilha: a proporção de sempre, e nenhuma chave nova no update.
  t = { dividas: [DIV()] };
  r = await rota(t, 'post', '/:id/pagar', { valor: 900 });
  eq(ret().slice(0, 3), [1, 900, 45000], 'B12. sem planilha, nada muda');
  eq('proximo_vencimento' in r.updates[0], false, 'B12. nem toca na data');

  t = { dividas: [DIV({ of_id: 'of1' })] };
  eq((await rota(t, 'put', '/:id/cronograma', { parcelas: PLAN, parcelas_pagas: 1 })).status, 400, 'B13. Open Finance recusa');
  t = { dividas: [DIV({ grupo_id: 'g2' })] };
  eq((await rota(t, 'put', '/:id/cronograma', { parcelas: PLAN, parcelas_pagas: 1 })).status, 404, 'B14. outro grupo: 404');
  t = { dividas: [DIV({ grupo_id: 'g2' })], users: users(), divida_parcelas: [{ divida_id: 'd1', numero: 1 }] };
  eq((await rota(t, 'get', '/:id/cronograma')).status, 404, 'B14. ler a de outro grupo: 404');
  eq((await rota(t, 'delete', '/:id/cronograma')).status, 404, 'B14. apagar a de outro grupo: 404');
  t = { dividas: [DIV()] };
  eq((await rota(t, 'put', '/:id/cronograma', { parcelas: PLAN, parcelas_pagas: 6 })).status, 400, 'B15. mais pagas do que existem');
  eq((await rota(t, 'put', '/:id/cronograma', { parcelas: PLAN })).status, 400, 'B15. sem dizer quantas pagas');
  r = await rota(t, 'put', '/:id/cronograma', { parcelas: PLAN, parcelas_pagas: 1 }, { sem224: true });
  eq([r.status, d().valor_parcela], [503, 900], 'B16. sem a migration: avisa e não mexe na dívida');
  r = await rota({ dividas: [DIV({ cronograma_em: 'x' })] }, 'post', '/:id/pagar', { valor: 900 }, { sem224: true });
  eq([r.status, r.json.divida.saldo_devedor], [200, 45000], 'B17. falha ao ler a planilha: cai na proporção, não perde o pagamento');

  if (falhas.length) { console.error(`✗ ${falhas.length} de ${n}\n` + falhas.map((x) => '  - ' + x).join('\n')); process.exit(1); }
  console.log(`✓ cronogramaDivida: ${n}/${n}`);
})();
