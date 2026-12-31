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

  // ── Quadro livre (256) ──
  const LP = M.limparPosicao;
  ok('posição limpa', JSON.stringify(LP({ x: 0.123456, y: '0.5', l: 0.3, r: 12.34, z: 3.6 })) === '{"x":0.1235,"y":0.5,"l":0.3,"r":12.3,"z":4}');
  ok('posição: centro dentro do quadro', LP({ x: -1, y: 9, l: 0.3 }).x === 0 && LP({ x: -1, y: 9, l: 0.3 }).y === 1);
  ok('posição: tamanho entre 5% e 100%', LP({ x: 0, y: 0, l: 0 }).l === 0.05 && LP({ x: 0, y: 0, l: 7 }).l === 1);
  ok('posição: ângulo dá a volta', LP({ x: 0, y: 0, l: 0.2, r: 190 }).r === -170 && LP({ x: 0, y: 0, l: 0.2, r: -190 }).r === 170 && LP({ x: 0, y: 0, l: 0.2, r: 180 }).r === -180);
  ok('posição torta recusa', LP(null) === null && LP({ x: 'a', y: 0, l: 0.2 }) === null && LP({ x: 0, y: 0 }) === null && LP({ x: true, y: 0, l: 0.2 }) === null && LP({ x: 0, y: 0, l: Infinity }) === null);
  const LR = M.limparRecorte;
  ok('zoom limpo', JSON.stringify(LR({ z: 2, x: 0.3, y: 0.7 })) === '{"z":2,"x":0.3,"y":0.7}');
  ok('zoom entre 1 e 4', LR({ z: 9 }).z === 4 && LR({ z: 0.5, x: 0.2 }).z === 1);
  ok('zoom neutro vira null', LR({ z: 1, x: 0.5, y: 0.5 }) === null && LR(null) === null);
  ok('zoom torto recusa', LR('x') === undefined && LR({ z: 'a' }) === undefined);
  const LQ = M.limparQuadro;
  ok('quadro: formato obrigatório', !!LQ({ formato: 'redondo', itens: [{ id: ID(1) }] }).erro && !!LQ({ itens: [{ id: ID(1) }] }).erro);
  ok('quadro: sem itens recusa', !!LQ({ formato: 'deitado', itens: [] }).erro && !!LQ({ formato: 'deitado' }).erro);
  ok('quadro: id torto recusa', !!LQ({ formato: 'deitado', itens: [{ id: 'x' }] }).erro);
  ok('quadro: moldura torta recusa', !!LQ({ formato: 'deitado', itens: [{ id: ID(1), moldura: 'ouro' }] }).erro);
  ok('quadro: simples vira null', LQ({ formato: 'deitado', itens: [{ id: ID(1), moldura: 'simples' }] }).itens[0].moldura === null);
  ok('quadro: posição torta recusa', !!LQ({ formato: 'em_pe', itens: [{ id: ID(1), pos: { x: 1 } }] }).erro);
  ok('quadro: mesma foto 2× junta', (() => { const r = LQ({ formato: 'em_pe', itens: [{ id: ID(1), pos: { x: 0.1, y: 0.1, l: 0.2 } }, { id: ID(1), moldura: 'fita' }] }); return r.itens.length === 1 && r.itens[0].pos.x === 0.1 && r.itens[0].moldura === 'fita'; })());
  ok('quadro: só o que veio', JSON.stringify(LQ({ formato: 'deitado', itens: [{ id: ID(1), recorte: { z: 2 } }] }).itens[0]) === JSON.stringify({ id: ID(1), recorte: { z: 2, x: 0.5, y: 0.5 } }));
  ok('quadro: no máximo 300', !!LQ({ formato: 'deitado', itens: Array.from({ length: 301 }, (_, k) => ({ id: ID(k) })) }).erro);
  ok('ajustes', JSON.stringify(M.limparAjustes({ modo: 'quadro', formato: 'em_pe' }).campos) === '{"modo":"quadro","formato":"em_pe"}' && !!M.limparAjustes({ modo: 'x' }).erro && !!M.limparAjustes({ formato: 'x' }).erro && !!M.limparAjustes({}).erro);

  const Q = banco({ mapa_sonhos_fotos: [
    { id: ID(21), user_id: U, path: `${U}/mapa-q1.webp`, path_mini: `${U}/mapa-q1-mini.webp`, pronto: true, largura: 10, altura: 10, quadro: { em_pe: { x: 0.5, y: 0.5, l: 0.4, r: 0, z: 1 } } },
    { id: ID(22), user_id: U, path: `${U}/mapa-q2.webp`, path_mini: `${U}/mapa-q2-mini.webp`, pronto: true, largura: 10, altura: 10, moldura: 'fita' },
    { id: ID(23), user_id: 'u2', path: 'u2/mapa-q3.webp', path_mini: 'u2/mapa-q3-mini.webp', pronto: true, largura: 10, altura: 10 },
  ] });
  await M.salvarQuadro(Q, U, { formato: 'deitado', itens: [{ id: ID(21), pos: { x: 0.2, y: 0.3, l: 0.25, r: -6, z: 2 } }, { id: ID(22), moldura: 'polaroid', recorte: { z: 1.5, x: 0.4, y: 0.4 } }] });
  const q1 = Q.T.mapa_sonhos_fotos.find((x) => x.id === ID(21)), q2 = Q.T.mapa_sonhos_fotos.find((x) => x.id === ID(22));
  ok('quadro: grava o formato e guarda o outro', q1.quadro.deitado.x === 0.2 && q1.quadro.em_pe.l === 0.4, q1.quadro);
  ok('quadro: moldura e corte só do formato', q2.quadro.ajuste.deitado.moldura === 'polaroid' && q2.quadro.ajuste.deitado.recorte.z === 1.5 && !q2.quadro.ajuste.em_pe, q2);
  ok('quadro: coluna antiga fica (vale pro outro formato)', q2.moldura === 'fita' && !q2.recorte, q2);
  ok('quadro: foto de outra pessoa não', (await erro(() => M.salvarQuadro(Q, U, { formato: 'deitado', itens: [{ id: ID(23), moldura: 'fita' }] })))?.status === 404 && !Q.T.mapa_sonhos_fotos.find((x) => x.id === ID(23)).moldura);
  await M.salvarQuadro(Q, U, { formato: 'deitado', itens: [{ id: ID(22), moldura: 'simples' }] });
  const q2b = Q.T.mapa_sonhos_fotos.find((x) => x.id === ID(22));
  ok('quadro: moldura volta a simples só no formato', q2b.quadro.ajuste.deitado.moldura === null && q2b.quadro.ajuste.deitado.recorte.z === 1.5 && q2b.moldura === 'fita', q2b);
  await M.salvarQuadro(Q, U, { formato: 'em_pe', itens: [{ id: ID(21), fora: true }] });
  const q1b = Q.T.mapa_sonhos_fotos.find((x) => x.id === ID(21));
  ok('quadro: tirar de um formato não mexe no outro', q1b.quadro.ajuste.em_pe.fora === true && q1b.quadro.em_pe.l === 0.4 && q1b.quadro.deitado.x === 0.2 && !q1b.quadro.ajuste.deitado, q1b.quadro);
  await M.salvarQuadro(Q, U, { formato: 'em_pe', itens: [{ id: ID(21), fora: false }] });
  ok('quadro: pôr de volta', !('fora' in Q.T.mapa_sonhos_fotos.find((x) => x.id === ID(21)).quadro.ajuste.em_pe));
  const AQ = M.aplicarNoQuadro;
  ok('aplicar: quadro vazio', JSON.stringify(AQ(null, 'deitado', { pos: { x: 1 } })) === '{"deitado":{"x":1}}');
  ok('aplicar: só lugar não cria ajuste', !('ajuste' in AQ({ em_pe: { x: 2 } }, 'deitado', { pos: { x: 1 } })));
  ok('aplicar: não muda o original', (() => { const q = { ajuste: { deitado: { moldura: 'fita' } } }; AQ(q, 'deitado', { moldura: 'polaroid' }); return q.ajuste.deitado.moldura === 'fita'; })());
  ok('quadro: fora só aceita true', LQ({ formato: 'deitado', itens: [{ id: ID(1), fora: 'sim' }] }).itens[0].fora === false);
  const lq = await M.listar(Q, U, G, semVida);
  const f1 = lq.fotos.find((x) => x.id === ID(21));
  ok('listar traz o quadro', f1.quadro.deitado.r === -6 && lq.fotos.find((x) => x.id === ID(22)).quadro.ajuste.deitado.recorte.z === 1.5 && lq.modo === null && lq.formato === null, lq);
  await M.salvarAjustes(Q, U, { modo: 'mosaico', formato: 'em_pe' });
  await M.salvarPalavra(Q, U, 'Coragem');
  const lq2 = await M.listar(Q, U, G, semVida);
  ok('ajustes e palavra convivem', lq2.modo === 'mosaico' && lq2.formato === 'em_pe' && lq2.palavra === 'Coragem', lq2);

  // Sem a 256: a lista segue (sem as colunas novas) e o salvar avisa.
  const S = banco({ mapa_sonhos_fotos: [{ id: ID(31), user_id: U, path: `${U}/mapa-s.webp`, path_mini: `${U}/mapa-s-mini.webp`, pronto: true, largura: 10, altura: 10 }] });
  const deS = S.from;
  S.from = (t) => { const q = deS(t); const sel = q.select; q.select = (c) => { if (/quadro|modo/.test(c || '')) { const e = { data: null, error: new Error(`column ${t}.quadro does not exist`) }; return { eq: () => ({ eq: () => ({ order: () => ({ order: () => ({ limit: () => Promise.resolve(e) }) }), maybeSingle: () => Promise.resolve(e) }), maybeSingle: () => Promise.resolve(e) }) }; } return sel(c); }; return q; };
  const ls = await M.listar(S, U, G, semVida);
  ok('sem a 256 a lista segue', ls.fotos.length === 1 && ls.fotos[0].quadro === null && ls.modo === null, ls);
  ok('erro da 256 reconhecido', M.semColuna256(new Error("Could not find the 'quadro' column of 'mapa_sonhos_fotos' in the schema cache")) && !M.semColuna256(new Error("Could not find the table 'public.mapa_sonhos' in the schema cache")));

  // ── 257: corte, tamanho do quadro, frases ──
  ok('corte limpo', JSON.stringify(M.limparRecorte({ x: 0.1, y: 0.2, w: 0.5, h: 0.6 })) === '{"x":0.1,"y":0.2,"w":0.5,"h":0.6}');
  ok('corte não sai da foto', (() => { const c = M.limparRecorte({ x: 0.9, y: -1, w: 0.5, h: 2 }); return c.x === 0.5 && c.y === 0 && c.h === 1; })());
  ok('corte mínimo 5%', M.limparRecorte({ x: 0, y: 0, w: 0, h: 0.5 }).w === 0.05);
  ok('foto inteira vira null', M.limparRecorte({ x: 0, y: 0, w: 1, h: 1 }) === null);
  ok('corte torto recusa', M.limparRecorte({ w: 'a', h: 1 }) === undefined);
  ok('zoom antigo ainda vale', M.limparRecorte({ z: 2, x: 0.5, y: 0.5 }).z === 2);
  const LT = M.limparTamanho;
  ok('tamanho', JSON.stringify(LT({ deitado: 1.7, em_pe: 9 })) === '{"deitado":1.5,"em_pe":2}' && LT({ deitado: 0 }).deitado === 1 && LT({ deitado: 3.9 }).deitado === 3);
  ok('tamanho torto', LT({ redondo: 1 }) === undefined && LT({ deitado: 'a' }) === undefined && LT([1]) === undefined && LT(null) === null);
  ok('ajustes com tamanho', JSON.stringify(M.limparAjustes({ tamanho: { deitado: 2 } }).campos) === '{"tamanho":{"deitado":2}}' && !!M.limparAjustes({ tamanho: 'x' }).erro);
  const LX = M.limparTextos;
  const tx = (o) => ({ id: ID(70), texto: 'Coragem', ...o });
  ok('frase limpa', JSON.stringify(LX([tx({ fonte: 'impacto', cor: '#FF0000', fundo: 'papel', quadro: { deitado: { x: 0.5, y: 0.5, l: 0.08, r: -4, z: 9 } } })]).textos[0])
    === JSON.stringify({ id: ID(70), texto: 'Coragem', fonte: 'impacto', cor: '#ff0000', fundo: 'papel', quadro: { deitado: { x: 0.5, y: 0.5, l: 0.08, r: -4, z: 9 } } }));
  ok('frase: padrões', (() => { const t = LX([tx({ fonte: 'comic', cor: 'red', fundo: 'neon' })]).textos[0]; return t.fonte === 'simples' && t.cor === '#1f2937' && t.fundo === 'nenhum' && JSON.stringify(t.quadro) === '{}'; })());
  ok('frase: até 3 linhas e 80 letras', (() => { const t = LX([tx({ texto: ' a \n\n b \n c \n d ' })]).textos[0].texto; return t === 'a\nb\nc' && LX([tx({ texto: 'x'.repeat(200) })]).textos[0].texto.length === 80; })());
  ok('frase vazia some', LX([tx({ texto: '  \n ' })]).textos.length === 0);
  ok('frase: letra entre 1,2% e 40%', LX([tx({ quadro: { em_pe: { x: 0, y: 0, l: 0.001 } } })]).textos[0].quadro.em_pe.l === 0.012 && LX([tx({ quadro: { em_pe: { x: 0, y: 0, l: 3 } } })]).textos[0].quadro.em_pe.l === 0.4);
  ok('frase torta recusa', !!LX('x').erro && !!LX([{ id: 'x', texto: 'a' }]).erro && !!LX([tx(), tx()]).erro && !!LX([tx({ quadro: { deitado: { x: 'a' } } })]).erro);
  ok('frases: no máximo 60', !!LX(Array.from({ length: 61 }, (_, k) => ({ id: ID(100 + k), texto: 'a' }))).erro);
  const T2 = banco({ mapa_sonhos: [{ user_id: U, palavra: 'Fé', modo: 'quadro' }] });
  await M.salvarTextos(T2, U, { textos: [tx({ fonte: 'manuscrita' })] });
  await M.salvarAjustes(T2, U, { tamanho: { deitado: 2.5 } });
  const lt = await M.listar(T2, U, G, semVida);
  ok('frases e tamanho voltam na lista', lt.textos.length === 1 && lt.textos[0].fonte === 'manuscrita' && lt.tamanho.deitado === 2.5 && lt.palavra === 'Fé' && lt.modo === 'quadro', lt);
  ok('sem a 257: lista vazia de frases', ls.textos.length === 0 && ls.tamanho === null);

  console.log(`${n} verificações · ${f ? `${f} FALHAS` : 'todas ok'}`);
  if (f) process.exit(1);
})();
