// ─────────────────────────────────────────────────────────────────────────────
// RECONECTAR O BANCO NÃO PODE CRIAR UMA SEGUNDA CONTA (dez/2026, caso Bruno).
//
// Consentimento novo = ids NOVOS pra mesma conta e o mesmo cartão. O sync acha
// a carteira por `of_conta_id`, não encontrava, e criava outra. Como o nome
// batia com a antiga, a nova virava "Nubank (OF)" / "Nubank Croma 6470", e o
// histórico que o banco reenviou entrava em dobro (296 transações repetidas no
// caso real). A antiga, com as categorias que o cliente corrigiu, ficava parada.
//
// Agora a conexão nova ADOTA a carteira antiga quando é, sem dúvida, a mesma:
//
//   · mesmo provedor, mesmo TIPO e mesmo NOME (o nome que o banco manda — foi
//     justamente a colisão de nome que gerava o " (OF)");
//   · a conexão dela MORREU: o consentimento dela não existe mais em
//     `of_conexoes` (desconectar apaga a linha) e não é o consentimento atual;
//   · cartão: se os dois lados têm os 4 últimos dígitos, eles batem;
//   · exatamente UMA candidata. Duas ou mais = ambíguo → cria como antes.
//
// ⚠️ Conservador de propósito: carteira sem `of_consent_id` (anterior à
// migration 133) não é adotada — não dá pra provar que a conexão dela morreu.
// Na dúvida, o comportamento antigo (criar) é o que vale.
//
// Depois da adoção, as transações chegam com `of_tx_id` novo na MESMA carteira,
// e o `reconciliarReprocesso` que já existe resolve: apaga a cópia velha que tem
// gêmea no lote e leva a categoria corrigida à mão pra sobrevivente.
// ─────────────────────────────────────────────────────────────────────────────

const norm = (s) => String(s || '').trim().toLowerCase();
const dig4 = (s) => {
  const d = String(s || '').replace(/\D/g, '').slice(-4);
  return d || null;
};

/**
 * A carteira órfã que a conta nova do banco deve adotar, ou null.
 * Pura: recebe tudo pronto (testada em evals/adocaoCarteiraOf.eval.js).
 *
 * @param {object} p
 * @param {Array<object>} p.carteiras  carteiras de OF do grupo (linhas de `wallets`)
 * @param {string} p.nome              nome que o sync daria à carteira nova
 * @param {string} p.tipo              tipo da conta nova ('Crédito', 'Corrente'…)
 * @param {string|null} p.ultimos4     4 últimos dígitos do cartão novo, se houver
 * @param {string} p.externalId        `of_conta_id` novo
 * @param {string|null} p.consentId    consentimento que está sincronizando
 * @param {string} p.provider          provedor do sync
 * @param {Set<string>|Array<string>} p.consentsVivos  `external_id` de `of_conexoes` do grupo
 */
function escolherCarteiraOrfa({ carteiras, nome, tipo, ultimos4, externalId, consentId, provider, consentsVivos }) {
  if (!consentId || !nome || !Array.isArray(carteiras)) return null;
  const vivos = consentsVivos instanceof Set ? consentsVivos : new Set(consentsVivos || []);
  const novo4 = dig4(ultimos4);

  const candidatas = carteiras.filter((w) => {
    if (!w || w.arquivada === true) return false;
    if (!w.of_conta_id || w.of_conta_id === externalId) return false;
    if (w.of_provider !== provider) return false;
    if (w.tipo !== tipo) return false;
    if (norm(w.nome) !== norm(nome)) return false;
    // A conexão dela tem de estar MORTA (e provadamente: sem consent, não adota).
    if (!w.of_consent_id || w.of_consent_id === consentId) return false;
    if (vivos.has(w.of_consent_id)) return false;
    // Cartão: dígitos diferentes = outro plástico.
    const velho4 = dig4(w.ultimos4);
    if (novo4 && velho4 && novo4 !== velho4) return false;
    return true;
  });

  return candidatas.length === 1 ? candidatas[0] : null;
}

module.exports = { escolherCarteiraOrfa };
