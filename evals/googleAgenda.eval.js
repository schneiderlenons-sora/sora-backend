// eval:google-agenda — Sora → Google Agenda, com banco e Google de mentira.
process.env.GOOGLE_AGENDA_CLIENT_ID = 'id';
process.env.GOOGLE_AGENDA_CLIENT_SECRET = 'segredo';
process.env.GOOGLE_AGENDA_ENC_KEY = 'x'.repeat(40);
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
const E = require('../src/services/googleAgendaEventos');
const G = require('../src/services/googleAgenda');
const P = require('../src/services/compromissoPeriodo');

let ok = 0; const falhas = [];
const eq = (a, b, m) => (JSON.stringify(a) === JSON.stringify(b) ? ok++ : falhas.push(`${m}\n     veio ${JSON.stringify(a)}\n     era  ${JSON.stringify(b)}`));

// ── Banco de mentira ─────────────────────────────────────────────────
function bancoFalso(tabelas) {
  const est = { erroEm: null, aoLer: null };
  const db = {
    est, tabelas,
    from(t) {
      const filtros = []; let op = 'ler', dados = null, um = false, faixa = null, ordem = null, lim = null;
      const q = {
        select() { return q; }, order(c) { ordem = c; return q; }, limit(n) { lim = n; return q; },
        eq(c, v) { filtros.push((l) => l[c] === v); return q; },
        gte(c, v) { filtros.push((l) => l[c] >= v); return q; },
        lte(c, v) { filtros.push((l) => l[c] <= v); return q; },
        range(a, b) { faixa = [a, b]; return q; }, maybeSingle() { um = true; return q; },
        update(d) { op = 'update'; dados = d; return q; }, delete() { op = 'delete'; return q; },
        upsert(d) { op = 'upsert'; dados = d; return q; },
        then(res) {
          if (est.erroEm === t) return res({ data: null, error: { message: 'banco caiu' } });
          let linhas = (tabelas[t] || []).filter((l) => filtros.every((f) => f(l)));
          if (op === 'update') linhas.forEach((l) => Object.assign(l, JSON.parse(JSON.stringify(dados))));
          if (op === 'delete') tabelas[t] = tabelas[t].filter((l) => !linhas.includes(l));
          if (op === 'upsert') {
            const l = tabelas[t].find((x) => x.user_id === dados.user_id);
            if (l) Object.assign(l, dados); else tabelas[t].push({ opcoes: {}, eventos: {}, ...dados });
          }
          if (ordem) linhas = [...linhas].sort((a, b) => (a[ordem] > b[ordem] ? 1 : -1));
          if (faixa) linhas = linhas.slice(faixa[0], faixa[1] + 1);
          if (lim) linhas = linhas.slice(0, lim);
          const copia = JSON.parse(JSON.stringify(linhas));
          return res({ data: um ? copia[0] || null : copia, error: null });
        },
      };
      return q;
    },
  };
  return db;
}

// ── Google de mentira ────────────────────────────────────────────────
const google = { calendarios: {}, chamadas: 0, revogado: false, falharApos: null, escopo: G.ESCOPO, n: 0, aoGravar: null, recusar: null };
global.fetch = async (url, o = {}) => {
  const resp = (status, j) => ({ ok: status < 300, status, json: async () => { if (j === undefined) throw Error('vazio'); return j; } });
  if (url.includes('/token')) {
    const c = Object.fromEntries(o.body);
    if (google.revogado) return resp(400, { error: 'invalid_grant' });
    return resp(200, { access_token: 'a', scope: `openid ${google.escopo}`, ...(c.code ? { refresh_token: 'r-secreto', id_token: `x.${Buffer.from('{"email":"a@b.c"}').toString('base64url')}.y` } : {}) });
  }
  if (url.includes('/revoke')) { google.revogado = true; return resp(200, {}); }
  google.chamadas++;
  if (google.falharApos != null && google.falharApos-- <= 0) return resp(503, {});
  const p = new URL(url).pathname.replace('/calendar/v3', '').split('/').filter(Boolean).map(decodeURIComponent);
  const b = o.body ? JSON.parse(o.body) : null;
  if (p[0] === 'users') return resp(200, {});
  if (p.length === 1) { const id = `cal${++google.n}@g`; google.calendarios[id] = {}; return resp(200, { id }); }
  const c = google.calendarios[p[1]];
  if (!c) return resp(404, { error: { errors: [{ reason: 'notFound' }] } });
  if (p.length === 2) { if (o.method === 'DELETE') { delete google.calendarios[p[1]]; return resp(204); } return resp(200, {}); }
  if (google.recusar && b && b.summary.includes(google.recusar)) return resp(400, { error: { errors: [{ reason: 'invalid' }] } });
  if (o.method === 'POST') { if (c[b.id]) return resp(409, {}); c[b.id] = b; google.aoGravar?.(); return resp(200, {}); }
  if (!c[p[3]]) return resp(404, {});
  if (o.method === 'PUT') { c[p[3]] = { id: p[3], ...b }; return resp(200, {}); }
  if (c[p[3]].status === 'cancelled') return resp(410, {});
  c[p[3]] = { id: p[3], status: 'cancelled' };
  return resp(204);
};
const noGoogle = (id) => Object.values(google.calendarios[id] || {}).filter((e) => e.status !== 'cancelled').map((e) => e.summary).sort();

(async () => {
  // 1. O formato de cada evento
  const base = { de: '2026-12-01', ate: '2027-12-01' };
  const um = (c) => Object.values(E.montarEventos({ compromissos: [{ id: 1, titulo: 'T', lembrete_ativo: true, lembrete_antecedencia: 60, ...c }] }, base))[0]?.corpo;
  const min = (c) => c.reminders.overrides.map((x) => x.minutes);
  let c = um({ data: '2026-12-10', hora: '14:30:00' });
  eq([c.start.dateTime, c.end.dateTime, c.start.timeZone, min(c)], ['2026-12-10T14:30:00', '2026-12-10T15:30:00', 'America/Sao_Paulo', [60]], 'com hora: 1 hora');
  c = um({ data: '2026-12-31', hora: '23:30' });
  eq(c.end.dateTime, '2027-01-01T00:30:00', 'vira o ano');
  c = um({ data: '2026-12-10' });
  eq([c.start, c.end, min(c), c.transparency], [{ date: '2026-12-10' }, { date: '2026-12-11' }, [360], 'transparent'], 'dia inteiro: avisa 18h da véspera');
  eq(min(um({ data: '2026-12-10', lembrete_antecedencia: 1440 })), [900], '1 dia antes, dia inteiro: 9h da véspera');
  eq(min(um({ data: '2026-12-10', hora: '10:00', lembrete_antecedencia: 0 })), [0], 'na hora');
  eq(min(um({ data: '2026-12-10', lembrete_ativo: false })), [], 'lembrete desligado: sem aviso');
  c = um({ data: '2026-12-10', data_fim: '2026-12-12' });
  eq([c.start.date, c.end.date, c.recurrence], ['2026-12-10', '2026-12-13', undefined], 'vários dias: um evento só');
  eq(um({ data: '2026-12-10', data_fim: '2026-12-12', hora: '08:00' }).end.dateTime, '2026-12-12T23:59:00', 'vários dias com hora');
  c = um({ data: '2026-12-01', data_fim: '2026-12-30', intervalo_dias: 14 });
  eq([c.start.date, c.end.date, c.recurrence], ['2026-12-01', '2026-12-02', ['RRULE:FREQ=DAILY;INTERVAL=14;COUNT=3']], 'o do Renato: 01, 15 e 29');
  eq(!!um({ data: '2026-11-10', data_fim: '2026-12-02' }), true, 'em andamento entra');
  eq(um({ data: '2026-11-10' }), undefined, 'antigo não entra');
  const txt = JSON.stringify(E.montarEventos({ consultas: [{ id: 1, especialidade: 'Cardio', data: '2026-12-10', observacao: 'SEGREDO', hora: '09:00' }, { id: 2, data: '2026-12-10', status: 'cancelada' }] }, base));
  eq([txt.includes('SEGREDO'), txt.includes('Consulta: Cardio'), txt.includes('cons-2')], [false, true, false], 'consulta sem observação; cancelada fora');
  const fat = [{ id: 'fat-1-2026-12-10', source: 'fatura', titulo: 'Fatura X vence', data: '2026-12-10', valor: 50 },
    { id: 'rec-2-2026-12-10', source: 'recorrencia', titulo: 'Salário', data: '2026-12-10', receita: true },
    { id: 'rec-3-2026-12-10', source: 'recorrencia', titulo: 'Luz', data: '2026-12-10', pago: true }];
  const tit = (op) => Object.values(E.montarEventos({ contas: fat }, { ...base, opcoes: op, fmt: (v) => `R$${v}` })).map((x) => x.corpo.summary);
  eq([tit({}), tit({ contas: true }), tit({ contas: true, valores: true })], [[], ['Fatura X vence'], ['Fatura X vence (R$50)']], 'contas: desligadas de início, sem receita nem paga, valor só se pedir');
  eq(/^[a-v0-9]{5,1024}$/.test(E.idNoGoogle('u', 'comp-1')), true, 'id aceito pelo Google');

  // 2. Segredos
  const s = G.cifrar('abc');
  eq([s.includes('abc'), G.decifrar(s)], [false, 'abc'], 'token cifrado');
  const st = G.criarState('u1', 1000);
  eq([G.lerState(st, 2000), G.lerState(st, 1000 + 16 * 60000), G.lerState(`${st}x`, 2000), G.lerState(`${Buffer.from('{"u":"u2","e":9e15}').toString('base64url')}.${st.split('.')[1]}`, 2000), G.lerState('', 1)],
    ['u1', null, null, null, null], 'state: válido, vencido, adulterado, de outra pessoa, vazio');

  // 3. De ponta a ponta
  const hoje = P.hojeSP(); const d = (n) => P.somarDias(hoje, n);
  const T = 'google_agenda_conexoes';
  const db = bancoFalso({
    users: [{ id: 'u1', grupo_ativo: 'g1', plano: 'premium', email: 'x@y.z' }], [T]: [],
    compromissos: [{ id: 'a', user_id: 'u1', titulo: 'Dentista', data: d(3), hora: '10:00' }, { id: 'b', user_id: 'u1', titulo: 'Viagem', data: d(5), data_fim: d(8) },
      { id: 'z', user_id: 'OUTRA', titulo: 'De outra pessoa', data: d(3) }],
    consultas: [], tarefas: [{ id: 't', user_id: 'u1', titulo: 'Pagar IPVA', data_vencimento: d(2), concluida: false }], aniversarios: [],
  });
  const linha = () => db.tabelas[T][0];
  const agora = () => { linha().sync_em = new Date(Date.now() - 1000).toISOString(); };
  const rodar = async () => { agora(); return G.sincronizarPendentes({ db }); };
  const conectar = () => G.concluirConexao({ code: 'c', state: G.criarState('u1') }, db);

  eq(await G.liberadoPara('u1', db), false, 'fora do teste: não aparece');
  google.escopo = 'email';
  eq([await conectar(), db.tabelas[T].length], ['sem-permissao', 0], 'desmarcou a permissão: não conecta');
  google.escopo = G.ESCOPO;
  eq([await conectar(), linha().email_google, linha().refresh_token.includes('secreto')], ['ok', 'a@b.c', false], 'conecta, com o token cifrado');
  const cid = linha().calendario_id;
  await rodar();
  eq(noGoogle(cid), ['Dentista', 'Tarefa: Pagar IPVA', 'Viagem'], '1ª sincronização (só o que é dela)');
  let n = google.chamadas; await rodar();
  eq(google.chamadas - n, 0, 'nada mudou: zero chamadas ao Google');

  db.tabelas.compromissos[0].titulo = 'Dentista 2'; db.tabelas.compromissos.splice(1, 1); db.tabelas.tarefas[0].concluida = true;
  await rodar();
  eq(noGoogle(cid), ['Dentista 2'], 'editou, apagou e concluiu');
  db.tabelas.tarefas[0].concluida = false; await rodar();
  eq(noGoogle(cid), ['Dentista 2', 'Tarefa: Pagar IPVA'], 'reabriu a tarefa: volta');

  // ⚠️ O teste que mais importa: banco com erro NÃO apaga nada do cliente.
  for (const t of ['compromissos', 'consultas', 'tarefas', 'aniversarios', 'users']) {
    db.est.erroEm = t; n = google.chamadas; await rodar(); db.est.erroEm = null;
    eq([noGoogle(cid).length, google.chamadas - n], [2, 0], `erro lendo ${t}: nada é apagado`);
  }

  // Google cai no meio e volta: completa sem duplicar
  for (let i = 0; i < 10; i++) db.tabelas.compromissos.push({ id: `m${i}`, user_id: 'u1', titulo: `M${i}`, data: d(10 + i) });
  google.falharApos = 4; await rodar(); google.falharApos = null;
  eq([noGoogle(cid).length, !!linha().ultimo_erro, linha().status], [6, true, 'ativa'], 'Google caiu no meio: para e guarda');
  await rodar();
  eq([noGoogle(cid).length, linha().ultimo_erro], [12, null], 'voltou: completa');
  // Servidor morreu depois de criar e antes de anotar o hash
  linha().eventos['comp-m0'] = ['', d(10)]; await rodar();
  eq(noGoogle(cid).length, 12, 'queda do servidor: não duplica');
  // Evento recusado não trava os outros
  db.tabelas.compromissos.push({ id: 'r1', user_id: 'u1', titulo: 'RUIM', data: d(1) }, { id: 'r2', user_id: 'u1', titulo: 'Bom', data: d(2) });
  google.recusar = 'RUIM'; await rodar();
  eq([noGoogle(cid).includes('Bom'), linha().ultimo_erro], [true, null], 'um recusado não trava');
  google.recusar = null; db.tabelas.compromissos = db.tabelas.compromissos.filter((x) => !['r1', 'r2'].includes(x.id)); await rodar();

  // Mudança no MEIO da sincronização não se perde (o gatilho adianta o sync_em)
  db.tabelas.compromissos.push({ id: 'q', user_id: 'u1', titulo: 'Q', data: d(4) });
  const gat = new Date(Date.now() - 5).toISOString();
  google.aoGravar = () => { linha().sync_em = gat; }; await rodar(); google.aoGravar = null;
  eq(linha().sync_em, gat, 'mudou no meio: sincroniza de novo em seguida');

  // Passado fica no Google; mais de 150 eventos em duas passadas; mais de 1000 linhas lidas
  linha().eventos['comp-velho'] = ['h', d(-30)]; n = google.chamadas; await rodar();
  eq([linha().eventos['comp-velho'], google.chamadas - n], [undefined, 0], 'evento que passou: sai da lista, fica no Google');
  for (let i = 0; i < 1200; i++) db.tabelas.tarefas.push({ id: `k${String(i).padStart(4, '0')}`, user_id: 'u1', titulo: `K${i}`, data_vencimento: d(20), concluida: false });
  await rodar();
  eq(noGoogle(cid).length, 13 + 150, 'lote de 150');
  for (let i = 0; i < 8; i++) await rodar();
  eq(noGoogle(cid).length, 13 + 1200, 'mais de 1000 tarefas: todas, sem apagar');
  linha().opcoes = { tarefas: false };
  for (let i = 0; i < 10; i++) await rodar();
  eq(noGoogle(cid).length, 12, 'desligou tarefas: saem do Google');

  // 4. Contas: sumir da leitura não apaga na hora; paga apaga
  const conta = [{ id: `fat-1-${d(9)}`, source: 'fatura', titulo: 'Fatura', data: d(9) }, { id: `rec-1-${d(9)}`, source: 'recorrencia', titulo: 'Luz', data: d(9) }];
  linha().opcoes = { tarefas: false, contas: true };
  let t0 = Date.now();
  const passo = async (lista) => { const r = await G.sincronizar(JSON.parse(JSON.stringify(linha())), { db, feed: async () => lista, agora: t0 }); linha().eventos = r.eventos; return r; };
  await passo(conta);
  eq(noGoogle(cid).filter((x) => /Fatura|Luz/.test(x)), ['Conta: Luz', 'Fatura'], 'contas ligadas');
  let r = await passo([]);
  eq([noGoogle(cid).length, r.em], [14, 65], 'leitura falhou (veio vazio): nada é apagado');
  await passo(conta); t0 += 2 * 3600000; await passo([]);
  eq(noGoogle(cid).length, 14, 'voltou e sumiu de novo: conta o tempo do zero');
  t0 += 2 * 3600000; await passo([{ ...conta[1], pago: false }]);
  eq(noGoogle(cid).filter((x) => /Fatura|Luz/.test(x)), ['Conta: Luz'], 'ausente por mais de 1 h: sai');
  await passo([{ ...conta[1], pago: true }]);
  eq(noGoogle(cid).filter((x) => /Fatura|Luz/.test(x)), [], 'paga: sai na hora');
  linha().opcoes = { tarefas: false };

  // 5. Plano vencido, calendário apagado, acesso retirado, reconectar, desconectar
  db.tabelas.users[0].plano = 'inativo'; db.tabelas.compromissos[0].titulo = 'W'; n = google.chamadas; await rodar();
  eq([google.chamadas - n, noGoogle(cid).length], [0, 12], 'sem plano: para, sem apagar nada');
  db.tabelas.users[0].plano = 'premium';
  google.revogado = true; await rodar();
  eq([linha().status, noGoogle(cid).length], ['reconectar', 12], 'tirou o acesso no Google');
  google.revogado = false;
  eq([await conectar(), linha().calendario_id, linha().status], ['ok', cid, 'ativa'], 'reconectou: mesmo calendário');
  await rodar();
  eq([noGoogle(cid).length, noGoogle(cid).includes('W')], [12, true], 'segue de onde parou, sem duplicar');
  delete google.calendarios[cid]; db.tabelas.compromissos[0].titulo = 'W2'; await rodar();
  eq(linha().status, 'sem_calendario', 'apagou o calendário no Google: a Sora não recria sozinha');
  await conectar(); await rodar();
  const novo = linha().calendario_id;
  eq([novo !== cid, noGoogle(novo).length], [true, 12], 'conectou de novo: calendário novo e completo');
  google.falharApos = 0;
  const erro = await G.desconectar('u1', true, db).then(() => null, (e) => e.passageiro); google.falharApos = null;
  eq([erro, db.tabelas[T].length], [true, 1], 'Google fora do ar ao desconectar: avisa e mantém');
  eq([await G.desconectar('u1', true, db), db.tabelas[T].length, google.calendarios[novo], google.revogado], [{ apagado: true }, 0, undefined, true], 'desconectar e apagar');
  eq(await G.desconectar('u1', true, db), { apagado: false }, 'desconectar de novo não quebra');

  console.log(`google-agenda: ${ok} ok, ${falhas.length} falha(s)`);
  falhas.forEach((f) => console.log('  ❌', f));
  process.exit(falhas.length ? 1 : 0);
})();
