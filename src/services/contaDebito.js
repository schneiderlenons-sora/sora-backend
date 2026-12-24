// =============================================================================
// debitarConta — desconta um valor do saldo de uma conta E registra uma
// transação de saída (Gasto), pra o débito aparecer no histórico/relatórios.
//
// Usado quando o usuário escolhe descontar de uma conta ao aplicar numa meta,
// aportar num investimento, pagar uma dívida ou pagar a fatura do cartão.
//
// A tabela `transacoes` referencia a conta por `carteira_nome` (string) — o
// mesmo mecanismo do gasto comum (que já move o saldo por match de nome).
// =============================================================================
const supabase = require('../db/supabase');
// Conta do Open Finance nunca tem saldo ajustado à mão (regra de ouro).
const { moverSaldo } = require('./saldoCarteira');
const { CATEGORIA_FATURA, ehPagamentoFatura } = require('./categorizar');

/**
 * O débito sai marcado como transferência (fora dos gastos do mês)?
 *
 * · Pagamento de fatura: sempre (quitação de dívida, não consumo).
 * · `movimentacao: true`: quem chama diz que é dinheiro SEU mudando de lugar —
 *   aporte em investimento ou meta. ⚠️ Relato do Fabricio (24/12/2026): o
 *   aporte entrava como Gasto e inflava a despesa do mês, enquanto o resgate
 *   (creditarConta) já saía como transferência. Agora os dois lados batem.
 *   Explícito de propósito: pagar uma dívida com a categoria do pedido continua
 *   sendo gasto.
 */
function debitoEhTransferencia({ categoria, movimentacao } = {}) {
  return movimentacao === true || ehPagamentoFatura(categoria);
}

async function debitarConta({ grupoId, walletId, valor, categoria, observacao, userId, data, movimentacao }) {
  const v = parseFloat(valor);
  if (!grupoId || !walletId || !v || v <= 0) return null;

  const { data: wallet } = await supabase.from('wallets')
    .select('id, nome, saldo').eq('id', walletId).eq('grupo_id', grupoId).maybeSingle();
  if (!wallet) throw new Error('Conta não encontrada');

  const idCurto = Math.random().toString(36).substring(2, 8).toUpperCase();
  const base = {
    id_curto:      idCurto,
    grupo_id:      grupoId,
    criado_por:    userId || null,
    tipo:          'Gasto',
    categoria:     categoria || 'Outros',
    valor:         v,
    observacao:    observacao || '',
    carteira_nome: wallet.nome,
    pago:          true,
    data:          data || new Date().toISOString(),
  };
  // Pagamento de fatura e aporte = transferência, não consumo. Marca a flag pra
  // sair dos relatórios de gasto (migration 046). O saldo anda igual (abaixo).
  const ehTransferencia = debitoEhTransferencia({ categoria, movimentacao });
  let { data: tx, error } = await supabase.from('transacoes')
    .insert(ehTransferencia ? { ...base, transferencia: true } : base)
    .select().single();
  // Tolerante: se a coluna `transferencia` ainda não existe (046 não rodou),
  // insere sem ela — o filtro por categoria de fatura já cobre o caso.
  if (error && ehTransferencia && /transferencia/i.test(error.message || '')) {
    ({ data: tx, error } = await supabase.from('transacoes').insert(base).select().single());
  }
  if (error) throw error;

  await moverSaldo(wallet, -v);

  return { tx, conta: { id: wallet.id, nome: wallet.nome } };
}

// =============================================================================
// creditarConta — o INVERSO de debitarConta: soma o valor ao saldo da conta e
// registra uma transação de entrada (Recebimento).
//
// Usado no RESGATE de investimento — o dinheiro sai da aplicação e volta pra
// conta. Mesma mecânica por `carteira_nome` do débito.
//
// ⚠️ `transferencia: true` de propósito: resgatar NÃO é renda nova, é dinheiro
// que já era seu mudando de lugar. Sem essa marca, todo resgate entraria como
// "Recebimento" comum e inflaria a receita do mês nos relatórios e no resumo —
// a pessoa "ganharia" R$ 10.000 num mês em que só moveu a própria poupança.
// É a mesma razão pela qual pagamento de fatura é marcado assim.
// =============================================================================
async function creditarConta({ grupoId, walletId, valor, categoria, observacao, userId, data }) {
  const v = parseFloat(valor);
  if (!grupoId || !walletId || !v || v <= 0) return null;

  const { data: wallet } = await supabase.from('wallets')
    .select('id, nome, saldo').eq('id', walletId).eq('grupo_id', grupoId).maybeSingle();
  if (!wallet) throw new Error('Conta não encontrada');

  const base = {
    id_curto:      Math.random().toString(36).substring(2, 8).toUpperCase(),
    grupo_id:      grupoId,
    criado_por:    userId || null,
    tipo:          'Recebimento',
    categoria:     categoria || 'Investimentos',
    valor:         v,
    observacao:    observacao || '',
    carteira_nome: wallet.nome,
    pago:          true,
    data:          data || new Date().toISOString(),
  };

  let { data: tx, error } = await supabase.from('transacoes')
    .insert({ ...base, transferencia: true }).select().single();
  // Tolerante à migration 046 (coluna `transferencia`): sem ela, grava sem —
  // melhor o resgate existir do que falhar por causa da flag.
  if (error && /transferencia/i.test(error.message || '')) {
    ({ data: tx, error } = await supabase.from('transacoes').insert(base).select().single());
  }
  if (error) throw error;

  await moverSaldo(wallet, v);

  return { tx, conta: { id: wallet.id, nome: wallet.nome } };
}

// =============================================================================
// registrarTransferencia — grava UMA transação representando a transferência
// entre contas (marcada com transferencia=true pra ficar fora dos relatórios
// de gasto). NÃO mexe em saldo (quem chama já ajustou origem e destino).
// =============================================================================
async function registrarTransferencia({ grupoId, origemNome, destinoNome, valor, userId }) {
  const v = parseFloat(valor);
  if (!grupoId || !v || v <= 0) return null;

  const idCurto = Math.random().toString(36).substring(2, 8).toUpperCase();
  const base = {
    id_curto:      idCurto,
    grupo_id:      grupoId,
    criado_por:    userId || null,
    tipo:          'Transferência',
    categoria:     'Transferências',
    valor:         v,
    observacao:    `${origemNome} → ${destinoNome}`,
    carteira_nome: origemNome,
    pago:          true,
    data:          new Date().toISOString(),
  };
  let { data: tx, error } = await supabase.from('transacoes')
    .insert({ ...base, transferencia: true }).select().single();
  // Tolerante: se a coluna `transferencia` não existe (migration 046 não rodou),
  // grava sem ela (o tipo 'Transferência' já a mantém fora dos relatórios).
  if (error && /transferencia/i.test(error.message || '')) {
    ({ data: tx, error } = await supabase.from('transacoes').insert(base).select().single());
  }
  if (error) throw error;
  return tx;
}

// =============================================================================
// registrarFaturaExterna — registra uma parte da fatura paga POR FORA (por
// alguém cuja conta não está no painel — ex.: esposa/filho). É só informativo:
// NÃO mexe em saldo (o dinheiro não é do usuário e não há conta pra debitar) e
// fica FORA dos relatórios de gasto (transferencia=true). `carteira_nome` é
// null de propósito — não é uma conta real, então não vira conta-fantasma nem
// aparece no extrato de nenhuma conta. Quem pagou vai na observação.
// =============================================================================
async function registrarFaturaExterna({ grupoId, valor, observacao, userId }) {
  const v = parseFloat(valor);
  if (!grupoId || !v || v <= 0) return null;

  const idCurto = Math.random().toString(36).substring(2, 8).toUpperCase();
  const base = {
    id_curto:      idCurto,
    grupo_id:      grupoId,
    criado_por:    userId || null,
    tipo:          'Gasto',
    categoria:     CATEGORIA_FATURA,
    valor:         v,
    observacao:    observacao || 'Fatura (externo)',
    carteira_nome: null,   // não sai de nenhuma conta do usuário
    pago:          true,
    data:          new Date().toISOString(),
  };
  let { data: tx, error } = await supabase.from('transacoes')
    .insert({ ...base, transferencia: true }).select().single();
  // Tolerante à migration 046 (coluna transferencia): grava sem ela se faltar.
  if (error && /transferencia/i.test(error.message || '')) {
    ({ data: tx, error } = await supabase.from('transacoes').insert(base).select().single());
  }
  if (error) throw error;
  return { tx, externo: true };
}

module.exports = { debitoEhTransferencia, debitarConta, creditarConta, registrarTransferencia, registrarFaturaExterna };
