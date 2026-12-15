// EVAL: subtarefas, arquivos da tarefa e o que vai pra Agenda. npm run eval:subtarefas
// ⚠️ A limpeza apaga arquivo de cliente: cada trava tem caso aqui.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso'; process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso'; process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'x';
const S = require('../src/services/subtarefas'), A = require('../src/services/anexosTarefa'), E = require('../src/services/espacoDrive'), banco = require('./apoio/bancoFalso');
let n = 0, f = 0;
const ok = (t, c, x) => { n++; if (!c) { f++; console.log('✗', t, JSON.stringify(x)); } };
const erro = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const U = 'u1', hoje = '2026-12-12', o = { hoje };

(async () => {
  // ── Campos ──
  ok('datas', S.normalizarData('2026-02-28') === '2026-02-28' && S.normalizarData('2026-02-30') === undefined && S.normalizarData('30/12/2026') === undefined && S.normalizarData('') === null && S.normalizarData(null) === null && S.normalizarData('2026-13-01') === undefined);
  const L = (c, atual) => S.limpar(c, { atual, hoje });
  ok('nova só com nome', JSON.stringify(L({ titulo: '  Comprar   mala ' })) === '{"titulo":"Comprar mala"}');
  ok('hora sem data vale hoje', L({ titulo: 'x', hora: '9:30' }).data === hoje && L({ titulo: 'x', hora: '9:30' }).hora === '09:30');
  ok('tirar a data tira a hora', JSON.stringify(L({ data: '' }, { data: '2026-12-20', hora: '10:00' })) === '{"data":null,"hora":null}');
  ok('tirar a data e mandar hora: vale hoje', L({ data: null, hora: '08:00' }, { data: '2026-12-20' }).data === hoje);
  ok('mudar só a hora mantém a data', JSON.stringify(L({ hora: '08:00' }, { data: '2026-12-20' })) === '{"hora":"08:00"}');
  ok('marcar feito não mexe no resto', JSON.stringify(L({ concluida: true }, { data: '2026-12-20', hora: '10:00' })) === '{"concluida":true}');
  ok('observação com quebra de linha', L({ observacao: ' a\nb ' }, {}).observacao === 'a\nb');
  for (const [t, c] of [['sem nome', { titulo: ' ' }], ['nome longo', { titulo: 'a'.repeat(201) }], ['obs longa', { titulo: 'a', observacao: 'a'.repeat(2001) }], ['data torta', { titulo: 'a', data: '2026-02-31' }], ['hora torta', { titulo: 'a', hora: '25:00' }]]) ok(`recusa ${t}`, (await erro(() => L(c)))?.status === 400);

  // ── Rotas ──
  let B = banco({ tarefas: [{ id: 't', user_id: U }, { id: 'alheia', user_id: 'u2' }], compromissos: [{ id: 'c', user_id: U }], subtarefas: [], tarefa_anexos: [] });
  const duas = await S.criar(B, U, { tarefa_id: 't', itens: [{ titulo: 'A' }, { titulo: 'B', data: '2026-12-20' }] }, o);
  ok('cria em ordem', duas.map((s) => s.titulo + s.ordem).join() === 'A1,B2' && duas.every((s) => s.user_id === U && s.tarefa_id === 't' && !s.compromisso_id), duas);
  ok('a próxima vai pro fim', (await S.criar(B, U, { tarefa_id: 't', itens: [{ titulo: 'C' }] }, o))[0].ordem === 3);
  ok('de compromisso', (await S.criar(B, U, { compromisso_id: 'c', itens: [{ titulo: 'D' }] }, o))[0].compromisso_id === 'c');
  ok('dono, nome e id da pessoa não vêm do corpo', (await S.criar(B, U, { compromisso_id: 'c', itens: [{ titulo: 'E', user_id: 'u2', tarefa_id: 'alheia' }] }, o))[0].user_id === U && !B.T.subtarefas.some((s) => s.tarefa_id === 'alheia'));
  ok('tarefa de outra pessoa', (await erro(() => S.criar(B, U, { tarefa_id: 'alheia', itens: [{ titulo: 'x' }] }, o)))?.status === 404);
  ok('nem dois donos, nem nenhum', (await erro(() => S.criar(B, U, { tarefa_id: 't', compromisso_id: 'c', itens: [{ titulo: 'x' }] }, o)))?.status === 400 && (await erro(() => S.criar(B, U, { itens: [{ titulo: 'x' }] }, o)))?.status === 400);
  const antes = B.T.subtarefas.length;
  ok('uma inválida não grava metade', (await erro(() => S.criar(B, U, { tarefa_id: 't', itens: [{ titulo: 'ok' }, { titulo: '' }] }, o)))?.status === 400 && B.T.subtarefas.length === antes);
  ok('até 100', (await erro(() => S.criar(B, U, { tarefa_id: 't', itens: Array(98).fill({ titulo: 'x' }) }, o)))?.status === 400);
  const A1 = duas[0].id;
  ok('edita', (await S.editar(B, U, A1, { titulo: 'A!', observacao: 'levar', data: '2026-12-25', hora: '10:00' }, o)).observacao === 'levar');
  ok('marca feito', (await S.editar(B, U, A1, { concluida: true }, o)).concluida === true && B.T.subtarefas.find((s) => s.id === A1).hora === '10:00');
  ok('outra pessoa não edita nem apaga', (await erro(() => S.editar(B, 'u2', A1, { titulo: 'x' }, o)))?.status === 404 && (await erro(() => S.apagar(B, 'u2', A1)))?.status === 404 && B.T.subtarefas.some((s) => s.id === A1));
  B.T.tarefa_anexos.push({ id: '1', user_id: U, subtarefa_id: A1, pronto: true }, { id: '2', user_id: U, tarefa_id: 't', pronto: true }, { id: '3', user_id: U, tarefa_id: 't', pronto: false });
  const l = await S.listar(B, U);
  ok('lista com os arquivos contados', l.liberado && l.itens.find((s) => s.id === A1).anexos === 1 && l.anexos_tarefas.t === 1, l);
  // ── De qual compromisso é (a lista de Tarefas mostra) ──
  {
    const bc = () => ({
      subtarefas: [{ id: 'a', user_id: U, compromisso_id: 'c1', titulo: 'Levar RG' }, { id: 'b', user_id: U, tarefa_id: 't', titulo: 'x' }, { id: 'c', user_id: U, compromisso_id: 'c1', titulo: 'Ligar' }],
      compromissos: [{ id: 'c1', user_id: U, titulo: 'Consulta', data: '2026-12-20' }, { id: 'sem', user_id: U, titulo: 'sem subtarefa', data: '2026-12-20' }, { id: 'c2', user_id: 'u2', titulo: 'de outra pessoa', data: '2026-12-20' }],
    });
    const e1 = await S.listar(banco(bc()), U);
    ok('traz só os compromissos com subtarefa', Object.keys(e1.eventos).join() === 'c1' && e1.eventos.c1.titulo === 'Consulta' && e1.itens.length === 3, e1.eventos);
    const alheio = bc(); alheio.subtarefas.push({ id: 'z', user_id: U, compromisso_id: 'c2', titulo: 'torta' });
    ok('compromisso de outra pessoa nunca vem', !(await S.listar(banco(alheio), U)).eventos.c2);
    ok('sem Agenda no plano: não vem', Object.keys((await S.listar(banco(bc()), U, { comAgenda: false })).eventos).length === 0);
    const caiu = await S.listar(banco(bc(), { falhaEm: 'compromissos' }), U);
    ok('compromissos falharam: as subtarefas continuam', caiu.liberado === true && caiu.itens.length === 3 && Object.keys(caiu.eventos).length === 0, caiu);
  }
  ok('apaga', (await S.apagar(B, U, A1)).ok && !B.T.subtarefas.some((s) => s.id === A1));
  for (const t of ['subtarefas', 'tarefa_anexos']) ok(`sem a 223 (${t}) a tela esconde`, (await S.listar(banco({}, { falhaEm: t }), U)).liberado === false);

  // ── Agenda ──
  const ev = S.paraAgenda(
    [{ id: '1', tarefa_id: 't', titulo: 'Mala', data: '2026-12-20', hora: '10:00' }, { id: '2', tarefa_id: 'feita', titulo: 'x', data: '2026-12-20' }, { id: '3', compromisso_id: 'c', titulo: 'Levar RG', data: '2026-12-21' },
      { id: '4', tarefa_id: 't', titulo: 'ok', data: '2026-12-20', concluida: true }, { id: '5', tarefa_id: 'sumiu', titulo: 'x', data: '2026-12-20' }, { id: '6', tarefa_id: 't', titulo: 'sem data' }],
    [{ id: 't', titulo: 'Viagem', prioridade: 'alta' }, { id: 'feita', titulo: 'y', concluida: true }], [{ id: 'c', titulo: 'Consulta', cor: '#123456' }]);
  ok('só aberta, com data e de tarefa aberta', ev.map((e) => e.id).join() === 'subt-1,subt-3', ev);
  ok('diz de quem é', ev[0].titulo === 'Subtarefa: Mala (Viagem)' && ev[0].hora === '10:00' && ev[0].cor === '#f97316' && ev[1].cor === '#123456');
  B = banco({ subtarefas: [{ id: '1', user_id: U, tarefa_id: 't', titulo: 'Mala', data: '2026-12-20', concluida: false }, { id: '2', user_id: 'u2', tarefa_id: 't', titulo: 'alheia', data: '2026-12-20', concluida: false }, { id: '3', user_id: U, tarefa_id: 't', titulo: 'fora', data: '2027-12-20', concluida: false }], tarefas: [{ id: 't', user_id: U, titulo: 'V', prioridade: 'alta' }] });
  ok('lê só as da pessoa, no intervalo', (await S.eventosDaAgenda(B, U, '2026-12-01', '2026-12-31')).map((e) => e.id).join() === 'subt-1');

  // ── Prazo do arquivo ──
  const criado = '2026-12-01T12:00:00Z';
  ok('tarefa aberta: sem prazo', A.prazo(criado, { tarefa: { concluida: false, updated_at: '2020-01-01T12:00:00Z' } }) === null);
  ok('concluída: 90 dias da conclusão', A.prazo(criado, { tarefa: { concluida: true, updated_at: '2026-12-08T12:00:00Z' } }) === '2027-03-08');
  ok('concluída sem data de mudança: conta do anexo', A.prazo('2026-12-08T12:00:00Z', { tarefa: { concluida: true, updated_at: '2020-01-01T12:00:00Z' } }) === '2027-03-08');
  ok('de compromisso: 90 dias da última data', A.prazo(criado, { compromisso: { data: '2026-12-01', data_fim: '2026-12-08' } }) === '2027-03-08');

  // ── Limpeza ──
  const AGORA = new Date('2027-03-08T12:00:00Z');
  const an = (id, x) => ({ id, user_id: U, path: `${U}/tarefa-${id}.pdf`, pronto: true, created_at: criado, nome: `${id}.pdf`, ...x });
  const cena = () => ({
    tarefas: [{ id: 'aberta', concluida: false, updated_at: criado }, { id: 'feita', concluida: true, updated_at: '2026-12-08T12:00:00Z' }, { id: 'feita2', concluida: true, updated_at: '2026-12-09T12:00:00Z' }],
    compromissos: [{ id: 'velho', data: '2026-12-08' }],
    subtarefas: [{ id: 's_aberta', tarefa_id: 'aberta', concluida: true }, { id: 's_feita', tarefa_id: 'feita' }, { id: 's_comp', compromisso_id: 'velho' }],
    tarefa_anexos: [an('de_aberta', { tarefa_id: 'aberta' }), an('de_feita', { tarefa_id: 'feita' }), an('falta_um_dia', { tarefa_id: 'feita2' }), an('sub_feita_de_aberta', { subtarefa_id: 's_aberta' }), an('sub', { subtarefa_id: 's_feita' }),
      an('sub_comp', { subtarefa_id: 's_comp' }), an('guardado', { tarefa_id: 'feita' }), an('sem_dono', {}), an('sem_dono_drive', {}), an('abandonado', { tarefa_id: 'aberta', pronto: false }), an('subindo', { tarefa_id: 'aberta', pronto: false, created_at: '2027-03-08T11:00:00Z' }),
      an('estranho', { tarefa_id: 'feita', path: `${U}/exame.pdf` }), an('alheio', { tarefa_id: 'feita', path: 'u2/tarefa-x.pdf' })],
    dados_itens: [{ arquivo_url: `${U}/tarefa-guardado.pdf` }, { arquivo_url: `${U}/tarefa-sem_dono_drive.pdf` }],
  });
  B = banco(cena()); await A.limpar(B, { agora: AGORA });
  ok('apaga só o vencido, o sem dono e o abandonado', B.removidos.sort().join() === ['abandonado', 'de_feita', 'sem_dono', 'sub', 'sub_comp'].map((x) => `${U}/tarefa-${x}.pdf`).join(), B.removidos);
  ok('linhas que ficam', B.T.tarefa_anexos.map((a) => a.id).join() === 'de_aberta,falta_um_dia,sub_feita_de_aberta,guardado,subindo,estranho,alheio', B.T.tarefa_anexos.map((a) => a.id));
  for (const t of ['tarefa_anexos', 'tarefas', 'compromissos', 'subtarefas', 'dados_itens']) { B = banco(cena(), { falhaEm: t }); await A.limpar(B, { agora: AGORA }).catch(() => {}); ok(`leitura de ${t} falhou: não apaga nada`, !B.removidos.length && B.T.tarefa_anexos.length === 13, B.removidos); }
  B = banco(cena(), { falhaStorage: true }); await A.limpar(B, { agora: AGORA }); ok('storage falhou: a linha fica', B.T.tarefa_anexos.some((a) => a.id === 'de_feita'));
  B = banco({ ...cena(), tarefas: [] }); await A.limpar(B, { agora: AGORA }); ok('tarefa não veio: não apaga', !B.removidos.includes(`${U}/tarefa-de_feita.pdf`) && !B.removidos.includes(`${U}/tarefa-sub.pdf`), B.removidos);

  // ── Drive e cota ──
  B = banco(cena()); await E.apagarArquivos(B, U, [`${U}/tarefa-guardado.pdf`, `${U}/normal.pdf`, `${U}/tarefa-sem_dono_drive.pdf`]);
  ok('apagar no Drive poupa o que está numa tarefa', B.removidos.join() === `${U}/normal.pdf,${U}/tarefa-sem_dono_drive.pdf`, B.removidos);
  B = banco(cena(), { falhaEm: 'tarefa_anexos' }); await E.apagarArquivos(B, U, [`${U}/normal.pdf`]); ok('sem a 223 o Drive segue igual', B.removidos.join() === `${U}/normal.pdf`);

  // ── Anexar ──
  B = banco({ tarefas: [{ id: 't', user_id: U, concluida: false }], subtarefas: [{ id: 's', user_id: U, tarefa_id: 't' }], arquivos: [], tarefa_anexos: [], dados_itens: [] });
  const up = await A.preparar(B, U, 'subtarefa', 's', { filename: 'Orçamento / São José.pdf', tamanho: 1000 });
  ok('caminho com a marca da tarefa', /^u1\/tarefa-[\w-]+-[\w.-]+\.pdf$/.test(up.path), up.path);
  ok('não confirmado não aparece', (await A.listar(B, U, 'subtarefa', 's')).length === 0);
  ok('não chegou: erro', (await erro(() => A.confirmar(B, U, up.id)))?.status === 400);
  B.T.arquivos.push({ id: 'x', name: up.path.slice(3), metadata: { size: 1000 }, created_at: criado });
  const lst = await A.confirmar(B, U, up.id);
  ok('confirmado aparece, sem prazo', lst.length === 1 && lst[0].exclui_em === null && lst[0].tamanho === 1000, lst);
  ok('grande demais', (await erro(() => A.preparar(B, U, 'tarefa', 't', { filename: 'a', tamanho: 51 * 1048576 })))?.status === 400);
  B.T.tarefa_anexos.push(...Array.from({ length: 5 }, (_, i) => ({ id: `n${i}`, user_id: U, tarefa_id: 't', pronto: true, path: `${U}/tarefa-n${i}` })));
  ok('até 5 por tarefa', (await erro(() => A.preparar(B, U, 'tarefa', 't', { filename: 'a', tamanho: 1 })))?.status === 400);
  for (const [t, fn] of [['listar', () => A.listar(B, 'u2', 'tarefa', 't')], ['anexar', () => A.preparar(B, 'u2', 'subtarefa', 's', { filename: 'a', tamanho: 1 })], ['remover', () => A.remover(B, 'u2', up.id)], ['tipo torto', () => A.listar(B, U, 'users', 't')]]) ok(`${t}: só da própria pessoa`, (await erro(fn))?.status === 404);
  ok('remover apaga o arquivo', (await A.remover(B, U, up.id)).length === 0 && B.removidos.join() === up.path, B.removidos);

  console.log(`${n} verificações · ${f ? `${f} FALHAS` : 'todas ok'}`);
  if (f) process.exit(1);
})();
