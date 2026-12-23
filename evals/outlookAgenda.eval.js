// eval:outlook-agenda — Sora → agenda do Outlook, com banco e Microsoft de mentira.
process.env.OUTLOOK_AGENDA_CLIENT_ID = 'id';
process.env.OUTLOOK_AGENDA_CLIENT_SECRET = 'segredo';
process.env.OUTLOOK_AGENDA_LIBERADA = '0';
process.env.GOOGLE_AGENDA_ENC_KEY = 'x'.repeat(40);
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
const E = require('../src/services/googleAgendaEventos');
const O = require('../src/services/outlookAgenda');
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
            if (l) Object.assign(l, dados); else tabelas[t].push({ opcoes: {}, eventos: {}, ids: {}, ...dados });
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

// ── Microsoft de mentira ─────────────────────────────────────────────
const ms = { cals: {}, evs: {}, chamadas: 0, revogado: false, falharApos: null, escopo: O.ESCOPO, n: 0, giro: 0, aoGravar: null, recusar: null, tokens: 0 };
global.fetch = async (url, o = {}) => {
  const resp = (status, j) => ({ ok: status < 300, status, json: async () => { if (j === undefined) throw Error('vazio'); return j; } });
  if (url.includes('/oauth2/v2.0/token')) {
    ms.tokens++;
    const c = Object.fromEntries(o.body);
    if (ms.revogado) return resp(400, { error: 'invalid_grant' });
    if (!c.code && !/^r\d+$/.test(c.refresh_token)) return resp(400, { error: 'invalid_grant' });
    return resp(200, { access_token: 'a', scope: `openid ${ms.escopo}`, refresh_token: `r${++ms.giro}`,
      ...(c.code ? { id_token: `x.${Buffer.from('{"preferred_username":"a@outlook.com"}').toString('base64url')}.y` } : {}) });
  }
  ms.chamadas++;
  if (ms.falharApos != null && ms.falharApos-- <= 0) return resp(503, { error: { code: 'ServiceNotAvailable' } });
  const u = new URL(url);
  const p = u.pathname.replace('/v1.0', '').split('/').filter(Boolean).map(decodeURIComponent);
  const b = o.body ? JSON.parse(o.body) : null;
  const m = o.method || 'GET';
  const nf = () => resp(404, { error: { code: 'ErrorItemNotFound' } });
  if (p[1] === 'calendars' && p.length === 2) {
    if (m === 'POST') {
      if (Object.values(ms.cals).some((c) => c.nome === b.name)) return resp(409, { error: { code: 'ErrorFolderExists' } });
      const id = `cal${++ms.n}`; ms.cals[id] = { nome: b.name }; return resp(201, { id });
    }
    return resp(200, { value: Object.entries(ms.cals).filter(([, c]) => c.nome === 'Sora').map(([id]) => ({ id })) });
  }
  if (p[1] === 'calendars') {
    const cid = p[2];
    if (!ms.cals[cid]) return nf();
    if (p.length === 3) {
      if (m === 'DELETE') { delete ms.cals[cid]; for (const [k, e] of Object.entries(ms.evs)) if (e.cal === cid) delete ms.evs[k]; return resp(204); }
      return resp(200, { id: cid });
    }
    if (m === 'POST') {
      if (ms.recusar && b.subject.includes(ms.recusar)) return resp(400, { error: { code: 'ErrorInvalidRequest' } });
      const id = `ev${++ms.n}`; ms.evs[id] = { cal: cid, ...b }; ms.aoGravar?.(); return resp(201, { id });
    }
    const f = u.searchParams.get('$filter');
    const lista = Object.entries(ms.evs).filter(([, e]) => e.cal === cid);
    if (f) {
      const v = /ep\/value eq '([^']*)'/.exec(f)[1];
      return resp(200, { value: lista.filter(([, e]) => e.singleValueExtendedProperties[0].value === v).map(([id]) => ({ id })) });
    }
    return resp(200, { value: lista.map(([id, e]) => ({ id, ...e })) });
  }
  if (p[1] === 'events') {
    const e = ms.evs[p[2]];
    if (!e || !ms.cals[e.cal]) return nf();
    if (m === 'DELETE') { delete ms.evs[p[2]]; return resp(204); }
    ms.evs[p[2]] = { ...e, ...b }; return resp(200, { id: p[2] });
  }
  return resp(400, {});
};
const noOutlook = (cid) => Object.values(ms.evs).filter((e) => e.cal === cid).map((e) => e.subject).sort();

(async () => {
  // 1. O formato de cada evento
  const base = { de: '2026-12-01', ate: '2027-12-01' };
  const um = (c, k = 'comp-1') => O.paraOutlook(Object.values(E.montarEventos({ compromissos: [{ id: 1, titulo: 'T', lembrete_ativo: true, lembrete_antecedencia: 60, ...c }] }, base))[0].corpo, k);
  let c = um({ data: '2026-12-10', hora: '14:30:00', local: 'Clínica' });
  eq([c.start.dateTime, c.end.dateTime, c.isAllDay, c.reminderMinutesBeforeStart, c.isReminderOn, c.showAs, c.location.displayName],
    ['2026-12-10T14:30:00', '2026-12-10T15:30:00', false, 60, true, 'busy', 'Clínica'], 'com hora: 1 hora, aviso, ocupado');
  c = um({ data: '2026-12-10' });
  eq([c.start.dateTime, c.end.dateTime, c.isAllDay, c.reminderMinutesBeforeStart, c.showAs], ['2026-12-10T00:00:00', '2026-12-11T00:00:00', true, 360, 'free'], 'dia inteiro: meia-noite a meia-noite, aviso 18h da véspera');
  eq([um({ data: '2026-12-10', lembrete_ativo: false }).isReminderOn], [false], 'lembrete desligado: sem aviso');
  c = um({ data: '2026-12-01', data_fim: '2026-12-30', intervalo_dias: 14 });
  eq(c.recurrence, { pattern: { type: 'daily', interval: 14 }, range: { type: 'numbered', startDate: '2026-12-01', numberOfOccurrences: 3, recurrenceTimeZone: 'E. South America Standard Time' } }, 'a cada 14 dias: 01, 15 e 29');
  eq(um({ data: '2026-12-10', data_fim: '2026-12-12' }).recurrence, null, 'vários dias: um evento só');
  const cons = Object.values(E.montarEventos({ consultas: [{ id: 1, especialidade: 'Cardio', data: '2026-12-10', hora: '09:00' }] }, base))[0].corpo;
  eq(O.paraOutlook(cons, 'cons-1').reminderMinutesBeforeStart, 60, 'consulta (1 dia e 1 hora antes): fica o mais perto');
  eq(c.singleValueExtendedProperties, [{ id: O.PROP, value: 'comp-1' }], 'leva a chave da Sora');

  // 2. Segredos
  const s = O.cifrar('abc');
  eq([s.includes('abc'), O.decifrar(s)], [false, 'abc'], 'token cifrado');
  const st = O.criarState('u1', 1000);
  eq([O.lerState(st, 2000), O.lerState(st, 1000 + 16 * 60000), O.lerState(`${st}x`, 2000), O.lerState('', 1)], ['u1', null, null, null], 'state: válido, vencido, adulterado, vazio');
  eq(new URL(O.urlDeConexao('u1')).searchParams.get('scope').includes('offline_access'), true, 'pede acesso contínuo');

  // 3. De ponta a ponta
  const hoje = P.hojeSP(); const d = (n) => P.somarDias(hoje, n);
  const T = 'outlook_agenda_conexoes';
  const db = bancoFalso({
    users: [{ id: 'u1', grupo_ativo: 'g1', plano: 'premium', email: 'x@y.z' }], [T]: [],
    compromissos: [{ id: 'a', user_id: 'u1', titulo: 'Dentista', data: d(3), hora: '10:00' }, { id: 'b', user_id: 'u1', titulo: 'Viagem', data: d(5), data_fim: d(8) },
      { id: 'z', user_id: 'OUTRA', titulo: 'De outra pessoa', data: d(3) }],
    consultas: [], tarefas: [{ id: 't', user_id: 'u1', titulo: 'Pagar IPVA', data_vencimento: d(2), concluida: false }], aniversarios: [],
  });
  const linha = () => db.tabelas[T][0];
  const agora = () => { linha().sync_em = new Date(Date.now() - 1000).toISOString(); };
  const rodar = async () => { agora(); return O.sincronizarPendentes({ db }); };
  const conectar = () => O.concluirConexao({ code: 'c', state: O.criarState('u1') }, db);

  eq(await O.liberadoPara('u1', db), false, 'fora do teste: não aparece');
  process.env.OUTLOOK_AGENDA_LIBERADA = ''; eq(await O.liberadoPara('u1', db), true, 'liberada a todos por padrão'); process.env.OUTLOOK_AGENDA_LIBERADA = '0';
  ms.escopo = 'User.Read';
  eq([await conectar(), db.tabelas[T].length], ['sem-permissao', 0], 'recusou a agenda: não conecta');
  ms.escopo = O.ESCOPO;
  eq([await conectar(), linha().email_outlook, linha().refresh_token === O.decifrar(linha().refresh_token)], ['ok', 'a@outlook.com', false], 'conecta, com o token cifrado');
  const cid = linha().calendario_id;
  await rodar();
  eq(noOutlook(cid), ['Dentista', 'Tarefa: Pagar IPVA', 'Viagem'], '1ª sincronização (só o que é dela)');
  eq(Object.keys(linha().ids).sort(), Object.keys(linha().eventos).sort(), 'guarda o id de cada evento');
  let n = ms.chamadas, tk = ms.tokens; await rodar();
  eq([ms.chamadas - n, ms.tokens - tk], [0, 0], 'nada mudou: zero chamadas');

  // Token: a Microsoft troca a cada uso e a Sora guarda o novo
  const giroAntes = ms.giro;
  db.tabelas.compromissos[0].titulo = 'Dentista 2'; db.tabelas.compromissos.splice(1, 1); db.tabelas.tarefas[0].concluida = true;
  await rodar();
  eq(noOutlook(cid), ['Dentista 2'], 'editou, apagou e concluiu');
  eq([O.decifrar(linha().refresh_token), ms.giro > giroAntes], [`r${ms.giro}`, true], 'guarda o token novo');
  db.tabelas.tarefas[0].concluida = false; await rodar();
  eq(noOutlook(cid), ['Dentista 2', 'Tarefa: Pagar IPVA'], 'reabriu a tarefa: volta');

  // 30 dias sem mudança: renova o token mesmo assim (senão expira com 90)
  linha().token_em = new Date(Date.now() - 31 * 86400000).toISOString();
  n = ms.chamadas; tk = ms.tokens; await rodar();
  eq([ms.chamadas - n, ms.tokens - tk, Date.now() - Date.parse(linha().token_em) < 60000], [0, 1, true], 'token parado 30 dias: renova sem mexer no calendário');

  for (const t of ['compromissos', 'consultas', 'tarefas', 'aniversarios', 'users']) {
    db.est.erroEm = t; n = ms.chamadas; await rodar(); db.est.erroEm = null;
    eq([noOutlook(cid).length, ms.chamadas - n], [2, 0], `erro lendo ${t}: nada é apagado`);
  }

  for (let i = 0; i < 10; i++) db.tabelas.compromissos.push({ id: `m${i}`, user_id: 'u1', titulo: `M${i}`, data: d(10 + i) });
  ms.falharApos = 4; await rodar(); ms.falharApos = null;
  eq([noOutlook(cid).length, !!linha().ultimo_erro, linha().status], [6, true, 'ativa'], 'Microsoft caiu no meio: para e guarda');
  await rodar();
  eq([noOutlook(cid).length, linha().ultimo_erro], [12, null], 'voltou: completa, sem duplicar');
  // Servidor morreu depois de criar e antes de anotar o id
  delete linha().ids['comp-m0']; linha().eventos['comp-m0'] = ['', d(10)]; db.tabelas.compromissos.find((x) => x.id === 'm0').titulo = 'M0b';
  await rodar();
  eq([noOutlook(cid).length, noOutlook(cid).includes('M0b'), !!linha().ids['comp-m0']], [12, true, true], 'queda do servidor: acha pela chave, não duplica');
  db.tabelas.compromissos.push({ id: 'r1', user_id: 'u1', titulo: 'RUIM', data: d(1) }, { id: 'r2', user_id: 'u1', titulo: 'Bom', data: d(2) });
  ms.recusar = 'RUIM'; await rodar();
  eq([noOutlook(cid).includes('Bom'), linha().ultimo_erro], [true, null], 'um recusado não trava');
  ms.recusar = null; db.tabelas.compromissos = db.tabelas.compromissos.filter((x) => !['r1', 'r2'].includes(x.id)); await rodar();
  eq(noOutlook(cid).length, 12, 'tirou os dois');

  db.tabelas.compromissos.push({ id: 'q', user_id: 'u1', titulo: 'Q', data: d(4) });
  const gat = new Date(Date.now() - 5).toISOString();
  ms.aoGravar = () => { linha().sync_em = gat; }; await rodar(); ms.aoGravar = null;
  eq(linha().sync_em, gat, 'mudou no meio: sincroniza de novo em seguida');

  linha().eventos['comp-velho'] = ['h', d(-30)]; linha().ids['comp-velho'] = 'evX'; n = ms.chamadas; await rodar();
  eq([linha().eventos['comp-velho'], linha().ids['comp-velho'], ms.chamadas - n], [undefined, undefined, 0], 'evento que passou: sai da lista, fica no Outlook');
  for (let i = 0; i < 400; i++) db.tabelas.tarefas.push({ id: `k${String(i).padStart(4, '0')}`, user_id: 'u1', titulo: `K${i}`, data_vencimento: d(20), concluida: false });
  await rodar();
  eq(noOutlook(cid).length, 13 + 150, 'lote de 150');
  for (let i = 0; i < 4; i++) await rodar();
  eq(noOutlook(cid).length, 13 + 400, 'todas, sem apagar');
  linha().opcoes = { tarefas: false };
  for (let i = 0; i < 5; i++) await rodar();
  eq([noOutlook(cid).length, Object.keys(linha().ids).length], [12, 12], 'desligou tarefas: saem, e os ids junto');

  // 4. Plano vencido, acesso retirado, reconectar, calendário apagado, desconectar
  db.tabelas.users[0].plano = 'inativo'; db.tabelas.compromissos[0].titulo = 'W'; n = ms.chamadas; await rodar();
  eq([ms.chamadas - n, noOutlook(cid).length], [0, 12], 'sem plano: para, sem apagar nada');
  db.tabelas.users[0].plano = 'premium';
  ms.revogado = true; await rodar();
  eq([linha().status, noOutlook(cid).length], ['reconectar', 12], 'tirou o acesso na Microsoft');
  ms.revogado = false;
  eq([await conectar(), linha().calendario_id, linha().status], ['ok', cid, 'ativa'], 'reconectou: mesmo calendário');
  await rodar();
  eq([noOutlook(cid).length, noOutlook(cid).includes('W')], [12, true], 'segue de onde parou, sem duplicar');
  delete ms.cals[cid]; db.tabelas.compromissos[0].titulo = 'W2'; await rodar();
  eq(linha().status, 'sem_calendario', 'apagou o calendário: a Sora não recria sozinha');
  await conectar(); await rodar();
  const novo = linha().calendario_id;
  eq([novo !== cid, noOutlook(novo).length], [true, 12], 'conectou de novo: calendário novo e completo');

  // Desconectou mantendo o calendário e voltou: reaproveita, sem duplicar
  eq(await O.desconectar('u1', false, db), { apagado: false }, 'desconectar mantendo');
  eq([await conectar(), linha().calendario_id, linha().ids.__procurar], ['ok', novo, true], 'voltou: usa o "Sora" que ficou');
  linha().opcoes = { tarefas: false }; await rodar();
  eq([noOutlook(novo).length, linha().ids.__procurar], [12, undefined], 'reaproveitado: acha os eventos, não duplica');

  ms.falharApos = 0;
  const erro = await O.desconectar('u1', true, db).then(() => null, (e) => e.passageiro); ms.falharApos = null;
  eq([erro, db.tabelas[T].length], [true, 1], 'Microsoft fora do ar ao desconectar: avisa e mantém');
  eq([await O.desconectar('u1', true, db), db.tabelas[T].length, ms.cals[novo]], [{ apagado: true }, 0, undefined], 'desconectar e apagar');
  eq(await O.desconectar('u1', true, db), { apagado: false }, 'desconectar de novo não quebra');

  console.log(`outlook-agenda: ${ok} ok, ${falhas.length} falha(s)`);
  falhas.forEach((f) => console.log('  ❌', f));
  process.exit(falhas.length ? 1 : 0);
})();
