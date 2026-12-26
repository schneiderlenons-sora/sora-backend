// =============================================================================
// PARCELA "JÁ PAGA" AO LANÇAR → A FATURA DELA FICA PAGA (25/12/2026, Antonio).
//
// Relato: cadastrou o cartão hoje, lançou compras parceladas antigas e deixou
// marcadas as parcelas já pagas. As faturas de novembro e dezembro apareceram
// ATRASADAS e o WhatsApp avisou "fatura vencida" — com tudo pago.
//
// ⚠️ NO CARTÃO, `pago` DA PARCELA NÃO É "FATURA PAGA". É "já caiu na fatura"
// (por isso a rota aumenta a dívida do cartão por parcela paga). Quem diz que
// a fatura foi quitada é `pagamentos_fatura`, e o lançamento parcelado não
// gravava nada lá. Resultado: fatura vencida, cheia de parcela "paga", com
// restante = fatura inteira.
//
// A regra (aprovada pelo dono):
//   • só no LANÇAMENTO da compra parcelada no painel, e só nas parcelas que a
//     pessoa deixou marcadas como pagas;
//   • só em fatura que JÁ VENCEU (antes de hoje). Fatura em curso ou que vence
//     hoje segue o caminho normal: a pré-marcação da tela é pela data da
//     parcela, e isso não prova que a fatura de agora foi paga;
//   • registra o valor DA PARCELA, não o da fatura — se a fatura tem outras
//     compras, elas continuam em aberto;
//   • sem lançamento (`transacao_id` null) e sem mexer em saldo nenhum: é o
//     mesmo efeito do "Pago por outra pessoa (fora do painel)", sem poluir a
//     lista de transações com uma linha por mês;
//   • cartão manual, na moeda do grupo e com dia de vencimento (sem ele não
//     existe "atrasada" — ver faturaAtrasada.cartaoTemAtraso).
//
// ⚠️ O PAGAMENTO VIVE PRESO À PARCELA (`parcela_tx_id`, migration 247, com
// `on delete cascade`). Excluir a compra — por qualquer caminho: painel,
// WhatsApp, fusão de duplicadas — apaga o pagamento junto, sem código nenhum
// a lembrar disso. Editar a parcela passa por `sincronizarParcela`.
// Sem a 247 NADA é gravado: um pagamento solto, que não sai quando a compra
// sai, é pior do que o defeito de hoje.
//
// Travado em `npm run eval:parcela-paga-ao-lancar`.
// =============================================================================
const C = require('./cicloFatura');
const { competenciaDaCompra } = require('./divisoesLista');

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const norm = (s) => String(s || '').trim().toLowerCase();

/** Cartão aceita o registro automático? */
function cartaoAceita(cartao, { mesmaMoeda = true } = {}) {
  return !!cartao
    && cartao.tipo === 'Crédito'
    && !cartao.of_conta_id
    && !!cartao.dia_vencimento
    && mesmaMoeda === true;
}

/**
 * O pagamento que ESTA parcela deve ter, ou null.
 * @returns {{ competencia: string, valor: number, venc: string } | null}
 */
function pagamentoDesejado({ tx, cartao, hoje = C.hojeSP(), mesmaMoeda = true }) {
  if (!tx || !cartaoAceita(cartao, { mesmaMoeda })) return null;
  if (tx.tipo !== 'Gasto' || tx.pago !== true) return null;
  if (norm(tx.carteira_nome) !== norm(cartao.nome)) return null;
  const valor = cent(tx.valor);
  if (!(valor > 0)) return null;
  const competencia = competenciaDaCompra(tx, cartao);
  if (!competencia) return null;
  const { venc } = C.cicloPorCompetencia(cartao, competencia);
  if (!venc || !(venc < hoje)) return null;
  return { competencia, valor, venc };
}

/**
 * O que fazer com o pagamento já gravado de uma parcela editada.
 * Edição nunca CRIA: o registro só nasce no lançamento, quando a pessoa disse
 * "já paga". Aqui ele acompanha a parcela ou sai.
 * @returns {'nada'|'apagar'|{ atualizar: { competencia, valor } }}
 */
function planoDaEdicao({ existente, desejado }) {
  if (!existente) return 'nada';
  if (!desejado) return 'apagar';
  if (existente.cartao_id && desejado.cartao_id && existente.cartao_id !== desejado.cartao_id) return 'apagar';
  if (existente.competencia === desejado.competencia && cent(existente.valor) === cent(desejado.valor)) return 'nada';
  return { atualizar: { competencia: desejado.competencia, valor: desejado.valor } };
}

const faltaColuna = (error) => !!error && /parcela_tx_id/i.test(error.message || '');

/**
 * Lançamento: grava um pagamento por parcela paga em fatura vencida.
 * Nunca lança — falhar aqui não pode derrubar a compra já gravada.
 * @returns {{ registrados: number, faturas: string[], semMigracao?: true }}
 */
async function registrarNoLancamento({ grupoId, userId, cartao, parcelas, mesmaMoeda = true, hoje = C.hojeSP() }, { supabase = require('../db/supabase') } = {}) {
  const linhas = [];
  for (const tx of parcelas || []) {
    const d = pagamentoDesejado({ tx, cartao, hoje, mesmaMoeda });
    if (!d || !tx.id) continue;
    linhas.push({
      grupo_id: grupoId, user_id: userId || null, cartao_id: cartao.id,
      competencia: d.competencia, valor: d.valor, data: d.venc,
      transacao_id: null, parcela_tx_id: tx.id,
    });
  }
  if (!linhas.length) return { registrados: 0, faturas: [] };
  try {
    const { error } = await supabase.from('pagamentos_fatura').insert(linhas);
    if (faltaColuna(error)) return { registrados: 0, faturas: [], semMigracao: true };
    if (error) { console.warn('[parcela paga ao lançar] não gravou:', error.message); return { registrados: 0, faturas: [] }; }
  } catch (e) {
    console.warn('[parcela paga ao lançar]', e.message);
    return { registrados: 0, faturas: [] };
  }
  return { registrados: linhas.length, faturas: [...new Set(linhas.map((l) => l.competencia))].sort() };
}

/**
 * Edição de uma parcela: o pagamento ligado a ela acompanha (valor, fatura) ou
 * sai (deixou de ser paga, mudou de cartão, foi pra fatura que não venceu).
 * Tolerante: sem a 247 ou sem pagamento ligado, não faz nada.
 */
async function sincronizarParcela(grupoId, tx, { supabase = require('../db/supabase'), hoje = C.hojeSP() } = {}) {
  if (!grupoId || !tx || !tx.id || !tx.parcela_grupo) return 'nada';
  try {
    const { data: existentes, error } = await supabase.from('pagamentos_fatura')
      .select('id, cartao_id, competencia, valor').eq('grupo_id', grupoId).eq('parcela_tx_id', tx.id);
    if (error || !existentes || !existentes.length) return 'nada';
    const existente = existentes[0];

    const { data: cartoes } = await supabase.from('wallets')
      .select('id, nome, tipo, moeda, of_conta_id, dia_fechamento, dia_vencimento, ciclos_anteriores, fechamento_dia_proxima')
      .eq('grupo_id', grupoId).eq('tipo', 'Crédito');
    const cartao = (cartoes || []).find((w) => norm(w.nome) === norm(tx.carteira_nome)) || null;
    // A parcela foi gravada na moeda do cartão; cartão fora da base nunca
    // recebeu o registro, e se mudou de moeda depois o registro sai.
    const mesmaMoeda = !tx.moeda;
    const d = pagamentoDesejado({ tx, cartao, hoje, mesmaMoeda });
    const plano = planoDaEdicao({ existente, desejado: d && { ...d, cartao_id: cartao.id } });

    if (plano === 'apagar') {
      await supabase.from('pagamentos_fatura').delete().eq('grupo_id', grupoId).eq('parcela_tx_id', tx.id);
    } else if (plano !== 'nada') {
      await supabase.from('pagamentos_fatura').update(plano.atualizar).eq('id', existente.id).eq('grupo_id', grupoId);
    }
    // Duas linhas pra mesma parcela não nascem por aqui; se existirem, a
    // segunda é sobra e sai, pra fatura não contar o pagamento em dobro.
    if (existentes.length > 1 && plano !== 'apagar') {
      await supabase.from('pagamentos_fatura').delete().in('id', existentes.slice(1).map((e) => e.id)).eq('grupo_id', grupoId);
    }
    return plano === 'nada' || plano === 'apagar' ? plano : 'atualizar';
  } catch (e) {
    console.warn('[parcela paga ao lançar] sincronizar:', e.message);
    return 'nada';
  }
}

module.exports = { cartaoAceita, pagamentoDesejado, planoDaEdicao, registrarNoLancamento, sincronizarParcela };
