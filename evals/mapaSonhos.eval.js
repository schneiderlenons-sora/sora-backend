// EVAL: Mapa dos sonhos (migration 255). npm run eval:mapa-sonhos
// ⚠️ As fotos ficam no bucket do Drive e a limpeza apaga arquivo de cliente:
//    cada trava (dono, caminho `mapa-`, conta na cota) tem caso aqui.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso'; process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'x';
const M = require('../src/services/mapaSonhos'), E = require('../src/services/espacoDrive'), banco = require('./apoio/bancoFalso');
let n = 0, f = 0;
const ok = (t, c, x) => { n++; if (!c) { f++; console.log('✗', t, JSON.stringify(x)); } };
const erro = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const U = 'u1', G = 'g1';
const ID = (k) => `00000000-0000-4000-8000-${String(k).padStart(12, '0')}`;
const semVida = async (rows) => rows.map((m) => ({ ...m, progresso: { pct: 40, atingida: false } }));

(async () => {
  // ── Edição ──
  const L = M.limparEdicao;
  ok('frase limpa', L({ frase: '  Aprovado\n na  PRF ' }).campos.frase === 'Aprovado na PRF');
  ok('frase vazia vira null', L({ frase: '   ' }).campos.frase === null);
  ok('frase corta em 90', L({ frase: 'a'.repeat(200) }).campos.frase.length === 90);
  ok('área válida', L({ area: 'viagens' }).campos.area === 'viagens' && L({ area: '' }).campos.area === null);
  ok('área torta recusa', !!L({ area: 'praia' }).erro);
  ok('liga meta de vida', JSON.stringify(L({ meta: { tipo: 'vida', id: ID(9) } }).campos) === JSON.stringify({ meta_vida_id: ID(9), meta_id: null }));
  ok('liga meta de dinheiro', L({ meta: { tipo: 'dinheiro', id: ID(9) } }).campos.meta_id === ID(9));
  ok('desliga as duas', JSON.stringify(L({ meta: null }).campos) === '{"meta_vida_id":null,"meta_id":null}');
  ok('meta torta recusa', !!L({ meta: { tipo: 'outra', id: ID(1) } }).erro && !!L({ meta: { tipo: 'vida', id: 'x' } }).erro);
  ok('não mexe no que não veio', JSON.stringify(L({}).campos) === '{}');

  // ── Medidas, palavra, dinheiro ──
  ok('medidas', JSON.stringify(M.limparMedidas({ largura: 1600.4, altura: '900', cor: '#AABBCC' })) === '{"largura":1600,"altura":900,"cor":"#aabbcc"}');
  ok('medidas tortas', !!M.limparMedidas({ largura: 0, altura: 10 }).erro && !!M.limparMedidas({ largura: 'a', altura: 10 }).erro && !!M.limparMedidas({ largura: 20000, altura: 10 }).erro);
  ok('cor torta some', M.limparMedidas({ largura: 1, altura: 1, cor: 'red' }).cor === null);
  ok('palavra', M.limparPalavra('  Aprovação  ') === 'Aprovação' && M.limparPalavra('') === null && M.limparPalavra('x'.repeat(50)).length === 30);
  const P = M.progressoDinheiro;
  ok('dinheiro: metade', JSON.stringify(P({ valor_objetivo: 1000, valor_atual: 500 })) === '{"pct":50,"concluida":false}');
  ok('dinheiro: investido soma', P({ valor_objetivo: 1000, valor_atual: 500 }, 500).concluida === true && P({ valor_objetivo: 1000, valor_atual: 500 }, 500).pct === 100);
  ok('dinheiro: 99,9% não é 100', P({ valor_objetivo: 1000, valor_atual: 999 }).pct === 99);
  ok('dinheiro: concluída à mão', P({ valor_objetivo: 1000, valor_atual: 0, status: 'concluido' }).pct === 100);
  ok('dinheiro: sem alvo', JSON.stringify(P({ valor_objetivo: 0, valor_atual: 10 })) === '{"pct":0,"concluida":false}');
  ok('caminho do mapa', M.caminhoDoMapa(U, `${U}/mapa-a.webp`) && !M.caminhoDoMapa(U, `${U}/tarefa-a`) && !M.caminhoDoMapa(U, `u2/mapa-a.webp`) && !M.caminhoDoMapa(U, `${U}/mapa-../x`));

  // ── Rotas ──
  const B = banco({ mapa_sonhos_fotos: [], mapa_sonhos: [], users: [], dados_itens: [], arquivos: [],
    metas_vida: [{ id: ID(101), user_id: U, titulo: 'Passar na PRF' }, { id: ID(102), user_id: 'u2', titulo: 'alheia' }],
    metas: [{ id: ID(201), grupo_id: G, titulo: 'Viagem', valor_objetivo: 1000, valor_atual: 250, status: 'ativo' }, { id: ID(202), grupo_id: 'g2', titulo: 'alheia' }],
    investimentos: [{ meta_id: ID(201), valor_atual: 250 }] });
  ok('medidas tortas não sobem', (await erro(() => M.preparar(B, U, { largura: 0, altura: 1 })))?.status === 400);
  const a = await M.preparar(B, U, { largura: 1600, altura: 1200, cor: '#112233', tamanho: 300000, tamanho_mini: 50000 });
  ok('caminhos na pasta, com mapa-', a.path.startsWith(`${U}/mapa-`) && a.path_mini.startsWith(`${U}/mapa-`) && a.path_mini.endsWith('-mini.webp') && a.token && a.token_mini, a);
  ok('não confirma sem os arquivos', (await erro(() => M.confirmar(B, U, a.id, G, semVida)))?.status === 400);
  B.T.arquivos.push({ id: 1, name: a.path.slice(U.length + 1), metadata: { size: 300000 }, created_at: '2026-01-01T00:00:00Z' });
  ok('falta a pequena: não confirma', (await erro(() => M.confirmar(B, U, a.id, G, semVida)))?.status === 400);
  B.T.arquivos.push({ id: 2, name: a.path_mini.slice(U.length + 1), metadata: { size: 50000 }, created_at: '2026-01-01T00:00:00Z' });
  const fa = await M.confirmar(B, U, a.id, G, semVida);
  ok('confirmada com links', fa.url === `https://x/${a.path}` && fa.url_mini === `https://x/${a.path_mini}` && B.T.mapa_sonhos_fotos[0].pronto === true && B.T.mapa_sonhos_fotos[0].tamanho === 350000, fa);

  const b = await M.preparar(B, U, { largura: 900, altura: 1600 });
  ok('foto nova entra antes', B.T.mapa_sonhos_fotos.find((x) => x.id === b.id).ordem < B.T.mapa_sonhos_fotos.find((x) => x.id === a.id).ordem);

  for (const [t, fn] of [['editar', () => M.editar(B, 'u2', a.id, { frase: 'x' }, G, semVida)], ['remover', () => M.remover(B, 'u2', a.id)], ['confirmar', () => M.confirmar(B, 'u2', a.id, G, semVida)]]) {
    ok(`${t}: só da própria pessoa`, (await erro(fn))?.status === 404);
  }
  ok('meta de vida alheia', (await erro(() => M.editar(B, U, a.id, { meta: { tipo: 'vida', id: ID(102) } }, G, semVida)))?.status === 404);
  ok('meta de dinheiro de outro grupo', (await erro(() => M.editar(B, U, a.id, { meta: { tipo: 'dinheiro', id: ID(202) } }, G, semVida)))?.status === 404);
  const ev = await M.editar(B, U, a.id, { frase: 'Farda', area: 'carreira', meta: { tipo: 'vida', id: ID(101) } }, G, semVida);
  ok('liga à meta de vida', ev.meta && ev.meta.tipo === 'vida' && ev.meta.pct === 40 && ev.meta.titulo === 'Passar na PRF' && ev.frase === 'Farda', ev);
  const ed = await M.editar(B, U, a.id, { meta: { tipo: 'dinheiro', id: ID(201) } }, G, semVida);
  ok('liga à meta de dinheiro (guardado + investido)', ed.meta && ed.meta.tipo === 'dinheiro' && ed.meta.pct === 50 && !ed.meta.concluida && B.T.mapa_sonhos_fotos.find((x) => x.id === a.id).meta_vida_id === null, ed);
  await M.editar(B, U, a.id, { destacar: true }, G, semVida);
  ok('destacar põe em primeiro', B.T.mapa_sonhos_fotos.find((x) => x.id === a.id).ordem < B.T.mapa_sonhos_fotos.find((x) => x.id === b.id).ordem);

  // Lista: só as prontas; a pendente velha some (arquivo + linha), a recente fica.
  B.T.mapa_sonhos_fotos.push({ id: ID(900), user_id: U, path: `${U}/mapa-velha.webp`, path_mini: `${U}/mapa-velha-mini.webp`, pronto: false, created_at: '2026-01-01T00:00:00Z', ordem: 0 });
  const l = await M.listar(B, U, G, semVida);
  ok('lista só as prontas', l.fotos.length === 1 && l.fotos[0].id === a.id && l.palavra === null, l);
  ok('pendente velha limpa', !B.T.mapa_sonhos_fotos.some((x) => x.id === ID(900)) && B.removidos.includes(`${U}/mapa-velha.webp`) && B.removidos.includes(`${U}/mapa-velha-mini.webp`));
  ok('pendente recente fica', B.T.mapa_sonhos_fotos.some((x) => x.id === b.id));

  ok('palavra salva', (await M.salvarPalavra(B, U, '  Aprovação ')).palavra === 'Aprovação');

  // Cota do Drive: as fotos do mapa contam (não são órfãs, mesmo depois de 24h).
  const uso = await E.usoDoDrive(B, U);
  ok('conta na cota do Drive', uso && uso.bytes === 350000 && uso.arquivos === 2, uso);

  // Remover tira os dois arquivos.
  B.removidos.length = 0;
  await M.remover(B, U, a.id);
  ok('remover apaga os dois arquivos', B.removidos.length === 2 && B.removidos.includes(a.path) && B.removidos.includes(a.path_mini), B.removidos);
  ok('remover apaga a linha', !B.T.mapa_sonhos_fotos.some((x) => x.id === a.id));

  // Storage falhou: a linha fica (senão o arquivo vira lixo sem dono).
  const C = banco({ mapa_sonhos_fotos: [{ id: ID(5), user_id: U, path: `${U}/mapa-c.webp`, path_mini: `${U}/mapa-c-mini.webp`, pronto: true }] }, { falhaStorage: true });
  ok('storage falhou: não apaga a linha', (await erro(() => M.remover(C, U, ID(5))))?.status === 503 && C.T.mapa_sonhos_fotos.length === 1);

  // Resetar conta: tudo some, e só caminho do mapa vai pro storage.
  const D = banco({ mapa_sonhos_fotos: [{ id: ID(6), user_id: U, path: `${U}/mapa-d.webp`, path_mini: `${U}/tarefa-intrusa` }, { id: ID(7), user_id: 'u2', path: 'u2/mapa-e.webp', path_mini: 'u2/mapa-e-mini.webp' }], mapa_sonhos: [{ user_id: U, palavra: 'x' }] });
  await M.apagarTudo(D, U);
  ok('resetar: só da pessoa e só mapa-', D.removidos.join() === `${U}/mapa-d.webp` && D.T.mapa_sonhos_fotos.length === 1 && D.T.mapa_sonhos.length === 0, D.removidos);
  const F = banco({}, { falhaEm: 'mapa_sonhos_fotos' });
  ok('resetar sem a 255 não quebra', (await erro(() => M.apagarTudo(F, U))) === null);

  console.log(`${n} verificações · ${f ? `${f} FALHAS` : 'todas ok'}`);
  if (f) process.exit(1);
})();
