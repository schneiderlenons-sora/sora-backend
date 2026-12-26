// npm run eval:patrimonio — patrimônio total: o que entra, um ponto por dia, sem dobro.
const P = require('../src/services/patrimonio');
let n = 0, f = 0;
const eq = (a, b, m) => { n++; const x = JSON.stringify(a), y = JSON.stringify(b); if (x !== y) { f++; console.log(`✗ ${m}\n   esperado ${y}\n   veio     ${x}`); } };

// Banco falso: só o que o serviço usa.
function banco(t, { sem228 = false, falha = null } = {}) {
  const escritas = [];
  const b = { t, escritas, from(tab) {
    const q = { f: [], op: 'select', campos: '', ord: null, lim: Infinity };
    const roda = () => {
      if (falha === tab && q.op === 'select') return { data: null, error: { message: 'caiu' } };
      const novas = /em_conta|caixinhas|reserva\b/;
      if (tab === 'patrimonio_historico' && sem228 && novas.test(q.op === 'select' ? q.campos : Object.keys(q.linha).join())) return { data: null, error: { message: 'column em_conta does not exist' } };
      let l = (t[tab] || []).filter((x) => q.f.every((fn) => fn(x)));
      if (q.op === 'insert') { t[tab].push({ id: t[tab].length + 1, data: b.agora, ...q.linha }); escritas.push('insert'); return { error: null }; }
      if (q.op === 'update') { l.forEach((x) => Object.assign(x, q.linha)); escritas.push('update'); return { error: null }; }
      if (q.ord) l = [...l].sort((x, y) => (new Date(y[q.ord]) - new Date(x[q.ord])));
      return { data: l.slice(0, q.lim), error: null };
    };
    const api = {
      select: (c) => { q.campos = c; return api; }, eq: (k, v) => { q.f.push((x) => x[k] === v); return api; },
      in: (k, v) => { q.f.push((x) => v.map(String).includes(String(x[k]))); return api; },
      gte: (k, v) => { q.f.push((x) => new Date(x[k]) >= new Date(v)); return api; }, lte: (k, v) => { q.f.push((x) => new Date(x[k]) <= new Date(v)); return api; },
      order: (k) => { q.ord = k; return api; }, limit: (k) => { q.lim = k; return api; },
      insert: (l) => { q.op = 'insert'; q.linha = l; return api; }, update: (l) => { q.op = 'update'; q.linha = l; return api; },
      maybeSingle: async () => { const r = roda(); return { data: r.data?.[0] || null, error: r.error }; }, single: async () => { const r = roda(); return { data: r.data?.[0] || null, error: r.error }; },
      then: (ok, er) => Promise.resolve(roda()).then(ok, er),
    };
    return api;
  } };
  return b;
}
const G = 'g1';
const base = () => ({
  grupos: [{ id: G, moeda_base: 'BRL' }],
  investimentos: [{ grupo_id: G, valor_atual: 1000 }, { grupo_id: G, valor_atual: 500.555, is_reserva_emergencia: true }, { grupo_id: 'outro', valor_atual: 9999 }],
  wallets: [
    { id: 1, grupo_id: G, tipo: 'Corrente', saldo: 300, moeda: 'BRL', of_conta_id: 'c1' }, { id: 2, grupo_id: G, tipo: 'Crédito', saldo: -800, moeda: 'BRL' },
    { id: 3, grupo_id: G, tipo: 'Corrente', saldo: 5000, moeda: 'BRL', of_conta_id: 'pj' }, { id: 4, grupo_id: G, tipo: 'Dinheiro', saldo: 50, moeda: 'BRL' },
  ],
  of_caixinhas: [{ grupo_id: G, saldo: 200, of_conta_id: 'c1' }, { grupo_id: G, saldo: 7000, of_conta_id: 'pj' }],
  contas_negocio: [{ id: 'n', wallet_id: 3, empresa_id: 'e', ativa: true, fora_do_pessoal: true }], empresas: [{ id: 'e', nome: 'X' }],
  patrimonio_historico: [],
});
(async () => {
  // §1 O que entra
  let b = banco(base());
  eq(await P.lerPatrimonio(G, { supabase: b }), { em_conta: 350, caixinhas: 200, reserva: 500.56, investido: 1500.56, total: 2050.56 }, '§1 sem cartão, sem empresa, caixinha à parte, reserva dentro do investido');
  eq(P.montarPartes({ emConta: -120.5, caixinhas: [], investimentos: [] }), { em_conta: -120.5, caixinhas: 0, reserva: 0, investido: 0, total: -120.5 }, '§1 conta no negativo');
  for (const t of ['investimentos', 'wallets', 'of_caixinhas']) { let erro = null; try { await P.lerPatrimonio(G, { supabase: banco(base(), { falha: t }) }); } catch (e) { erro = e.message; } eq(erro, 'caiu', `§1 falha em ${t} não vira zero`); }

  // §2 Um ponto por dia de SÃO PAULO
  b = banco(base()); b.agora = '2026-12-14T15:00:00Z'; await P.fotografar(G, { supabase: b, agora: new Date(b.agora) });
  b.agora = '2026-12-15T01:30:00Z'; await P.fotografar(G, { supabase: b, agora: new Date(b.agora) }); // 22:30 do dia 14 em SP
  eq([b.t.patrimonio_historico.length, b.escritas], [1, ['insert', 'update']], '§2 22:30 em SP ainda é o mesmo dia');
  b.agora = '2026-12-15T04:00:00Z'; await P.fotografar(G, { supabase: b, agora: new Date(b.agora) }); eq(b.t.patrimonio_historico.length, 2, '§2 dia seguinte, ponto novo');
  eq([b.t.patrimonio_historico[0].patrimonio_total, b.t.patrimonio_historico[0].em_conta, b.t.patrimonio_historico[0].reserva], [2050.56, 350, 500.56], '§2 grava as partes');
  b = banco({ ...base(), investimentos: [] }); b.agora = '2026-12-14T15:00:00Z'; eq([await P.fotografar(G, { supabase: b, soComInvestimento: true }), b.escritas.length], [null, 0], '§2 sync sem investimento não grava');

  // §3 Sem a migration 228
  b = banco(base(), { sem228: true }); b.agora = '2026-12-14T15:00:00Z'; await P.fotografar(G, { supabase: b, agora: new Date(b.agora) });
  eq([b.t.patrimonio_historico.length, b.t.patrimonio_historico[0].investido, 'em_conta' in b.t.patrimonio_historico[0]], [1, 1500.56, false], '§3 guarda o ponto mesmo sem as colunas');
  eq(await P.lerHistorico(G, { supabase: b }), [{ data: '2026-12-14', em_conta: null, caixinhas: null, reserva: null, investido: 1500.56, total: null, foto_em: '2026-12-14T15:00:00.000Z' }], '§3 total desconhecido é null, não zero');

  // §4 A série
  const L = (data, o) => ({ data, investido: null, em_conta: null, caixinhas: null, reserva: null, ...o });
  eq(P.serieDoPatrimonio([
    L('2026-12-02T23:59:00Z', { investido: 100 }), L('2026-12-02T14:00:00Z', { investido: 90, em_conta: 10 }),
    L('2026-12-01T14:00:00Z', { investido: 80, em_conta: 5 }), L('2026-12-01T20:00:00Z', { investido: 81, em_conta: 6, caixinhas: 3, reserva: 40 }),
    L('2026-11-30T14:00:00Z', {}),
  ]), [
    { data: '2026-12-01', em_conta: 6, caixinhas: 3, reserva: 40, investido: 81, total: 90, foto_em: '2026-12-01T20:00:00.000Z' },
    { data: '2026-12-02', em_conta: 10, caixinhas: null, reserva: null, investido: 90, total: 100, foto_em: '2026-12-02T14:00:00.000Z' },
  ], '§4 um por dia, com as partes vence, vazio sai, ordem crescente; foto_em = a hora da foto que valeu');
  eq(P.serieDoPatrimonio([L('2026-12-02T01:00:00Z', { investido: 1, em_conta: 1 })])[0].data, '2026-12-01', '§4 o dia é o de São Paulo');
  eq(P.serieDoPatrimonio(null), [], '§4 vazio');

  // §5 Quem grava usa ESTE arquivo
  const ler = (p) => require('fs').readFileSync(require('path').join(__dirname, '..', p), 'utf8');
  eq(/patrimonio_historico'\)\s*\.(insert|update)/.test(ler('src/jobs/index.js') + ler('src/services/polpCelcoinSync.js')), false, '§5 ninguém grava a foto por fora');
  console.log(`${n} verificações · ${f ? `${f} FALHAS` : 'todas ok'}`); process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
