/**
 * Nome de conta ou cartão já em uso no grupo.
 *
 * ⚠️ A transação liga na conta pelo TEXTO do nome, e o POST /api/wallets salva
 * por `grupo_id,nome`: criar um cartão com o nome de uma conta que já existe não
 * cria nada, ele ATUALIZA a conta (uma "Nubank" corrente viraria Crédito). E
 * "havan" ao lado de "Havan" viram duas carteiras que a pessoa lê como uma.
 * Porte no painel: lib/nome-conta.ts (eval:nome-conta compara os dois).
 */
function chaveDoNome(nome) {
  return String(nome ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

/** A carteira que já usa esse nome, ou null. */
function contaComEsseNome(nome, carteiras) {
  const chave = chaveDoNome(nome);
  if (!chave) return null;
  return (carteiras || []).find((c) => c && chaveDoNome(c.nome) === chave) || null;
}

function avisoNomeEmUso(carteira) {
  return carteira.tipo === 'Crédito'
    ? `Você já tem um cartão chamado "${carteira.nome}". Escolha outro nome.`
    : `Você já tem uma conta chamada "${carteira.nome}". Escolha outro nome, como "${carteira.nome} Crédito".`;
}

module.exports = { chaveDoNome, contaComEsseNome, avisoNomeEmUso };
