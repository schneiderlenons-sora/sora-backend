// =============================================================================
// EVAL — investimentos do Cesar (26/12/2026):
//   1) a evolução começava no dia do cadastro, não da compra;
//   2) renda fixa a % do CDI/Selic não rendia (ficava em 0%);
//   3) sugestão: rentabilidade média desde a compra.
//
// Rodar: npm run eval:rendimento-investimento
// =============================================================================
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const PF = require('../src/services/rendaFixaPosFixada');
const RM = require('../src/services/rentabilidadeMedia');
const { lerSerie, taxasDiarias } = require('../src/services/taxasBcb');

const casos = [];
const caso = (nome, fn) => casos.push([nome, fn]);
const perto = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} esperado ${b}, veio ${a}`);

const CDB = { id: 'c1', grupo_id: 'g', ticker: null, of_id: null, origem: 'manual', indexador: 'CDI', percentual_indexador: 100, valor_atual: 10000, valor_aportado: 10000, rendimento_ate: '2026-12-20' };
const TAXAS = [
  { data: '2026-12-18', valor: 0.050788 }, { data: '2026-12-21', valor: 0.050788 },
  { data: '2026-12-22', valor: 0.050788 }, { data: '2026-12-23', valor: 0.050788 },
];

// ── Pós-fixado: quem rende ──────────────────────────────────────────────────
caso('índice: CDI, DI e Selic; o resto não', () => {
  assert.deepStrictEqual(['CDI', 'cdi', ' DI ', 'Selic', 'SELIC', 'IPCA', 'Pré-fixado', '', null].map(PF.indiceDe),
    ['cdi', 'cdi', 'cdi', 'selic', 'selic', null, null, null, null]);
});
caso('rende sozinho: só manual, sem ticker, CDI/Selic e % entre 10 e 300', () => {
  assert.strictEqual(PF.rendeSozinho(CDB), true);
  assert.strictEqual(PF.rendeSozinho({ ...CDB, of_id: 'x' }), false, 'Open Finance');
  assert.strictEqual(PF.rendeSozinho({ ...CDB, origem: 'of' }), false, 'origem of');
  assert.strictEqual(PF.rendeSozinho({ ...CDB, ticker: 'LFTB11' }), false, 'ticker tem cotação');
  assert.strictEqual(PF.rendeSozinho({ ...CDB, percentual_indexador: 1.1 }), false, 'fração digitada');
  assert.strictEqual(PF.rendeSozinho({ ...CDB, percentual_indexador: null }), false);
  assert.strictEqual(PF.rendeSozinho({ ...CDB, percentual_indexador: 0 }), false);
  assert.strictEqual(PF.rendeSozinho({ ...CDB, indexador: 'IPCA' }), false);
  assert.strictEqual(PF.rendeSozinho({ ...CDB, indexador: 'Selic', percentual_indexador: 300 }), true);
});

// ── Pós-fixado: a conta ─────────────────────────────────────────────────────
caso('fator: só as taxas depois da base e até hoje, % do índice aplicado', () => {
  const f = PF.fatorAcumulado(TAXAS, 100, '2026-12-21', '2026-12-22');
  assert.strictEqual(f.dias, 1); assert.strictEqual(f.ultimo, '2026-12-22');
  perto(f.fator, 1.00050788, 1e-12);
  const g = PF.fatorAcumulado(TAXAS, 110, '2026-12-20', '2026-12-31');
  assert.strictEqual(g.dias, 3);
  perto(g.fator, Math.pow(1 + 0.00050788 * 1.1, 3), 1e-12);
});
caso('um ano de CDI a ~13,65% a.a. dá ~13,65% (252 dias úteis)', () => {
  const diaria = (Math.pow(1.1365, 1 / 252) - 1) * 100;
  const taxas = Array.from({ length: 252 }, (_, i) => ({ data: `2025-${String(1 + Math.floor(i / 21)).padStart(2, '0')}-${String(1 + (i % 21)).padStart(2, '0')}`, valor: diaria }));
  perto(PF.fatorAcumulado(taxas, 100, '2024-12-31', '2026-01-01').fator, 1.1365, 1e-9);
});
caso('plano: rende 3 dias, grava o último dia aplicado e a rentabilidade', () => {
  const p = PF.planoDeRendimento(CDB, TAXAS, '2026-12-26', new Date('2026-12-26T23:30:00Z'));
  assert.strictEqual(p.dias, 3);
  assert.strictEqual(p.patch.valor_atual, Math.round(10000 * Math.pow(1.00050788, 3) * 100) / 100);
  assert.strictEqual(p.patch.rendimento_ate, '2026-12-23');
  assert.ok(p.patch.rentabilidade > 0);
  assert.strictEqual(p.patch.ultima_atualizacao, '2026-12-26T23:30:00.000Z');
});
caso('plano: sem dia novo não grava nada (não repete dia)', () => {
  assert.strictEqual(PF.planoDeRendimento({ ...CDB, rendimento_ate: '2026-12-23' }, TAXAS, '2026-12-26'), null);
});
caso('plano: nunca rendeu → marca o começo em ONTEM e não mexe no valor (sem retroativo)', () => {
  const p = PF.planoDeRendimento({ ...CDB, rendimento_ate: null }, TAXAS, '2026-12-26');
  assert.deepStrictEqual(p.patch, { rendimento_ate: '2026-12-25' });
});
caso('plano: taxa de amanhã (fuso) não entra', () => {
  const p = PF.planoDeRendimento({ ...CDB, rendimento_ate: '2026-12-22' }, TAXAS, '2026-12-22');
  assert.strictEqual(p, null);
});
caso('plano: investimento que não rende → null', () => {
  assert.strictEqual(PF.planoDeRendimento({ ...CDB, of_id: 'x' }, TAXAS, '2026-12-26'), null);
});
caso('cadastro: compra antiga + valor = aplicado → rende desde a compra (inclui o dia da compra)', () => {
  assert.strictEqual(PF.inicioDoRendimento({ ...CDB, data_compra: '2026-05-22', rendimento_ate: undefined }, '2026-12-26'), '2026-05-21');
});
caso('cadastro: valor já diferente do aplicado = é o de hoje → começa ontem', () => {
  assert.strictEqual(PF.inicioDoRendimento({ ...CDB, valor_atual: 10500, data_compra: '2026-05-22' }, '2026-12-26'), '2026-12-25');
});
caso('cadastro: compra hoje ou sem data → começa ontem; IPCA → nada', () => {
  assert.strictEqual(PF.inicioDoRendimento({ ...CDB, data_compra: '2026-12-26' }, '2026-12-26'), '2026-12-25');
  assert.strictEqual(PF.inicioDoRendimento({ ...CDB, data_compra: null }, '2026-12-26'), '2026-12-25');
  assert.strictEqual(PF.inicioDoRendimento({ ...CDB, indexador: 'IPCA' }, '2026-12-26'), null);
});

// ── Banco Central ───────────────────────────────────────────────────────────
caso('SGS: lê dd/mm/aaaa, ordena e recusa taxa diária absurda', () => {
  assert.deepStrictEqual(lerSerie([{ data: '22/12/2026', valor: '0.050788' }, { data: '18/12/2026', valor: '0.05' }]),
    [{ data: '2026-12-18', valor: 0.05 }, { data: '2026-12-22', valor: 0.050788 }]);
  assert.throws(() => lerSerie([{ data: '22/12/2026', valor: '1.5' }]));
  assert.throws(() => lerSerie([{ data: '2026-12-22', valor: '0.05' }]));
  assert.throws(() => lerSerie({ erro: 1 }));
});
const resposta = (status, corpo) => async () => ({ status, ok: status < 400, text: async () => JSON.stringify(corpo) });
caso('SGS: 404 "not found" é lista vazia; 500 estoura; série 12 = CDI e 11 = Selic', async () => {
  assert.deepStrictEqual(await taxasDiarias('cdi', '2026-12-26', '2026-12-27', { fetchImpl: resposta(404, { erro: { detail: 'Value(s) not found' } }) }), []);
  await assert.rejects(taxasDiarias('cdi', '2026-12-01', '2026-12-27', { fetchImpl: resposta(500, {}) }));
  const urls = [];
  const pega = async (u) => { urls.push(u); return { status: 200, ok: true, text: async () => '[]' }; };
  await taxasDiarias('cdi', '2026-12-01', '2026-12-27', { fetchImpl: pega });
  await taxasDiarias('selic', '2026-12-01', '2026-12-27', { fetchImpl: pega });
  assert.match(urls[0], /sgs\.12\/dados\?formato=json&dataInicial=01\/12\/2026&dataFinal=27\/12\/2026/);
  assert.match(urls[1], /sgs\.11\//);
});

// ── Job: grava só se ninguém mexeu no meio ─────────────────────────────────
function bancoFalso(linhas, { erroSelect = null, mexer = null } = {}) {
  const updates = [];
  return {
    updates,
    from() {
      const q = { ops: [], patch: null };
      const api = {
        select(c) { q.ops.push(['select', c]); return api; },
        not(...a) { q.ops.push(['not', ...a]); return api; },
        eq(...a) { q.ops.push(['eq', ...a]); return api; },
        is(...a) { q.ops.push(['is', ...a]); return api; },
        update(p) { q.patch = p; return api; },
        then(ok, erro) {
          const id = q.ops.find((o) => o[0] === 'eq' && o[1] === 'id')?.[2];
          if (q.patch) {
            const row = linhas.find((r) => r.id === id);
            if (mexer) { mexer(row); mexer = null; }
            const igual = q.ops.filter((o) => o[0] === 'eq' && o[1] !== 'id').every((o) => row[o[1]] === o[2])
              && q.ops.filter((o) => o[0] === 'is').every((o) => row[o[1]] == null);
            updates.push({ id, patch: q.patch, ops: q.ops, gravou: igual });
            if (igual) Object.assign(row, q.patch);
            return Promise.resolve({ data: igual ? [{ id }] : [], error: null }).then(ok, erro);
          }
          if (erroSelect) return Promise.resolve({ data: null, error: erroSelect }).then(ok, erro);
          return Promise.resolve({ data: linhas.filter((r) => !id || r.id === id).map((r) => ({ ...r })), error: null }).then(ok, erro);
        },
      };
      return api;
    },
  };
}
const fetchTaxas = async () => ({ status: 200, ok: true, text: async () => JSON.stringify(TAXAS.map((t) => ({ data: t.data.split('-').reverse().join('/'), valor: String(t.valor) }))) });

caso('job: rende, inicia o que nunca rendeu e ignora o do banco', async () => {
  const linhas = [{ ...CDB }, { ...CDB, id: 'c2', rendimento_ate: null }, { ...CDB, id: 'c3', of_id: 'x' }];
  const db = bancoFalso(linhas);
  const r = await PF.renderPosFixados({ supabase: db, hoje: '2026-12-26', fetchImpl: fetchTaxas });
  assert.deepStrictEqual({ a: r.atualizados, i: r.iniciados }, { a: 1, i: 1 });
  assert.ok(linhas[0].valor_atual > 10000);
  assert.strictEqual(linhas[1].valor_atual, 10000);
  assert.strictEqual(linhas[1].rendimento_ate, '2026-12-25');
  assert.strictEqual(linhas[2].valor_atual, 10000);
});
caso('job: a pessoa digitou um valor no meio → o dela vale, nada é gravado', async () => {
  const linhas = [{ ...CDB }];
  const db = bancoFalso(linhas, { mexer: (row) => { row.valor_atual = 12345.67; } });
  const r = await PF.renderPosFixados({ supabase: db, hoje: '2026-12-26', fetchImpl: fetchTaxas });
  assert.strictEqual(r.atualizados, 0);
  assert.strictEqual(linhas[0].valor_atual, 12345.67);
  assert.ok(db.updates[0].ops.some((o) => o[0] === 'eq' && o[1] === 'valor_atual'), 'trava pelo valor lido');
  assert.ok(db.updates[0].ops.some((o) => o[0] === 'eq' && o[1] === 'rendimento_ate'), 'trava pelo dia lido');
});
caso('job: sem a migration 249 → pendente, sem estourar', async () => {
  const db = bancoFalso([], { erroSelect: { message: 'column investimentos.rendimento_ate does not exist' } });
  const r = await PF.renderPosFixados({ supabase: db, hoje: '2026-12-26', fetchImpl: fetchTaxas });
  assert.strictEqual(r.pendente, true);
});
caso('job: rodar duas vezes no mesmo dia não rende em dobro', async () => {
  const linhas = [{ ...CDB }];
  const db = bancoFalso(linhas);
  await PF.renderPosFixados({ supabase: db, hoje: '2026-12-26', fetchImpl: fetchTaxas });
  const depois1 = linhas[0].valor_atual;
  await PF.renderPosFixados({ supabase: db, hoje: '2026-12-26', fetchImpl: fetchTaxas });
  assert.strictEqual(linhas[0].valor_atual, depois1);
});

// ── Média desde a compra ────────────────────────────────────────────────────
const FUNDO = { id: 'f1', of_id: null, origem: 'manual', data_compra: '2024-12-26T00:00:00+00:00', valor_aportado: 1000, valor_atual: 1210, created_at: '2026-12-26T15:00:00Z' };
caso('fluxos: o inicial é o aplicado menos os aportes, na data da compra', () => {
  const f = RM.fluxosDoInvestimento({ ...FUNDO, valor_aportado: 2000 }, [{ tipo: 'aporte', valor: 1000, data: '2025-12-26T15:00:00Z' }]);
  assert.deepStrictEqual(f, [{ dia: '2024-12-26', valor: 1000 }, { dia: '2025-12-26', valor: 1000 }]);
});
caso('fluxos: do banco, sem data de compra, resgate sem custo ou contas que não fecham → null', () => {
  assert.strictEqual(RM.fluxosDoInvestimento({ ...FUNDO, of_id: 'x' }, []), null);
  assert.strictEqual(RM.fluxosDoInvestimento({ ...FUNDO, data_compra: null }, []), null);
  assert.strictEqual(RM.fluxosDoInvestimento(FUNDO, [{ tipo: 'resgate', valor: 100, data: '2025-06-01T15:00:00Z', custo: null }]), null);
  assert.strictEqual(RM.fluxosDoInvestimento(FUNDO, [{ tipo: 'aporte', valor: 5000, data: '2025-06-01T15:00:00Z' }]), null);
  assert.strictEqual(RM.fluxosDoInvestimento(FUNDO, [{ tipo: 'aporte', valor: 10, data: 'lixo' }]), null);
});
caso('fluxos: resgate COM custo entra como saída e devolve o custo ao inicial', () => {
  const f = RM.fluxosDoInvestimento({ ...FUNDO, valor_aportado: 900 }, [{ tipo: 'resgate', valor: 150, data: '2025-06-01T15:00:00Z', custo: 100 }]);
  assert.deepStrictEqual(f, [{ dia: '2024-12-26', valor: 1000 }, { dia: '2025-06-01', valor: -150 }]);
});
caso('taxa: 1.000 → 1.210 em 2 anos = 10% ao ano', () => {
  perto(RM.taxaMedia([{ dia: '2024-12-26', valor: 1000 }], 1210, '2026-12-26'), 0.0999, 0.0005);
});
caso('taxa: com aporte no meio a TIR acerta e a conta simples erraria', () => {
  // 1000 (2 anos a 10%) + 1000 (1 ano a 10%) = 1210 + 1100.
  const fluxos = [{ dia: '2024-12-26', valor: 1000 }, { dia: '2025-12-26', valor: 1000 }];
  const r = RM.taxaMedia(fluxos, 2310, '2026-12-26');
  perto(r, 0.0999, 0.0006);
  const simples = Math.pow(2310 / 2000, 1 / 2) - 1;
  assert.ok(Math.abs(simples - 0.10) > 0.02, 'a conta simples daria ~7,5%');
});
caso('taxa: prejuízo dá taxa negativa', () => {
  perto(RM.taxaMedia([{ dia: '2025-12-26', valor: 1000 }], 900, '2026-12-26'), -0.10, 0.001);
});
caso('média: ao ano com 1 ano ou mais; ao mês antes disso', () => {
  const m = RM.mediaDoInvestimento(FUNDO, [], '2026-12-26');
  assert.strictEqual(m.periodo, 'ano'); perto(m.anual, 0.0999, 0.0005);
  assert.strictEqual(m.desde, '2024-12-26');
  const curto = RM.mediaDoInvestimento({ ...FUNDO, data_compra: '2026-08-26', valor_atual: 1040 }, [], '2026-12-26');
  assert.strictEqual(curto.periodo, 'mes');
  perto(curto.mensal, Math.pow(1.04, 1 / 4) - 1, 0.0005);
});
caso('média: menos de 30 dias ou valor igual ao aplicado → nada a afirmar', () => {
  assert.strictEqual(RM.mediaDoInvestimento({ ...FUNDO, data_compra: '2026-12-10' }, [], '2026-12-26'), null);
  assert.strictEqual(RM.mediaDoInvestimento({ ...FUNDO, valor_atual: 1000 }, [], '2026-12-26'), null);
});

// ── Evolução de antes do cadastro ──────────────────────────────────────────
caso('sem nenhuma foto: um ponto por dia da compra até ontem, só "investido", marcado estimado', () => {
  const h = RM.completarHistorico({ historico: [], investimentos: [FUNDO], movsPorInv: new Map(), hoje: '2026-12-26' });
  assert.strictEqual(h[0].data, '2024-12-26');
  assert.strictEqual(h[h.length - 1].data, '2026-12-25');
  assert.strictEqual(h.length, 730);
  assert.ok(h.every((p) => p.estimado === true && p.total === null && p.em_conta === null));
  perto(h[0].investido, 1000, 0.01);
  perto(h[h.length - 1].investido, 1210, 1);
  assert.ok(h[365].investido > 1090 && h[365].investido < 1110, 'cresce na taxa média');
});
caso('com fotos: só os dias antes do CADASTRO ganham a estimativa (no total também)', () => {
  const fotos = [
    { data: '2026-12-01', em_conta: 500, caixinhas: 0, reserva: 0, investido: 2000, total: 2500 },
    { data: '2026-12-10', em_conta: 500, caixinhas: 0, reserva: 0, investido: 3200, total: 3700 },
    { data: '2026-12-20', em_conta: 500, caixinhas: 0, reserva: 0, investido: 3210, total: 3710 },
  ];
  const novo = { ...FUNDO, created_at: '2026-12-10T15:00:00Z' };
  const velho = { id: 'v', of_id: 'banco', origem: 'of', valor_atual: 2000, valor_aportado: 2000, created_at: '2026-01-01T00:00:00Z', data_compra: null };
  const h = RM.completarHistorico({ historico: fotos, investimentos: [novo, velho], movsPorInv: new Map(), hoje: '2026-12-26' });
  assert.strictEqual(h.length, 3, 'com investimento do banco, não inventa o começo');
  assert.strictEqual(h[0].estimado, true);
  perto(h[0].investido, 2000 + 1000 * Math.pow(1.21, (Date.parse('2026-12-01') - Date.parse('2024-12-26')) / 86400000 / 730), 1);
  assert.strictEqual(h[0].total, Math.round((h[0].investido + 500) * 100) / 100);
  assert.deepStrictEqual(h[1], fotos[1], 'no dia do cadastro a foto já o inclui: não soma de novo');
  assert.deepStrictEqual(h[2], fotos[2], 'depois do cadastro a foto vale');
});
caso('nada a estimar → histórico intacto', () => {
  const fotos = [{ data: '2026-12-01', em_conta: 1, caixinhas: 0, reserva: 0, investido: 2, total: 3 }];
  const h = RM.completarHistorico({ historico: fotos, investimentos: [{ ...FUNDO, data_compra: '2026-12-20T00:00:00+00:00', created_at: '2026-12-20T12:00:00Z' }], movsPorInv: new Map(), hoje: '2026-12-26' });
  assert.deepStrictEqual(h, fotos);
});
caso('cadastrado DEPOIS da foto, no mesmo dia: a foto não tem, a estimativa entra (Cesar)', () => {
  // Foto das 23:59 UTC = 20h59 em São Paulo; cadastro às 22h29 de São Paulo.
  const fotos = [{ data: '2026-12-25', em_conta: 0, caixinhas: 0, reserva: 0, investido: 0, total: 0, foto_em: '2026-12-25T23:59:27.344Z' }];
  const depois = { ...FUNDO, created_at: '2026-12-26T01:29:09Z' };
  const h = RM.completarHistorico({ historico: fotos, investimentos: [depois], movsPorInv: new Map(), hoje: '2026-12-26' });
  const p25 = h.find((p) => p.data === '2026-12-25');
  assert.strictEqual(p25.estimado, true);
  perto(p25.investido, 1210, 1);
  assert.strictEqual(p25.total, p25.investido, 'sem queda falsa no dia da foto');
  // Cadastrado ANTES da foto, no mesmo dia: a foto já o inclui, não soma de novo.
  const antesDaFoto = { ...FUNDO, created_at: '2026-12-25T15:00:00Z' };
  const fotoCom = [{ ...fotos[0], investido: 1210, total: 1210 }];
  const h2 = RM.completarHistorico({ historico: fotoCom, investimentos: [antesDaFoto], movsPorInv: new Map(), hoje: '2026-12-26' });
  assert.deepStrictEqual(h2[h2.length - 1], fotoCom[0]);
  // Série antiga, sem a hora da foto: vale o dia, como antes.
  const semHora = [{ data: '2026-12-25', em_conta: 0, caixinhas: 0, reserva: 0, investido: 0, total: 0 }];
  const h3 = RM.completarHistorico({ historico: semHora, investimentos: [depois], movsPorInv: new Map(), hoje: '2026-12-26' });
  assert.deepStrictEqual(h3[h3.length - 1], semHora[0]);
});
caso('antes da 1ª foto, a aba Total também ganha a estimativa: investimentos + saldo da 1ª foto (Cesar)', () => {
  const fotos = [{ data: '2026-12-20', em_conta: 500, caixinhas: 20, reserva: 0, investido: 0, total: 520, foto_em: '2026-12-20T23:59:00Z' }];
  const h = RM.completarHistorico({ historico: fotos, investimentos: [{ ...FUNDO, created_at: '2026-12-26T15:00:00Z' }], movsPorInv: new Map(), hoje: '2026-12-26' });
  const antes = h.filter((p) => p.data < '2026-12-20');
  assert.ok(antes.length > 700);
  assert.ok(antes.every((p) => p.estimado === true && p.em_conta === null && p.total === Math.round((p.investido + 520) * 100) / 100));
  // 1ª foto sem saldo de conta (antes da migration 228): total segue sem estimativa.
  const semSaldo = [{ data: '2026-12-20', em_conta: null, caixinhas: null, reserva: null, investido: 0, total: null }];
  const h2 = RM.completarHistorico({ historico: semSaldo, investimentos: [{ ...FUNDO, created_at: '2026-12-26T15:00:00Z' }], movsPorInv: new Map(), hoje: '2026-12-26' });
  assert.ok(h2.filter((p) => p.data < '2026-12-20').every((p) => p.total === null));
});
caso('reserva estimada vai na fatia da reserva', () => {
  const h = RM.completarHistorico({ historico: [], investimentos: [{ ...FUNDO, is_reserva_emergencia: true }], movsPorInv: new Map(), hoje: '2026-12-26' });
  assert.strictEqual(h[10].reserva, h[10].investido);
});

// ── Fiação ──────────────────────────────────────────────────────────────────
const rotas = fs.readFileSync(path.join(__dirname, '../src/routes/investimentos.js'), 'utf8');
const jobs = fs.readFileSync(path.join(__dirname, '../src/jobs/index.js'), 'utf8');
caso('rotas: média na lista, estimativa no patrimônio, começo no cadastro, rendimento_ate no valor', () => {
  assert.match(rotas, /media: RM\.mediaDoInvestimento\(/);
  assert.match(rotas, /RM\.completarHistorico\(/);
  assert.match(rotas, /PF\.inicioDoRendimento\(linha, hojeSaoPaulo\(\)\)/);
  assert.match(rotas, /rendimento_ate: PF\.somarDias\(hojeSaoPaulo\(\), -1\)/);
  assert.match(rotas, /if \(error && PF\.faltaColuna\(error\)\)/, 'fallback sem a migration');
});
caso('job: rende ANTES da foto das 23:59', () => {
  const rende = jobs.indexOf("cron.schedule('30 23 * * *'");
  const foto = jobs.indexOf("cron.schedule('59 23 * * *'");
  assert.ok(rende > 0 && foto > rende);
  assert.match(jobs.slice(rende, foto), /renderPosFixados\(\{ supabase \}\)/);
});

(async () => {
  let ok = 0;
  for (const [nome, fn] of casos) {
    try { await fn(); ok++; } catch (e) { console.error(`✗ ${nome}\n  ${e.message}`); process.exitCode = 1; }
  }
  console.log(`${ok}/${casos.length} ok${process.exitCode ? ' — HÁ FALHAS' : ''}`);
})();
