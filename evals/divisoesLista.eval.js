// =============================================================================
// EVAL — "Quem te deve": tudo o que foi dividido, por pessoa, e UM pagamento que
// quita vários itens (sugestão do Arisson, dez/2026).
//   §1 montar a lista · §2 repartir o pagamento (com sorteio) · §3 as rotas
// Rodar:  node evals/divisoesLista.eval.js
// A comparação com a lista da fatura do painel está no repositório do painel
// (`npm run eval:divisao`).
// =============================================================================
process.env.SUPABASE_URL = 'http://falso'; process.env.SUPABASE_KEY = 'falso'; process.env.SUPABASE_SERVICE_KEY = 'falso'; process.env.OPENAI_API_KEY = 'x';
const Module = require('module'), path = require('path');
const RAIZ = path.resolve(__dirname, '..');
const banco = require('./apoio/bancoFalso');
const falhas = []; let total = 0;
const ok = (c, m) => { total++; if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}\n      esperado ${JSON.stringify(b)}\n      veio     ${JSON.stringify(a)}`);

let stubs = {};
const LOAD = Module._load;
Module._load = function (req, ...r) { for (const [s, e] of Object.entries(stubs)) if (req.endsWith(s)) return e; return LOAD.call(this, req, ...r); };
const limpar = () => { for (const k of Object.keys(require.cache)) if (k.includes(path.join('sora-backend', 'src'))) delete require.cache[k]; };
const L = require('../src/services/divisoesLista');

const HOJE = '2026-12-12';
const CARTAO = { id: 'cc', grupo_id: 'g', nome: 'Itaú Platinum', tipo: 'Crédito', dia_fechamento: 25, dia_vencimento: 1, saldo: 0 };
const carteiras = () => [
  { ...CARTAO }, { id: 'conta', grupo_id: 'g', nome: 'Itaú', tipo: 'Corrente', saldo: 1000, of_conta_id: null },
  { id: 'banco', grupo_id: 'g', nome: 'Nubank', tipo: 'Corrente', saldo: 500, of_conta_id: 'of1' },
];
let n = 0;
const tx = (o) => ({ id: `t${++n}`, grupo_id: 'g', tipo: 'Gasto', categoria: 'Casa', observacao: 'Água', valor: 100, parte_outro: 50, dividida_com: 'Esposa', carteira_nome: 'Itaú', data: '2026-12-05', arquivada_por: null, ...o });
const montar = (linhas, acertos = [], o = {}) => L.montarPessoas({ linhas, acertos, carteiras: carteiras(), hoje: HOJE, ...o });

// ── §1 ───────────────────────────────────────────────────────────────────────
{
  const p = montar([
    tx({ id: 'a', observacao: 'Água', parte_outro: 50 }), tx({ id: 'b', observacao: 'Luz', parte_outro: 80.1, data: '2026-11-20', dividida_com: 'ESPOSA' }),
    tx({ id: 'c', dividida_com: 'Pedro', parte_outro: 10 }),
    tx({ id: 'd', dividida_com: null, parte_outro: null }), tx({ id: 'e', tipo: 'Recebimento' }),
  ]);
  eq(p.map((x) => [x.nome, x.falta, x.itens.map((i) => i.chave)]), [['Esposa', 130.1, ['g:b', 'g:a']], ['Pedro', 10, ['g:c']]], '§1 por pessoa (grafia diferente é a mesma), do mais antigo pro mais novo, quem deve mais primeiro');

  const c = montar([
    tx({ id: 'n1', carteira_nome: 'itaú platinum ', data: '2026-11-25', parte_outro: 10 }), // fecha 25/11 → vence 01/12
    tx({ id: 'n2', carteira_nome: 'Itaú Platinum', data: '2026-11-26', parte_outro: 20 }), // fecha 25/12 → vence 01/01
    tx({ id: 'n3', carteira_nome: 'Itaú Platinum', data: '2026-12-25', parte_outro: 30 }),
    tx({ id: 'n4', carteira_nome: 'Itaú Platinum', data: '2026-12-26', parte_outro: 40, parcela_num: 2, parcela_total: 10 }),
  ])[0];
  eq(c.itens.map((i) => [i.chave, i.parte, i.aberta, i.futura, i.data, i.compras.length]), [
    ['f:cc:2026-12', 10, false, false, '2026-12-01', 1], ['f:cc:2027-01', 50, true, false, '2027-01-01', 2], ['f:cc:2027-02', 40, true, true, '2027-02-01', 1],
  ], '§1 compras do cartão viram um item por FATURA (dia do fechamento incluso)');
  eq([c.falta, c.falta_futura], [60, 40], '⚠️ §1 parcela de fatura futura não entra no que a pessoa deve agora');
  eq(c.itens[2].compras[0].parcela, '2/10', '§1 a parcela aparece');

  const a = montar([tx({ id: 'a', parte_outro: 50 }), tx({ id: 'n', carteira_nome: 'Itaú Platinum', data: '2026-11-10', parte_outro: 100 })], [
    { id: 'x1', gasto_id: 'a', pessoa: 'esposa', valor: 20, forma: 'conta', transacao_id: 'pix', created_at: 'T1' },
    { id: 'x2', cartao_id: 'cc', competencia: '2026-12', pessoa: 'Esposa', valor: 100, forma: 'conta', transacao_id: 'pix', created_at: 'T1' },
    { id: 'x3', cartao_id: 'cc', competencia: '2026-10', pessoa: 'Esposa', valor: 7, forma: 'registro', created_at: 'T2' },
    { id: 'x4', gasto_id: 'sumiu', pessoa: 'Esposa', valor: 3, forma: 'registro', created_at: 'T2' },
    { id: 'x5', cartao_id: 'apagado', competencia: '2026-10', pessoa: 'Esposa', valor: 1, forma: 'registro', created_at: 'T3' },
  ])[0];
  eq([a.falta, a.itens.map((i) => [i.chave, i.recebido, i.falta])], [30, [['f:cc:2026-10', 7, 0], ['f:cc:2026-12', 100, 0], ['g:a', 20, 30]]], '§1 desconta o que já foi acertado');
  eq(a.pagamentos.map((g) => [g.id, g.valor, g.itens.length]), [['x5', 1, 1], ['x3', 10, 2], ['x1', 120, 2]], '§1 um Pix que quitou dois itens é UM pagamento; registros feitos juntos também');
  eq(montar([tx({ id: 'a', parte_outro: 50 })], [{ id: 'x', gasto_id: 'a', pessoa: 'Esposa', valor: 80, forma: 'registro' }])[0].falta, 0, '§1 pagou a mais: nunca negativo');
  eq(montar([tx({ id: 'a', parte_outro: 50 })], [20, 10].map((valor, k) => ({ id: `x${k}`, gasto_id: 'a', pessoa: 'Esposa', valor, forma: 'registro', created_at: `T${k}` })))[0].falta, 20, '§1 dois pagamentos no mesmo item somam');
  eq(montar([], []).length, 0, '§1 vazio');
  eq(montar([tx({ id: 'z', carteira_nome: 'Conta que sumiu' })])[0].itens[0].tipo, 'gasto', '§1 carteira apagada: continua na lista como gasto');

  const of = { ...CARTAO, of_conta_id: 'x', of_bill_atual: 'B9' };
  const velha = { data: '2026-08-10', of_bill_id: 'B9', parcela_num: 1 };
  eq([L.competenciaDaCompra(velha, of, { hoje: HOJE, billVale: true }), L.competenciaDaCompra(velha, of, { hoje: HOJE, billVale: false })], ['2027-01', '2026-09'], '§1 banco aponta a fatura aberta: vale ele, se a guarda deixar');
  eq([L.billValeHoje(of, [{ data: '2026-12-01' }], HOJE), L.billValeHoje(of, [{ data: '2026-08-10' }], HOJE), L.billValeHoje(of, [], HOJE)], [true, false, false], '⚠️ §1 fatura velha presa no cartão não vale');
  eq(L.competenciaDaCompra({ data: '2026-12-05' }, { ...CARTAO, dia_fechamento: null }, { hoje: HOJE }), '2026-12', '§1 cartão sem fechamento: mês do calendário');
  eq(L.competenciaDaCompra({ data: null }, CARTAO, { hoje: HOJE }), null, '§1 sem data: fora');
}

// ── §2 ───────────────────────────────────────────────────────────────────────
{
  const i = (chave, falta, data) => ({ chave, falta, data });
  const d = (its, v) => L.distribuirPagamento(its, v).map((x) => [x.item.chave, x.valor]);
  const tres = [i('c', 30, '2026-12-03'), i('a', 10, '2026-12-01'), i('b', 20.5, '2026-12-02')];
  eq(d(tres, 60.5), [['a', 10], ['b', 20.5], ['c', 30]], '§2 valor cheio');
  eq(d(tres, 15), [['a', 10], ['b', 5]], '§2 parcial: do mais antigo');
  eq(d(tres, 61), [['a', 10], ['b', 20.5], ['c', 30.5]], '§2 a mais: sobra no último');
  eq([d(tres, 0), d([], 10), d([i('a', 0, 'x')], 10)], [[], [], []], '§2 nada a repartir');
  let ruim = 0;
  for (let k = 0; k < 5000; k++) {
    const its = Array.from({ length: 1 + Math.floor(Math.random() * 12) }, (_, j) => i(`k${j}`, Math.round(Math.random() * 90000) / 100, `2026-12-${String(1 + (j % 28)).padStart(2, '0')}`));
    const v = Math.round((Math.random() * 1500 + 0.01) * 100) / 100;
    if (!its.some((x) => x.falta > 0.004)) continue;
    const r = L.distribuirPagamento(its, v);
    const soma = Math.round(r.reduce((s, x) => s + x.valor, 0) * 100) / 100;
    if (soma !== v || r.some((x) => !(x.valor > 0)) || r.slice(0, -1).some((x) => Math.abs(x.valor - x.item.falta) > 0.001)) ruim++;
  }
  eq(ruim, 0, '⚠️ §2 5000 sorteios: a soma das partes é SEMPRE o valor pago, ao centavo');
}

// ── §3 ───────────────────────────────────────────────────────────────────────
(async () => {
  async function chamar(metodo, caminho, { body = {}, query = {}, params = {}, T, cfg, antes }) {
    const db = banco(T, cfg);
    const from0 = db.from;
    // ON DELETE CASCADE de transacoes → divisoes_acertos
    db.from = (t) => { const q = from0(t); const then0 = q.then; q.then = (a, b) => then0(a, b); return q; };
    limpar();
    stubs = {
      'db/supabase': db, 'middlewares/auth': (q, s, p) => { q.authUser = { id: 'u', grupoAtivo: 'g' }; p(); },
      'middlewares/permissao': { exigirPermissao: () => (q, s, p) => { q.grupoId = 'g'; q.userId = 'u'; p(); } },
      '/arquivadas': { filtrar: async (q) => q.is('arquivada_por', null) },
      './cicloFatura': { ...LOAD.call(Module, path.join(RAIZ, 'src/services/cicloFatura.js'), module, false), hojeSP: () => HOJE },
    };
    const router = require('../src/routes/divisoes');
    const camada = router.stack.find((c) => c.route?.path === caminho && c.route.methods[metodo]);
    const rodar = async (b) => {
      let status = 200, json = null;
      const req = { body: b, query, params, authUser: { id: 'u', grupoAtivo: 'g' } }, res = { status(x) { status = x; return res; }, json(j) { json = j; return res; } };
      const pilha = camada.route.stack.map((x) => x.handle); let k = 0;
      const prox = async () => { const h = pilha[k++]; if (h) await h(req, res, prox); };
      await prox();
      for (let z = 0; z < 200 && json === null; z++) await new Promise((r) => setTimeout(r, 5));
      return { status, json };
    };
    const r = antes ? await antes(rodar, body) : await rodar(body);
    return { ...r, T };
  }
  const mundo = (o = {}) => ({
    wallets: carteiras(), divisoes_acertos: [],
    transacoes: [
      tx({ id: 'agua', observacao: 'Água', parte_outro: 50, data: '2026-12-01' }), tx({ id: 'luz', observacao: 'Luz', parte_outro: 80, data: '2026-12-02' }),
      tx({ id: 'mercado', observacao: 'Mercado', parte_outro: 100, carteira_nome: 'Itaú Platinum', data: '2026-11-10' }),
      tx({ id: 'futura', parte_outro: 70, carteira_nome: 'Itaú Platinum', data: '2027-01-10' }),
      tx({ id: 'escondida', parte_outro: 999, arquivada_por: 'u' }), tx({ id: 'alheia', grupo_id: 'h', parte_outro: 500 }),
      { id: 'pix', grupo_id: 'g', tipo: 'Recebimento', valor: 230, carteira_nome: 'Nubank', transferencia: false },
    ], ...o,
  });

  let r = await chamar('get', '/lista', { T: mundo() });
  eq([r.status, r.json.pessoas.map((p) => [p.nome, p.falta, p.falta_futura, p.itens.length])], [200, [['Esposa', 230, 70, 4]]], '§3 lista: só deste grupo e sem as arquivadas');
  r = await chamar('get', '/lista', { T: mundo(), cfg: { falhaEm: 'divisoes_acertos' } });
  eq(r.json, { liberado: false, pessoas: [] }, '§3 sem a tabela: vazio, avisando');

  const tres = ['g:agua', 'g:luz', 'f:cc:2026-12'];
  const corpo = (o) => ({ pessoa: 'Esposa', itens: tres, esperado: 230, valor: 230, forma: 'registro', ...o });
  const acs = (T) => T.divisoes_acertos.map((a) => [a.gasto_id || `${a.cartao_id}:${a.competencia}`, a.valor, a.transacao_id || null, a.forma]);

  r = await chamar('post', '/pagamento', { T: mundo(), body: corpo({ forma: 'conta', wallet_id: 'conta' }) });
  const ent = r.T.transacoes.filter((t) => t.tipo === 'Recebimento' && t.id !== 'pix');
  eq([r.status, ent.length, ent[0].valor, ent[0].transferencia, ent[0].categoria, ent[0].observacao], [200, 1, 230, true, 'Reembolso', 'Parte de Esposa · 3 lançamentos divididos'], '§3 um Pix pra três itens: UMA entrada, fora das receitas');
  eq(r.T.wallets[1].saldo, 1230, '§3 …o saldo sobe uma vez só');
  eq(acs(r.T), [['cc:2026-12', 100, ent[0].id, 'conta'], ['agua', 50, ent[0].id, 'conta'], ['luz', 80, ent[0].id, 'conta']], '§3 …e cada item recebe o seu acerto');
  ok(r.T.divisoes_acertos.every((a) => (a.gasto_id ? a.cartao_id === null && a.competencia === null : a.cartao_id && a.competencia)), '⚠️ §3 fatura OU gasto, nunca os dois (CHECK da 211)');
  const T1 = r.T;
  r = await chamar('get', '/lista', { T: T1 });
  eq([r.json.pessoas[0].falta, r.json.pessoas[0].pagamentos.length], [0, 1], '§3 …depois: nada a receber, um pagamento na lista');
  r = await chamar('get', '/acertos', { T: T1, query: { gasto_id: 'luz' } });
  eq(r.json.acertos[0].junto, { itens: 3, total: 230 }, '§3 no gasto, o acerto avisa que o mesmo dinheiro quitou três');

  r = await chamar('delete', '/acertos/:id', { T: T1, params: { id: T1.divisoes_acertos[1].id }, query: {} });
  eq([r.status, T1.transacoes.some((t) => t.id === ent[0].id), T1.wallets[1].saldo], [200, false, 1000], '§3 desfazer: a entrada sai e o saldo volta inteiro (os outros acertos saem em cascata no banco)');

  r = await chamar('post', '/pagamento', { T: mundo(), body: corpo({ forma: 'vincular', transacao_id: 'pix' }) });
  eq([r.status, r.T.transacoes.find((t) => t.id === 'pix').transferencia, r.T.divisoes_acertos.length, r.T.wallets.map((w) => w.saldo)], [200, true, 3, [0, 1000, 500]], '§3 Pix que já chegou: sai das receitas, saldo intacto');
  const T2 = r.T;
  r = await chamar('delete', '/acertos/:id', { T: T2, params: { id: T2.divisoes_acertos[0].id }, query: {} });
  eq([T2.transacoes.find((t) => t.id === 'pix').transferencia, T2.divisoes_acertos.length], [false, 0], '⚠️ §3 desfazer o Pix ligado a três: volta a receita e saem os TRÊS acertos');
  r = await chamar('post', '/pagamento', { T: { ...mundo(), divisoes_acertos: [{ id: 'z', grupo_id: 'g', transacao_id: 'pix', pessoa: 'Pedro', valor: 1, forma: 'vincular', gasto_id: 'q' }] }, body: corpo({ forma: 'vincular', transacao_id: 'pix' }) });
  eq([r.status, r.T.divisoes_acertos.length], [409, 1], '⚠️ §3 Pix já usado: recusa');

  r = await chamar('post', '/pagamento', { T: mundo(), body: corpo({ valor: 120 }) });
  eq(acs(r.T), [['cc:2026-12', 100, null, 'registro'], ['agua', 20, null, 'registro']], '§3 pagou uma parte: abate do mais antigo');
  const T3 = r.T; T3.divisoes_acertos.forEach((a) => { a.created_at = 'T'; });
  T3.divisoes_acertos.push({ id: 'outro', grupo_id: 'g', pessoa: 'Esposa', pessoa_chave: 'esposa', forma: 'registro', created_at: 'U', gasto_id: 'luz', valor: 5 });
  r = await chamar('delete', '/acertos/:id', { T: T3, params: { id: T3.divisoes_acertos[0].id }, query: { lote: '1' } });
  eq(T3.divisoes_acertos.map((a) => a.id), ['outro'], '§3 desfazer o registro em lote leva só os que nasceram juntos');

  for (const [nome, o, st] of [
    ['esperado velho', { esperado: 200 }, 409], ['item que não existe', { itens: [...tres, 'g:nao'] }, 409], ['item de outro grupo', { itens: ['g:alheia'], esperado: 500 }, 409],
    ['sem itens', { itens: [] }, 400], ['valor zero', { valor: 0 }, 400], ['forma "fatura"', { forma: 'fatura' }, 400], ['conta sem escolher', { forma: 'conta' }, 400],
    ['conta do banco', { forma: 'conta', wallet_id: 'banco' }, 409], ['entrada num cartão', { forma: 'conta', wallet_id: 'cc' }, 400], ['pessoa errada', { pessoa: 'Pedro' }, 409],
  ]) {
    const T = mundo(), antesT = JSON.stringify(T);
    r = await chamar('post', '/pagamento', { T, body: corpo(o) });
    eq([r.status, JSON.stringify(T) === antesT], [st, true], `⚠️ §3 ${nome}: recusa e nada muda`);
  }
  r = await chamar('post', '/pagamento', { T: mundo(), body: corpo({ forma: 'conta', wallet_id: 'conta' }), antes: async (rodar, b) => {
    const [a, c] = await Promise.all([rodar(b), rodar(b)]); return { status: [a.status, c.status].sort(), json: a.json };
  } });
  eq([r.status, r.T.wallets[1].saldo], [[200, 409], 1230], '⚠️ §3 dois cliques ao mesmo tempo: só um registra');
  r = await chamar('post', '/pagamento', { T: r.T, body: corpo({ forma: 'conta', wallet_id: 'conta' }) });
  eq([r.status, r.T.wallets[1].saldo], [409, 1230], '⚠️ §3 repetir depois de quitado: recusa');

  console.log(`\n${total} verificações · ${falhas.length ? `${falhas.length} FALHAS` : 'todas ok'}`);
  if (falhas.length) { for (const f of falhas) console.log('  ✘ ' + f); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
