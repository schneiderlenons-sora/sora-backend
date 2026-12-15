// =============================================================================
// DATA EDITADA À MÃO NUMA LINHA DO BANCO FICA TRAVADA (migration 208).
//
// RELATO (Breno, 14/12/2026): "editei alguns lançamentos que passaram de uma
// fatura para outra e quando atualiza no Open Finance a edição é desfeita".
// Causa: a reconciliação de parcelas do sync (`reconciliarParcelas`, em
// polpCelcoinSync.js) recalcula a data de toda parcela 2ª em diante pela
// regra "compra + (N−1) meses" e REGRAVA a linha quando a data difere. A
// edição da pessoa era exatamente "a data difere", então voltava a cada sync.
//
// A trava (`transacoes.data_travada`) já existia e a reconciliação já a
// respeita — só era ligada à mão, em correção pontual. Agora mudar a DATA de
// uma linha que veio do banco (`of_tx_id`) pelo painel ou pelo WhatsApp liga
// a trava. Categoria, valor e descrição nunca foram reescritos pelo sync.
// Eval: npm run eval:data-travada
// =============================================================================

const ymd = (v) => String(v || '').slice(0, 10);

/**
 * Devolve o patch com `data_travada: true` quando ele MUDA a data de uma linha
 * do Open Finance. Qualquer outro caso devolve o patch como veio.
 * @param {object|null} antes  a linha como está gravada
 * @param {object} patch       o que vai ser gravado
 */
function travarSeMudouData(antes, patch) {
  if (!antes || !patch || patch.data === undefined || patch.data === null) return patch;
  if (!antes.of_tx_id) return patch;                    // linha manual: o sync nunca a toca
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd(patch.data))) return patch;
  if (ymd(patch.data) === ymd(antes.data)) return patch; // o formulário manda a data mesmo sem mudar
  return { ...patch, data_travada: true };
}

/** O erro é a coluna da migration 208 que ainda não existe? */
function faltaColunaTravada(error) {
  return !!error && /data_travada/i.test(String(error.message || ''));
}

/** Tira a trava do patch (pra gravar de novo quando a coluna não existe). */
function semTrava(patch) {
  const { data_travada, ...resto } = patch || {};
  return resto;
}

module.exports = { travarSeMudouData, faltaColunaTravada, semTrava };
