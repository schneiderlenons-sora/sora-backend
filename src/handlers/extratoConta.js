// =============================================================================
// EXTRATO DE UMA CONTA pelo WhatsApp: "extrato c6", "extrato do nubank empresa".
//
// ⚠️ Até dez/2026 toda frase com "extrato" ia pra FATURA, que só conhece
// cartões: quem tinha a conta "C6" e o cartão "C6 Crédito" recebia a fatura, e
// quem tinha duas contas Nubank recebia só a lista de cartões (relato do Tiago:
// "não reconhece minhas contas, apenas cartões de crédito").
// "fatura ..." e "extrato do cartão ..." continuam em faturaCartao.js.
// =============================================================================
const supabase = require('../db/supabase');
const { enviarBotaoLink } = require('../services/mensageiro');
const { formatar, moedaBaseDoGrupo } = require('../services/moeda');
const { diaDaTransacao } = require('../services/aPagarPeriodo');
const { ehTransferenciaDeContas, destinoDaTransferencia } = require('../services/transferenciaConta');

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://forsora.com';
const LIMITE = 15;
const chave = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * De qual carteira é o extrato? Nome inteiro citado no texto ganha (o mais
 * longo: "C6 Crédito" antes de "C6"); depois o resolvedor de sempre, primeiro
 * entre todas e, na dúvida conta × cartão, só entre as CONTAS.
 */
async function carteiraDoExtrato({ grupoId, termo, mensagem, carteiras }) {
  const { resolverCarteiraReal, detectarContaNoTexto } = require('./transacoes');
  const contas = carteiras.filter((c) => c.tipo !== 'Crédito');
  const texto = String(mensagem || '').replace(/[?!.,;:]+(?=\s|$)/g, ' ');
  const nome = (await detectarContaNoTexto(grupoId, texto, carteiras))
    || (await resolverCarteiraReal(grupoId, termo, carteiras))
    || (contas.length ? await resolverCarteiraReal(grupoId, termo, contas) : null);
  return carteiras.find((c) => c.nome === nome) || null;
}

/** Movimentações da conta, com a entrada das transferências que chegaram nela. */
function movimentosDaConta(txs, conta, carteiras) {
  return (txs || []).filter((t) => t.pago !== false && !t.arquivada_por).map((t) => {
    const valor = Number(t.valor_moeda ?? t.valor) || 0;
    const naConta = chave(t.carteira_nome) === chave(conta.nome);
    if (!ehTransferenciaDeContas(t)) return naConta ? { t, valor: t.tipo === 'Gasto' ? -valor : valor } : null;
    // Conta do banco: a movimentação real já vem de lá; somar esta repetiria.
    if (conta.of_conta_id) return null;
    if (naConta) return { t, valor: -valor };
    return destinoDaTransferencia(t.observacao, carteiras)?.id === conta.id ? { t, valor } : null;
  }).filter(Boolean);
}

async function enviarExtrato({ phone, grupoId, conta, carteiras, competencia }) {
  const mes = competencia || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
  const [y, m] = mes.split('-').map(Number);
  const fim = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  const ler = (q) => q.eq('grupo_id', grupoId).gte('data', `${mes}-01`).lt('data', fim).order('data', { ascending: false }).limit(1000);
  const cols = 'tipo, valor, valor_moeda, observacao, categoria, carteira_nome, data, pago, arquivada_por';
  const [proprias, transf] = await Promise.all([
    ler(supabase.from('transacoes').select(cols).eq('carteira_nome', conta.nome).neq('tipo', 'Transferência')),
    ler(supabase.from('transacoes').select(cols).eq('tipo', 'Transferência')),
  ]);
  if (proprias.error || transf.error) throw (proprias.error || transf.error);

  const movs = movimentosDaConta([...(proprias.data || []), ...(transf.data || [])], conta, carteiras)
    .sort((a, b) => String(b.t.data).localeCompare(String(a.t.data)));
  const baseMoeda = await moedaBaseDoGrupo(grupoId);
  const fmt = (v) => formatar(v, conta.moeda || baseMoeda);
  const entrou = movs.filter((x) => x.valor > 0).reduce((s, x) => s + x.valor, 0);
  const saiu = movs.filter((x) => x.valor < 0).reduce((s, x) => s - x.valor, 0);
  const dia = (t) => { const d = diaDaTransacao(t.data); return `${d.slice(8, 10)}/${d.slice(5, 7)}`; };

  let msg = `🏦 *Extrato ${conta.nome}* · ${String(m).padStart(2, '0')}/${y}\n\n`;
  msg += movs.length
    ? movs.slice(0, LIMITE).map(({ t, valor }) =>
      `${dia(t)} · ${String(t.observacao || t.categoria || 'lançamento').slice(0, 32)} ${valor < 0 ? '−' : '+'}${fmt(Math.abs(valor))}`).join('\n')
    : 'Nenhuma movimentação neste mês.';
  if (movs.length > LIMITE) msg += `\n_+${movs.length - LIMITE} no painel_`;
  if (movs.length) msg += `\n\n🟩 Entrou: ${fmt(entrou)}\n🟥 Saiu: ${fmt(saiu)}`;
  msg += `\n💰 *Saldo atual: ${fmt(conta.saldo || 0)}*`;
  await enviarBotaoLink(phone, { message: msg, label: 'Ver no painel', url: `${APP_URL}/contas-bancarias` });
}

module.exports = { carteiraDoExtrato, movimentosDaConta, enviarExtrato };
