// EVAL: módulos e aulas dos cursos, progresso e tempo de estudo. npm run eval:conteudo-curso
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso'; process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'x';
const C = require('../src/services/conteudoCurso'), banco = require('./apoio/bancoFalso');
const { hojeSP } = require('../src/services/compromissoPeriodo');
let n = 0, f = 0;
const ok = (t, c, x) => { n++; if (!c) { f++; console.log('✗', t, JSON.stringify(x)); } };
const erro = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const U = 'u1', ctx = { grupoId: 'g' };
const aula = (min, feita) => ({ duracao_min: min, concluida_em: feita ? '2026-12-01' : null });

(async () => {
  // ── Progresso ──
  const p = (l) => C.resumir(l).pct;
  ok('sem aula', p([]) === 0 && C.resumir(null).aulas === 0);
  ok('pelo tempo', p([aula(30, 1), aula(90)]) === 25);
  ok('falta duração numa: pela quantidade', p([aula(30, 1), aula(null)]) === 50);
  ok('sem duração nenhuma', p([aula(null, 1), aula(null), aula(null)]) === 33);
  ok('só é 100 com tudo', p([aula(1439, 1), aula(1)]) === 99 && p([aula(30, 1), aula(1, 1)]) === 100);
  ok('começou não é 0', p([aula(1, 1), aula(1440)]) === 1);
  const r = C.resumir([aula(30, 1), aula(45), aula(null)]);
  ok('somas', r.min === 75 && r.min_feitos === 30 && r.feitas === 1 && r.sem_duracao === 1 && r.por_tempo === false, r);

  const novo = () => banco({
    cursos: [{ id: 'c', user_id: U, nome: 'Curso X', tipo: 'online', progresso_pct: 40, cor: '#111' }, { id: 'alheio', user_id: 'u2' }, { id: 'manual', user_id: U, progresso_pct: 55 }],
    disciplinas: [], aulas_estudo: [], sessoes_estudo: [{ id: 'minha', user_id: U, duracao_min: 30 }],
  });
  let B = novo();
  const tres = { curso_id: 'c', modulos: [1, 2, 3].map((m) => ({ nome: `Módulo ${m}`, aulas: [1, 2, 3, 4, 5, 6].map((a) => ({ titulo: `Aula ${a}`, duracao_min: 30 })) })) };
  let d = await C.criar(B, U, ctx, tres);
  ok('3 módulos, 18 aulas, 9 h', d.modulos.length === 3 && d.aulas.length === 18 && d.curso.conteudo.min === 540, d.curso.conteudo);
  ok('módulos em ordem, com dono e grupo', d.modulos.map((m) => m.nome + m.ordem).join() === 'Módulo 11,Módulo 22,Módulo 33' && d.modulos.every((m) => m.user_id === U && m.grupo_id === 'g' && m.cor === '#111'));
  ok('cada aula no seu módulo', d.modulos.every((m) => d.aulas.filter((a) => a.disciplina_id === m.id).map((a) => a.ordem).join() === '1,2,3,4,5,6'));
  ok('progresso passa a ser o das aulas', B.T.cursos[0].progresso_pct === 0);
  const [m1, m2] = d.modulos, a1 = d.aulas.find((a) => a.disciplina_id === m1.id);

  // ── Marcar ──
  let x = await C.concluirAula(B, U, ctx, a1.id, { concluida: true });
  const s = B.T.sessoes_estudo.find((l) => l.id !== 'minha');
  ok('marcar registra o tempo', x.registrou && s && s.duracao_min === 30 && s.tipo === 'aula' && s.tema === 'Aula 1' && s.curso_id === 'c' && s.disciplina_id === m1.id && s.data === hojeSP(), s);
  ok('progresso e cópia no curso', x.resumo.pct === 5 && B.T.cursos[0].progresso_pct === 5 && x.aula.concluida_em === hojeSP());
  x = await C.concluirAula(B, U, ctx, a1.id, { concluida: true });
  ok('tocar de novo não registra outra vez', !x.registrou && B.T.sessoes_estudo.length === 2);
  x = await C.concluirAula(B, U, ctx, a1.id, { concluida: false });
  ok('desmarcar tira só o registro da aula', !x.aula.concluida_em && !x.aula.sessao_id && B.T.sessoes_estudo.map((l) => l.id).join() === 'minha' && B.T.cursos[0].progresso_pct === 0);
  await C.concluirAula(B, U, ctx, a1.id, { concluida: true, registrar: false });
  ok('tempo já registrado à mão: não duplica', B.T.sessoes_estudo.length === 1);
  await C.concluirAula(B, U, ctx, a1.id, { concluida: false });
  ok('e desmarcar não apaga o que foi à mão', B.T.sessoes_estudo.length === 1);
  B.T.cursos[0].aulas_contam_tempo = false;
  ok('curso que não conta tempo', !(await C.concluirAula(B, U, ctx, a1.id, { concluida: true })).registrou && B.T.sessoes_estudo.length === 1);
  B.T.cursos[0].aulas_contam_tempo = true;

  // ── Módulo inteiro ──
  await C.concluirAula(B, U, ctx, d.aulas.find((a) => a.disciplina_id === m2.id).id, { concluida: true });
  d = await C.concluirModulo(B, U, { curso_id: 'c', disciplina_id: m2.id, concluida: true });
  ok('módulo inteiro não cria registro de tempo', d.curso.conteudo.feitas === 7 && B.T.sessoes_estudo.length === 2, d.curso.conteudo);
  d = await C.concluirModulo(B, U, { curso_id: 'c', disciplina_id: m2.id, concluida: false });
  ok('desmarcar o módulo tira os registros dele', d.curso.conteudo.feitas === 1 && B.T.sessoes_estudo.map((l) => l.id).join() === 'minha');

  // ── Mover, editar, apagar ──
  d = await C.mover(B, U, { curso_id: 'c', tipo: 'modulo', id: m2.id, passo: -1 });
  ok('módulo sobe', d.modulos.map((m) => m.nome).join() === 'Módulo 2,Módulo 1,Módulo 3');
  ok('o primeiro não sobe mais', (await C.mover(B, U, { curso_id: 'c', tipo: 'modulo', id: m2.id, passo: -1 })).modulos[0].id === m2.id);
  d = await C.mover(B, U, { curso_id: 'c', tipo: 'aula', id: a1.id, passo: 1 });
  ok('aula desce só dentro do módulo', d.aulas.filter((a) => a.disciplina_id === m1.id).slice(0, 2).map((a) => a.titulo).join() === 'Aula 2,Aula 1' && d.aulas.filter((a) => a.disciplina_id === m2.id)[0].titulo === 'Aula 1');
  d = await C.editarAula(B, U, a1.id, { titulo: ' Boas  vindas ', duracao_min: 12, disciplina_id: m2.id });
  const ed = d.aulas.find((a) => a.id === a1.id);
  ok('editar e trocar de módulo: vai pro fim', ed.titulo === 'Boas vindas' && ed.duracao_min === 12 && ed.disciplina_id === m2.id && ed.ordem === 7, ed);
  d = await C.apagarAula(B, U, a1.id);
  ok('apagar', d.aulas.length === 17 && d.curso.conteudo.feitas === 0);

  // ── Acrescentar ──
  d = await C.criar(B, U, ctx, { curso_id: 'c', modulos: [{ id: m1.id, aulas: [{ titulo: 'Extra' }] }, { aulas: [{ titulo: 'Solta', duracao_min: 5 }] }, { nome: 'Módulo 4' }] });
  ok('no fim do módulo que já existe', d.aulas.filter((a) => a.disciplina_id === m1.id).pop().titulo === 'Extra');
  ok('aula direto no curso', d.aulas.some((a) => a.titulo === 'Solta' && !a.disciplina_id && a.curso_id === 'c'));
  ok('módulo vazio no fim', d.modulos.pop().nome === 'Módulo 4');

  // ── Disciplina antiga (sem ordem): as novas vão depois, na ordem da tela ──
  B = novo(); B.T.disciplinas.push({ id: 'a', user_id: U, curso_id: 'c', nome: 'A', prioridade: 1 }, { id: 'b', user_id: U, curso_id: 'c', nome: 'B', prioridade: 5 });
  d = await C.criar(B, U, ctx, { curso_id: 'c', modulos: [{ nome: 'Nova' }] });
  ok('antigas primeiro, por prioridade', d.modulos.map((m) => m.nome).join() === 'B,A,Nova', d.modulos);

  // ── Trocar de curso ──
  B.T.aulas_estudo.push({ id: 'z', user_id: U, curso_id: 'c', disciplina_id: 'a', titulo: 'Z', ordem: 1 });
  await C.levarAulas(B, U, 'a', 'c', 'manual');
  ok('aulas acompanham a disciplina', B.T.aulas_estudo[0].curso_id === 'manual');

  // ── Recusas ──
  B = novo();
  for (const [t, corpo, st] of [
    ['curso de outra pessoa', { curso_id: 'alheio', modulos: [{ nome: 'x' }] }, 404], ['sem curso', { modulos: [{ nome: 'x' }] }, 404],
    ['vazio', { curso_id: 'c', modulos: [] }, 400], ['só nome em branco', { curso_id: 'c', modulos: [{ nome: ' ' }] }, 400],
    ['aula sem nome', { curso_id: 'c', modulos: [{ nome: 'x', aulas: [{ titulo: '' }] }] }, 400],
    ['duração torta', { curso_id: 'c', modulos: [{ aulas: [{ titulo: 'x', duracao_min: 1.5 }] }] }, 400], ['mais de um dia', { curso_id: 'c', modulos: [{ aulas: [{ titulo: 'x', duracao_min: 1441 }] }] }, 400],
    ['módulo de outro curso', { curso_id: 'c', modulos: [{ id: 'nao-e', aulas: [{ titulo: 'x' }] }] }, 404],
    ['aulas demais', { curso_id: 'c', modulos: [{ aulas: Array.from({ length: 1001 }, () => ({ titulo: 'x' })) }] }, 400],
    ['módulos demais', { curso_id: 'c', modulos: Array.from({ length: 101 }, () => ({ nome: 'x' })) }, 400],
  ]) ok(`recusa ${t}`, (await erro(() => C.criar(B, U, ctx, corpo)))?.status === st);
  ok('nada foi gravado', !B.T.disciplinas.length && !B.T.aulas_estudo.length);
  B.T.aulas_estudo.push({ id: 'dela', user_id: 'u2', curso_id: 'alheio', titulo: 'x' });
  for (const fn of [() => C.concluirAula(B, U, ctx, 'dela', { concluida: true }), () => C.editarAula(B, U, 'dela', {}), () => C.apagarAula(B, U, 'dela'), () => C.concluirModulo(B, U, { curso_id: 'alheio', concluida: true }), () => C.ler(B, U, 'alheio')]) ok('de outra pessoa', (await erro(fn))?.status === 404);

  // ── Curso sem aula e banco sem a 230 ──
  ok('curso sem aula fica com o progresso digitado', (await C.recalcular(B, U, 'manual')) === null && B.T.cursos[2].progresso_pct === 55);
  ok('lista mistura os dois', (await C.comConteudo(B, U, B.T.cursos.filter((c) => c.user_id === U))).every((c) => c.conteudo === null));
  const S = banco({ cursos: [{ id: 'c', user_id: U, progresso_pct: 40 }], disciplinas: [] }, { falhaEm: 'aulas_estudo' });
  ok('sem a 230 a tela esconde a parte nova', (await C.ler(S, U, 'c')).liberado === false);
  ok('e a lista de cursos segue igual', (await C.comConteudo(S, U, S.T.cursos))[0].progresso_pct === 40 && (await C.recalcular(S, U, 'c')) === null);
  await C.levarAulas(S, U, 'a', 'c', null);
  ok('nome fora do curso', C.nomeDoEstudo({ nome: 'Módulo 1', cursos: { nome: 'Excel', tipo: 'online' } }) === 'Excel' && C.nomeDoEstudo({ nome: 'Português', cursos: { nome: 'BB', tipo: 'concurso' } }) === 'Português' && C.nomeDoEstudo({ nome: 'Física' }) === 'Física' && C.nomeDoEstudo(null) === null);

  console.log(f ? `✗ ${f} de ${n} falharam` : `✓ conteudoCurso: ${n} verificações`);
  process.exit(f ? 1 : 0);
})();
