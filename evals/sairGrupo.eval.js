// eval:sair-grupo — "Sair do grupo" nunca apaga dados (relato de 29/11/2026:
// o dono, sozinho, tocou em Sair e o grupo foi apagado com tudo). Sem rede.
const fs = require('fs'); const path = require('path');
const { sairDoGrupo, grupoTemDados, TABELAS_COM_DADOS, TABELAS_IGNORADAS } = require('../src/services/sairDoGrupo');

let ok = 0, falha = 0;
const conf = (c, m) => { if (c) ok++; else { falha++; console.log('  ✗ ' + m); } };
const igual = (a, b, m) => conf(JSON.stringify(a) === JSON.stringify(b), `${m} — veio ${JSON.stringify(a)}, esperado ${JSON.stringify(b)}`);

const NASCEU = '2026-10-26T20:40:04+00:00';
const eu = (extra) => ({ id: 'u1', created_at: NASCEU, grupo_ativo: 'g2', ...extra });

function cenario({ grupos, membros = [], dados = {}, falhas = {} } = {}) {
  const t = {
    grupos: grupos || [
      { id: 'g1', nome: 'Pessoal de Ana', dono_id: 'u1', created_at: NASCEU },
      { id: 'g2', nome: 'Viagem', dono_id: 'u1', created_at: '2026-11-08T00:00:00Z' },
    ],
    grupo_membros: membros, users: [{ id: 'u1', grupo_ativo: 'g2' }], ...dados,
  };
  const log = [];
  const vezes = {};
  const db = {
    t, log,
    from(nome) {
      const f = { eq: [], neq: [], modo: 'select', patch: null };
      const casa = (l) => f.eq.every(([c, v]) => (c === 'listas_compras.grupo_id' ? l.listas_compras?.grupo_id : l[c]) === v) && f.neq.every(([c, v]) => l[c] !== v);
      const exec = () => {
        // 'tabela#2' = só a 2ª leitura falha. 'explode' = a promessa rejeita.
        const n = f.modo === 'select' ? (vezes[nome] = (vezes[nome] || 0) + 1) : 0;
        const erro = falhas[`${f.modo}:${nome}`] ?? (f.modo === 'select' ? (falhas[`${nome}#${n}`] ?? falhas[nome]) : null);
        if (erro === 'explode') throw new Error('rede caiu');
        if (erro) return { data: null, error: erro };
        const linhas = (t[nome] || []).filter(casa);
        if (f.modo === 'select') return { data: linhas.map((l) => ({ ...l })), error: null };
        log.push(`${f.modo} ${nome}`);
        if (f.modo === 'delete') t[nome] = (t[nome] || []).filter((l) => !casa(l)); else linhas.forEach((l) => Object.assign(l, f.patch));
        return { data: null, error: null };
      };
      const q = {
        select() { return q; }, order() { return q; }, limit() { return q; },
        update(p) { f.modo = 'update'; f.patch = p; return q; },
        delete() { f.modo = 'delete'; return q; },
        eq(c, v) { f.eq.push([c, v]); return q; }, neq(c, v) { f.neq.push([c, v]); return q; },
        maybeSingle() { const r = exec(); return Promise.resolve({ data: (r.data || [])[0] || null, error: r.error }); },
        then(a, b) { return Promise.resolve(exec()).then(a, b); },
      };
      return q;
    },
  };
  return db;
}
const sair = (db, user = eu(), grupoId = 'g2') => sairDoGrupo({ user, grupoId }, { supabase: db });
const apagou = (db) => db.log.includes('delete grupos');

(async () => {
  console.log('§1 o relato: sozinho num grupo com registros');
  for (const tabela of ['transacoes', 'wallets', 'dividas', 'of_conexoes', 'investimentos', 'recorrencias', 'tarefas', 'pesos', 'empresas', 'aniversarios']) {
    const db = cenario({ dados: { [tabela]: [{ grupo_id: 'g2' }] } });
    const r = await sair(db);
    conf(r.status === 400 && r.corpo.codigo === 'grupo_com_dados' && !apagou(db) && db.log.length === 0, `${tabela}: recusa e não grava nada`);
  }
  let db = cenario({ dados: { itens_lista_compras: [{ id: 'i', listas_compras: { grupo_id: 'g2' } }] } });
  conf((await sair(db)).corpo.codigo === 'grupo_com_dados' && !apagou(db), 'item na lista de compras conta');
  db = cenario({ dados: { transacoes: [{ grupo_id: 'outro' }] } });
  conf((await sair(db)).status === 200 && apagou(db), 'registro de OUTRO grupo não conta');
  const r1 = await sair(cenario({ dados: { transacoes: [{ grupo_id: 'g2' }] } }));
  conf(/apagaria tudo/.test(r1.corpo.erro) && /Suporte/.test(r1.corpo.erro), 'a mensagem explica e diz o caminho');

  console.log('§2 grupo vazio pode ser apagado');
  db = cenario({ dados: { categorias: [{ grupo_id: 'g2' }], patrimonio_historico: [{ grupo_id: 'g2' }], listas_compras: [{ grupo_id: 'g2' }] } });
  let r = await sair(db);
  igual([r.status, r.corpo.apagou], [200, true], 'só com o que a Sora cria sozinha: apaga');
  igual(db.t.users[0].grupo_ativo, 'g1', 'volta pro outro grupo');

  console.log('§3 nunca o único grupo');
  const so = [{ id: 'g2', nome: 'Viagem', dono_id: 'u1', created_at: '2026-11-08T00:00:00Z' }];
  db = cenario({ grupos: so.map((g) => ({ ...g })) });
  r = await sair(db);
  igual([r.status, r.corpo.codigo, apagou(db)], [400, 'unico_grupo', false], 'único e vazio: recusa');
  db = cenario({ grupos: so.map((g) => ({ ...g })), membros: [{ grupo_id: 'g2', user_id: 'u2', created_at: '1' }] });
  r = await sair(db);
  igual([r.corpo.codigo, db.log.length], ['unico_grupo', 0], 'único com convidado: a posse não passa');
  db = cenario({ grupos: [...so.map((g) => ({ ...g })), { id: 'g7', nome: 'x', dono_id: 'u9', created_at: NASCEU }], membros: [{ grupo_id: 'g7', user_id: 'u1', created_at: '1' }] });
  igual((await sair(db)).corpo.codigo, 'unico_grupo', 'participar de grupo alheio não conta como "ter outro"');

  console.log('§4 o grupo principal');
  db = cenario();
  r = await sair(db, eu(), 'g1');
  igual([r.status, r.corpo.codigo, db.log.length], [400, 'grupo_principal', 0], 'principal: como antes');

  console.log('§5 com outros membros, a posse passa e nada é apagado');
  db = cenario({
    membros: [{ grupo_id: 'g2', user_id: 'u3', created_at: '2' }, { grupo_id: 'g2', user_id: 'u1', created_at: '0' }],
    dados: { transacoes: [{ grupo_id: 'g2' }] },
  });
  r = await sair(db);
  igual([r.status, r.corpo.apagou, apagou(db)], [200, false, false], 'sai sem apagar');
  igual(db.t.grupos.find((g) => g.id === 'g2').dono_id, 'u3', 'posse pro outro membro');
  igual(db.t.grupo_membros.map((m) => [m.user_id, m.papel]), [['u3', 'admin']], 'ele vira admin; eu saio');
  igual(db.t.transacoes.length, 1, 'lançamentos intactos');

  console.log('§6 membro comum');
  db = cenario({
    grupos: [{ id: 'g2', nome: 'Casa', dono_id: 'u9', created_at: NASCEU }, { id: 'g1', nome: 'Pessoal', dono_id: 'u1', created_at: NASCEU }],
    membros: [{ grupo_id: 'g2', user_id: 'u1', created_at: '1' }], dados: { transacoes: [{ grupo_id: 'g2' }] },
  });
  r = await sair(db);
  igual([r.status, apagou(db), db.t.grupos.length, db.t.grupo_membros.length], [200, false, 2, 0], 'só sai');
  igual(db.t.users[0].grupo_ativo, 'g1', 'volta pro dele');

  console.log('§7 leitura que falha NUNCA apaga');
  const X = { code: '57014', message: 'timeout' };
  for (const quebra of ['transacoes', 'of_conexoes', 'itens_lista_compras', 'grupo_membros', 'vacinas']) {
    db = cenario({ falhas: { [quebra]: X } });
    r = await sair(db);
    conf(r.status === 503 && !apagou(db) && db.log.length === 0, `falha em ${quebra}: nada é alterado`);
  }
  db = cenario({ falhas: { grupos: X } });
  igual((await sair(db)).status, 503, 'falha lendo o grupo');
  db = cenario({ falhas: { 'grupos#2': X } });
  r = await sair(db);
  igual([r.status, r.corpo.codigo, db.log.length], [503, 'tente_de_novo', 0], 'falha lendo os meus grupos: pede pra tentar, não afirma que é o único');
  for (const quebra of ['wallets', 'itens_lista_compras']) {
    db = cenario({ falhas: { [quebra]: 'explode' } });
    r = await sair(db);
    conf(r.status === 503 && !apagou(db) && db.log.length === 0, `exceção em ${quebra}: nada é alterado`);
  }
  db = cenario({ falhas: { transacoes: { code: '42703', message: 'column transacoes.grupo_id does not exist' } } });
  conf((await sair(db)).status === 503 && !apagou(db), 'coluna inesperada: não apaga');
  for (const semTabela of [{ code: '42P01', message: 'relation "public.checkups" does not exist' }, { code: 'PGRST205', message: "Could not find the table 'public.checkups' in the schema cache" }]) {
    db = cenario({ falhas: { checkups: semTabela } });
    conf((await sair(db)).status === 200 && apagou(db), `tabela que não existe (${semTabela.code}) não trava`);
  }
  db = cenario({ falhas: { checkups: X }, dados: { vacinas: [{ grupo_id: 'g2' }] } });
  igual((await grupoTemDados('g2', db)).resposta, 'sim', 'achou dado: responde "sim" mesmo com outra falha');
  db = cenario({ falhas: { 'update:grupos': X }, membros: [{ grupo_id: 'g2', user_id: 'u3', created_at: '1' }] });
  r = await sair(db);
  conf(r.status === 500 && !db.log.includes('delete grupo_membros'), 'posse não gravou: não sai');
  db = cenario({ falhas: { 'delete:grupos': X } });
  r = await sair(db);
  conf(r.status === 500 && !db.log.includes('delete grupo_membros'), 'apagar falhou: erro, sem fingir sucesso');

  console.log('§8 toda tabela com grupo_id está numa das listas');
  const sql = path.join(__dirname, '../sql');
  const achadas = new Set();
  for (const f of fs.readdirSync(sql).filter((n) => n.endsWith('.sql'))) {
    const s = fs.readFileSync(path.join(sql, f), 'utf8').replace(/--.*$/gm, '').toLowerCase();
    for (const m of s.matchAll(/create table (?:if not exists )?(?:public\.)?([a-z0-9_]+)\s*\(([\s\S]*?)\)\s*;/g)) if (/(^|[\s,(])grupo_id\s+uuid/.test(m[2])) achadas.add(m[1]);
    for (const m of s.matchAll(/alter table (?:if exists )?(?:public\.)?([a-z0-9_]+)\s+add column (?:if not exists )?grupo_id\b/g)) achadas.add(m[1]);
  }
  const listadas = new Set([...TABELAS_COM_DADOS, ...TABELAS_IGNORADAS]);
  conf(achadas.size > 50, `leu as migrations (${achadas.size} tabelas)`);
  igual([...achadas].filter((x) => !listadas.has(x)).sort(), [], 'tabela nova precisa entrar em COM_DADOS ou IGNORADAS');
  igual(TABELAS_COM_DADOS.filter((x) => TABELAS_IGNORADAS.includes(x)), [], 'nenhuma nas duas');
  for (const t of ['transacoes', 'wallets', 'dividas', 'investimentos', 'of_conexoes', 'recorrencias', 'metas']) conf(TABELAS_COM_DADOS.includes(t), `${t} conta como dado`);

  console.log('§9 a rota usa a regra');
  const rota = fs.readFileSync(path.join(__dirname, '../src/routes/grupos.js'), 'utf8');
  conf(/sairDoGrupo\(\{ user, grupoId: req\.params\.grupo_id \}\)/.test(rota), 'rota chama o serviço');
  conf(!/from\('grupos'\)\.delete\(\)/.test(rota), 'a rota não apaga grupo por conta própria');

  console.log(`\n${ok} ok · ${falha} falha(s)`);
  process.exit(falha ? 1 : 0);
})();
