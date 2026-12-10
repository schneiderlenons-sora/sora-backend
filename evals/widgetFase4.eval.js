// Widgets da fase 4: "Mês em resumo" (campo `mes` do /resumo) e "Meta" (/metas).
// Rodar: node evals/widgetFase4.eval.js
//
// §1 mes(): os números do dashboard viram texto e barras
// §2 montarMetas(): ordem, soma guardado + investido, %, prazo, moeda
// §3 PARIDADE: o total do widget = o `valor_total` da aba Metas, no mesmo dado
// §4 a rota GET /api/widget/metas: chave, plano, ETag → 304
// §5 o retrato antigo continua igual (só ganhou `mes`) e o ETag muda (TEXTOS)
const assert = require('assert');
const path = require('path');

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, msg); n++; };

// ── Banco falso (antes de carregar qualquer rota) ────────────────────────────
const tabelas = { users: [], metas: [], investimentos: [], meta_aportes: [], grupos: [] };
let falharInvestimentos = false;
function consulta(nome) {
  let linhas = (tabelas[nome] || []).slice();
  let erro = null;
  if (nome === 'investimentos' && falharInvestimentos) erro = { message: 'column investimentos.meta_id does not exist' };
  const q = {
    select() { return q; },
    eq(c, v) { linhas = linhas.filter((r) => r[c] === v); return q; },
    neq(c, v) { linhas = linhas.filter((r) => r[c] !== v); return q; },
    in(c, vs) { linhas = linhas.filter((r) => vs.includes(r[c])); return q; },
    gte(c, v) { linhas = linhas.filter((r) => String(r[c]) >= String(v)); return q; },
    order(c, { ascending = true } = {}) {
      linhas.sort((a, b) => (ascending ? 1 : -1) * String(a[c]).localeCompare(String(b[c]))); return q;
    },
    limit(k) { linhas = linhas.slice(0, k); return q; },
    maybeSingle() { return Promise.resolve({ data: linhas[0] || null, error: erro }); },
    then(res, rej) { return Promise.resolve({ data: erro ? null : linhas, error: erro }).then(res, rej); },
  };
  return q;
}
const supaPath = require.resolve(path.join(__dirname, '../src/db/supabase'));
require.cache[supaPath] = { id: supaPath, filename: supaPath, loaded: true, exports: { from: consulta } };

const chavePath = require.resolve(path.join(__dirname, '../src/services/widgetChave'));
let ctxAtual = null;
require.cache[chavePath] = {
  id: chavePath, filename: chavePath, loaded: true,
  exports: { contexto: async (_s, k) => (k === 'chave-boa' ? ctxAtual : null) },
};

const { mes, montarResumo, TEXTOS } = require('../src/services/widgetResumo');
const { montarMetas, totalDaMeta, MAX_METAS } = require('../src/services/widgetMetas');
const { formatar } = require('../src/services/moeda');

const fmtsDe = (base) => {
  const fmt = (v) => formatar(v, base);
  const inteiro = (v) => fmt(Math.floor(Math.max(0, Number(v) || 0))).replace(/,\d{2}$/, '');
  const simbolo = fmt(0).replace(/\s*-?0,00$/, '').trim();
  return { fmt, inteiro, simbolo };
};
const BRL = fmtsDe('BRL');

// ── §1 Mês em resumo ─────────────────────────────────────────────────────────
{
  const r = mes({ receitas: 5200, gastos: 3196.4, hoje: '2026-12-10', fmts: BRL });
  eq(r.nome, 'Dezembro', 'nome do mês pelo dia de hoje');
  eq(r.titulo, 'Saldo do mês', 'mesmo rótulo da landing');
  eq(r.saldo, 2003.6, 'saldo = receitas − gastos (o do dashboard)');
  eq(r.saldo_txt, 'R$ 2.003', 'saldo sem centavos');
  eq(r.entrou_txt, '5.200', 'entrou sem símbolo');
  eq(r.saiu_txt, '3.196', 'saiu sem símbolo');
  eq(r.parte_entrou, 1, 'a maior barra é a cheia');
  eq(r.parte_saiu, 0.615, 'a outra é proporcional');
  eq(r.negativo, false, 'positivo');
  eq(r.oculto_txt, 'R$ ••••', 'valor escondido');
}
{
  const r = mes({ receitas: 1000, gastos: 1195.4, hoje: '2026-01-31', fmts: BRL });
  eq(r.nome, 'Janeiro', 'janeiro');
  eq(r.negativo, true, 'saiu mais do que entrou');
  eq(r.saldo_txt, '−R$ 196', 'negativo com o menos tipográfico, arredondado pra cima');
  eq(r.parte_saiu, 1, 'saiu é a barra cheia');
  eq(r.parte_entrou, 0.837, 'entrou proporcional');
}
{
  const r = mes({ receitas: 0, gastos: 0, hoje: '2026-12-01', fmts: BRL });
  eq([r.saldo_txt, r.entrou_txt, r.saiu_txt, r.parte_entrou, r.parte_saiu], ['R$ 0', '0', '0', 0, 0], 'mês vazio não divide por zero');
  const u = mes({ receitas: undefined, gastos: null, hoje: '2026-12-01', fmts: BRL });
  eq(u.saldo, 0, 'sem resumo (null) vira zero');
  const neg = mes({ receitas: -50, gastos: 10, hoje: '2026-12-01', fmts: BRL });
  eq(neg.entrou, 0, 'receita negativa não entra');
}
{
  const usd = fmtsDe('USD');
  const r = mes({ receitas: 1200, gastos: 200, hoje: '2026-12-10', fmts: usd });
  ok(r.saldo_txt.startsWith(usd.simbolo) && /1\.000/.test(r.saldo_txt), `moeda do grupo (USD): ${r.saldo_txt}`);
  ok(!r.entrou_txt.includes(usd.simbolo), 'entrou sem o símbolo em USD');
}

// ── §2 Metas ─────────────────────────────────────────────────────────────────
const METAS = [
  { id: 'm1', titulo: 'Viagem', valor_objetivo: 5000, valor_atual: 3000, status: 'ativo', created_at: '2026-10-01', data_alvo: '2027-03-15' },
  { id: 'm2', titulo: 'Carro', valor_objetivo: 30000, valor_atual: 29990, status: 'ativo', created_at: '2026-11-01' },
  { id: 'm3', titulo: 'Notebook', valor_objetivo: 4000, valor_atual: 4000, status: 'concluido', created_at: '2026-12-01' },
  { id: 'm4', titulo: 'Velha', valor_objetivo: 100, valor_atual: 10, status: 'arquivado', created_at: '2026-12-05' },
  { id: 'm5', titulo: 'Zerada', valor_objetivo: 0, valor_atual: 0, status: 'ativo', created_at: '2026-12-06' },
  { id: 'm6', titulo: 'Passou', valor_objetivo: 1000, valor_atual: 1200, status: 'ativo', created_at: '2026-09-01' },
];
const INVS = [
  { meta_id: 'm1', valor_atual: 400 },
  { meta_id: 'm1', valor_atual: '0.5' },
  { meta_id: 'outra', valor_atual: 99999 },
];
{
  const r = montarMetas(METAS, INVS, { base: 'BRL' });
  eq(r.map((m) => m.id), ['m2', 'm1', 'm6', 'm3'], 'ativas (mais nova primeiro), depois concluídas; arquivada e objetivo zero fora');
  const v = r.find((m) => m.id === 'm1');
  eq(v.pct_txt, '68%', '3.000 guardado + 400,50 investido de 5.000 = 68%');
  eq(v.valor_txt, 'R$ 3.400 de 5.000', 'texto igual ao da landing');
  eq(v.oculto_txt, 'Faltam 32%', 'escondido mostra o que falta');
  eq(v.prazo_txt, 'Até mar/2027', 'prazo curto');
  eq(v.parte, 0.68, 'parte do anel (3.400,50 / 5.000)');
  eq(v.concluida, false, 'em aberto');
  const c = r.find((m) => m.id === 'm2');
  eq(c.pct_txt, '99%', '99,97% NÃO vira 100% com a meta em aberto');
  eq(c.concluida, false, 'falta R$ 10');
  const p = r.find((m) => m.id === 'm6');
  eq([p.pct_txt, p.parte, p.concluida, p.oculto_txt, p.prazo_txt], ['100%', 1, true, 'Meta alcançada', ''],
    'passou do objetivo: 100%, anel cheio, sem prazo');
  const nb = r.find((m) => m.id === 'm3');
  eq([nb.pct_txt, nb.concluida], ['100%', true], 'concluída pelo status');
  eq(montarMetas(null, null), [], 'sem metas');
  eq(montarMetas([{ id: 'x', titulo: 'a'.repeat(80), valor_objetivo: 10, valor_atual: 0, status: 'ativo' }], [])[0].titulo.length, 40, 'título longo cortado');
  const muitas = Array.from({ length: 30 }, (_, i) => ({ id: `k${i}`, titulo: `K${i}`, valor_objetivo: 10, valor_atual: 1, status: 'ativo', created_at: `2026-01-${String(i + 1).padStart(2, '0')}` }));
  eq(montarMetas(muitas, []).length, MAX_METAS, 'no máximo 20');
  const usd = montarMetas([METAS[0]], [], { base: 'USD' })[0];
  ok(usd.valor_txt.startsWith(fmtsDe('USD').simbolo), `moeda do grupo: ${usd.valor_txt}`);
  eq(montarMetas([{ ...METAS[0], data_alvo: 'lixo' }], [])[0].prazo_txt, '', 'data ruim não vira prazo');
  eq(totalDaMeta({ id: 'z', valor_atual: null }, []), 0, 'valor nulo vira zero');
}

// ── §3 Paridade com a aba Metas ──────────────────────────────────────────────
const metasRouter = require('../src/routes/metas');
function chamar(router, metodo, caminho, { params = {}, req: extra = {} } = {}) {
  const camada = router.stack.find((l) => l.route && l.route.path === caminho && l.route.methods[metodo]);
  if (!camada) throw new Error(`rota ${metodo} ${caminho} não achada`);
  const handler = camada.route.stack[camada.route.stack.length - 1].handle;
  return new Promise((resolve) => {
    const cab = {};
    const res = {
      statusCode: 200,
      status(s) { this.statusCode = s; return this; },
      set(k, v) { cab[k.toLowerCase()] = v; return this; },
      json(b) { resolve({ status: this.statusCode, body: b, cab }); return this; },
      end() { resolve({ status: this.statusCode, body: null, cab }); return this; },
    };
    handler({ params, body: {}, get: (k) => (extra.headers || {})[k.toLowerCase()], ...extra }, res);
  });
}

(async () => {
  const G = 'grupo-1';
  tabelas.users = [{ id: 'u1', grupo_ativo: G }];
  tabelas.grupos = [{ id: G, moeda_base: 'BRL' }];
  tabelas.metas = METAS.map((m) => ({ ...m, grupo_id: G }));
  tabelas.investimentos = INVS.map((i, k) => ({ id: `i${k}`, nome: 'x', tipo: 'cdb', is_reserva_emergencia: false, ...i }));

  const painel = await chamar(metasRouter, 'get', '/:phone', { params: { phone: '0' }, req: { authUser: { id: 'u1' } } });
  eq(painel.status, 200, 'aba Metas respondeu');
  const widget = montarMetas(tabelas.metas, tabelas.investimentos, { base: 'BRL' });
  for (const w of widget) {
    const p = painel.body.find((m) => m.id === w.id);
    const parteDoPainel = Math.round(Math.max(0, Math.min(1, p.valor_total / Number(p.valor_objetivo))) * 1000) / 1000;
    eq(w.parte, parteDoPainel, `meta ${w.id}: anel do widget = barra da aba (valor_total ${p.valor_total})`);
  }
  eq(painel.body.filter((m) => Number(m.valor_objetivo) > 0).map((m) => m.id).sort(), widget.map((w) => w.id).sort(),
    'o widget mostra as mesmas metas da aba (fora as de objetivo zero)');

  // ── §4 A rota GET /api/widget/metas ───────────────────────────────────────
  const widgetRouter = require('../src/routes/widget');
  const semChave = await chamar(widgetRouter, 'get', '/metas', { req: { headers: {} } });
  eq([semChave.status, semChave.body.estado], [401, 'desconectado'], 'sem chave → desconectado');

  ctxAtual = { user_id: 'u1', grupo_id: G, plano: 'gratis', email: 'x@y.z' };
  const fora = await chamar(widgetRouter, 'get', '/metas', { req: { headers: { authorization: 'Bearer chave-boa' } } });
  ok(fora.body.estado !== 'ok' && !fora.body.metas, `fora do plano não recebe as metas (${fora.body.estado})`);

  ctxAtual = { user_id: 'u1', grupo_id: G, plano: 'premium', assinatura_stripe: true, email: 'comercialsora@gmail.com' };
  const r1 = await chamar(widgetRouter, 'get', '/metas', { req: { headers: { authorization: 'Bearer chave-boa' } } });
  eq(r1.status, 200, 'assinante recebe');
  eq(r1.body.estado, 'ok', 'estado ok');
  eq(r1.body.metas.map((m) => m.id), ['m2', 'm1', 'm6', 'm3'], 'mesmas metas da regra pura');
  ok(/^"d/.test(r1.cab.etag || ''), 'tem ETag');
  const r2 = await chamar(widgetRouter, 'get', '/metas', { req: { headers: { authorization: 'Bearer chave-boa', 'if-none-match': r1.cab.etag } } });
  eq(r2.status, 304, 'nada mudou → 304 sem corpo');
  tabelas.metas[0].valor_atual = 3500;
  const r3 = await chamar(widgetRouter, 'get', '/metas', { req: { headers: { authorization: 'Bearer chave-boa', 'if-none-match': r1.cab.etag } } });
  eq(r3.status, 200, 'aporte novo → corpo novo');
  ok(r3.cab.etag !== r1.cab.etag, 'ETag mudou');

  falharInvestimentos = true;
  const r4 = await chamar(widgetRouter, 'get', '/metas', { req: { headers: { authorization: 'Bearer chave-boa' } } });
  eq(r4.body.estado, 'ok', 'sem a 147 (coluna faltando) a rota não cai');
  eq(r4.body.metas.find((m) => m.id === 'm1').pct_txt, '70%', 'conta só o guardado (3.500 de 5.000)');
  falharInvestimentos = false;

  ctxAtual = { user_id: 'u1', grupo_id: null, plano: 'premium', assinatura_stripe: true, email: 'comercialsora@gmail.com' };
  const semGrupo = await chamar(widgetRouter, 'get', '/metas', { req: { headers: { authorization: 'Bearer chave-boa' } } });
  eq(semGrupo.body.estado, 'sem_grupo', 'conta sem grupo');

  // ── §5 O retrato ganhou `mes` sem mexer no resto ─────────────────────────
  const dados = {
    base: 'BRL', wallets: [{ id: 'w', nome: 'Conta', tipo: 'Corrente', saldo_base: 1000 }],
    recorrencias: [], vinculadas: [], ajustes: [], dividas: [], faturas: [], pendentesTx: [],
    gastosMes: 300, receitasMes: 2000, metaMensal: null,
  };
  const agora = new Date('2026-12-10T15:00:00Z');
  const ret = montarResumo(dados, { agora });
  eq(Object.keys(ret).sort(), ['cartoes', 'contas', 'formato', 'gerado_em', 'hoje', 'livre', 'mes', 'moeda', 'simbolo', 'versao'],
    'o retrato só ganhou `mes`');
  eq(ret.mes.saldo_txt, 'R$ 1.700', 'mes vem de receitasMes − gastosMes');
  const { receitasMes, ...semReceitas } = dados;
  eq(montarResumo(semReceitas, { agora }).mes.saldo, -300, 'sem receitas lidas, o saldo é só o gasto (nunca quebra)');
  ok(TEXTOS >= 4, 'TEXTOS subiu: o ETag antigo não serve mais e o aparelho recebe o `mes`');

  const fonteResumo = require('fs').readFileSync(path.join(__dirname, '../src/services/widgetResumo.js'), 'utf8');
  ok(/receitasMes:\s*resumo \? resumo\.receitas : 0/.test(fonteResumo), 'lerDados passa as receitas do calcularResumo (o dashboard)');
  const fonteAba = require('fs').readFileSync(path.join(__dirname, '../src/routes/metas.js'), 'utf8');
  ok(/valor_total:\s*Math\.round\(\(\(Number\(m\.valor_atual\) \|\| 0\) \+ valorInvestido\) \* 100\) \/ 100/.test(fonteAba),
    'a aba Metas ainda soma guardado + investido (se mudar, mude widgetMetas.js)');

  console.log(`widgetFase4: ${n} verificações ok`);
})().catch((e) => { console.error(e); process.exit(1); });
