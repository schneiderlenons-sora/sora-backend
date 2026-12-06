// =============================================================================
// EVAL — CONTA FIXA dividida (migration 212, services/divisaoFixa.js).
//
//   §1 a regra pura: desde quando vale, uma vez só por lançamento, dividido à
//      mão é respeitado, pendente/conta do banco esperam, valor maior que a
//      conta não divide, nunca cruza grupo;
//   §2 salvar a divisão na conta fixa (o "desde" só muda quando a divisão muda);
//   §3 o IO com banco falso: divide, marca, trava de corrida, sem a 212 não faz
//      nada, rodar de novo não muda nada.
//
// Rodar:  node evals/divisaoFixa.eval.js
// =============================================================================
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso';
const path = require('path');
const F = require(path.resolve(__dirname, '../src/services/divisaoFixa.js'));

const falhas = [];
let total = 0;
const ok = (c, m) => { total++; if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}\n      esperado ${JSON.stringify(b)}\n      veio     ${JSON.stringify(a)}`);

// ── §1 regra pura ──────────────────────────────────────────────────────────
const REC = { id: 'r1', grupo_id: 'g', tipo: 'Gasto', dividida_com: 'Esposa', divisao_modo: 'metade', divisao_valor: null, divisao_desde: '2026-12' };
const tx = (o) => ({ id: 't', grupo_id: 'g', recorrencia_id: 'r1', competencia: '2026-12', tipo: 'Gasto', valor: 522, categoria: 'Moradia', pago: true, carteira_nome: 'Itaú', ...o });
const conta = { tipo: 'Corrente', of_conta_id: null };
const plano = (txs, recs = [REC], cart = () => conta) => F.planoDivisaoFixa(recs, txs, cart);

eq(plano([tx({ id: 'a' })]), { dividir: [{ id: 'a', grupo_id: 'g', patch: { dividida_com: 'Esposa', parte_outro: 261, divisao_fixa_aplicada: true } }], marcar: [] },
  '§1 boleto de 522 meio a meio: parte 261 e marcado');
eq(plano([tx({ id: 'a', competencia: '2026-11' })]), { dividir: [], marcar: [] }, '⚠️ §1 mês ANTES do "desde": nunca tocado');
eq(plano([tx({ id: 'a', competencia: '2027-01' })]).dividir.length, 1, '§1 mês seguinte: divide');
eq(plano([tx({ id: 'a', competencia: null })]), { dividir: [], marcar: [] }, '§1 sem competência: não toca');
eq(plano([tx({ id: 'a', divisao_fixa_aplicada: true })]), { dividir: [], marcar: [] }, '⚠️ §1 já passou uma vez (a pessoa tirou a divisão): não volta');
eq(plano([tx({ id: 'a', dividida_com: 'Mãe', parte_outro: 100 })]), { dividir: [], marcar: [{ id: 'a', grupo_id: 'g' }] }, '§1 dividido à mão: respeita e só marca');
eq(plano([tx({ id: 'a', pago: false })]), { dividir: [], marcar: [] }, '⚠️ §1 pendente: espera, SEM marcar (divide quando pagar)');
eq(plano([tx({ id: 'a' })], [REC], () => ({ tipo: 'Corrente', of_conta_id: 'of1' })), { dividir: [], marcar: [] },
  '⚠️ §1 manual em conta do banco: espera, SEM marcar (o lançamento do banco herda o vínculo)');
eq(plano([tx({ id: 'a', of_tx_id: 'x' })], [REC], () => ({ tipo: 'Corrente', of_conta_id: 'of1' })).dividir.length, 1, '§1 lançamento que veio do banco: divide');
eq(plano([tx({ id: 'a', moeda: 'USD' })]), { dividir: [], marcar: [{ id: 'a', grupo_id: 'g' }] }, '§1 outra moeda: não divide, marca (permanente)');
eq(plano([tx({ id: 'a', transferencia: true })]).marcar.length, 1, '§1 transferência: marca');
eq(plano([tx({ id: 'a', tipo: 'Recebimento' })]).marcar.length, 1, '§1 entrada: marca');
eq(plano([tx({ id: 'a', pago: false })], [REC], () => ({ tipo: 'Crédito' })).dividir.length, 1, '§1 conta fixa no cartão: divide como a compra do cartão');
const recValor = { ...REC, divisao_modo: 'valor', divisao_valor: 200 };
eq(plano([tx({ id: 'a', valor: 180 })], [recValor]), { dividir: [], marcar: [{ id: 'a', grupo_id: 'g' }] }, '⚠️ §1 valor fixo 200 numa conta de 180: não divide, marca');
eq(plano([tx({ id: 'a', valor: 250 })], [recValor]).dividir[0].patch.parte_outro, 200, '§1 valor fixo 200 numa conta de 250: parte 200');
eq(plano([tx({ id: 'a', valor: 243.17 })]).dividir[0].patch.parte_outro, 121.58, '§1 luz de 243,17: centavo ímpar fica com quem pagou');
eq(plano([tx({ id: 'a', grupo_id: 'h' })]), { dividir: [], marcar: [] }, '⚠️ §1 lançamento de OUTRO grupo com o mesmo recorrencia_id: nunca');
eq(plano([tx({ id: 'a', recorrencia_id: 'r9' })]), { dividir: [], marcar: [] }, '§1 outra conta fixa (sem divisão): não toca');
eq(plano([tx({ id: 'a' })], [{ ...REC, divisao_desde: null }]), { dividir: [], marcar: [] }, '§1 divisão sem "desde": inválida, não toca');
eq(plano([tx({ id: 'a' })], [{ ...REC, divisao_modo: 'valor', divisao_valor: 0 }]), { dividir: [], marcar: [] }, '§1 valor zero: inválida, não toca');
eq(plano([null, {}, tx({ id: 'a' })]).dividir.length, 1, '§1 linha vazia no meio: ignora');

eq(F.divisaoDaRecorrencia(REC), { com: 'Esposa', modo: 'metade' }, '§1 divisão da conta fixa (metade)');
eq(F.divisaoDaRecorrencia(recValor), { com: 'Esposa', modo: 'valor', valor: 200 }, '§1 divisão da conta fixa (valor)');
eq(F.competenciaSP(new Date('2026-12-01T02:30:00Z')), '2026-11', '⚠️ §1 competência em SÃO PAULO (23h30 de 30/11 ainda é novembro)');

// ── §2 salvar a divisão ────────────────────────────────────────────────────
const vazia = { id: 'r1', tipo: 'Gasto', dividida_com: null };
eq(F.patchDaRecorrencia(vazia, { com: 'Esposa', modo: 'metade' }, '2026-12'),
  { ok: true, patch: { dividida_com: 'Esposa', divisao_modo: 'metade', divisao_valor: null, divisao_desde: '2026-12' } }, '§2 dividir: vale do mês atual');
eq(F.patchDaRecorrencia(REC, { com: 'Esposa', modo: 'metade' }, '2027-02'), { ok: true, patch: null }, '⚠️ §2 mesma divisão: nada muda (o "desde" fica)');
eq(F.patchDaRecorrencia(REC, { com: 'Esposa', modo: 'valor', valor: 150 }, '2027-02').patch,
  { dividida_com: 'Esposa', divisao_modo: 'valor', divisao_valor: 150, divisao_desde: '2027-02' }, '§2 mudou: vale do mês atual em diante');
eq(F.patchDaRecorrencia(REC, null, '2027-02'), { ok: true, patch: { dividida_com: null, divisao_modo: null, divisao_valor: null, divisao_desde: null } }, '§2 tirar');
eq(F.patchDaRecorrencia(vazia, null, '2027-02'), { ok: true, patch: null }, '§2 tirar o que não tinha: nada');
eq(F.patchDaRecorrencia({ ...vazia, tipo: 'Recebimento' }, { com: 'E', modo: 'metade' }, '2026-12').ok, false, '§2 receita fixa: recusa');
eq(F.patchDaRecorrencia(vazia, { com: ' ', modo: 'metade' }, '2026-12').ok, false, '§2 sem nome: recusa');
eq(F.patchDaRecorrencia(null, { com: 'E', modo: 'metade' }, '2026-12').ok, false, '§2 sem conta fixa: recusa');

// ── §3 IO com banco falso ──────────────────────────────────────────────────
function mundo(tabelas, cfg = {}) {
  const log = [];
  const from = (nome) => {
    const f = []; let modo = 'select', patch = null, colunas = '*';
    const casa = (r) => f.every(([op, c, v]) => {
      if (op === 'eq') return r[c] === v;
      if (op === 'in') return v.includes(r[c]);
      if (op === 'notnull') return r[c] != null;
      if (op === 'isnull') return r[c] == null;
      if (op === 'gte') return r[c] != null && String(r[c]) >= String(v);
      return true;
    });
    const exec = () => {
      if (cfg.sem212 && (/divisao|dividida/.test(colunas) || (patch && Object.keys(patch).some((k) => /divisao/.test(k))))) {
        return { data: null, error: { message: 'column recorrencias.divisao_modo does not exist' } };
      }
      const rows = tabelas[nome] || [];
      if (modo === 'select') return { data: rows.filter(casa).map((r) => ({ ...r })), error: null };
      const alvo = rows.filter(casa);
      if (cfg.antesDoUpdate) cfg.antesDoUpdate(tabelas);
      const alvo2 = rows.filter(casa);   // re-filtra: a trava de corrida vale no momento do update
      alvo2.forEach((r) => Object.assign(r, patch));
      log.push(['update', nome, alvo2.length]);
      void alvo;
      return { data: alvo2.map((r) => ({ id: r.id })), error: null };
    };
    const q = {
      select(c) { if (modo === 'select') colunas = c || '*'; return q; },
      update(p) { modo = 'update'; patch = p; return q; },
      eq(c, v) { f.push(['eq', c, v]); return q; },
      in(c, v) { f.push(['in', c, v]); return q; },
      not(c, op, v) { if (op === 'is' && v === null) f.push(['notnull', c]); return q; },
      is(c, v) { if (v === null) f.push(['isnull', c]); return q; },
      gte(c, v) { f.push(['gte', c, v]); return q; },
      limit() { return q; },
      then(a, b) { return Promise.resolve(exec()).then(a, b); },
    };
    return q;
  };
  return { db: { from }, tabelas, log };
}

(async () => {
  const base = () => ({
    recorrencias: [
      { ...REC },
      { id: 'r2', grupo_id: 'g', tipo: 'Gasto', dividida_com: null, divisao_modo: null, divisao_valor: null, divisao_desde: null },
      { id: 'r3', grupo_id: 'h', tipo: 'Gasto', dividida_com: 'Irmão', divisao_modo: 'valor', divisao_valor: 50, divisao_desde: '2026-12' },
    ],
    transacoes: [
      tx({ id: 'nov', competencia: '2026-11' }),                                  // antes do desde
      tx({ id: 'dez' }),                                                          // divide
      tx({ id: 'pend', pago: false, competencia: '2027-01' }),                    // espera
      tx({ id: 'manual', dividida_com: 'Mãe', parte_outro: 10 }),                 // dividido à mão
      tx({ id: 'outra', recorrencia_id: 'r2' }),                                  // conta fixa sem divisão
      tx({ id: 'h1', grupo_id: 'h', recorrencia_id: 'r3', valor: 40, carteira_nome: 'Caixa' }),  // 50 > 40: marca
      tx({ id: 'h2', grupo_id: 'h', recorrencia_id: 'r3', valor: 90, carteira_nome: 'Caixa', competencia: '2027-01' }),
    ],
    wallets: [
      { grupo_id: 'g', nome: 'Itaú', tipo: 'Corrente', of_conta_id: null },
      { grupo_id: 'h', nome: 'Caixa', tipo: 'Corrente', of_conta_id: null },
    ],
  });

  let m = mundo(base());
  let r = await F.aplicarDivisoesFixas({}, { supabase: m.db });
  const T = (id) => m.tabelas.transacoes.find((t) => t.id === id);
  eq([r.divididas, r.marcadas], [2, 1], '§3 varredura: 2 divididos (dez, h2), 1 marcado (h1)');
  eq([T('dez').dividida_com, T('dez').parte_outro, T('dez').divisao_fixa_aplicada], ['Esposa', 261, true], '§3 dezembro dividido');
  eq([T('h2').dividida_com, T('h2').parte_outro], ['Irmão', 50], '§3 outro grupo, com a divisão DELE');
  eq([T('h1').dividida_com, T('h1').divisao_fixa_aplicada], [undefined, true], '§3 valor maior que a conta: marcado sem dividir');
  eq([T('nov').dividida_com, T('nov').divisao_fixa_aplicada], [undefined, undefined], '⚠️ §3 novembro (antes do desde) intocado');
  eq([T('pend').dividida_com, T('pend').divisao_fixa_aplicada], [undefined, undefined], '⚠️ §3 pendente intocado (nem marcado)');
  eq([T('manual').dividida_com, T('manual').parte_outro], ['Mãe', 10], '§3 dividido à mão intocado');
  eq(T('outra').dividida_com, undefined, '§3 conta fixa sem divisão intocada');

  // Rodar de novo: nada muda.
  const antes = JSON.stringify(m.tabelas.transacoes);
  r = await F.aplicarDivisoesFixas({}, { supabase: m.db });
  eq([r.divididas, r.marcadas, JSON.stringify(m.tabelas.transacoes) === antes], [0, 0, true], '⚠️ §3 rodar de novo: nada muda (idempotente)');

  // Pendente que foi pago: entra no ciclo seguinte.
  T('pend').pago = true;
  r = await F.aplicarDivisoesFixas({}, { supabase: m.db });
  eq([r.divididas, T('pend').parte_outro], [1, 261], '§3 pendente pago: dividido no ciclo seguinte');

  // A pessoa tirou a divisão de dezembro: não volta.
  Object.assign(T('dez'), { dividida_com: null, parte_outro: null });
  r = await F.aplicarDivisoesFixas({}, { supabase: m.db });
  eq([r.divididas, T('dez').dividida_com], [0, null], '⚠️ §3 tirou a divisão do mês: não volta');

  // Só uma conta fixa (logo depois de salvar pela tela).
  m = mundo(base());
  r = await F.aplicarDivisoesFixas({ grupoId: 'g', recorrenciaId: 'r1' }, { supabase: m.db });
  eq([r.divididas, m.tabelas.transacoes.find((t) => t.id === 'h2').dividida_com], [1, undefined], '§3 filtro por conta fixa: só ela');

  // Trava de corrida: a pessoa dividiu à mão entre a leitura e o update.
  m = mundo(base(), { antesDoUpdate: (tb) => { const t = tb.transacoes.find((x) => x.id === 'dez'); if (!t.dividida_com) { t.dividida_com = 'Mãe'; t.parte_outro = 5; } } });
  r = await F.aplicarDivisoesFixas({ recorrenciaId: 'r1' }, { supabase: m.db });
  eq([m.tabelas.transacoes.find((t) => t.id === 'dez').dividida_com, m.tabelas.transacoes.find((t) => t.id === 'dez').parte_outro], ['Mãe', 5],
    '⚠️ §3 trava de corrida: a divisão feita à mão no meio do caminho não é sobrescrita');

  // Sem a 212: não faz nada, não lança erro.
  m = mundo(base(), { sem212: true });
  r = await F.aplicarDivisoesFixas({}, { supabase: m.db });
  eq([r.divididas, r.marcadas, r.erro, m.log.length], [0, 0, 'sem_migracao', 0], '⚠️ §3 sem a 212: nada gravado, erro reconhecido');

  // Banco fora: devolve erro, não lança.
  r = await F.aplicarDivisoesFixas({}, { supabase: { from: () => { throw new Error('rede caiu'); } } });
  eq([r.divididas, r.erro], [0, 'rede caiu'], '§3 banco fora: não lança, devolve o erro');

  // Ninguém dividiu conta fixa: uma consulta só.
  let consultas = 0;
  const vazio = mundo({ recorrencias: [], transacoes: [], wallets: [] });
  const contador = { from: (n) => { consultas++; return vazio.db.from(n); } };
  await F.aplicarDivisoesFixas({}, { supabase: contador });
  eq(consultas, 1, '§3 ninguém dividiu conta fixa: 1 consulta por ciclo (custo do job)');

  console.log(`\n${total} verificações · ${falhas.length ? `${falhas.length} FALHAS` : 'todas ok'}`);
  if (falhas.length) { for (const f of falhas) console.log('  ✘ ' + f); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
