// =============================================================================
// SUBTAREFAS da tarefa e do compromisso (migration 223, eval:subtarefas).
//
// Cada uma tem título, data e horário opcionais, observação, feito ou não, e
// arquivos (services/anexosTarefa.js). Privada por user_id, como as tarefas.
//
// ⚠️ Concluir a tarefa NÃO marca as subtarefas, nem o contrário: a pessoa é
//    quem decide. Num compromisso que se repete, a lista vale pra todas as datas.
// =============================================================================
const { normalizarHora } = require('./tarefaHora');
const { lerTudo } = require('./anexosAgenda');
const anexos = require('./anexosTarefa');

const LIMITES = { titulo: 200, observacao: 2000, porDono: 100 };
const COLS = 'id, tarefa_id, compromisso_id, titulo, observacao, data, hora, concluida, ordem, created_at';

class ErroSubtarefa extends Error { constructor(m, st = 400) { super(m); this.status = st; } }
const ok = ({ data, error }) => { if (error) throw error; return data; };

/** 'AAAA-MM-DD' que existe no calendário, null (sem data) ou undefined (inválida). */
function normalizarData(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : undefined;
}

/**
 * Só os campos enviados, conferidos. Horário sem data vale hoje; tirar a data
 * tira o horário. `atual` = a linha que está sendo editada (null ao criar).
 */
function limpar(corpo, { atual = null, hoje }) {
  const b = corpo || {}, c = {};
  if (!atual || 'titulo' in b) {
    const t = String(b.titulo ?? '').replace(/\s+/g, ' ').trim();
    if (!t) throw new ErroSubtarefa('Dê um nome pra subtarefa.');
    if (t.length > LIMITES.titulo) throw new ErroSubtarefa(`O nome da subtarefa pode ter até ${LIMITES.titulo} caracteres.`);
    c.titulo = t;
  }
  if ('observacao' in b) {
    const o = String(b.observacao ?? '').trim();
    if (o.length > LIMITES.observacao) throw new ErroSubtarefa(`A observação pode ter até ${LIMITES.observacao.toLocaleString('pt-BR')} caracteres.`);
    c.observacao = o || null;
  }
  if ('concluida' in b) c.concluida = b.concluida === true;
  if ('data' in b) {
    c.data = normalizarData(b.data);
    if (c.data === undefined) throw new ErroSubtarefa('Data inválida.');
  }
  if ('hora' in b) {
    c.hora = normalizarHora(b.hora);
    if (c.hora === undefined) throw new ErroSubtarefa('Horário inválido. Use o formato 14:30.');
  }
  const data = 'data' in c ? c.data : (atual && atual.data) || null;
  const hora = 'hora' in c ? c.hora : (atual && atual.hora) || null;
  if (hora && !data) { if (c.hora) c.data = hoje; else c.hora = null; }
  return c;
}

/**
 * Tudo da pessoa. Sem a 223: `liberado: false` e a tela esconde a parte nova.
 * `eventos` = os compromissos que têm subtarefa, para a tela de Tarefas mostrar
 * essas também e dizer de qual evento são. Quem não tem Agenda recebe vazio.
 */
async function listar(db, u, { comAgenda = true } = {}) {
  try {
    const [itens, n] = await Promise.all([
      lerTudo(() => db.from('subtarefas').select(COLS).eq('user_id', u)),
      anexos.contar(db, u),
    ]);
    const eventos = comAgenda ? await eventosDe(db, u, itens) : {};
    return { liberado: true, itens: ordenar(itens).map((s) => ({ ...s, anexos: n.subtarefas[s.id] || 0 })), anexos_tarefas: n.tarefas, eventos };
  } catch (e) {
    if (anexos.faltaTabela(e)) return { liberado: false, itens: [], anexos_tarefas: {}, eventos: {} };
    throw e;
  }
}

/** { id: compromisso }. Se a leitura falhar, a lista sai como antes, sem eles. */
async function eventosDe(db, u, itens) {
  const ids = [...new Set(itens.map((s) => s.compromisso_id).filter(Boolean))];
  const r = {};
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db.from('compromissos').select('id, titulo, cor, data, data_fim, intervalo_dias, hora')
      .eq('user_id', u).in('id', ids.slice(i, i + 100));
    if (error) { console.error('[subtarefas] compromissos:', error.message); return {}; }
    for (const c of data || []) r[c.id] = c;
  }
  return r;
}
const ordenar = (l) => [...l].sort((a, b) => (a.ordem || 0) - (b.ordem || 0) || String(a.created_at).localeCompare(String(b.created_at)));

async function criar(db, u, corpo, { hoje }) {
  const { tarefa_id = null, compromisso_id = null, itens } = corpo || {};
  if (!!tarefa_id === !!compromisso_id) throw new ErroSubtarefa('Diga de qual tarefa é esta subtarefa.');
  if (!Array.isArray(itens) || !itens.length) throw new ErroSubtarefa('Dê um nome pra subtarefa.');
  const [tabela, col, dono] = tarefa_id ? ['tarefas', 'tarefa_id', tarefa_id] : ['compromissos', 'compromisso_id', compromisso_id];
  if (!ok(await db.from(tabela).select('id').eq('id', dono).eq('user_id', u).maybeSingle())) {
    throw new ErroSubtarefa(tarefa_id ? 'Tarefa não encontrada.' : 'Compromisso não encontrado.', 404);
  }
  const ja = ok(await db.from('subtarefas').select('id, ordem').eq(col, dono).eq('user_id', u));
  if (ja.length + itens.length > LIMITES.porDono) throw new ErroSubtarefa(`Dá pra ter até ${LIMITES.porDono} subtarefas em cada uma.`);
  const base = Math.max(0, ...ja.map((x) => x.ordem || 0));
  const linhas = itens.map((i, n) => ({
    observacao: null, data: null, hora: null, concluida: false, ...limpar(i, { hoje }), [col]: dono, user_id: u, ordem: base + n + 1,
  }));
  return ordenar(ok(await db.from('subtarefas').insert(linhas).select(COLS))).map((s) => ({ ...s, anexos: 0 }));
}

async function editar(db, u, id, corpo, { hoje }) {
  const atual = ok(await db.from('subtarefas').select(COLS).eq('id', id).eq('user_id', u).maybeSingle());
  if (!atual) throw new ErroSubtarefa('Subtarefa não encontrada.', 404);
  const c = limpar(corpo, { atual, hoje });
  if (!Object.keys(c).length) return atual;
  return ok(await db.from('subtarefas').update({ ...c, updated_at: new Date().toISOString() }).eq('id', id).eq('user_id', u).select(COLS).single());
}

async function apagar(db, u, id) {
  const l = ok(await db.from('subtarefas').delete().eq('id', id).eq('user_id', u).select('id'));
  if (!l || !l.length) throw new ErroSubtarefa('Subtarefa não encontrada.', 404);
  return { ok: true };
}

/**
 * As que aparecem na Agenda e no briefing: com data no intervalo, não feitas, e
 * cuja tarefa ainda está aberta. Pura.
 */
function paraAgenda(subs, tarefas, compromissos) {
  const t = new Map((tarefas || []).map((x) => [x.id, x])), c = new Map((compromissos || []).map((x) => [x.id, x]));
  const CORES = { urgente: '#ef4444', alta: '#f97316', media: '#eab308', baixa: '#22c55e' };
  return (subs || []).flatMap((s) => {
    const pai = s.tarefa_id ? t.get(s.tarefa_id) : c.get(s.compromisso_id);
    if (!pai || s.concluida || !s.data || (s.tarefa_id && pai.concluida)) return [];
    return [{
      id: `subt-${s.id}`, source: 'tarefa',
      titulo: `Subtarefa: ${s.titulo} (${pai.titulo})`,
      data: String(s.data).slice(0, 10), hora: s.hora || null,
      cor: (s.tarefa_id ? CORES[pai.prioridade] : pai.cor) || CORES.media,
      deeplink: s.tarefa_id ? `/grow/tarefas?abrir=${s.tarefa_id}` : '/grow/agenda', editavel: false,
      raw: { subtarefa: true, tarefa_id: s.tarefa_id || null, compromisso_id: s.compromisso_id || null },
    }];
  });
}

/** Lê e monta os eventos. Qualquer falha (ou sem a 223) = nenhum evento a mais. */
async function eventosDaAgenda(db, u, de, ate) {
  const subs = ok(await db.from('subtarefas').select('id, tarefa_id, compromisso_id, titulo, data, hora, concluida')
    .eq('user_id', u).eq('concluida', false).gte('data', de).lte('data', ate).limit(500));
  if (!subs.length) return [];
  const ids = (k) => [...new Set(subs.map((s) => s[k]).filter(Boolean))];
  const ler = async (tabela, cols, l) => (l.length ? ok(await db.from(tabela).select(cols).eq('user_id', u).in('id', l.slice(0, 200))) : []);
  const [t, c] = await Promise.all([
    ler('tarefas', 'id, titulo, prioridade, concluida', ids('tarefa_id')),
    ler('compromissos', 'id, titulo, cor', ids('compromisso_id')),
  ]);
  return paraAgenda(subs, t, c);
}

module.exports = { LIMITES, ErroSubtarefa, normalizarData, limpar, ordenar, listar, criar, editar, apagar, paraAgenda, eventosDaAgenda };
