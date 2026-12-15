// EVAL — reagendar várias tarefas e desfazer.  Rodar: npm run eval:tarefas-lote
const banco = require('./apoio/bancoFalso');
const { reagendar, desfazer, dataValida, somaDias, MAX_IDS } = require('../src/services/tarefasLote');

const falhas = []; let total = 0;
const eq = (a, b, m) => { total++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m} — esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)}`); };
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HOJE = '2026-12-12'; const ctx = { hoje: HOJE };
const erro = async (p) => { try { await p; return null; } catch (e) { return [e.status || 500, e.message]; } };
const base = () => ([
  { id: id(1), user_id: 'A', titulo: 'a', concluida: false, data_vencimento: '2026-12-01T00:00:00+00:00', hora: '09:30', prioridade: 'alta', status_kanban: 'em_progresso' },
  { id: id(2), user_id: 'A', titulo: 'b', concluida: false, data_vencimento: '2026-11-20T00:00:00+00:00', hora: null },
  { id: id(3), user_id: 'A', titulo: 'c', concluida: false, data_vencimento: null, hora: null },
  { id: id(4), user_id: 'A', titulo: 'd', concluida: true, data_vencimento: '2026-12-01T00:00:00+00:00' },
  { id: id(5), user_id: 'B', titulo: 'de outra pessoa', concluida: false, data_vencimento: '2026-12-01T00:00:00+00:00' },
  { id: id(6), user_id: 'A', titulo: 'já nesse dia', concluida: false, data_vencimento: '2026-12-20T00:00:00+00:00' },
]);
const dia = (db, n) => { const t = db.T.tarefas.find((x) => x.id === id(n)); return t.data_vencimento && t.data_vencimento.slice(0, 10); };

(async () => {
  for (const v of ['2026-12-12', '2028-02-29']) eq(dataValida(v), true, `data ${v}`);
  for (const v of ['2026-02-31', '2027-02-29', '2026-13-01', '12/12/2026', '', null, undefined, 20261212, '2026-12-12T00:00:00', '20260-12-12']) eq(dataValida(v), false, `data inválida ${v}`);
  eq([somaDias('2026-12-31', 1), somaDias('2028-02-28', 1), somaDias('2027-01-01', -1)], ['2027-01-01', '2028-02-29', '2026-12-31'], 'soma de dias vira mês e ano');

  // ── O caso dela: várias atrasadas para um dia ─────────────────────────
  let db = banco({ tarefas: base() });
  let r = await reagendar(db, 'A', { ids: [1, 2, 3, 4, 5, 6, 99].map(id), data: '2026-12-20' }, ctx);
  eq(r.mudadas.map((m) => [m.id, m.de]), [[id(1), '2026-12-01T00:00:00+00:00'], [id(2), '2026-11-20T00:00:00+00:00'], [id(3), null]], 'mudadas com o prazo anterior');
  eq([r.iguais, r.ignoradas, r.faltaram], [1, 3, 0], 'iguais, ignoradas e faltaram');
  eq([1, 2, 3, 6].map((n) => dia(db, n)), Array(4).fill('2026-12-20'), 'todas no dia novo');
  eq([dia(db, 4), dia(db, 5)], ['2026-12-01', '2026-12-01'], 'concluída e de outra pessoa intactas');
  const t1 = db.T.tarefas[0];
  eq([t1.hora, t1.prioridade, t1.status_kanban, t1.titulo, t1.concluida], ['09:30', 'alta', 'em_progresso', 'a', false], 'só o dia muda');

  // ── Desfazer ──────────────────────────────────────────────────────────
  let d = await desfazer(db, 'A', { para: '2026-12-20', itens: r.mudadas });
  // No banco real a coluna é timestamptz e '2026-12-20' casa com a meia-noite UTC.
  eq([d.voltaram.length, d.mantidas], [3, 0], 'desfez as três');
  eq([1, 2, 3, 6].map((n) => dia(db, n)), ['2026-12-01', '2026-11-20', null, '2026-12-20'], 'cada uma no seu dia; a que já estava lá fica');
  eq(db.T.tarefas[0].hora, '09:30', 'desfazer preserva o horário');
  d = await desfazer(db, 'A', { para: '2026-12-20', itens: r.mudadas });
  eq([d.voltaram.length, d.mantidas], [0, 3], 'desfazer duas vezes não faz nada');

  db = banco({ tarefas: base() });
  r = await reagendar(db, 'A', { ids: [id(1), id(2), id(3)], data: '2026-12-20' }, ctx);
  db.T.tarefas[1].data_vencimento = '2026-12-25';   // mexeu depois do lote
  db.T.tarefas[2].hora = '10:00';                   // pôs horário depois do lote
  d = await desfazer(db, 'A', { para: '2026-12-20', itens: r.mudadas });
  eq([d.voltaram.length, d.mantidas, dia(db, 2)], [2, 1, '2026-12-25'], 'a data escolhida depois do lote fica');
  eq([dia(db, 3), db.T.tarefas[2].hora], [null, null], 'voltou a ficar sem dia: horário sai junto');

  db = banco({ tarefas: base() });
  r = await reagendar(db, 'A', { ids: [id(1)], data: '2026-12-20' }, ctx);
  d = await desfazer(db, 'B', { para: '2026-12-20', itens: r.mudadas });
  eq([d.voltaram.length, dia(db, 1)], [0, '2026-12-20'], 'outra pessoa não desfaz');

  // ── Repetido, duplo toque, mesma data ─────────────────────────────────
  db = banco({ tarefas: base() });
  r = await reagendar(db, 'A', { ids: [id(1), id(1), id(1)], data: '2026-12-20' }, ctx);
  eq([r.mudadas.length, r.ignoradas], [1, 0], 'id repetido conta uma vez');
  r = await reagendar(db, 'A', { ids: [id(1)], data: '2026-12-20' }, ctx);
  eq([r.mudadas.length, r.iguais, r.ignoradas], [0, 1, 0], 'segundo toque não muda nada');

  // Concluída em outro aparelho entre a leitura e a gravação.
  db = banco({ tarefas: base() }, { antesDoUpdate: (t, T) => { T.tarefas[1].concluida = true; } });
  r = await reagendar(db, 'A', { ids: [id(1), id(2)], data: '2026-12-20' }, ctx);
  eq([r.mudadas.map((m) => m.id), r.ignoradas, dia(db, 2)], [[id(1)], 1, '2026-11-20'], 'concluída no meio do caminho não é mexida');

  // ── Datas e pedidos inválidos ─────────────────────────────────────────
  db = banco({ tarefas: base() });
  const tenta = (c) => erro(reagendar(db, 'A', c, ctx));
  eq(await tenta({ ids: [id(1)], data: '2026-12-10' }), [400, 'Escolha uma data de hoje em diante.'], 'data passada');
  eq((await tenta({ ids: [id(1)], data: '0202-12-20' }))[0], 400, 'ano digitado pela metade');
  eq((await tenta({ ids: [id(1)], data: '2126-12-20' }))[0], 400, 'ano longe demais');
  eq((await tenta({ ids: [id(1)] }))[1], 'Escolha a nova data.', 'sem data');
  eq((await tenta({ ids: [], data: '2026-12-20' }))[0], 400, 'nenhuma tarefa');
  eq((await tenta({ data: '2026-12-20' }))[0], 400, 'ids ausente');
  eq((await tenta({ ids: 'abc', data: '2026-12-20' }))[0], 400, 'ids não é lista');
  eq((await tenta({ ids: ["x');drop"], data: '2026-12-20' }))[0], 400, 'id que não é uuid');
  eq((await tenta({ ids: Array.from({ length: MAX_IDS + 1 }, (_, i) => id(i)), data: '2026-12-20' }))[0], 400, 'acima do limite');
  eq((await tenta(undefined))[0], 400, 'corpo vazio');
  eq([1, 2, 3].map((n) => dia(db, n)), ['2026-12-01', '2026-11-20', null], 'pedido inválido não grava nada');
  eq(await tenta({ ids: [id(1)], data: HOJE }), null, 'hoje vale');
  eq(await tenta({ ids: [id(2)], data: '2026-12-11' }), null, '"hoje" de quem está a oeste de Brasília vale');
  const des = (c) => erro(desfazer(db, 'A', c));
  for (const [c, m] of [[undefined, 'vazio'], [{ para: '2026-12-20' }, 'sem itens'], [{ para: '2026-12-20', itens: [null] }, 'item nulo'], [{ para: 'x', itens: [{ id: id(1), de: null }] }, 'dia inválido'], [{ para: '2026-12-20', itens: [{ id: id(1), de: '2026-02-31' }] }, 'prazo anterior inválido']]) eq((await des(c))?.[0], 400, `desfazer ${m}`);

  // ── Tarefas de um compromisso (tabela `subtarefas`) junto com as outras ──
  const subs = () => ([
    { id: id(21), user_id: 'A', compromisso_id: 'c', titulo: 's1', concluida: false, data: '2026-12-05', hora: '08:00', observacao: 'obs' },
    { id: id(22), user_id: 'A', compromisso_id: 'c', titulo: 's2', concluida: false, data: null, hora: null },
    { id: id(23), user_id: 'A', compromisso_id: 'c', titulo: 'feita', concluida: true, data: '2026-12-05' },
    { id: id(24), user_id: 'B', compromisso_id: 'x', titulo: 'alheia', concluida: false, data: '2026-12-05' },
    { id: id(25), user_id: 'A', compromisso_id: 'c', titulo: 'já lá', concluida: false, data: '2026-12-20' },
  ]);
  const diaSub = (b, n) => b.T.subtarefas.find((x) => x.id === id(n)).data;
  db = banco({ tarefas: base(), subtarefas: subs() });
  r = await reagendar(db, 'A', { ids: [id(1)], subtarefas: [21, 22, 23, 24, 25].map(id), data: '2026-12-20' }, ctx);
  eq(r.mudadas, [{ id: id(1), de: '2026-12-01T00:00:00+00:00' }, { id: id(21), de: '2026-12-05', sub: true }, { id: id(22), de: null, sub: true }], 'as duas tabelas, e a marca de qual é qual');
  eq([r.iguais, r.ignoradas, r.faltaram], [1, 2, 0], 'iguais e ignoradas somam as duas');
  eq([21, 22, 23, 24].map((n) => diaSub(db, n)), ['2026-12-20', '2026-12-20', '2026-12-05', '2026-12-05'], 'feita e de outra pessoa intactas');
  eq([db.T.subtarefas[0].hora, db.T.subtarefas[0].observacao, db.T.subtarefas[0].data_vencimento], ['08:00', 'obs', undefined], 'só o dia da subtarefa muda');
  db.T.subtarefas[1].hora = '10:00';
  d = await desfazer(db, 'A', { para: '2026-12-20', itens: r.mudadas });
  eq([d.voltaram.length, d.mantidas], [3, 0], 'desfaz nas duas tabelas');
  eq([diaSub(db, 21), db.T.subtarefas[0].hora, diaSub(db, 22), db.T.subtarefas[1].hora, diaSub(db, 25)], ['2026-12-05', '08:00', null, null, '2026-12-20'], 'sem dia fica sem horário; a que já estava lá fica');
  db = banco({ tarefas: base(), subtarefas: subs() });
  r = await reagendar(db, 'A', { subtarefas: [id(21)], data: '2026-12-20' }, ctx);
  eq([r.mudadas.length, r.ignoradas], [1, 0], 'só de compromisso');
  eq((await desfazer(db, 'B', { para: '2026-12-20', itens: r.mudadas })).voltaram.length, 0, 'outra pessoa não desfaz');
  eq((await desfazer(db, 'A', { para: '2026-12-20', itens: [{ id: id(21), de: '2026-12-05' }] })).voltaram.length, 0, 'sem a marca, não toca na subtarefa');
  eq((await erro(reagendar(db, 'A', { ids: [], subtarefas: 'x', data: '2026-12-20' }, ctx)))[0], 400, 'subtarefas não é lista');
  eq((await erro(reagendar(db, 'A', { ids: Array.from({ length: MAX_IDS }, (_, i) => id(i)), subtarefas: [id(900)], data: '2026-12-20' }, ctx)))[0], 400, 'o limite vale para a soma');
  db = banco({ tarefas: base(), subtarefas: subs() }, { falhaEm: 'subtarefas' });
  eq([(await erro(reagendar(db, 'A', { ids: [id(1)], subtarefas: [id(21)], data: '2026-12-20' }, ctx)))[0], dia(db, 1)], [500, '2026-12-01'], 'falhou a leitura de uma: nada muda na outra');

  // ── Muitas, e falha do banco ──────────────────────────────────────────
  const muitas = () => Array.from({ length: 250 }, (_, i) => ({ id: id(i + 1), user_id: 'A', concluida: false, data_vencimento: somaDias('2026-03-01', i) }));
  db = banco({ tarefas: muitas() });
  r = await reagendar(db, 'A', { ids: muitas().map((t) => t.id), data: '2026-12-20' }, ctx);
  eq([r.mudadas.length, r.faltaram, r.iguais, r.ignoradas], [250, 0, 0, 0], '250 de uma vez');
  await desfazer(db, 'A', { para: '2026-12-20', itens: r.mudadas });
  eq(db.T.tarefas.map((t) => t.data_vencimento), muitas().map((t) => t.data_vencimento), '250 voltam cada uma ao seu dia');

  const falhaNoUpdate = (linhas, qual) => { // a enésima gravação falha
    const b = banco({ tarefas: linhas }); let n = 0;
    return { T: b.T, from: (t) => { const q = b.from(t); const u = q.update; q.update = (v) => { if (++n === qual) { const z = { eq: () => z, in: () => z, select: () => Promise.resolve({ data: null, error: { message: 'caiu' } }) }; return z; } return u(v); }; return q; } };
  };
  db = falhaNoUpdate(muitas(), 2);
  r = await reagendar(db, 'A', { ids: muitas().map((t) => t.id), data: '2026-12-20' }, ctx);
  eq([r.mudadas.length, r.faltaram, r.ignoradas], [150, 100, 0], 'parte falhou: diz quantas faltaram');
  db = falhaNoUpdate(base(), 1);
  eq((await erro(reagendar(db, 'A', { ids: [id(1), id(2)], data: '2026-12-20' }, ctx)))[0], 500, 'falha total vira erro');
  eq([dia(db, 1), dia(db, 2)], ['2026-12-01', '2026-11-20'], 'falha total não muda nada');
  db = banco({ tarefas: base() }, { falhaEm: 'tarefas' });
  eq((await erro(reagendar(db, 'A', { ids: [id(1)], data: '2026-12-20' }, ctx)))[0], 500, 'falha de leitura vira erro');

  console.log(`${total} verificações · ${falhas.length ? `${falhas.length} FALHAS` : 'todas ok'}`);
  if (falhas.length) { for (const f of falhas) console.log('  ✘ ' + f); process.exit(1); }
})();
