// =============================================================================
// Reagendar VÁRIAS tarefas de uma vez, e desfazer (sugestão da Tatiane, dez/2026).
// eval:tarefas-lote
//
// Muda SÓ o dia. Horário, prioridade, projeto e subtarefas ficam como estavam.
// Tarefa concluída, apagada ou de outra pessoa é ignorada (e contada), nunca erro:
// a lista da tela pode estar atrás do que mudou em outro aparelho.
//
// As tarefas de um COMPROMISSO moram em `subtarefas` e vêm num campo à parte
// (`subtarefas: [ids]`); na volta elas trazem `sub: true`, que é como o
// "Desfazer" sabe em que tabela mexer.
// =============================================================================

const MAX_IDS = 500;
const POR_VEZ = 100; // os ids vão na URL do PostgREST
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ErroLote extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

/** 'AAAA-MM-DD' que existe no calendário (31/02 não existe). */
function dataValida(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const somaDias = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const TAREFA = { tabela: 'tarefas', col: 'data_vencimento', marca: {} };
const SUB = { tabela: 'subtarefas', col: 'data', marca: { sub: true } };

/** Cada tabela com os ids dela, sem repetir. O limite vale para a soma. */
function porTabela(ids = [], subs = []) {
  if (!Array.isArray(ids) || !Array.isArray(subs) || !(ids.length + subs.length)) throw new ErroLote('Escolha pelo menos uma tarefa.');
  const grupos = [[TAREFA, [...new Set(ids)]], [SUB, [...new Set(subs)]]].filter(([, l]) => l.length);
  const todos = grupos.flatMap(([, l]) => l);
  if (todos.length > MAX_IDS) throw new ErroLote(`Dá para reagendar até ${MAX_IDS} tarefas de uma vez.`);
  if (!todos.every((id) => typeof id === 'string' && UUID.test(id))) throw new ErroLote('Não reconheci uma das tarefas. Atualize a página e tente de novo.');
  return { grupos, total: todos.length };
}

const emPartes = (lista) => {
  const r = [];
  for (let i = 0; i < lista.length; i += POR_VEZ) r.push(lista.slice(i, i + POR_VEZ));
  return r;
};

/**
 * @returns {{ data, mudadas: {id, de, sub?}[], iguais: number, ignoradas: number, faltaram: number }}
 *   mudadas   — com o prazo ANTERIOR de cada uma (é o que o "Desfazer" devolve)
 *   iguais    — já estavam nesse dia
 *   ignoradas — concluídas, apagadas ou de outra pessoa
 *   faltaram  — o banco falhou depois de uma parte já gravada (só acima de 100)
 */
async function reagendar(db, userId, { ids, subtarefas, data } = {}, { hoje }) {
  const { grupos, total } = porTabela(ids, subtarefas);
  if (!dataValida(data)) throw new ErroLote('Escolha a nova data.');
  // Um dia de folga: quem está a oeste de Brasília ainda está em "ontem" depois
  // da meia-noite daqui, e o "Hoje" da tela dele não pode dar erro.
  if (data < somaDias(hoje, -1)) throw new ErroLote('Escolha uma data de hoje em diante.');
  if (data > somaDias(hoje, 3660)) throw new ErroLote('Essa data está longe demais. Confira o ano.');

  // Lê TUDO antes de escrever: falhou a leitura, nada mudou.
  const lidas = [];
  for (const [g, lista] of grupos) {
    const abertas = [];
    for (const parte of emPartes(lista)) {
      const { data: l, error } = await db.from(g.tabela).select(`id, ${g.col}`)
        .eq('user_id', userId).eq('concluida', false).in('id', parte);
      if (error) throw new Error(error.message);
      abertas.push(...(l || []));
    }
    lidas.push([g, abertas]);
  }

  const mudadas = [];
  let faltaram = 0, iguais = 0;
  for (const [g, abertas] of lidas) {
    const mudar = abertas.filter((t) => String(t[g.col] || '').slice(0, 10) !== data);
    const antes = new Map(mudar.map((t) => [t.id, t[g.col] || null]));
    iguais += abertas.length - mudar.length;
    for (const parte of emPartes(mudar.map((t) => t.id))) {
      const { data: l, error } = await db.from(g.tabela)
        .update({ [g.col]: data, updated_at: new Date().toISOString() })
        .eq('user_id', userId).eq('concluida', false).in('id', parte).select('id');
      if (error) {
        if (!mudadas.length) throw new Error(error.message);
        console.error('[tarefas-lote] parte falhou:', error.message);
        faltaram += parte.length;
        continue;
      }
      mudadas.push(...(l || []).map((t) => ({ id: t.id, de: antes.get(t.id), ...g.marca })));
    }
  }
  return { data, mudadas, iguais, ignoradas: total - iguais - mudadas.length - faltaram, faltaram };
}

/**
 * Devolve cada tarefa ao prazo que tinha. Só volta a que AINDA está no dia para
 * onde o lote levou: se a pessoa já mudou a data de novo, a escolha dela fica.
 */
async function desfazer(db, userId, { para, itens } = {}) {
  if (!dataValida(para)) throw new ErroLote('Não consegui desfazer. Atualize a página.');
  if (!Array.isArray(itens)) throw new ErroLote('Não consegui desfazer. Atualize a página.');
  const doTipo = (sub) => itens.filter((i) => !!(i && i.sub === true) === sub);
  const { total } = porTabela(doTipo(false).map((i) => i && i.id), doTipo(true).map((i) => i.id));
  const porData = new Map();
  for (const { id, de, sub } of itens) {
    const dia = de === null || de === undefined ? null : String(de).slice(0, 10);
    if (dia !== null && !dataValida(dia)) throw new ErroLote('Não consegui desfazer. Atualize a página.');
    const g = sub === true ? SUB : TAREFA;
    const chave = `${g.tabela}|${dia}`;
    if (!porData.has(chave)) porData.set(chave, { g, dia, doDia: [] });
    porData.get(chave).doDia.push(id);
  }
  const voltaram = [];
  for (const { g, dia, doDia } of porData.values()) {
    for (const parte of emPartes([...new Set(doDia)])) {
      const { data: l, error } = await db.from(g.tabela)
        // Sem dia não existe horário (mesma regra de tarefaHora.js).
        .update({ [g.col]: dia, ...(dia ? {} : { hora: null }), updated_at: new Date().toISOString() })
        .eq('user_id', userId).eq(g.col, para).in('id', parte).select('id');
      // Repetir é seguro: o que já voltou não está mais em `para`.
      if (error) throw new Error(error.message);
      voltaram.push(...(l || []).map((t) => t.id));
    }
  }
  return { voltaram, mantidas: total - voltaram.length };
}

module.exports = { reagendar, desfazer, dataValida, somaDias, ErroLote, MAX_IDS };
