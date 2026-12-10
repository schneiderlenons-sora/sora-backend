// =============================================================================
// escopoConexaoOF — "Conectar só o cartão de crédito" e "trazer a partir de
// hoje", escolhidos ANTES de autorizar no banco (pedido do Arisson, 10/12/2026).
//
// Por que a escolha é da Sora e não do banco: no Open Finance quem PEDE os
// dados (a Sora) diz o que quer; a tela do banco só confirma, sem deixar
// desmarcar nada. Pedindo tudo, a conta corrente vinha junto e bagunçava quem
// prefere lançá-la à mão.
//
// ⚠️ "TUDO" CONTINUA SEM `products`. É o caminho de sempre: a Polp resolve a
//    combinação que cada banco aceita (ver polpCelcoin.criarConsentimento).
//    Só o "cartão" manda uma lista — e ela NÃO cai para "tudo" se o banco
//    recusar: alargar o pedido escondido traria justo a conta que a pessoa
//    disse que não queria.
// ⚠️ A sincronização só pula as contas quando o PROVEDOR confirma que o
//    consentimento é só de cartão (`ehSoCartao`). Lista desconhecida, vazia ou
//    com qualquer outro produto = comportamento de antes.
// =============================================================================

const CARTAO = 'CREDIT_CARD_ACCOUNT';
const ESCOPOS = ['tudo', 'cartao'];

/**
 * O que a tela mandou em `escopo`. Ausente = "tudo" (quem não escolhe nada
 * conecta como sempre conectou).
 * @returns {{ ok: true, escopo: 'tudo'|'cartao' } | { ok: false, erro: string }}
 */
function lerEscopo(valor) {
  if (valor === undefined || valor === null || valor === '') return { ok: true, escopo: 'tudo' };
  // Só texto: String(['cartao']) também daria 'cartao'.
  const s = typeof valor === 'string' ? valor.trim().toLowerCase() : '';
  if (ESCOPOS.includes(s)) return { ok: true, escopo: s };
  return { ok: false, erro: 'Escolha o que conectar: conta e cartão, ou só o cartão de crédito.' };
}

/** `products` do pedido à Polp. `undefined` = não mandar (a Polp escolhe). */
function produtosDoEscopo(escopo) {
  return escopo === 'cartao' ? [CARTAO] : undefined;
}

/** Lista de produtos que dá pra levar a sério; `null` quando não dá pra saber. */
function produtosConhecidos(produtos) {
  if (!Array.isArray(produtos) || !produtos.length) return null;
  const p = produtos.map((x) => String(x || '').trim().toUpperCase()).filter(Boolean);
  return p.length === produtos.length ? p : null;
}

/** O consentimento é SÓ de cartão de crédito? Na dúvida, não. */
function ehSoCartao(produtos) {
  const p = produtosConhecidos(produtos);
  return !!p && p.every((x) => x === CARTAO);
}

/**
 * Data de corte escolhida ao conectar. 'hoje' vira o dia de São Paulo AQUI no
 * servidor — o relógio do celular pode estar em outro fuso ou errado.
 * Demais valores seguem a regra do "Movimentações a partir de…".
 */
function lerDesdeAoConectar(valor, { hoje, validar }) {
  if (typeof valor === 'string' && valor.trim().toLowerCase() === 'hoje') return { ok: true, desde: hoje };
  return validar(valor, { hoje });
}

module.exports = {
  CARTAO, ESCOPOS, lerEscopo, produtosDoEscopo, produtosConhecidos, ehSoCartao, lerDesdeAoConectar,
};
