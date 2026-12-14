// =============================================================================
// CONTEÚDO DO CURSO: módulos (a tabela `disciplinas`) e aulas (migration 230,
// eval:conteudo-curso). A tela espelha `resumir` em lib/conteudo-curso.ts.
//
// Progresso: pelo TEMPO quando todas as aulas têm duração, senão pela
// quantidade. Só é 100% com tudo marcado. Curso sem aula segue com o progresso
// digitado à mão (`cursos.progresso_pct`), que aqui é só uma cópia do cálculo.
//
// ⚠️ Marcar UMA aula registra o tempo dela como estudo (se o curso permitir) e
//    desmarcar tira só esse registro (`sessao_id`). Marcar o módulo inteiro não
//    registra nada: é pra quem já estava no meio do curso.
// =============================================================================
const { lerTudo } = require('./anexosAgenda');
const { hojeSP } = require('./compromissoPeriodo');

const LIMITES = { titulo: 200, modulo: 120, minutos: 1440, modulos: 100, aulas: 1000 };
const COLS = 'id, curso_id, disciplina_id, titulo, duracao_min, ordem, concluida_em, sessao_id, created_at';
// Nestes o módulo só existe dentro do curso; em concurso e faculdade a
// disciplina tem vida própria (provas, notas, horas).
const TIPOS_COM_MODULO = ['online', 'idioma', 'outro'];

class ErroConteudo extends Error { constructor(m, st = 400) { super(m); this.status = st; } }
const ok = ({ data, error }) => { if (error) throw error; return data; };
const faltaTabela = (e) => /aulas_estudo/.test(String(e && e.message)) && /(does not exist|schema cache|find the table)/i.test(String(e && e.message));

// ── Regras puras ─────────────────────────────────────────────────────────────
function resumir(aulas) {
  const l = aulas || [], feitas = l.filter((a) => a.concluida_em);
  const soma = (x) => x.reduce((s, a) => s + (a.duracao_min || 0), 0);
  const total = soma(l), feito = soma(feitas);
  const porTempo = l.length > 0 && l.every((a) => a.duracao_min > 0);
  let pct = !l.length ? 0 : Math.floor((porTempo ? feito / total : feitas.length / l.length) * 100);
  if (feitas.length && feitas.length < l.length) pct = Math.min(99, Math.max(1, pct));
  return { aulas: l.length, feitas: feitas.length, min: total, min_feitos: feito, sem_duracao: l.filter((a) => !a.duracao_min).length, por_tempo: porTempo, pct };
}

const ordemDe = (x) => (x.ordem == null ? Infinity : x.ordem);
const porOrdem = (a, b) => (ordemDe(a) === ordemDe(b) ? 0 : ordemDe(a) - ordemDe(b))
  || (b.prioridade || 0) - (a.prioridade || 0)
  || String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id));
const ordenar = (l) => [...(l || [])].sort(porOrdem);

function limparNome(v, limite, oQue) {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!t) throw new ErroConteudo(`Dê um nome ${oQue}.`);
  if (t.length > limite) throw new ErroConteudo(`O nome pode ter até ${limite} caracteres.`);
  return t;
}
/** Minutos inteiros de 1 a 1440, ou null (sem duração). */
function limparMinutos(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > LIMITES.minutos) throw new ErroConteudo('A duração da aula vai de 1 minuto a 24 horas.');
  return n;
}

// ── Leitura ──────────────────────────────────────────────────────────────────
async function cursoDaPessoa(db, u, id) {
  const c = id ? ok(await db.from('cursos').select('*').eq('id', id).eq('user_id', u).maybeSingle()) : null;
  if (!c) throw new ErroConteudo('Curso não encontrado.', 404);
  return c;
}
const aulasDoCurso = (db, u, cursoId) => lerTudo(() => db.from('aulas_estudo').select(COLS).eq('user_id', u).eq('curso_id', cursoId));
const modulosDoCurso = async (db, u, cursoId) => ordenar(ok(await db.from('disciplinas').select('*').eq('user_id', u).eq('curso_id', cursoId)));

async function ler(db, u, cursoId) {
  const curso = await cursoDaPessoa(db, u, cursoId);
  const modulos = await modulosDoCurso(db, u, cursoId);
  try {
    const aulas = ordenar(await aulasDoCurso(db, u, cursoId)), conteudo = resumir(aulas);
    return { liberado: true, curso: comResumo(curso, conteudo), modulos, aulas };
  } catch (e) {
    if (faltaTabela(e)) return { liberado: false, curso, modulos, aulas: [] };
    throw e;
  }
}

/** O curso com o progresso das aulas (quando ele tem alguma). Pura. */
const comResumo = (curso, conteudo) => (conteudo && conteudo.aulas ? { ...curso, progresso_pct: conteudo.pct, conteudo } : { ...curso, conteudo: null });

/** Vários cursos de uma vez. Falha aqui nunca derruba a lista de cursos. */
async function comConteudo(db, u, cursos) {
  if (!cursos || !cursos.length) return cursos || [];
  let aulas;
  try { aulas = await lerTudo(() => db.from('aulas_estudo').select('id, curso_id, disciplina_id, duracao_min, concluida_em').eq('user_id', u)); }
  catch (e) { if (!faltaTabela(e)) console.error('[estudos] aulas dos cursos:', e.message); return cursos; }
  const por = new Map();
  for (const a of aulas) { if (!por.has(a.curso_id)) por.set(a.curso_id, []); por.get(a.curso_id).push(a); }
  return cursos.map((c) => comResumo(c, resumir(por.get(c.id))));
}

/** Guarda a cópia do progresso no curso. Curso sem aula fica como está. */
async function recalcular(db, u, cursoId) {
  if (!cursoId) return null;
  let aulas;
  try { aulas = await aulasDoCurso(db, u, cursoId); } catch (e) { if (faltaTabela(e)) return null; throw e; }
  if (!aulas.length) return null;
  const r = resumir(aulas);
  ok(await db.from('cursos').update({ progresso_pct: r.pct, updated_at: new Date().toISOString() }).eq('id', cursoId).eq('user_id', u));
  return r;
}

// ── Escrita ──────────────────────────────────────────────────────────────────
/**
 * Cria de uma vez: `modulos: [{ id? , nome?, aulas: [{ titulo, duracao_min }] }]`.
 * Com `id` as aulas vão pro fim de um módulo que já existe; sem `id` e sem
 * `nome`, direto no curso. Se as aulas falharem, os módulos novos saem.
 */
async function criar(db, u, { grupoId }, corpo) {
  const { curso_id, modulos } = corpo || {};
  const curso = await cursoDaPessoa(db, u, curso_id);
  if (!Array.isArray(modulos) || !modulos.length) throw new ErroConteudo('Escreva pelo menos um módulo ou uma aula.');
  const limpos = modulos.map((m) => ({
    id: (m && m.id) || null,
    nome: m && !m.id && String(m.nome ?? '').trim() ? limparNome(m.nome, LIMITES.modulo, 'pro módulo') : null,
    aulas: (Array.isArray(m && m.aulas) ? m.aulas : []).map((a) => ({ titulo: limparNome(a && a.titulo, LIMITES.titulo, 'pra aula'), duracao_min: limparMinutos(a && a.duracao_min) })),
  })).filter((m) => m.nome || m.aulas.length);
  if (!limpos.length) throw new ErroConteudo('Escreva pelo menos um módulo ou uma aula.');

  const [jaMod, jaAulas] = await Promise.all([modulosDoCurso(db, u, curso_id), aulasDoCurso(db, u, curso_id)]);
  for (const m of limpos) if (m.id && !jaMod.some((x) => x.id === m.id)) throw new ErroConteudo('Módulo não encontrado.', 404);
  const novos = limpos.filter((m) => !m.id && m.nome);
  if (jaMod.length + novos.length > LIMITES.modulos) throw new ErroConteudo(`Dá pra ter até ${LIMITES.modulos} módulos em cada curso.`);
  const qtd = limpos.reduce((s, m) => s + m.aulas.length, 0);
  if (jaAulas.length + qtd > LIMITES.aulas) throw new ErroConteudo(`Dá pra ter até ${LIMITES.aulas.toLocaleString('pt-BR')} aulas em cada curso.`);

  // Disciplina antiga não tem ordem (NULL): recebe a da tela antes das novas.
  if (novos.length) for (const [i, m] of jaMod.entries()) if (m.ordem !== i + 1) ok(await db.from('disciplinas').update({ ordem: i + 1 }).eq('id', m.id).eq('user_id', u));
  let criados = [];
  if (novos.length) {
    criados = ok(await db.from('disciplinas').insert(novos.map((m, i) => ({
      grupo_id: grupoId, user_id: u, curso_id, nome: m.nome, cor: curso.cor, prioridade: 3, ordem: jaMod.length + i + 1,
    }))).select('*'));
    const porNumero = new Map(criados.map((c) => [c.ordem, c]));
    novos.forEach((m, i) => { m.id = porNumero.get(jaMod.length + i + 1).id; });
  }
  const proxima = new Map();
  const linhas = limpos.flatMap((m) => m.aulas.map((a) => {
    if (!proxima.has(m.id)) proxima.set(m.id, Math.max(0, ...jaAulas.filter((x) => (x.disciplina_id || null) === m.id).map((x) => x.ordem || 0)));
    proxima.set(m.id, proxima.get(m.id) + 1);
    return { user_id: u, curso_id, disciplina_id: m.id, ...a, ordem: proxima.get(m.id) };
  }));
  try { if (linhas.length) ok(await db.from('aulas_estudo').insert(linhas).select('id')); }
  catch (e) {
    if (criados.length) await db.from('disciplinas').delete().in('id', criados.map((c) => c.id)).eq('user_id', u);
    throw e;
  }
  await recalcular(db, u, curso_id);
  return ler(db, u, curso_id);
}

async function aulaDaPessoa(db, u, id) {
  const a = ok(await db.from('aulas_estudo').select(COLS).eq('id', id).eq('user_id', u).maybeSingle());
  if (!a) throw new ErroConteudo('Aula não encontrada.', 404);
  return a;
}

async function editarAula(db, u, id, corpo) {
  const a = await aulaDaPessoa(db, u, id), b = corpo || {}, c = {};
  if ('titulo' in b) c.titulo = limparNome(b.titulo, LIMITES.titulo, 'pra aula');
  if ('duracao_min' in b) c.duracao_min = limparMinutos(b.duracao_min);
  if ('disciplina_id' in b && (b.disciplina_id || null) !== (a.disciplina_id || null)) {
    const destino = b.disciplina_id || null;
    if (destino && !ok(await db.from('disciplinas').select('id').eq('id', destino).eq('user_id', u).eq('curso_id', a.curso_id).maybeSingle())) throw new ErroConteudo('Módulo não encontrado.', 404);
    const la = (await aulasDoCurso(db, u, a.curso_id)).filter((x) => (x.disciplina_id || null) === destino);
    c.disciplina_id = destino; c.ordem = Math.max(0, ...la.map((x) => x.ordem || 0)) + 1;
  }
  if (Object.keys(c).length) ok(await db.from('aulas_estudo').update({ ...c, updated_at: new Date().toISOString() }).eq('id', id).eq('user_id', u));
  await recalcular(db, u, a.curso_id);
  return ler(db, u, a.curso_id);
}

async function apagarAula(db, u, id) {
  const a = await aulaDaPessoa(db, u, id);
  ok(await db.from('aulas_estudo').delete().eq('id', id).eq('user_id', u));
  await recalcular(db, u, a.curso_id);
  return ler(db, u, a.curso_id);
}

/** Troca com o vizinho de cima (-1) ou de baixo (1), renumerando a lista. */
async function mover(db, u, { curso_id, tipo, id, passo }) {
  await cursoDaPessoa(db, u, curso_id);
  const tabela = tipo === 'modulo' ? 'disciplinas' : 'aulas_estudo';
  let l = tipo === 'modulo' ? await modulosDoCurso(db, u, curso_id) : ordenar(await aulasDoCurso(db, u, curso_id));
  const alvo = l.find((x) => x.id === id);
  if (!alvo) throw new ErroConteudo(tipo === 'modulo' ? 'Módulo não encontrado.' : 'Aula não encontrada.', 404);
  if (tipo !== 'modulo') l = l.filter((x) => (x.disciplina_id || null) === (alvo.disciplina_id || null));
  const i = l.findIndex((x) => x.id === id), j = i + (passo < 0 ? -1 : 1);
  if (j >= 0 && j < l.length) [l[i], l[j]] = [l[j], l[i]];
  for (const [n, x] of l.entries()) if (x.ordem !== n + 1) ok(await db.from(tabela).update({ ordem: n + 1 }).eq('id', x.id).eq('user_id', u));
  return ler(db, u, curso_id);
}

/**
 * Marca ou desmarca uma aula. `registrar: false` quando o tempo já foi
 * registrado à mão (sessão de estudo). Toque repetido não registra duas vezes:
 * só quem de fato mudou a linha cria a sessão.
 */
async function concluirAula(db, u, { grupoId }, id, { concluida, registrar = true }) {
  const a = await aulaDaPessoa(db, u, id), agora = new Date().toISOString();
  let registrou = false;
  if (concluida) {
    const hoje = hojeSP();
    const mudou = ok(await db.from('aulas_estudo').update({ concluida_em: hoje, updated_at: agora }).eq('id', id).eq('user_id', u).is('concluida_em', null).select('id'));
    if (mudou.length && registrar && a.duracao_min) {
      const curso = a.curso_id ? ok(await db.from('cursos').select('aulas_contam_tempo').eq('id', a.curso_id).eq('user_id', u).maybeSingle()) : null;
      if (!curso || curso.aulas_contam_tempo !== false) {
        const { data: s, error } = await db.from('sessoes_estudo').insert({
          grupo_id: grupoId, user_id: u, curso_id: a.curso_id, disciplina_id: a.disciplina_id,
          data: hoje, duracao_min: a.duracao_min, tipo: 'aula', tema: a.titulo,
        }).select('id').single();
        // A aula fica marcada mesmo assim: o que a pessoa pediu foi isso.
        if (error) console.error('[estudos] tempo da aula:', error.message);
        else { ok(await db.from('aulas_estudo').update({ sessao_id: s.id }).eq('id', id).eq('user_id', u)); registrou = true; }
      }
    }
  } else {
    ok(await db.from('aulas_estudo').update({ concluida_em: null, sessao_id: null, updated_at: agora }).eq('id', id).eq('user_id', u));
    if (a.sessao_id) ok(await db.from('sessoes_estudo').delete().eq('id', a.sessao_id).eq('user_id', u));
  }
  const resumo = await recalcular(db, u, a.curso_id);
  return { aula: await aulaDaPessoa(db, u, id), resumo, registrou };
}

/** O módulo inteiro (ou as aulas sem módulo, com `disciplina_id: null`). */
async function concluirModulo(db, u, { curso_id, disciplina_id = null, concluida }) {
  await cursoDaPessoa(db, u, curso_id);
  const agora = new Date().toISOString();
  const do_ = (q) => { const r = q.eq('user_id', u).eq('curso_id', curso_id); return disciplina_id ? r.eq('disciplina_id', disciplina_id) : r.is('disciplina_id', null); };
  if (concluida) ok(await do_(db.from('aulas_estudo').update({ concluida_em: hojeSP(), updated_at: agora })).is('concluida_em', null));
  else {
    const com = ok(await do_(db.from('aulas_estudo').select('sessao_id')).not('sessao_id', 'is', null)).map((x) => x.sessao_id);
    ok(await do_(db.from('aulas_estudo').update({ concluida_em: null, sessao_id: null, updated_at: agora })));
    for (let i = 0; i < com.length; i += 100) ok(await db.from('sessoes_estudo').delete().in('id', com.slice(i, i + 100)).eq('user_id', u));
  }
  await recalcular(db, u, curso_id);
  return ler(db, u, curso_id);
}

/** A disciplina mudou de curso: as aulas dela vão junto. */
async function levarAulas(db, u, disciplinaId, deCurso, paraCurso) {
  if ((deCurso || null) === (paraCurso || null)) return;
  const { error } = await db.from('aulas_estudo').update({ curso_id: paraCurso || null }).eq('disciplina_id', disciplinaId).eq('user_id', u);
  if (error) { if (faltaTabela(error)) return; throw error; }
  await recalcular(db, u, deCurso); await recalcular(db, u, paraCurso);
}

/** Nome pra mostrar fora do curso: "Módulo 1" sozinho não diz nada. Pura. */
const nomeDoEstudo = (d) => (!d ? null : d.cursos && TIPOS_COM_MODULO.includes(d.cursos.tipo) ? d.cursos.nome : d.nome);

module.exports = { LIMITES, TIPOS_COM_MODULO, ErroConteudo, faltaTabela, resumir, ordenar, ler, comConteudo, recalcular, criar, editarAula, apagarAula, mover, concluirAula, concluirModulo, levarAulas, nomeDoEstudo };
