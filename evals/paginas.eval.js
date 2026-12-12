// EVAL: páginas do Drive (blocos, páginas dentro de páginas, dois aparelhos). npm run eval:paginas
const P = require('../src/services/paginasDrive'), banco = require('./apoio/bancoFalso');
let n = 0, f = 0;
const ok = (t, c, x) => { n++; if (!c) { f++; console.log('✗', t, JSON.stringify(x)); } };
const erro = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const U = 'u1', id = (k) => `00000000-0000-4000-9000-${String(k).padStart(12, '0')}`;

(async () => {
  // ── Blocos ──
  const b = P.limparBlocos([{ id: 'a', t: 'h1', x: 'Viagem' }, { id: 'a', t: 'todo', x: 'Passagem', f: 1, lixo: 2 }, { t: 'futuro', x: 'não some' }, { id: 'd', t: 'hr', x: 'ignora' }, { id: 'e', t: 'p' }, null]);
  ok('tipos', b.map((x) => x.t).join() === 'h1,todo,p,hr,p,p', b);
  ok('tipo desconhecido mantém o texto', b[2].x === 'não some');
  ok('ids únicos', new Set(b.map((x) => x.id)).size === 6, b);
  ok('checklist só com o que conhece', JSON.stringify(Object.keys(b[1])) === '["id","t","x","f"]' && b[1].f === true, b[1]);
  ok('divisória sem texto', b[3].x === '');
  ok('espaço e recuo ficam como a pessoa escreveu', P.limparBlocos([{ t: 'p', x: '  a  b ' }])[0].x === '  a  b ');
  for (const [t, v] of [['não é lista', 'x'], ['linhas demais', Array(1001).fill({ t: 'p', x: '' })], ['linha grande', [{ t: 'p', x: 'a'.repeat(10001) }]], ['texto grande', Array(11).fill({ t: 'p', x: 'a'.repeat(10000) })]]) {
    const e = await erro(() => P.limparBlocos(v)); ok(`recusa: ${t}`, e && e.status === 400, e);
  }
  ok('no limite exato passa', P.limparBlocos(Array(10).fill({ t: 'p', x: 'a'.repeat(10000) })).length === 10);
  const d = P.derivados('Minha Página', P.limparBlocos([{ t: 'todo', x: 'Café', f: true }, { t: 'todo', x: 'Pão' }, { t: 'todo', x: '  ', f: true }, { t: 'p', x: 'São José' }]));
  ok('conta o checklist sem os vazios', d.itens === 2 && d.feitos === 1, d);
  ok('busca sem acento, com título', d.busca === 'minha pagina cafe pao sao jose', d.busca);
  ok('ícone: emoji sim, texto e html não', P.limparIcone('✈️') === '✈️' && P.limparIcone('<b>') === null && P.limparIcone('abc') === null && P.limparIcone('') === null);

  // ── Uma dentro da outra ──
  const arv = [{ id: 'a', pai_id: null }, { id: 'b', pai_id: 'a' }, { id: 'c', pai_id: 'b' }, { id: 'x', pai_id: null }];
  ok('raiz sempre', P.podeEntrar(arv, 'c', null).ok);
  ok('muda de pai', P.podeEntrar(arv, 'b', 'x').ok);
  ok('não entra nela mesma', !P.podeEntrar(arv, 'a', 'a').ok);
  ok('não entra numa filha', !P.podeEntrar(arv, 'a', 'b').ok && !P.podeEntrar(arv, 'a', 'c').ok);
  ok('destino que não existe', P.podeEntrar(arv, 'a', 'zzz').status === 404);
  const fila = Array.from({ length: 6 }, (_, i) => ({ id: `n${i + 1}`, pai_id: i ? `n${i}` : null })).concat({ id: 'solta', pai_id: null }, { id: 'p1', pai_id: null }, { id: 'p2', pai_id: 'p1' });
  ok('6 níveis no máximo', P.podeEntrar(fila, null, 'n5').ok && !P.podeEntrar(fila, null, 'n6').ok);
  ok('conta o que vai junto', P.podeEntrar(fila, 'solta', 'n5').ok && !P.podeEntrar(fila, 'p1', 'n5').ok && P.podeEntrar(fila, 'p1', 'n4').ok);
  ok('ciclo no banco não trava', !P.podeEntrar([{ id: 'a', pai_id: 'b' }, { id: 'b', pai_id: 'a' }, { id: 'c', pai_id: null }], 'c', 'a').ok);

  // ── Rotas ──
  let B = banco({ paginas: [] });
  const p = await P.criar(B, U, { titulo: '  Casa   nova ', icone: '🏠', blocos: [{ id: '1', t: 'p', x: 'oi' }], grupo_id: 'g' });
  ok('cria', p.titulo === 'Casa nova' && p.user_id === U && p.grupo_id === 'g' && p.busca === 'casa nova oi', p);
  ok('cria vazia', (await P.criar(B, U, {})).titulo === '');
  const filha = await P.criar(B, U, { titulo: 'Reforma', pai_id: p.id });
  ok('cria dentro', filha.pai_id === p.id);
  ok('não cria dentro da de outra pessoa', (await erro(() => P.criar(B, 'u2', { pai_id: p.id })))?.status === 404);
  const e1 = await P.editar(B, U, p.id, { blocos: [{ id: '1', t: 'p', x: 'primeiro' }], versao: 1 });
  ok('edita e anda a versão', e1.versao === 2 && e1.titulo === 'Casa nova' && e1.busca === 'casa nova primeiro', e1);
  const e2 = await erro(() => P.editar(B, U, p.id, { blocos: [{ id: '1', t: 'p', x: 'do outro aparelho' }], versao: 1 }));
  ok('versão velha não apaga o que está lá', e2.status === 409 && e2.extra.atual.blocos[0].x === 'primeiro' && B.T.paginas[0].blocos[0].x === 'primeiro', e2);
  ok('sem versão também não grava', (await erro(() => P.editar(B, U, p.id, { titulo: 'x' })))?.status === 409);
  const rep = await P.editar(B, U, p.id, { titulo: 'Casa nova', blocos: [{ id: '9', t: 'p', x: 'primeiro' }], versao: 1 });
  ok('reenvio do que já está salvo não é conflito', rep.versao === 2, rep);
  B = banco({ paginas: [{ id: id(1), user_id: U, titulo: 'A', blocos: [], versao: 3, pai_id: null }] }, { antesDoUpdate: (t, T) => { T.paginas[0].versao = 4; T.paginas[0].titulo = 'outro'; } });
  ok('corrida entre ler e gravar', (await erro(() => P.editar(B, U, id(1), { titulo: 'B', versao: 3 })))?.status === 409 && B.T.paginas[0].titulo === 'outro');
  B = banco({ paginas: [{ id: id(1), user_id: U, titulo: 'A', blocos: [], versao: 3, pai_id: null, updated_at: 'antes' }, { id: id(2), user_id: U, pai_id: id(1), blocos: [], versao: 1 }] });
  const fx = await P.editar(B, U, id(1), { fixada: true });
  ok('fixar não mexe na versão nem na data', fx.fixada && fx.versao === 3 && fx.updated_at === 'antes', fx);
  ok('mover pra dentro da filha é recusado', (await erro(() => P.editar(B, U, id(1), { pai_id: id(2) })))?.status === 400 && B.T.paginas[0].pai_id === null);
  ok('tirar de dentro', (await P.editar(B, U, id(2), { pai_id: null })).pai_id === null);
  for (const [t, fn] of [['abrir', () => P.abrir(B, 'u2', id(1))], ['editar', () => P.editar(B, 'u2', id(1), { titulo: 'x', versao: 3 })], ['fixar', () => P.editar(B, 'u2', id(1), { fixada: false })], ['apagar', () => P.apagar(B, 'u2', id(1))], ['id torto', () => P.abrir(B, U, "1' or 1=1")]]) {
    ok(`${t}: só da própria pessoa`, (await erro(fn))?.status === 404);
  }
  ok('nada mudou com as tentativas', B.T.paginas.length === 2 && B.T.paginas[0].fixada === true && B.T.paginas[0].titulo === 'A');
  ok('edição vazia', (await erro(() => P.editar(B, U, id(1), {})))?.status === 400);

  // ── Busca ──
  B = banco({ paginas: [{ id: '1', user_id: U, busca: 'viagem passagem de aviao' }, { id: '2', user_id: U, busca: 'desconto de 50%' }, { id: '3', user_id: 'u2', busca: 'viagem' }] });
  ok('todas as palavras, sem acento', (await P.buscar(B, U, 'AVIÃO viagem')).join() === '1');
  ok('não traz a de outra pessoa', (await P.buscar(B, U, 'viagem')).join() === '1');
  ok('% é texto, não curinga', (await P.buscar(B, U, '50%')).join() === '2' && (await P.buscar(B, U, '%')).join() === '2');
  ok('busca vazia', (await P.buscar(B, U, '  ')).length === 0);

  // ── Limite e migration pendente ──
  B = banco({ paginas: Array.from({ length: 500 }, (_, i) => ({ id: String(i), user_id: U, pai_id: null })) });
  ok('500 páginas', (await erro(() => P.criar(B, U, {})))?.status === 400);
  B = banco({}, { falhaEm: 'paginas' });
  ok('sem a 222 a lista avisa', JSON.stringify(await P.listar(B, U)) === '{"liberado":false,"itens":[]}');
  ok('sem a 222 criar cai no aviso', P.faltaTabela(await erro(() => P.criar(B, U, {}))));
  ok('falha comum não vira "lista vazia"', !P.faltaTabela(new Error('timeout')) && !P.faltaTabela(new Error('duplicate key value paginas_pkey')));

  console.log(`${n} verificações · ${f ? `${f} FALHAS` : 'todas ok'}`);
  if (f) process.exit(1);
})();
