// EVAL: anexos do compromisso (prazo e limpeza), descrição no aviso e "1h30 antes".
// ⚠️ A limpeza apaga arquivo de cliente: cada trava tem caso aqui. npm run eval:anexos-agenda
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso'; process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'x';
const A = require('../src/services/anexosAgenda'), E = require('../src/services/espacoDrive');
let n = 0, f = 0; const ok = (t, c, x) => { n++; if (!c) { f++; console.log('✗', t, JSON.stringify(x)); } };

// ── Banco de mentira ──
function banco(T, { falhaEm = null, falhaStorage = false } = {}) {
  const removidos = [];
  const de = (t) => {
    const fs = []; let op = 'sel', v, um = false, r0 = 0, r1 = 1e9;
    const q = {
      select: () => q, order: () => q, limit: () => q, range: (a, b) => { r0 = a; r1 = b; return q; },
      eq: (c, x) => { fs.push((l) => l[c] === x); return q; }, in: (c, x) => { fs.push((l) => x.includes(l[c])); return q; }, not: (c) => { fs.push((l) => l[c] != null); return q; },
      delete: () => { op = 'del'; return q; }, update: (x) => { op = 'upd'; v = x; return q; }, insert: (x) => { op = 'ins'; v = x; return q; },
      single: () => { um = true; return q; }, maybeSingle: () => { um = true; return q; },
      then: (ok2, no) => Promise.resolve().then(() => {
        if (falhaEm === t) return { data: null, error: new Error('fora do ar') };
        let l = (T[t] || (T[t] = [])).filter((x) => fs.every((g) => g(x)));
        if (op === 'del') T[t] = T[t].filter((x) => !l.includes(x));
        if (op === 'upd') l.forEach((x) => Object.assign(x, v));
        if (op === 'ins') { l = [{ id: `${t}${T[t].length + 1}`, pronto: false, created_at: new Date().toISOString(), ...v }]; T[t].push(...l); }
        l = l.slice(r0, r1 + 1);
        return { data: um ? l[0] || null : l, error: null };
      }).then(ok2, no),
    };
    return q;
  };
  return {
    removidos, T, from: de,
    storage: { from: () => ({
      remove: async (p) => { if (falhaStorage) return { error: new Error('storage') }; removidos.push(...p); return { error: null }; },
      list: async (u, o) => ({ data: (T.arquivos || []).filter((x) => !o.search || x.name === o.search), error: null }),
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://x/${p}` } }), createSignedUploadUrl: async () => ({ data: { token: 't' }, error: null }),
    }) },
  };
}

(async () => {
  // ── Prazo ──
  const em = (c, criado) => A.excluiEm(c, criado);
  ok('um dia: +90', em({ data: '2026-12-08' }, '2026-12-01T12:00:00Z') === '2027-03-08', em({ data: '2026-12-08' }, '2026-12-01T12:00:00Z'));
  ok('repete: conta da última data', em({ data: '2026-12-01', data_fim: '2027-06-01' }, '2026-12-01T12:00:00Z') === '2027-08-30');
  ok('anexou em compromisso antigo: conta do anexo', em({ data: '2025-01-01' }, '2026-12-08T12:00:00Z') === '2027-03-08');
  ok('dia do anexo é o de São Paulo', em({ data: '2025-01-01' }, '2026-12-09T01:00:00Z') === '2027-03-08');

  // ── Limpeza ──
  const AGORA = new Date('2027-03-08T12:00:00Z'), U = 'u1';
  const an = (id, comp, x = {}) => ({ id, compromisso_id: comp, user_id: U, path: `${U}/agenda-${id}.pdf`, pronto: true, created_at: '2026-12-01T12:00:00Z', nome: `${id}.pdf`, ...x });
  const cena = () => ({
    compromissos: [{ id: 'velho', data: '2026-12-08' }, { id: 'ontem', data: '2026-12-09' }, { id: 'serie', data: '2026-12-01', data_fim: '2027-02-01' }],
    compromisso_anexos: [an('vencido', 'velho'), an('guardado', 'velho'), an('umdiafalta', 'ontem'), an('serie', 'serie'), an('semcomp', null), an('semcomp_drive', null),
      an('abandonado', 'ontem', { pronto: false }), an('subindo', 'ontem', { pronto: false, created_at: '2027-03-08T11:00:00Z' }), an('estranho', 'velho', { path: `${U}/exame.pdf` }), an('alheio', 'velho', { path: 'u2/agenda-x.pdf' })],
    dados_itens: [{ arquivo_url: `${U}/agenda-guardado.pdf` }, { arquivo_url: `${U}/agenda-semcomp_drive.pdf` }],
  });
  let b = banco(cena()); await A.limparAnexos(b, { agora: AGORA });
  ok('apaga só vencido, sem compromisso e abandonado', b.removidos.sort().join() === ['abandonado', 'semcomp', 'vencido'].map((x) => `${U}/agenda-${x}.pdf`).join(), b.removidos);
  ok('linhas que ficam', b.T.compromisso_anexos.map((x) => x.id).join() === 'guardado,umdiafalta,serie,subindo,estranho,alheio', b.T.compromisso_anexos.map((x) => x.id));
  for (const t of ['dados_itens', 'compromissos', 'compromisso_anexos']) { b = banco(cena(), { falhaEm: t }); await A.limparAnexos(b, { agora: AGORA }).catch(() => {}); ok(`leitura de ${t} falhou: não apaga nada`, b.removidos.length === 0 && b.T.compromisso_anexos.length === 10, b.removidos); }
  b = banco(cena(), { falhaStorage: true }); await A.limparAnexos(b, { agora: AGORA }); ok('storage falhou: a linha fica pra tentar de novo', b.T.compromisso_anexos.some((x) => x.id === 'vencido'));
  b = banco({ ...cena(), compromissos: [] }); await A.limparAnexos(b, { agora: AGORA }); ok('compromisso não veio na leitura: não apaga', !b.removidos.includes(`${U}/agenda-vencido.pdf`), b.removidos);

  // ── Drive: apagar o item não tira o arquivo que está num compromisso ──
  b = banco(cena()); await E.apagarArquivos(b, U, [`${U}/agenda-guardado.pdf`, `${U}/normal.pdf`, `${U}/agenda-semcomp_drive.pdf`]);
  ok('Drive poupa o da Agenda em uso', b.removidos.join() === `${U}/normal.pdf,${U}/agenda-semcomp_drive.pdf`, b.removidos);

  // ── Anexar ──
  b = banco({ compromissos: [{ id: 'c', user_id: U, data: '2030-01-01' }], arquivos: [] });
  const up = await A.prepararUpload(b, U, 'c', { filename: 'Formação / São José.pptx', tamanho: 1000 });
  ok('caminho com a marca da agenda', /^u1\/agenda-[\w-]+-[\w.-]+\.pptx$/.test(up.path), up.path);
  ok('sem o arquivo no storage não confirma', await A.confirmarUpload(b, U, up.id).then(() => false, (e) => e.status === 400));
  b.T.arquivos.push({ id: 'x', name: up.path.slice(3), metadata: { size: 1000 }, created_at: new Date().toISOString() });
  let l = await A.confirmarUpload(b, U, up.id); ok('confirma e lista', l.length === 1 && l[0].tamanho === 1000 && l[0].exclui_em === '2030-04-01' && !l[0].no_drive, l);
  ok('outra pessoa não lista', await A.listar(b, 'u2', 'c').then(() => false, (e) => e.status === 404));
  ok('outra pessoa não apaga', await A.remover(b, 'u2', up.id).then(() => false, (e) => e.status === 404));
  ok('arquivo de 11 MB recusado', await A.prepararUpload(b, U, 'c', { filename: 'a', tamanho: 11 * 1048576 }).then(() => false, (e) => e.status === 400));
  for (let i = 0; i < 4; i++) b.T.compromisso_anexos.push(an(`m${i}`, 'c'));
  ok('6º arquivo recusado', await A.prepararUpload(b, U, 'c', { filename: 'a', tamanho: 1 }).then(() => false, (e) => /até 5/.test(e.message)));
  l = await A.remover(b, U, up.id); ok('remover apaga o arquivo', b.removidos.includes(up.path) && l.length === 4, l);

  // ── Descrição no aviso ──
  ok('uma linha só', A.resumoDescricao(' Saída às 17h30.\n\nLocal:\t casa  paroquial ') === 'Saída às 17h30. Local: casa paroquial');
  ok('corta em 200', A.resumoDescricao('a'.repeat(500)).length === 200 && A.resumoDescricao(null) === '');

  // ── "1h30 antes" ──
  const { parseAntecedenciaPt: P, fmtAntecedencia: F } = require('../src/handlers/grow');
  for (const [t, m] of [['me avisa 1h30 antes', 90], ['me avisa 1h30min antes', 90], ['1 hora e meia antes', 90], ['uma hora e meia antes', 90], ['2 horas e 15 minutos antes', 135], ['com 1h30 de antecedência', 90], ['com 2 horas de antecedência', 120], ['duas horas e meia antes', 150],
    ['me avisa 2h antes', 120], ['30 min antes', 30], ['meia hora antes', 30], ['1 dia antes', 1440], ['na hora', 0], ['reunião amanhã 15h 30 min antes', 30], ['reunião amanhã 9h 30 min antes', 30], ['missa sábado 19h me avisa 1h30 antes', 90], ['reunião às 15h e me avisa 30 min antes', 30]]) ok(`antecedência: ${t}`, P(t)?.minutos === m, P(t));
  for (const t of ['reunião 15h30', 'marca dentista terça 15h', 'uma hora e meia de treino']) ok(`não é antecedência: ${t}`, P(t) === null, P(t));
  ok('texto', F(90, true) === 'Te aviso 1h30 antes' && F(120, true) === 'Te aviso 2h antes' && F(30, true) === 'Te aviso 30 min antes' && F(1440, true) === 'Te aviso 1 dia antes');
  ok('o que sobra vira o título', 'missa sábado 19h me avisa 1h30 antes'.replace(P('missa sábado 19h me avisa 1h30 antes').matched, '').trim() === 'missa sábado 19h');

  console.log(f ? `${f} de ${n} falharam` : `✅ ${n} verificações`); process.exit(f ? 1 : 0);
})();
