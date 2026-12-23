// =============================================================================
// CONTA CONECTADA AO OPEN FINANCE — a régua única (dez/2026, pedido do dono).
//
// Numa conta (ou cartão) conectada, quem registra o gasto é o BANCO. Por isso:
//   · "marcar como paga" uma conta fixa só marca o mês (services/quitacao.js);
//   · o cron não cria previsão nem lançamento da conta fixa (só lembra);
//   · o WhatsApp e o painel não lançam gasto/receita à mão nela.
//
// Conectada = tem `of_conta_id`. O cartão desconectado que virou manual
// (soltarCarteira.planoDeSoltar) perde o `of_conta_id`: volta a ser manual.
// Pluggy foi desligada (medido em 23/12/2026: nenhuma carteira só com ela).
// =============================================================================

const mesmoNome = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/** A carteira é do banco? */
function ehConectada(w) {
  return !!(w && w.of_conta_id);
}

/** A carteira de nome `nome` (só caixa, como o resto do projeto), ou null. */
function acharCarteira(wallets, nome) {
  if (!nome) return null;
  return (wallets || []).find((w) => mesmoNome(w.nome, nome)) || null;
}

/** A conta de nome `nome` é conectada? */
function nomeConectado(wallets, nome) {
  return ehConectada(acharCarteira(wallets, nome));
}

/**
 * Como o cron trata a conta fixa. Em conta conectada é SEMPRE "só lembrar":
 * o banco traz a cobrança. Em conta manual vale o modo escolhido.
 */
function modoEfetivo(rec, wallets) {
  if (nomeConectado(wallets, rec && (rec.carteira || 'Dinheiro'))) return 'nao_lancar';
  return (rec && rec.modo_lancamento) || 'lancar';
}

const MENSAGEM_CONTA_CONECTADA = (nome) =>
  `${nome} está conectada ao seu banco: esse lançamento chega sozinho pelo Open Finance.`;

module.exports = { ehConectada, acharCarteira, nomeConectado, modoEfetivo, MENSAGEM_CONTA_CONECTADA };
