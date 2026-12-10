// ─────────────────────────────────────────────────────────────────────────────
// WIDGET "META" (fase 4, dez/2026): o anel de progresso de uma meta financeira.
//
// ⚠️ NENHUMA REGRA NOVA. O progresso é o MESMO da aba Metas (routes/metas.js):
// guardado (`metas.valor_atual`) + investimentos atrelados (migration 147),
// somado NA LEITURA — nunca gravado. Mudou a conta lá, muda aqui (o eval
// `eval:widget-fase4` compara as duas no mesmo dado).
//
// ⚠️ Sem versão por grupo: o gatilho da 201 não olha `metas` nem
// `investimentos`. O aparelho pergunta a cada hora, a resposta é pequena (duas
// consultas leves) e o ETag é o hash do corpo — igual a "Hoje" e "Hábitos".
//
// O TEXTO SAI PRONTO ("68%", "R$ 3.400 de 5.000", "Faltam 32%"): o iPhone e
// o Android só desenham.
// ─────────────────────────────────────────────────────────────────────────────
const { formatar } = require('./moeda');

const MAX_METAS = 20;
const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const cent = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** "R$ 3.400" — sem centavos (cabe no widget pequeno). */
function inteiro(v, base) {
  return formatar(Math.floor(Math.max(0, Number(v) || 0)), base).replace(/,\d{2}$/, '');
}
const simboloDe = (base) => formatar(0, base).replace(/\s*-?0,00$/, '').trim();

/** O total da meta: a mesma soma da aba Metas (guardado + investido). */
function totalDaMeta(meta, investimentos) {
  const investido = (investimentos || [])
    .filter((i) => i.meta_id === meta.id)
    .reduce((s, i) => s + (Number(i.valor_atual) || 0), 0);
  return cent((Number(meta.valor_atual) || 0) + investido);
}

/**
 * Metas → o que o widget mostra. PURA.
 * Ordem: as ativas primeiro (mais nova primeiro, como a aba), depois as concluídas.
 */
function montarMetas(metas, investimentos, { base = 'BRL' } = {}) {
  const simbolo = simboloDe(base);
  const vivas = (metas || []).filter((m) => m && m.status !== 'arquivado' && Number(m.valor_objetivo) > 0);
  const porData = (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''));
  const ordenadas = [
    ...vivas.filter((m) => m.status !== 'concluido').sort(porData),
    ...vivas.filter((m) => m.status === 'concluido').sort(porData),
  ].slice(0, MAX_METAS);

  return ordenadas.map((m) => {
    const objetivo = cent(m.valor_objetivo);
    const total = totalDaMeta(m, investimentos);
    const parte = Math.max(0, Math.min(1, total / objetivo));
    const concluida = m.status === 'concluido' || total >= objetivo;
    // Arredonda PRA BAIXO: 99,6% não pode aparecer "100%" com a meta em aberto.
    const pct = concluida ? 100 : Math.min(99, Math.floor(parte * 100));
    let prazo = '';
    if (m.data_alvo && !concluida) {
      const [y, mm] = String(m.data_alvo).slice(0, 10).split('-').map(Number);
      if (y && mm >= 1 && mm <= 12) prazo = `Até ${MESES_CURTOS[mm - 1]}/${y}`;
    }
    return {
      id: m.id,
      titulo: String(m.titulo || 'Meta').slice(0, 40),
      parte: Math.round(parte * 1000) / 1000,
      pct_txt: `${pct}%`,
      valor_txt: `${inteiro(total, base)} de ${inteiro(objetivo, base).replace(simbolo, '').trim()}`,
      oculto_txt: concluida ? 'Meta alcançada' : `Faltam ${100 - pct}%`,
      prazo_txt: prazo,
      concluida,
    };
  });
}

/** Busca as metas do grupo com só as colunas que o widget usa. */
async function lerMetas(grupoId) {
  const supabase = require('../db/supabase');
  const { moedaBaseDoGrupo } = require('./moeda');
  const { data: metas, error } = await supabase.from('metas')
    .select('id, titulo, valor_objetivo, valor_atual, data_alvo, status, created_at')
    .eq('grupo_id', grupoId).neq('status', 'arquivado')
    .order('created_at', { ascending: false }).limit(50);
  if (error) throw new Error(error.message);
  const ids = (metas || []).map((m) => m.id);
  // ⚠️ Tolerante como a aba: sem a 147 a coluna meta_id não existe e o select
  // falha inteiro — aí conta só o guardado.
  const [investimentos, base] = await Promise.all([
    ids.length
      ? supabase.from('investimentos').select('meta_id, valor_atual').in('meta_id', ids)
        .then((r) => (r.error ? [] : (r.data || [])), () => [])
      : [],
    moedaBaseDoGrupo(grupoId),
  ]);
  return { metas: montarMetas(metas || [], investimentos, { base }) };
}

module.exports = { montarMetas, lerMetas, totalDaMeta, MAX_METAS };
