// ─────────────────────────────────────────────────────────────────────────────
// Widgets "Hoje" e "Hábitos" (fase 3, dez/2026).
//
// Nada de regra nova: o "Hoje" é o MESMO feed do resumo da manhã no WhatsApp
// (`montarFeed(..., { paraBriefing: true })`) e o "Hábitos" usa a MESMA regra
// da aba Hábitos (`habitoIntervalo.ehDoDia`: dias da semana ou "a cada X dias").
// Assim o widget nunca diz uma coisa e o painel outra.
//
// Como nos outros widgets, o servidor manda o TEXTO pronto e o aparelho só
// desenha. Grow é por pessoa: tudo aqui filtra pelo `user_id` da chave.
// ─────────────────────────────────────────────────────────────────────────────
const supabase = require('../db/supabase');
const hi = require('./habitoIntervalo');
const { sufixoDoDia } = require('./compromissoPeriodo');

const MAX_ITENS = 8;
const MAX_HABITOS = 12;

// Mesmos emojis do resumo da manhã (jobs/index.js → EMOJI_AGENDA) + os que lá
// caem no "•". Emoji desenha igual no iPhone e no Android, sem imagem nova.
const ICONE = {
  compromisso: '📌', aniversario: '🎂', consulta: '🩺', manutencao: '🔧', tarefa: '☑️',
  recorrencia: '💰', divida: '💳', fatura: '💳', fechamento: '🧾', conta_negocio: '🏢', folha: '👥',
};
const CONTA = new Set(['recorrencia', 'divida', 'fatura', 'fechamento', 'conta_negocio', 'folha']);
// O ícone já diz o que é: "Tarefa: Ligar pro banco" vira "Ligar pro banco".
const PREFIXO = /^(Tarefa|Dívida|Manutenção|Saúde):\s*/;

const horaCurta = (h) => (h ? String(h).slice(0, 5) : null);

/**
 * O feed do dia → linhas do widget, na ordem do resumo da manhã (hora primeiro,
 * sem hora no fim). Conta fixa já paga continua, riscada (`feito`).
 * @param {object[]} eventos saída do montarFeed (um dia só)
 * @param {{ fmt: (v:number) => string }} o
 */
function itensDeHoje(eventos, { fmt }) {
  const lista = (eventos || [])
    .filter((e) => e && e.titulo && ICONE[e.source])
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (horaCurta(a.e.hora) || '99:99').localeCompare(horaCurta(b.e.hora) || '99:99') || a.i - b.i)
    .map(({ e }) => {
      const valor = e.valor != null && Number.isFinite(Number(e.valor)) && Number(e.valor) !== 0 ? fmt(Number(e.valor)) : null;
      const sufixo = e.periodo ? sufixoDoDia(e.periodo.dia, e.periodo.total, e.periodo.intervalo).trim().replace(/^\((.*)\)$/, '$1') : '';
      return {
        id: String(e.id),
        // `tipo` desenha o ícone VETORIAL do aparelho; `icone` (emoji) é a reserva.
        tipo: e.source,
        icone: ICONE[e.source],
        titulo: String(e.titulo).replace(PREFIXO, '').trim().slice(0, 60),
        hora: horaCurta(e.hora),
        detalhe: [valor, sufixo].filter(Boolean).join(' · ') || null,
        conta: CONTA.has(e.source),
        feito: !!e.pago,
      };
    });
  return { itens: lista.slice(0, MAX_ITENS), mais: Math.max(0, lista.length - MAX_ITENS), total: lista.length };
}

/**
 * Os hábitos de `hoje`, na ordem da aba, e quais já foram feitos.
 * @param {object[]} habitos ativos, com `feitos_antes` (comHistorico)
 * @param {{habito_id:string,data:string,concluido:boolean}[]} registros a partir de hoje
 */
function habitosDeHoje(habitos, registros, hoje) {
  const doDia = (habitos || []).filter((h) => hi.ehDoDia(h, hi.feitosDe(h, registros), hoje));
  const feitoHoje = new Set((registros || []).filter((r) => r.data === hoje && r.concluido).map((r) => r.habito_id));
  const lista = doDia.map((h) => ({
    id: h.id,
    nome: String(h.nome || '').slice(0, 40),
    icone: h.icone || '✨',
    cor: /^#[0-9a-f]{6}$/i.test(h.cor || '') ? h.cor : '#7c3aed',
    feito: feitoHoje.has(h.id),
    evitar: h.tipo === 'eliminar',
  }));
  return {
    feitos: lista.filter((h) => h.feito).length,
    total: lista.length,
    habitos: lista.slice(0, MAX_HABITOS),
    mais: Math.max(0, lista.length - MAX_HABITOS),
  };
}

// ── Banco ────────────────────────────────────────────────────────────────────

async function lerHoje({ grupoId, userId, hoje }) {
  const { montarFeed } = require('./agendaFeed');
  const { growShareCfg } = require('./growShare');
  const { formatadorDoGrupo } = require('./moeda');
  const [cfg, fmt] = await Promise.all([growShareCfg(grupoId), formatadorDoGrupo(grupoId)]);
  const eventos = await montarFeed(grupoId, hoje, hoje, { userId, casaCompartilhada: cfg.casa, paraBriefing: true });
  return itensDeHoje(eventos, { fmt });
}

async function lerHabitos({ userId, hoje }) {
  const { data: lista, error } = await supabase.from('habitos').select('*')
    .eq('user_id', userId).eq('ativo', true)
    .order('ordem', { ascending: true }).order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  const habitos = await hi.comHistorico(supabase, lista || [], hoje);
  const { data: registros, error: e2 } = await supabase.from('registros_habito')
    .select('habito_id, data, concluido').eq('user_id', userId).eq('data', hoje);
  if (e2) throw new Error(e2.message);
  return habitosDeHoje(habitos, registros, hoje);
}

/**
 * Marca (ou desmarca) um hábito no dia — o MESMO registro do botão da aba
 * Hábitos, mas IDEMPOTENTE: o widget manda o estado que quer (`feito`), não
 * "inverta". Dois toques seguidos não desfazem um ao outro.
 * @returns {Promise<'ok'|'nao_encontrado'>}
 */
async function marcarHabito({ userId, grupoId, habitoId, dia, feito }) {
  const { data: meu, error } = await supabase.from('habitos').select('id')
    .eq('id', habitoId).eq('user_id', userId).eq('ativo', true).maybeSingle();
  if (error) throw new Error(error.message);
  if (!meu) return 'nao_encontrado';
  const { data: existe, error: e2 } = await supabase.from('registros_habito')
    .select('id, concluido').eq('habito_id', habitoId).eq('data', dia).maybeSingle();
  if (e2) throw new Error(e2.message);
  if (existe) {
    if (existe.concluido !== feito) {
      const { error: e3 } = await supabase.from('registros_habito').update({ concluido: feito }).eq('id', existe.id);
      if (e3) throw new Error(e3.message);
    }
  } else if (feito) {
    const { error: e3 } = await supabase.from('registros_habito').insert({
      habito_id: habitoId, grupo_id: grupoId, user_id: userId, data: dia, concluido: true,
    });
    if (e3) throw new Error(e3.message);
  }
  const { sincronizarTreinoDoHabito } = require('./habitoTreino');
  await sincronizarTreinoDoHabito(habitoId, { id: userId, grupo_ativo: grupoId }, dia, feito).catch(() => {});
  return 'ok';
}

module.exports = { itensDeHoje, habitosDeHoje, lerHoje, lerHabitos, marcarHabito, ICONE, MAX_ITENS, MAX_HABITOS };
