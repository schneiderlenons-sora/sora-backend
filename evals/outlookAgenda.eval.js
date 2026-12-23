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
  const est = { erroEm: null, aoLer: null, chave: ['user_id', 'calendario_id'] };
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
        upsert(d) { op = 'upsert'; dados = d; return q; }, insert(d) { op = 'insert'; dados = d; return q; },
        then(res) {
          if (est.erroEm === t) return res({ data: null, error: { message: 'banco caiu' } });
          let linhas = (tabelas[t] || []).filter((l) => filtros.every((f) => f(l)));
          if (op === 'update') linhas.forEach((l) => Object.assign(l, JSON.parse(JSON.stringify(dados))));
          if (op === 'delete') tabelas[t] = tabelas[t].filter((l) => !linhas.includes(l));
          if (op === 'insert') {
            if ((tabelas[t] || []).some((x) => est.chave.every((k) => x[k] === dados[k]))) return res({ data: null, error: { code: '23505', message: 'duplicate key' } });
            tabelas[t].push({ opcoes: {}, created_at: new Date(Date.now() + tabelas[t].length).toISOString(), ...JSON.parse(JSON.stringify(dados)) });
            return res({ data: null, error: null });
          }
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
const ms = { conta: 'a@outlook.com', tokens_de: {}, cals: {}, evs: {}, chamadas: 0, revogado: false, falharApos: null, escopo: O.ESCOPO, n: 0, giro: 0, aoGravar: null, recusar: null, tokens: 0 };
global.fetch = async (url, o = {}) => {
  const resp = (status, j) => ({ ok: status < 300, status, json: async () => { if (j === undefined) throw Error('vazio'); return j; } });
  if (url.includes('/oauth2/v2.0/token')) {
    ms.tokens++;
    const c = Object.fromEntries(o.body);
    if (ms.revogado) return resp(400, { error: 'invalid_grant' });
    if (!c.code && (!/^r\d+$/.test(c.refresh_token) || !ms.tokens_de[c.refresh_token])) return resp(400, { error: 'invalid_grant' });
    const dono = c.code ? ms.conta : ms.tokens_de[c.refresh_token];
    const r = `r${++ms.giro}`; ms.tokens_de[r] = dono;
    return resp(200, { access_token: `at:${dono}`, scope: `openid ${ms.escopo}`, refresh_token: r,
      ...(c.code ? { id_token: `x.${Buffer.from(JSON.stringify({ preferred_username: dono })).toString('base64url')}.y` } : {}) });
  }
  ms.chamadas++;
  if (ms.falharApos != null && ms.falharApos-- <= 0) return resp(503, { error: { code: 'ServiceNotAvailable' } });
  const u = new URL(url);
  const p = u.pathname.replace('/v1.0', '').split('/').filter(Boolean).map(decodeURIComponent);
  const b = o.body ? JSON.parse(o.body) : null;
  const m = o.method || 'GET';
  const nf = () => resp(404, { error: { code: 'ErrorItemNotFound' } });
  const quem = String(o.headers?.Authorization || '').replace('Bearer at:', '').toLowerCase();
  const meu = (cid) => ms.cals[cid] && ms.cals[cid].conta === quem;
  if (p[1] === 'calendars' && p.length === 2) {
    if (m === 'POST') {
      if (Object.values(ms.cals).some((c) => c.nome === b.name && c.conta === quem)) return resp(409, { error: { code: 'ErrorFolderExists' } });
      const id = `cal${++ms.n}`; ms.cals[id] = { nome: b.name, conta: quem }; return resp(201, { id });
    }
    return resp(200, { value: Object.entries(ms.cals).filter(([, c]) => c.nome === 'Sora' && c.conta === quem).map(([id]) => ({ id })) });
  }
  if (p[1] === 'calendars') {
    const cid = p[2];
    if (!meu(cid)) return nf();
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
    if (!e || !meu(e.cal)) return nf();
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

  // 5. Mais de uma conta Microsoft (migration 243)
  ms.conta = 'w@empresa.com';
  const db2 = bancoFalso({
    users: [{ id: 'u2', grupo_ativo: 'g2', plano: 'premium', email: 'u2@y.z' }], [T]: [],
    compromissos: [{ id: 'c1', user_id: 'u2', titulo: 'Reunião', data: d(3), hora: '10:00' }],
    consultas: [], tarefas: [{ id: 't1', user_id: 'u2', titulo: 'Relatório', data_vencimento: d(2), concluida: false }], aniversarios: [],
  });
  const linhas2 = () => db2.tabelas[T];
  const daConta = (email) => linhas2().find((l) => l.email_outlook === email);
  const rodar2 = async () => { linhas2().forEach((l) => { l.sync_em = new Date(Date.now() - 1000).toISOString(); }); return O.sincronizarPendentes({ db: db2 }); };
  const conectar2 = (email) => { ms.conta = email; return O.concluirConexao({ code: 'c', state: O.criarState('u2') }, db2); };

  eq(await conectar2('w@empresa.com'), 'ok', 'conecta a do trabalho');
  daConta('w@empresa.com').opcoes = { tarefas: false };
  await rodar2();
  const calW = daConta('w@empresa.com').calendario_id;
  eq(noOutlook(calW), ['Reunião'], 'trabalho recebe (sem tarefas, como escolhido)');
  eq(await conectar2('p@outlook.com'), 'ok', 'conecta a pessoal também');
  const calP = daConta('p@outlook.com').calendario_id;
  eq([linhas2().length, calP !== calW, ms.cals[calP].conta, daConta('p@outlook.com').opcoes], [2, true, 'p@outlook.com', { tarefas: false }],
    'duas conexões, cada uma com o calendário da própria conta, com as mesmas opções');
  await rodar2();
  eq([noOutlook(calW), noOutlook(calP)], [['Reunião'], ['Reunião']], 'o mesmo conteúdo vai para as duas');
  db2.tabelas.compromissos.push({ id: 'c2', user_id: 'u2', titulo: 'Almoço', data: d(4), hora: '12:00' });
  db2.tabelas.compromissos[0].titulo = 'Reunião 2';
  await rodar2();
  eq([noOutlook(calW), noOutlook(calP)], [['Almoço', 'Reunião 2'], ['Almoço', 'Reunião 2']], 'criou e editou: as duas mudam, sem duplicar');
  const tokW = daConta('w@empresa.com').refresh_token;
  eq(await conectar2('P@Outlook.com'), 'ok', 'reconectar a pessoal (e-mail com outra caixa)');
  eq([linhas2().length, linhas2()[1].calendario_id, daConta('w@empresa.com').refresh_token], [2, calP, tokW],
    'reconectar: mesma linha e mesmo calendário, e a do trabalho fica intacta');
  linhas2()[1].email_outlook = 'p@outlook.com';
  await rodar2();
  eq(noOutlook(calP), ['Almoço', 'Reunião 2'], 'reconectada: segue sem duplicar');

  // Acesso retirado numa conta só: a outra segue
  for (const [r, dono] of Object.entries(ms.tokens_de)) if (dono === 'w@empresa.com') delete ms.tokens_de[r];
  db2.tabelas.compromissos.push({ id: 'c3', user_id: 'u2', titulo: 'Médico', data: d(6) });
  await rodar2();
  eq([daConta('w@empresa.com').status, daConta('p@outlook.com').status, noOutlook(calP).includes('Médico'), noOutlook(calW).includes('Médico')],
    ['reconectar', 'ativa', true, false], 'a do trabalho perdeu o acesso: só ela para');
  eq(await conectar2('w@empresa.com'), 'ok', 'reconectou a do trabalho');
  await rodar2();
  eq([daConta('w@empresa.com').status, daConta('w@empresa.com').calendario_id, noOutlook(calW)], ['ativa', calW, ['Almoço', 'Médico', 'Reunião 2']], 'voltou no mesmo calendário e completou');

  // Limite de contas
  eq(await conectar2('t@hotmail.com'), 'ok', '3ª conta');
  const nCals = Object.keys(ms.cals).length;
  eq([await conectar2('q@live.com'), linhas2().length, Object.keys(ms.cals).length], ['limite', 3, nCals], 'mais de 3: recusa sem criar calendário');
  eq(await conectar2('t@hotmail.com'), 'ok', 'no limite, reconectar uma que já existe ainda pode');

  // Desconectar uma só
  const idP = O.idDaConta(daConta('p@outlook.com'));
  eq(await O.desconectar('u2', true, db2).then(() => 'foi', (e) => (e.escolher ? 'pediu a conta' : e.message)), 'pediu a conta', 'várias contas: desconectar exige dizer qual');
  eq(await O.desconectar('u2', true, db2, 'nao-existe'), { apagado: false }, 'conta que não é dela: nada acontece');
  eq([linhas2().length, !!ms.cals[calP]], [3, true], '…e nada foi apagado');
  eq(await O.desconectar('u2', true, db2, idP), { apagado: true }, 'desconecta e apaga só a pessoal');
  eq([linhas2().length, !!daConta('p@outlook.com'), ms.cals[calP], !!ms.cals[calW]], [2, false, undefined, true], 'a do trabalho e o calendário dela ficam');
  db2.tabelas.compromissos.push({ id: 'c4', user_id: 'u2', titulo: 'Academia', data: d(7) });
  await rodar2();
  eq(noOutlook(calW).includes('Academia'), true, 'a que ficou continua recebendo');
  const conf = await O.conferir('u2', db2);
  eq([conf.length, conf.map((c) => c.email).sort(), conf.find((c) => c.email === 'w@empresa.com').eventos.length], [2, ['t@hotmail.com', 'w@empresa.com'], 4], 'conferir mostra cada conta');
  eq(O.idDaConta({ calendario_id: 'x' }) === O.idDaConta({ calendario_id: 'x' }) && O.idDaConta({ calendario_id: 'x' }).length === 16, true, 'id da conta: curto e estável');

  // Antes da 243 (chave ainda é só user_id): a 2ª conta não entra e não deixa calendário solto
  const db3 = bancoFalso({ users: [{ id: 'u3', grupo_ativo: 'g3', plano: 'premium' }], [T]: [], compromissos: [], consultas: [], tarefas: [], aniversarios: [] });
  db3.est.chave = ['user_id'];
  const conectar3 = (email) => { ms.conta = email; return O.concluirConexao({ code: 'c', state: O.criarState('u3') }, db3); };
  eq(await conectar3('um@outlook.com'), 'ok', 'sem a 243: a 1ª conta conecta');
  eq(await conectar3('um@outlook.com'), 'ok', 'sem a 243: reconectar a mesma funciona');
  const antesCals = Object.values(ms.cals).filter((c) => c.conta === 'dois@outlook.com').length;
  eq([await conectar3('dois@outlook.com').then(() => 'ok', () => 'erro'), db3.tabelas[T].length], ['erro', 1], 'sem a 243: a 2ª conta é recusada');
  eq(Object.values(ms.cals).filter((c) => c.conta === 'dois@outlook.com').length, antesCals, '…e o calendário criado nela é desfeito');

  console.log(`outlook-agenda: ${ok} ok, ${falhas.length} falha(s)`);
  falhas.forEach((f) => console.log('  ❌', f));
  process.exit(falhas.length ? 1 : 0);
})();
