// =============================================================================
// CONTA FIXA dividida com outra pessoa (migration 212, Arisson 06/12/2026).
//
// A conta fixa guarda a divisão (dividida_com, divisao_modo, divisao_valor,
// divisao_desde). Este serviço divide os LANÇAMENTOS dela — os que já têm
// `recorrencia_id` + `competencia`. ⚠️ Ele NÃO entra em nenhum dos caminhos que
// criam a conta fixa (cron de lançamento, "paguei", baixa automática, vínculo
// na criação, fusão com o banco): todos já gravam o vínculo, e é por ele que
// este passo acha a linha DEPOIS. Falhar aqui nunca impede uma conta fixa de
// ser lançada — o pior caso é o lançamento ficar sem a divisão.
//
// Regras (eval: node evals/divisaoFixa.eval.js):
//  · só a partir de `divisao_desde` — meses anteriores nunca são tocados;
//  · cada lançamento passa UMA vez (`divisao_fixa_aplicada`): quem tirar a
//    divisão de um mês não a vê voltar;
//  · lançamento já dividido à mão é respeitado (só marca);
//  · o que pode ser dividido é o MESMO `motivoNaoDivide` da divisão avulsa.
//    Pendente e manual em conta do banco ficam pra depois SEM marcar (quando
//    for pago, ou quando o lançamento do banco herdar o vínculo, entra);
//  · valor fixo maior que a conta daquele mês: não divide, só marca.
// =============================================================================
const D = require('./divisaoCompra');

const ehCompetencia = (s) => /^\d{4}-\d{2}$/.test(String(s || ''));

/** 'AAAA-MM' de hoje em São Paulo. */
function competenciaSP(agora = new Date()) {
  return agora.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
}

/** A divisão gravada numa conta fixa, como pedido de divisão — ou null. */
function divisaoDaRecorrencia(r) {
  if (!r || !r.dividida_com || !ehCompetencia(r.divisao_desde)) return null;
  if (r.divisao_modo === 'metade') return { com: r.dividida_com, modo: 'metade' };
  if (r.divisao_modo === 'valor' && Number(r.divisao_valor) > 0) {
    return { com: r.dividida_com, modo: 'valor', valor: Math.round(Number(r.divisao_valor) * 100) / 100 };
  }
  return null;
}

/**
 * O que gravar na conta fixa ao salvar a divisão pela tela.
 * Divisão igual à que já está: nada muda (nem o `desde`). Nova ou diferente:
 * vale a partir do mês atual.
 * @returns {{ ok: true, patch: object|null } | { ok: false, erro: string }}
 */
function patchDaRecorrencia(rec, divisaoBruta, competenciaAtual) {
  if (!rec) return { ok: false, erro: 'Conta fixa não encontrada.' };
  const v = D.validarDivisao(divisaoBruta);
  if (!v.ok) return { ok: false, erro: v.erro };
  if (!v.divisao) {
    if (!rec.dividida_com) return { ok: true, patch: null };
    return { ok: true, patch: { dividida_com: null, divisao_modo: null, divisao_valor: null, divisao_desde: null } };
  }
  if (rec.tipo && rec.tipo !== 'Gasto') return { ok: false, erro: 'Só dá pra dividir um gasto fixo.' };
  const atual = divisaoDaRecorrencia(rec);
  if (atual && JSON.stringify(atual) === JSON.stringify(v.divisao)) return { ok: true, patch: null };
  return {
    ok: true,
    patch: {
      dividida_com: v.divisao.com,
      divisao_modo: v.divisao.modo,
      divisao_valor: v.divisao.modo === 'valor' ? v.divisao.valor : null,
      divisao_desde: competenciaAtual,
    },
  };
}

/**
 * PURA. Decide o que fazer com cada lançamento.
 * @param {Array} recs   contas fixas (id, grupo_id, dividida_com, divisao_modo, divisao_valor, divisao_desde)
 * @param {Array} txs    lançamentos com recorrencia_id (id, grupo_id, recorrencia_id, competencia, tipo,
 *                       valor, categoria, transferencia, moeda, pago, of_tx_id, carteira_nome,
 *                       dividida_com, divisao_fixa_aplicada)
 * @param {Function} carteiraDe  (tx) → carteira { tipo, of_conta_id } | null
 * @returns {{ dividir: Array<{id, grupo_id, patch}>, marcar: Array<{id, grupo_id}> }}
 */
function planoDivisaoFixa(recs, txs, carteiraDe = () => null) {
  const porId = new Map((recs || []).map((r) => [r.id, r]));
  const dividir = [];
  const marcar = [];
  for (const t of txs || []) {
    if (!t || !t.id || !t.recorrencia_id) continue;
    const rec = porId.get(t.recorrencia_id);
    if (!rec || rec.grupo_id !== t.grupo_id) continue;           // nunca cruza grupo
    const divisao = divisaoDaRecorrencia(rec);
    if (!divisao) continue;
    if (!ehCompetencia(t.competencia) || t.competencia < rec.divisao_desde) continue;
    if (t.divisao_fixa_aplicada === true) continue;               // já passou uma vez
    if (t.dividida_com) { marcar.push({ id: t.id, grupo_id: t.grupo_id }); continue; } // dividido à mão
    const carteira = carteiraDe(t);
    const motivo = D.motivoNaoDivide(t, carteira);
    if (motivo) {
      // Pendente ou manual em conta do banco: espera (sem marcar). O resto é
      // permanente (outra moeda, transferência, entrada…): marca e esquece.
      const espera = !t.of_tx_id && (t.pago === false || !!(carteira && carteira.of_conta_id));
      if (!espera) marcar.push({ id: t.id, grupo_id: t.grupo_id });
      continue;
    }
    const parte = D.parteDoOutro(t.valor, divisao);
    if (parte == null) { marcar.push({ id: t.id, grupo_id: t.grupo_id }); continue; }
    dividir.push({ id: t.id, grupo_id: t.grupo_id, patch: { dividida_com: divisao.com, parte_outro: parte, divisao_fixa_aplicada: true } });
  }
  return { dividir, marcar };
}

/** Erro de coluna/tabela que só existe depois da migration 212. */
function faltaMigracao212(error) {
  const m = String(error?.message || error || '');
  return /dividida_com|divisao_modo|divisao_valor|divisao_desde|divisao_fixa_aplicada/i.test(m)
    && /(column|schema cache|does not exist|Could not find)/i.test(m);
}

const COLS_TX = 'id, grupo_id, recorrencia_id, competencia, tipo, valor, categoria, transferencia, moeda, pago, of_tx_id, carteira_nome, dividida_com, divisao_fixa_aplicada';

/**
 * IO. Aplica o plano. Sem filtro, varre todas as contas fixas divididas (JOB
 * 1W); com `recorrenciaId`, só aquela (logo depois de salvar pela tela).
 * Nunca lança erro: devolve o que fez.
 */
async function aplicarDivisoesFixas({ grupoId = null, recorrenciaId = null } = {}, { supabase = require('../db/supabase') } = {}) {
  try {
    let qr = supabase.from('recorrencias')
      .select('id, grupo_id, tipo, dividida_com, divisao_modo, divisao_valor, divisao_desde')
      .not('dividida_com', 'is', null);
    if (grupoId) qr = qr.eq('grupo_id', grupoId);
    if (recorrenciaId) qr = qr.eq('id', recorrenciaId);
    const { data: recs, error: er } = await qr;
    if (er) return { divididas: 0, marcadas: 0, erro: faltaMigracao212(er) ? 'sem_migracao' : er.message };
    const validas = (recs || []).filter((r) => divisaoDaRecorrencia(r));
    if (!validas.length) return { divididas: 0, marcadas: 0 };

    const desdeMin = validas.map((r) => r.divisao_desde).sort()[0];
    const ids = validas.map((r) => r.id);
    let txs = [];
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await supabase.from('transacoes').select(COLS_TX)
        .in('recorrencia_id', ids.slice(i, i + 100))
        .eq('tipo', 'Gasto')
        .is('dividida_com', null)
        .gte('competencia', desdeMin)
        .limit(1000);
      if (error) return { divididas: 0, marcadas: 0, erro: faltaMigracao212(error) ? 'sem_migracao' : error.message };
      txs = txs.concat(data || []);
    }
    // `is('dividida_com', null)` deixou de fora os já divididos à mão — que,
    // sem marcar, só seriam relidos de novo (inofensivo: a consulta os exclui).
    txs = txs.filter((t) => t.divisao_fixa_aplicada !== true);
    if (!txs.length) return { divididas: 0, marcadas: 0 };

    const grupos = [...new Set(txs.map((t) => t.grupo_id))];
    const { data: ws, error: ew } = await supabase.from('wallets').select('grupo_id, nome, tipo, of_conta_id').in('grupo_id', grupos);
    if (ew) return { divididas: 0, marcadas: 0, erro: ew.message };
    const carteiras = new Map((ws || []).map((w) => [`${w.grupo_id}|${D.chavePessoa(w.nome)}`, w]));
    const carteiraDe = (t) => carteiras.get(`${t.grupo_id}|${D.chavePessoa(t.carteira_nome)}`) || null;

    const { dividir, marcar } = planoDivisaoFixa(validas, txs, carteiraDe);
    let divididas = 0, marcadas = 0;
    for (const d of dividir) {
      // ⚠️ `is(dividida_com, null)` + `is(divisao_fixa_aplicada, null)`: trava de
      // corrida — se a pessoa dividiu (ou tirou) entre a leitura e agora, não
      // sobrescreve.
      const { data, error } = await supabase.from('transacoes').update(d.patch)
        .eq('id', d.id).eq('grupo_id', d.grupo_id).is('dividida_com', null).is('divisao_fixa_aplicada', null)
        .select('id');
      if (!error && data && data.length) divididas++;
    }
    if (marcar.length) {
      const { data, error } = await supabase.from('transacoes').update({ divisao_fixa_aplicada: true })
        .in('id', marcar.map((m) => m.id)).is('divisao_fixa_aplicada', null).select('id');
      if (!error) marcadas = (data || []).length;
    }
    return { divididas, marcadas };
  } catch (e) {
    return { divididas: 0, marcadas: 0, erro: e.message };
  }
}

module.exports = {
  competenciaSP, divisaoDaRecorrencia, patchDaRecorrencia, planoDivisaoFixa, faltaMigracao212, aplicarDivisoesFixas,
};
