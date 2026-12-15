// =====================================================================
// Quanto uma transação soma NA FATURA do cartão — fonte única da regra.
//
// BUG QUE ISTO CORRIGE (relatado por cliente Nubank, ago/2026): a fatura só
// sabia SOMAR. Todo crédito — estorno, cashback, "Crédito de parcelamento de
// compra" — era simplesmente DESCARTADO do cálculo, nunca subtraído. Um
// estorno de R$ 40 deixava a fatura da Sora R$ 40 maior que a do banco, pra
// sempre. O cliente conferia lançamento por lançamento todo mês.
//
// A regra estava copiada em SETE lugares (sync, rollover, card do cartão,
// limite comprometido, histórico, modal de detalhes e o card do dashboard),
// todos com `tipo === 'Gasto'` cravado. Agora a aritmética mora aqui e é
// espelhada FIELMENTE em `sora-frontend/lib/valor-fatura.ts` — mexeu num,
// mexa no outro e rode `npm run eval:valor-fatura` nos dois.
//
// ⚠️ A REGRA É DELIBERADAMENTE ESTREITA. Só abate quando a linha é
// `Recebimento` **E** `transferencia = true` **E** não é pagamento de fatura.
// Medido na base inteira antes de subir: ZERO linhas existentes mudam de
// valor. O que fica de fora de propósito são os `Recebimento` com
// `transferencia = false` em carteira de crédito (medidos: 1 "Salário" de
// R$ 300 lançado errado e 8 "📦 Importado" de OFX, um deles de R$ 2.129,45
// que tem cara de pagamento de fatura). Abater esse último seria contar duas
// vezes com `pagamentos_fatura` — é exatamente o erro que a condição evita.
// =====================================================================

const { ehPagamentoFatura } = require('./categorizar');

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * É a categoria do PAGAMENTO da fatura?
 *
 * Reforça o `ehPagamentoFatura` do catálogo: aquele compara a string EXATA
 * ('Fatura' / 'Fatura cartão'), então `'💳 Fatura'` devolvia **false**. Aqui
 * um falso negativo é caro — a linha viraria abatimento e a fatura cairia
 * indevidamente —, então tiramos emoji/acento antes de comparar.
 */
function ehPagamentoFaturaCat(categoria) {
  if (ehPagamentoFatura(categoria)) return true;
  const limpo = String(categoria || '')
    .normalize('NFD').replace(/\p{Diacritic}/gu, '')       // tira acento
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')                     // tira emoji e pontuação
    .toLowerCase().replace(/\s+/g, ' ').trim();
  return limpo === 'fatura' || limpo === 'fatura cartao';
}

// Pagamento da fatura reconhecido pela DESCRIÇÃO do banco, para quando a linha
// foi gravada com outra categoria (regra do cliente, "Outros", o "PAGTO.BOLETO"
// da Caixa). Morava em marcaDoBanco.js; veio pra cá pra ser UMA regra só.
//
// RELATO (Breno, 14/12/2026): o pagamento de R$ 1.240,34 do Mercado Pago,
// com a categoria "Pagamento Cartão de Credito" criada por ele, era contado
// como ESTORNO e zerava a soma da fatura seguinte ("A soma dos lançamentos
// abaixo é R$ 0,00" com R$ 370,92 de compras na tela). Medido na base: 47
// linhas em 7 grupos, todas pagamento de verdade (ver docs/claude/cartoes-faturas.md).
// ⚠️ FRASES INTEIRAS, nunca "pagamento" solto: "PAGAMENTO CASHBACK TAG" é
// consumo que voltou e tem de continuar abatendo.
const RE_PAGAMENTO = /pagamento\s+(da\s+|de\s+)?fatura|pagamento\s+recebido|obrigado\s+pelo\s+pagamento|pagamento\s+(com\s+saldo|on\s*-?\s*line|debito\s+automatico)|\bpagto\b|\bpgto\b/i;

function semAcento(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036F]/g, '');
}

/**
 * A linha é o PAGAMENTO de uma fatura (e não um estorno/crédito)?
 * Pela categoria OU pela descrição que o banco mandou. Fonte única: a soma da
 * fatura, a marcação do emissor (marcaDoBanco) e o registro em
 * `pagamentos_fatura` (faturaRollover) usam esta mesma regra — se uma delas
 * reconhecesse o pagamento e outra não, ele sairia da soma sem entrar como pago.
 */
function ehPagamentoDeFatura(t) {
  if (!t || t.tipo !== 'Recebimento') return false;
  return ehPagamentoFaturaCat(t.categoria) || ehPagamentoPelaDescricao(t);
}

/** Só a parte da DESCRIÇÃO (sem olhar a categoria). */
function ehPagamentoPelaDescricao(t) {
  return !!t && t.tipo === 'Recebimento' && RE_PAGAMENTO.test(semAcento(t.observacao));
}

/**
 * Quanto esta linha soma na fatura do ciclo.
 *
 *   compra (Gasto)              → +valor
 *   "Fatura anterior" (rollover)→ +valor   (é Gasto com transferencia=true)
 *   pagamento da fatura         →  0       (abate via `pagamentos_fatura`,
 *                                           contar aqui seria em dobro)
 *   estorno / cashback / crédito→ −valor
 *   qualquer outro Recebimento  →  0       (ver o aviso do topo)
 */
function valorNaFatura(t) {
  if (!t) return 0;

  // ⚠️ "Não considerar EM TUDO" (regra do usuário, migration 146) sai TAMBÉM da
  // fatura — é o que a tela promete: "sai das somas, da fatura e do saldo".
  //
  // ⚠️ O escopo 'fluxo' NÃO entra aqui, de propósito: ele tira a linha de
  // receita/despesa e a MANTÉM na fatura, que é exatamente o sentido de "só na
  // despesa/receita". Tratar os dois igual faria a fatura da Sora divergir da
  // do banco — o defeito que este arquivo inteiro existe pra evitar.
  if (t.ignorar_em === 'tudo') return 0;

  // ⚠️ NA MOEDA DO CARTÃO, não na do grupo (migration 168). Num grupo em dólar
  //    o cartão brasileiro guarda `valor` em dólar e o original em real em
  //    `valor_moeda` — e TUDO que a fatura compara (total publicado pelo banco,
  //    limite, pagamentos, parcelas previstas) está em real. Sem `valor_moeda`
  //    (todo cartão na moeda do grupo — hoje, a base inteira) é o `valor`.
  //    ⚠️ Quem busca transação pra somar fatura PRECISA pedir `valor_moeda`.
  const v = Math.abs(Number(t.valor_moeda ?? t.valor) || 0);

  if (t.tipo === 'Gasto') return v;
  if (t.tipo !== 'Recebimento') return 0;

  // Só crédito RECONHECIDO pelo sync abate. `transferencia` é a flag que o
  // normalize marca em pagamento de fatura E em crédito/estorno; sem ela a
  // linha é um recebimento comum que alguém lançou na carteira do cartão.
  if (t.transferencia !== true) return 0;

  if (ehPagamentoFaturaCat(t.categoria)) return 0;
  // ⚠️ Pela DESCRIÇÃO só na linha que VEIO DO BANCO (`of_tx_id`). É a mesma
  // linha que `registrarPagamentosDoOF` registra como pago: sai da soma E
  // entra como pagamento, e a fatura paga continua paga. Em cartão MANUAL
  // ninguém a registraria — medido (14/12/2026): um cartão manual com
  // "PAGTO.BOLETO" importado de OFX iria de R$ 1.828 pra R$ 9.875 em aberto.
  // Quem busca transação pra somar fatura PRECISA pedir `observacao` e `of_tx_id`.
  if (t.of_tx_id && ehPagamentoPelaDescricao(t)) return 0;
  return -v;
}

/** Soma a fatura de uma lista já filtrada pelo ciclo. Nunca devolve negativo. */
function somarFatura(transacoes) {
  const total = (transacoes || []).reduce((s, t) => s + valorNaFatura(t), 0);
  return Math.max(0, cent(total));
}

module.exports = { valorNaFatura, somarFatura, ehPagamentoFaturaCat, ehPagamentoDeFatura, ehPagamentoPelaDescricao, cent };
