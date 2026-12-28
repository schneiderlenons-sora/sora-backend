// =====================================================================
// Sincroniza um CONSENTIMENTO Celcoin (Polp v2) com a Sora.
//
//   conta        → wallets                 (of_conta_id)
//   cartão       → wallets tipo 'Crédito'  (+ limite/fechamento/vencimento/mínimo)
//   transação    → transacoes              (dedup por of_tx_id)
//   empréstimo   → dividas                 (dedup por of_id — migration 100)
//   financiamento→ dividas
//   investimento → investimentos           (dedup por of_id — migration 069)
//
// Doc destilada: docs/CELCOIN-API.md. Convive com o trilho Pluggy
// (services/polpSync.js) — quem decide é of_conexoes.provider.
//
// CUIDADOS QUE ESTE ARQUIVO IMPLEMENTA (cada um é um bug evitado):
//   1. Dinheiro vem como STRING em { amount, currency } → sempre parseFloat.
//   2. `null` é normal (balance/identification/product/limits antes da 1ª sync);
//      distinguimos "não sincronizado" (null) de "zero" (0).
//   3. `limits[]` é ARRAY por linha de crédito → pegar LIMITE_CREDITO_TOTAL.
//   4. Cartão: usar `brazilian_amount` (BRL), não `amount` (moeda original).
//   5. Não importar lançamento futuro: conta usa
//      completed_authorised_payment_type=LANCAMENTO_FUTURO; cartão usa data > hoje
//      (parcela a vencer viraria "gasto em 2027").
//   6. `transaction_type=PAGAMENTO_FATURA` é transferência, não gasto.
//   7. Percentual/taxa vêm em DOIS formatos na doc (1.0 e 100 pra "100% do CDI")
//      → normalizamos em pct().
//   8. `dividas.taxa_juros` é % ao MÊS e o CET da Celcoin é ANUAL → convertemos.
// =====================================================================
const crypto   = require('crypto');
const supabase = require('../db/supabase');
const celcoin  = require('./polpCelcoin');
const { ehAnuidadeDoCartao } = require('./anuidade');
const {
  normalizarMoeda, MOEDAS, moedaBaseDoGrupo, taxasParaBase, taxaEntre, camposTransacao, totalDeSaldosNaBase,
  formatar,
} = require('./moeda');
const {
  categorizarDescricao, mapearCategoriaPluggy, CATEGORIA_FATURA, CATEGORIA_ESTORNO,
  ehPagamentoFaturaDescricao, ehMovimentoInvestimento,
} = require('./categorizar');
const { cicloPorCompetencia, competenciaAtual, hojeSP } = require('./cicloFatura');
const { valorNaFatura } = require('./valorFatura');
const { registrarPagamentosDoOF } = require('./faturaRollover');
const { gravarParcelasPrevistas } = require('./parcelasPrevistas');
const { faturaConferidaPeloLimite, usadosDoLimite } = require('./marcaDoBanco');
const { salvarFaturas, faturasDoCartao, competenciaDoSimulado } = require('./faturasBanco');
const { planejarDedupReprocesso } = require('./dedupReprocesso');
const { nomeDaContaOf, conexaoEmpresarial } = require('./nomeContaOf');
const titularConta = require('./titularConta');
const { espelharDoConsentimento } = require('./espelhoContaEmpresa');
const { filtrarPorCorte } = require('./importarDesde');
const { escolherCarteiraOrfa } = require('./adocaoCarteiraOf');
const { unbilledForaDoLimite } = require('./unbilledForaDoLimite');

const PROVIDER = 'polp-celcoin';
const idCurto = () => Math.random().toString(36).substring(2, 8).toUpperCase();

// ── Helpers de valor ────────────────────────────────────────────────────────

/**
 * Valor monetário da Celcoin → number. Aceita { amount, currency }, string ou
 * número. Devolve `null` quando não há dado (≠ 0), pra não gravar "saldo zero"
 * quando o recurso simplesmente ainda não sincronizou.
 */
function money(v) {
  if (v == null) return null;
  const bruto = typeof v === 'object' ? v.amount : v;
  if (bruto == null || bruto === '') return null;
  const n = parseFloat(String(bruto).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
const money0 = (v) => money(v) ?? 0;
const moeda  = (v) => (v && typeof v === 'object' && v.currency) || 'BRL';
// Igual ao de cima, mas devolve null quando o campo não veio — quem decide o
// que fazer com a ausência é `moedaDoSaldo`, não este helper.
const moedaCrua = (v) => (v && typeof v === 'object' && v.currency) || null;
const cent   = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Percentual/taxa da Celcoin → % (base 100).
 * A doc é AMBÍGUA: descreve `post_fixed_indexer_percentage` como
 * "1.000000 = 100% do CDI" mas a tabela de exemplos usa "100 para 100% do CDI";
 * idem `pre_fixed_rate` ("0.150000 = 15%" vs "16.76" pra 16,76%).
 * Regra: valor ≤ 2 é fração (×100); acima disso já está em %.
 */
function pct(v) {
  const n = money(v);
  if (n == null) return null;
  const abs = Math.abs(n);
  if (abs === 0) return 0;
  return abs <= 2 ? cent(n * 100) : cent(n);
}

/** CET anual (0.29 = 29% a.a.) → taxa mensal equivalente em % (juros compostos). */
function cetParaMensal(cet) {
  const anual = money(cet);
  if (anual == null || anual <= 0) return null;
  // Mesma ambiguidade do pct(): 0.29 = 29% a.a.; 29 já é 29%.
  const frac = Math.abs(anual) <= 2 ? Math.abs(anual) : Math.abs(anual) / 100;
  const mensal = (Math.pow(1 + frac, 1 / 12) - 1) * 100;
  return Number.isFinite(mensal) ? Math.round(mensal * 10000) / 10000 : null;
}

const ymd = (d) => (d ? String(d).slice(0, 10) : null);

/** Dia do mês 1..31 de uma data ISO (migration 068 libera até 31). */
function diaDoMes(iso) {
  const s = ymd(iso);
  if (!s) return null;
  const d = Number(s.slice(8, 10));
  return d >= 1 && d <= 31 ? d : null;
}

/**
 * Soma `n` meses a uma data ISO, com CLAMP no último dia do mês e teto opcional.
 *
 * ⚠️ CLAMP, NÃO ROLLOVER. `new Date(2026, 0, 31)` + 1 mês vira 03/03 no JS,
 * porque 31/02 não existe e a data "transborda". Parcela que vence dia 31
 * vence em 28/02 — é a mesma regra que o ciclo de fatura e o vencimento de
 * dívida já seguem, e ela existe porque 10 cartões da base fecham 29/30/31.
 *
 * `teto` é o último vencimento do contrato: a próxima parcela nunca pode cair
 * depois da última: se a contagem de pagas passar do total (o emissor erra
 * isso, e antecipação inflaciona), o resultado seria uma data inventada anos
 * à frente.
 */
function somaMeses(inicio, n, teto) {
  // Validação sem regex de propósito: a data vem do emissor e só interessa
  // que ela seja YYYY-MM-DD parseável.
  const iso = String(inicio || '').slice(0, 10);
  if (iso.length !== 10 || Number.isNaN(Date.parse(iso))) return null;
  const meses = Number(n);
  if (!Number.isFinite(meses) || meses < 0) return null;

  const Y = Number(iso.slice(0, 4));
  const M = Number(iso.slice(5, 7)) - 1 + meses;
  const dia = Number(iso.slice(8, 10));
  const ano = Y + Math.floor(M / 12);
  const mes = ((M % 12) + 12) % 12;
  const ultimo = new Date(Date.UTC(ano, mes + 1, 0)).getUTCDate();
  const d = String(Math.min(dia, ultimo)).padStart(2, '0');
  const out = `${ano}-${String(mes + 1).padStart(2, '0')}-${d}`;

  return teto && out > teto ? teto : out;
}

/**
 * Índices das parcelas JÁ QUITADAS, lidos de `payments.releases[]`.
 *
 * ⚠️ O FORMATO NÃO ESTÁ NA DOC — foi medido no payload real. `instalmentId`
 * é o ÍNDICE da parcela (base 0) CONCATENADO com o `paymentId`:
 *
 *   instalmentId "3569fdee3e-2180-…"  =  índice 35  +  paymentId "69fdee3e-2180-…"
 *
 * Por isso o índice sai tirando o `paymentId` do fim, e não pegando os
 * dígitos da frente: o uuid começa com dígito com frequência, e "0" seguido
 * de "69fdee24…" leria como índice 69. Se o sufixo não casar, a release é
 * IGNORADA — formato desconhecido não vira palpite.
 *
 * Um mesmo pagamento pode quitar várias parcelas (medido: um `paymentId`
 * aparecendo em 3 releases, índices 17, 18 e 19), daí o Set.
 */
function indicesPagos(releases) {
  const fora = new Set();
  for (const r of releases || []) {
    const id = String((r && r.instalmentId) || "");
    const pid = String((r && r.paymentId) || "");
    if (!id || !pid || !id.endsWith(pid)) continue;
    const prefixo = id.slice(0, id.length - pid.length);
    if (!prefixo.length || prefixo.length > 4) continue;
    let digitos = true;
    for (const ch of prefixo) if (ch < "0" || ch > "9") digitos = false;
    if (!digitos) continue;
    fora.add(Number(prefixo));
  }
  return fora;
}

/**
 * Vencimento da PRÓXIMA parcela em aberto.
 *
 * ⚠️ NÃO É `primeira + quantidade de pagas`. Essa foi a versão que subiu
 * errada e anunciou "próxima parcela em 214 dias": ela assume que as pagas
 * são as N PRIMEIRAS, e não são. Quem antecipa no Nubank amortiza pelo FIM —
 * medido nesta conta, um contrato de 36 parcelas com 8 pagas tinha os índices
 * 0, 1 e 30..35 quitados. A próxima é a de índice 2, não a de índice 8.
 *
 * A regra certa é o MENOR índice que ninguém pagou.
 *
 * Sem release nenhuma devolve null: aí o painel volta a derivar do calendário,
 * que é o comportamento de sempre. Melhor não afirmar do que afirmar errado.
 */
function proximaParcelaAberta(releases, primeira, total, ultima) {
  if (!primeira) return null;
  const pagos = indicesPagos(releases);
  if (!pagos.size) return null;
  let i = 0;
  while (pagos.has(i)) i += 1;
  const limite = Number(total) || 0;
  if (limite && i >= limite) return null;   // não sobrou parcela em aberto
  return somaMeses(primeira, i, ultima);
}

// ── Categoria: taxonomia Celcoin → categorias da Sora (v3) ──────────────────
// A descrição da transação decide primeiro (pega marca BR: iFood, Netflix…);
// este mapa entra como 2ª opção, e é bem mais preciso que adivinhar.
const MAPA_CATEGORIA_CELCOIN = {
  // Receitas
  INCOME_SALARY: 'Salário', INCOME_RETIREMENT_PENSION: 'Salário',
  INCOME_CONTRACTOR: 'Freelance', INCOME_GIG_ECONOMY: 'Freelance',
  INCOME_DIVIDENDS: 'Rendimentos', INCOME_INTEREST_EARNED: 'Rendimentos',
  INCOME_RENTAL: 'Aluguéis', INCOME_TAX_REFUND: 'Restituição de IR',
  // Transferências / investimento
  TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS: 'Investimentos',
  TRANSFER_IN_INVESTMENT_AND_RETIREMENT_FUNDS: 'Investimentos',
  TRANSFER_OUT_SAVINGS: 'Investimentos', TRANSFER_IN_SAVINGS: 'Investimentos',
  TRANSFER_OUT_WITHDRAWAL: 'Transferências',
  // Cartão / empréstimo
  LOAN_PAYMENTS_CREDIT_CARD_PAYMENT: CATEGORIA_FATURA,
  LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT: 'Empréstimos',
  LOAN_PAYMENTS_CAR_PAYMENT: 'Financiamento',
  LOAN_PAYMENTS_MORTGAGE_PAYMENT: 'Financiamento',
  // Tarifas
  BANK_FEES_ATM_FEES: 'Tarifas bancárias', BANK_FEES_OTHER_BANK_FEES: 'Tarifas bancárias',
  BANK_FEES_OVERDRAFT_FEES: 'Tarifas bancárias', BANK_FEES_INSUFFICIENT_FUNDS: 'Tarifas bancárias',
  BANK_FEES_INTEREST_CHARGE: 'Juros', BANK_FEES_LATE_FEES: 'Juros',
  BANK_FEES_FOREIGN_TRANSACTION_FEES: 'IOF',
  // Alimentação
  FOOD_AND_DRINK_GROCERIES: 'Supermercado', FOOD_AND_DRINK_RESTAURANT: 'Restaurante',
  FOOD_AND_DRINK_FAST_FOOD: 'Lanches', FOOD_AND_DRINK_COFFEE: 'Café',
  FOOD_AND_DRINK_BEER_WINE_AND_LIQUOR: 'Bares', FOOD_AND_DRINK: 'Alimentação',
  FOOD_AND_DRINK_OTHER_FOOD_AND_DRINK: 'Alimentação',
  // Transporte
  TRANSPORTATION_GAS: 'Combustível', TRANSPORTATION_PARKING: 'Estacionamento',
  TRANSPORTATION_TOLLS: 'Pedágio', TRANSPORTATION_TAXIS_AND_RIDE_SHARES: 'Uber',
  TRANSPORTATION_PUBLIC_TRANSIT: 'Ônibus', TRANSPORTATION: 'Transporte',
  // Saúde
  MEDICAL_PHARMACIES_AND_SUPPLEMENTS: 'Farmácia', MEDICAL_PRIMARY_CARE: 'Consultas',
  MEDICAL_DENTAL_CARE: 'Dentista', MEDICAL_VETERINARY_SERVICES: 'Pets',
  MEDICAL_EYE_CARE: 'Saúde', MEDICAL: 'Saúde',
  // Casa / contas
  RENT_AND_UTILITIES_RENT: 'Aluguel', RENT_AND_UTILITIES_GAS_AND_ELECTRICITY: 'Conta de Luz',
  RENT_AND_UTILITIES_WATER: 'Água', RENT_AND_UTILITIES_INTERNET_AND_CABLE: 'Internet',
  RENT_AND_UTILITIES_TELEPHONE: 'Celular', HOME_IMPROVEMENT_FURNITURE: 'Móveis',
  HOME_IMPROVEMENT: 'Manutenção',
  // Entretenimento / assinatura
  ENTERTAINMENT_TV_AND_MOVIES: 'Streaming', ENTERTAINMENT_MUSIC_AND_AUDIO: 'Streaming',
  ENTERTAINMENT_VIDEO_GAMES: 'Jogos', ENTERTAINMENT: 'Lazer',
  // Compras
  GENERAL_MERCHANDISE_ONLINE_MARKETPLACES: 'Encomendas',
  GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES: 'Roupas',
  GENERAL_MERCHANDISE_ELECTRONICS: 'Eletrônicos',
  GENERAL_MERCHANDISE_PET_SUPPLIES: 'Pets',
  GENERAL_MERCHANDISE_SUPERSTORES: 'Supermercado',
  GENERAL_MERCHANDISE: 'Compras',
  // Pessoal / serviços
  PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS: 'Academia',
  PERSONAL_CARE_HAIR_AND_BEAUTY: 'Salão de beleza',
  PERSONAL_CARE_LAUNDRY_AND_DRY_CLEANING: 'Lavanderia',
  GENERAL_SERVICES_EDUCATION: 'Educação', GENERAL_SERVICES_INSURANCE: 'Seguros',
  GENERAL_SERVICES_POSTAGE_AND_SHIPPING: 'Fretes',
  // Viagem / governo
  TRAVEL_FLIGHTS: 'Viagem', TRAVEL_LODGING: 'Hospedagem', TRAVEL: 'Viagem',
  GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT: 'Impostos',
  GOVERNMENT_AND_NON_PROFIT_DONATIONS: 'Doações',
};

// ⚠️ `ehGasto` NÃO é opcional na prática: sem ele o Pix enviado volta a
// receber a categoria de receita. Ver `ajustarPorDirecao`.
function categoriaDe(descricao, categoryRef, ehGasto) {
  const { ajustarPorDirecao } = require('./categorizar');
  return ajustarPorDirecao(categoriaBruta(descricao, categoryRef), ehGasto);
}

function categoriaBruta(descricao, categoryRef) {
  // 1) descrição (motor local — reconhece marca brasileira)
  const porDesc = categorizarDescricao(descricao);
  if (porDesc) return porDesc;
  // 2) taxonomia da Celcoin (exata, depois o pai)
  if (categoryRef) {
    if (MAPA_CATEGORIA_CELCOIN[categoryRef]) return MAPA_CATEGORIA_CELCOIN[categoryRef];
    const raiz = String(categoryRef).split('_')[0];
    if (MAPA_CATEGORIA_CELCOIN[raiz]) return MAPA_CATEGORIA_CELCOIN[raiz];
    // 3) último recurso: o mapa de keywords já existente (casa em inglês)
    const porKw = mapearCategoriaPluggy(String(categoryRef).replace(/_/g, ' '));
    if (porKw) return porKw;
  }
  return 'Outros';
}

// ── Normalização: CONTA ─────────────────────────────────────────────────────
const TIPO_CONTA = {
  CONTA_DEPOSITO_A_VISTA: 'Corrente',
  CONTA_POUPANCA: 'Poupança',
  CONTA_PAGAMENTO_PRE_PAGA: 'Corrente',
};

// ── De qual moeda é o saldo que estamos gravando ───────────────────────────
//
// ⚠️ QUEM MANDA É A MOEDA COLADA NO VALOR, não a do cadastro da conta.
// `saldo` sai de `available_amount` + `automatically_invested_amount`, e cada
// um vem como `{ amount, currency }` — a moeda ali DESCREVE aquele número.
// O campo do cadastro descreve a conta, e os dois podem discordar.
//
// Isso não é hipótese: em 06/09/2026 havia 6 carteiras marcadas USD na base,
// todas "Banco Inter", todas com extrato inequivocamente em real — "Pix
// enviado - Planeta Hamburger", "Crédito Evento B3 - Dividendos", "Aplicação
// - Mapfre Confianza". Pix e B3 não existem em dólar. Como o painel converte
// pelo campo, o saldo delas aparecia multiplicado pela cotação do dólar.
// Apareceram depois de 0e592fb (03/09), o commit que passou a gravar a moeda
// do banco — antes dele a base inteira era BRL.
//
// ⚠️ O `identification` É LEGADO. A doc da Celcoin (accounts__show): "Campos
// de identification (subtype, currency, etc.) estão na RAIZ. O objeto
// identification é legado." Era o único lido aqui — mesma armadilha que já
// custou os investimentos (`product` aninhado, no CLAUDE.md). Agora a raiz
// vem antes, e o legado só como último recurso.
//
// ⚠️ Sem `bal` não há saldo pra rotular (`saldo` sai null), então o campo do
// cadastro só decide quando não há valor nenhum em jogo.
function moedaDoSaldo(acc, ident, bal) {
  const doValor = bal && (moedaCrua(bal.available_amount) || moedaCrua(bal.automatically_invested_amount));
  const daRaiz  = (acc && acc.currency) || null;
  const legado  = (ident && ident.currency) || null;
  const cadastro = daRaiz || legado;
  if (doValor) {
    if (cadastro && String(cadastro).toUpperCase() !== String(doValor).toUpperCase()) {
      console.warn('[of] conta %s: cadastro diz %s, o saldo vem em %s — vale o do saldo.',
        (acc && acc.id), cadastro, doValor);
    }
    return doValor;
  }
  return cadastro || 'BRL';
}

function normalizeConta(acc, instituicao) {
  const ident = acc.identification || {};
  const bal   = acc.balance || null;
  const over  = acc.overdraft_limit || null;
  const tipo  = TIPO_CONTA[ident.type || acc.type] || 'Corrente';

  // Nome: a conta não tem "nome" no Open Finance — montamos com o banco + tipo.
  //
  // ⚠️ `brand_name` VEM VAZIO em parte das contas, e aí a carteira nascia
  // chamada literalmente "Banco" (medido: 4 carteiras assim, com 779
  // transações — virou relato de cliente). O consentimento SABE de que
  // instituição se trata (`of_conexoes.instituicao`), então ela entra como
  // 2º recurso; "Banco" só sobra quando nem isso existe.
  const banco = (acc.brand_name || instituicao || 'Banco').toString().trim();
  const sufixo = tipo === 'Poupança' ? ' Poupança' : '';
  const nome = `${banco}${sufixo}`.slice(0, 60);

  // ── SALDO = disponível + APLICAÇÃO AUTOMÁTICA ─────────────────────────────
  //
  // ⚠️ A doc da Celcoin diz que `available_amount` "não inclui cheque especial,
  // investimentos automáticos nem reservas de saldo". Bancos como o Itaú jogam
  // quase todo o saldo numa aplicação automática que volta sozinha quando o
  // cliente gasta — então `available_amount` fica quase zerado e NÃO é o saldo
  // que ele vê no app.
  //
  // MEDIDO na conta de um cliente (diagnóstico ?foco=saldo):
  //     available_amount ............... R$     1,00   ← era só isto que entrava
  //     automatically_invested_amount .. R$ 2.541,17
  //     app do Itaú mostrava ........... R$ 2.541,12
  // O painel exibia R$ 1,00 e ele abriu chamado dizendo que o saldo estava
  // errado. Estava: o dinheiro existia, só não era somado.
  //
  // ⚠️ NÃO DUPLICA COM A ABA INVESTIMENTOS — conferido na mesma conta: as 11
  // posições importadas (CDBs, fundos, Tesouro) não incluem a aplicação
  // automática. Ela é produto DA CONTA, e por isso vem em `balance` e não pela
  // API de investimentos.
  //
  // `blocked_amount` continua FORA: bloqueado não é gastável.
  //
  // ⚠️⚠️ MAS TEM EMISSOR QUE NÃO CUMPRE O CONTRATO. O Mercado Pago manda O
  // MESMO DINHEIRO nos dois campos, e aí a soma DOBRA o saldo do cliente:
  // painel R$ 4.414,32 contra R$ 2.207,16 no app. A aritmética não deixa outra
  // leitura — se `disponível + aplicado = 4.414,32` e o certo é exatamente
  // metade, então os dois campos valem 2.207,16 cada.
  //
  // O sinal é a IGUALDADE AO CENTAVO. Em conta de pagamento (o MP é uma) o
  // saldo inteiro rende, então os dois campos coincidirem é ESTRUTURAL, não
  // coincidência. E quando for coincidência de verdade, o erro é pro lado
  // seguro: mostra o disponível, que é o comportamento de antes — nunca
  // dinheiro que o cliente não tem.
  const disponivel = bal ? money(bal.available_amount) : null;
  const aplicado   = bal ? money(bal.automatically_invested_amount) : null;
  const dobrado = disponivel != null && aplicado != null
    && cent(disponivel) === cent(aplicado) && cent(aplicado) !== 0;
  const somaAplicado = dobrado ? 0 : (aplicado || 0);
  // `null` só quando NADA veio — senão uma conta sem aplicação automática
  // apareceria como "ainda não sincronizada".
  const saldo = (disponivel == null && aplicado == null)
    ? null
    : cent((disponivel || 0) + somaAplicado);

  return {
    externalId: String(acc.id),
    nome,
    tipo,
    saldo,                                 // null = ainda não sincronizado
    moeda: moedaDoSaldo(acc, ident, bal),
    extras: {
      // Cheque especial contratado (a Sora já tem esse conceito — migration 094).
      cheque_especial: over ? money(over.overdraft_contracted_limit) : null,
      // Quanto do saldo está aplicado. A tela usa pra explicar "dos quais R$ X
      // aplicados", em vez de o número simplesmente mudar sem motivo aparente.
      saldo_aplicado: aplicado,
    },
    sincronizado: !!bal,
  };
}

// ── Normalização: CAIXINHA (saldo reservado) ────────────────────────────────
//
// "Caixinhas" do Nubank e cofrinhos afins. Esse dinheiro **não está** no saldo
// da conta: a doc de `GET /accounts/{id}` diz que `balance.available_amount`
// "não inclui cheque especial, investimentos automáticos nem reservas de
// saldo". Então somar a caixinha à parte NÃO duplica — pelo contrário, sem
// isso o dinheiro não aparecia em lugar nenhum do painel.
//
// ⚠️ `available_amount` é um **ARRAY**, não um valor. A doc descreve "saldos
// disponíveis na reserva", cada item `{ amount, currency, remuneration? }` —
// ler `available_amount.amount` direto devolveria `undefined` e a caixinha
// entraria zerada. Somamos todos os itens.
//
// ⚠️ `amount` vem como STRING com 2 a 4 casas ("1000.0400"). `money()` já
// converte; o `cent()` no fim é que impede a quarta casa de virar centavo
// fantasma na soma.
function normalizeCaixinha(r, ofContaId) {
  // O id estável é `reserved_identification` (UUID no Open Finance). O campo
  // `id` é "identificador INTERNO da reserva" na Polp — não serve como chave
  // de dedup entre syncs.
  const externalId = r.reserved_identification || (r.id != null ? String(r.id) : null);
  if (!externalId) return null;

  const itens = Array.isArray(r.available_amount)
    ? r.available_amount
    : (r.available_amount ? [r.available_amount] : []);

  const saldo = cent(itens.reduce((s, a) => s + (money(a) ?? 0), 0));

  // A remuneração fica em cada item; pegamos a primeira que existir (uma
  // caixinha rende de um jeito só — múltiplos itens são moedas/faixas).
  const rem = (itens.find((a) => a && a.remuneration) || {}).remuneration || null;

  return {
    externalId: String(externalId),
    of_conta_id: ofContaId ? String(ofContaId) : null,
    // `reserved_name` é null quando o usuário não nomeou a reserva.
    nome: (r.reserved_name || 'Caixinha').toString().trim().slice(0, 120),
    tipo: 'caixinha',
    saldo,
    moeda: (itens.find((a) => a && a.currency) || {}).currency || 'BRL',
    indexador: rem && rem.indexer ? String(rem.indexer).replace(/_/g, ' ') : null,
    indexador_pct: rem ? pct(rem.post_fixed_indexer_percentage) : null,
    taxa_pre: rem ? pct(rem.pre_fixed_rate) : null,
    rate_type: (rem && rem.rate_type) || null,
    periodicidade: (rem && rem.rate_periodicity) || null,
    calculo: (rem && rem.calculation) || null,
    atualizado_em: r.updated_at || null,
  };
}

// ── Normalização: CARTÃO ────────────────────────────────────────────────────
const BANDEIRA = {
  VISA: 'Visa', MASTERCARD: 'Mastercard', ELO: 'Elo', HIPERCARD: 'Hipercard',
  AMERICAN_EXPRESS: 'Amex', DINERS_CLUB: 'Diners',
};

// ── LIMITE DO CARTÃO ───────────────────────────────────────────────────────
/**
 * VISÃO GERAL do grupo abaixo (`usoConhecido`, `limitePorModalidade`,
 * `tetoEfetivo` e `limiteTotalDoCartao`).
 *
 * Limite TOTAL do cartão. `limits[]` traz uma linha por modalidade
 * (CREDITO_A_VISTA, CREDITO_PARCELADO, SAQUE_*) e por consolidação
 * (CONSOLIDADO/INDIVIDUAL). O limite do cartão é o LIMITE_CREDITO_TOTAL;
 * preferimos CONSOLIDADO quando existe (é o teto do cartão inteiro).
 *
 * ⚠️ SEM `LIMITE_CREDITO_TOTAL` existe um SEGUNDO caminho, mas ele NÃO é "o
 * maior `limit_amount` que houver" — ver `limitePorModalidade` logo abaixo.
 *
 * O fallback antigo era esse "maior que houver", e produziu um número
 * claramente errado num Nubank real: o cartão mandou UMA única linha,
 * `LIMITE_CREDITO_MODALIDADE_OPERACAO` / `line_name: OUTROS` /
 * `line_name_additional_info: "Limite Nupay"`, com limite R$ 300,45. O painel
 * passou a exibir "limite R$ 300,45 · usado R$ 300,45 (100%)" num cartão cuja
 * fatura daquele mês foi R$ 2.293,71 — ou seja, uma sub-modalidade do NuPay
 * virou o teto do cartão inteiro.
 *
 * A regra que ficou no lugar dele é estreita e tem uma trava aritmética: o
 * candidato é recusado se for menor do que a fatura do próprio cartão. Preferir
 * "não sei" a um teto falso continua valendo — limite errado contamina a barra
 * de uso e o alerta de limite estourado.
 */

/**
 * Maior gasto CONHECIDO do cartão — a régua da trava anti-sublimite.
 *
 * ⚠️ NÃO usa `used_amount` de propósito. No caso do "Limite Nupay" ele vinha
 * IGUAL ao sublimite (300,45 usado de 300,45 de teto), então comparar um com o
 * outro não separa nada. Quem denuncia o sublimite é a FATURA, que vem de
 * outra fonte: as bills publicadas e a simulada.
 */
function usoConhecido(card, bills) {
  const vals = (Array.isArray(bills) ? bills : [])
    .map((b) => money(b && b.bill_total_amount))
    .filter((v) => v != null);
  // ⚠️ O `unbilled_amount` NÃO é a fatura (ver `faturaPorLimite`), mas É gasto
  // real: dinheiro que já ocupa limite e ainda não entrou em fatura nenhuma.
  // Como PISO da régua ele vale, e é o único piso que existe num cartão que o
  // emissor ainda não publicou fatura — justamente o caso mais comum logo
  // depois de conectar. Tirá-lo daqui fazia a trava recusar o limite desses
  // cartões por falta de régua, e o limite não aparecia.
  const unb = unbilledDoCartao(card);
  if (unb != null) vals.push(unb);
  const sim = faturaSimulada(card);          // legado, pra payload antigo
  if (sim != null) vals.push(sim);
  return vals.length ? Math.max(...vals) : null;
}

/**
 * Candidato quando o emissor NÃO publica `LIMITE_CREDITO_TOTAL`.
 *
 * Medido em ago/2026: dos 29 cartões de Open Finance da base, os 10 que estão
 * sob conexão Nubank não recebem NENHUMA linha `LIMITE_CREDITO_TOTAL` — só
 * `MODALIDADE_OPERACAO`. BRB, Inter, BTG e Mercado Pago mandam o total normal.
 * Recusar tudo que não fosse TOTAL deixava 72% dos cartões sem limite nenhum.
 *
 * Duas travas, e é a segunda que impede a volta do bug do NuPay:
 *  1. Todas as linhas de modalidade têm de CONCORDAR no teto. Se divergem, são
 *     sublimites de modalidades diferentes (saque, parcelado…) e nenhuma delas
 *     é o teto do cartão.
 *  2. O teto não pode ser MENOR do que o que já se gastou no cartão. Limite
 *     total abaixo da própria fatura é impossível — foi exatamente assim que o
 *     "Limite Nupay" de R$ 300,45 virou o teto de um cartão cuja fatura do mês
 *     era R$ 2.293,71.
 */
function limitePorModalidade(arr, usoRef, diag) {
  const anota = (motivo) => { if (diag) diag.motivo = motivo; return null; };

  const todasMods = arr.filter((l) => l && l.credit_line_limit_type === 'LIMITE_CREDITO_MODALIDADE_OPERACAO');
  if (!todasMods.length) return anota('nenhuma linha de modalidade em limits[]');
  // ⚠️ Modalidade que o cartão não tem (0 de 0) não vota no teto — ver
  // `modalidadeVazia`. O Mercado Pago manda duas linhas de saque zeradas, e
  // era só por causa delas que este cartão caía em "DISCORDAM do teto".
  const uteis = todasMods.filter((l) => !modalidadeVazia(l));
  const mods = uteis.length ? uteis : todasMods;

  const tetos = new Set(mods.map((l) => String(money(l.limit_amount))));
  if (tetos.size !== 1) {                               // trava 1
    return anota(`linhas de modalidade DISCORDAM do teto (${[...tetos].join(' × ')})`);
  }

  const teto = money(mods[0].limit_amount);
  if (teto == null || teto <= 0) return anota(`teto ausente ou <= 0 (${teto})`);
  // trava 2 — ⚠️ SEM RÉGUA TAMBÉM NÃO ADOTA (`usoRef == null`). Cartão sobre o
  // qual não sabemos nada do gasto é o caso mais cego; adotar ali reabriria o
  // bug do NuPay por outra porta.
  if (usoRef == null) return anota('sem régua de gasto conhecido pra conferir o teto');
  if (teto < usoRef) return anota(`teto ${teto} MENOR que o gasto conhecido ${usoRef} — impossível`);

  if (diag) diag.motivo = null;
  return mods[0];
}

/**
 * Qual dos dois tetos a pessoa REALMENTE tem.
 *
 * O banco manda os dois: `limit_amount` é o que ele CONCEDEU e
 * `customized_limit_amount` é o que o cliente DEIXOU ativo. Confirmado com a
 * titular de um Nubank real: o app dela mostra 10.050 concedidos e 6.050
 * configurados por ela.
 *
 * ⚠️ O desempate NÃO é preferência nossa — é o `available_amount` do próprio
 * banco. Vale o teto que satisfaz `teto − usado = disponível`, porque é ele
 * que faz a barra do painel bater com a tela do app. Nesse cartão:
 *    6.050,00 − 3.155,80 = 2.894,20  ✅ = available_amount
 *   10.050,00 − 3.155,80 = 6.894,20  ❌ mostraria R$ 4.000 de limite que ela
 *                                       não pode gastar — e erra pro lado que
 *                                       faz alguém passar o cartão achando que cabe.
 */
function tetoEfetivo(l, usado, disponivel) {
  const concedido   = money(l.limit_amount);
  const configurado = money(l.customized_limit_amount);
  if (disponivel != null && usado != null) {
    // Tolerância de R$ 1: o banco arredonda (mandou 2894.1976 pra 2894,20) e
    // os dois candidatos distam milhares, então não há como confundi-los.
    const bate = (v) => v != null && Math.abs((v - usado) - disponivel) <= 1;
    if (bate(configurado)) return configurado;
    if (bate(concedido))   return concedido;
  }
  return configurado ?? concedido;
}

function limiteTotalDoCartao(limits, usoRef = null) {
  // `respondeu` separa "o banco disse que não tem limite total" de "o banco
  // ainda não sincronizou os limites" (a doc avisa: `limits` pode vir null).
  // É o que permite LIMPAR um limite errado sem apagar um limite bom quando a
  // resposta simplesmente não veio — ver `extras` em normalizeCartao.
  const respondeu = Array.isArray(limits) && limits.length > 0;
  const arr = Array.isArray(limits) ? limits : [];
  const totais = arr.filter((l) => l && l.credit_line_limit_type === 'LIMITE_CREDITO_TOTAL');
  // `motivo` explica a RECUSA no diagnóstico. Sem ele, "limite não veio" era
  // indistinguível de "limite recusado por trava" e a investigação virava
  // adivinhação — foi o que aconteceu quando um Nubank sincronizou sem limite.
  const diag = { motivo: 'limits[] vazio ou ausente' };
  const escolhido =
    totais.find((l) => l.consolidation_type === 'CONSOLIDADO') ||
    totais[0] ||
    limitePorModalidade(arr, usoRef, diag) ||
    null;
  if (totais.length) diag.motivo = null;
  if (!escolhido) return { limite: null, usado: null, disponivel: null, respondeu, motivo: diag.motivo, usoRef };
  const usado = money(escolhido.used_amount);
  const disponivel = money(escolhido.available_amount);
  return {
    limite: tetoEfetivo(escolhido, usado, disponivel),
    usado,
    disponivel,
    respondeu,
  };
}

/** Total já pago numa fatura (soma de payments[]). */
function pagoDaFatura(bill) {
  return cent((bill && Array.isArray(bill.payments) ? bill.payments : [])
    .reduce((s, p) => s + money0(p && p.amount !== undefined ? p.amount : p), 0));
}

/**
 * Fatura SIMULADA — o campo novo da Polp (ago/2026), que vale pra todos os
 * bancos: quanto a fatura EM ANDAMENTO daria se fechasse agora.
 *
 * É exatamente o número que faltava. Até aqui, no trilho Celcoin, a fatura em
 * aberto tinha de ser somada das transações do ciclo, porque o emissor só
 * publica `bill_total_amount` DEPOIS que a fatura fecha (ver CLAUDE.md). O
 * simulado resolve isso na fonte — e já vem líquido de pagamentos, então
 * também conserta o caso "paguei a fatura e o painel não atualizou".
 *
 * Procura em vários lugares porque a Polp ainda está estabilizando o contrato
 * e o campo pode vir na fatura OU no cartão. `null` = não veio; nada muda.
 */
function faturaSimulada(fonte) {
  if (!fonte || typeof fonte !== 'object') return null;
  const v = fonte.simulated_bill_total_amount != null
    ? fonte.simulated_bill_total_amount
    : (fonte.simulatedBillTotalAmount != null ? fonte.simulatedBillTotalAmount : null);
  const n = money(v);
  // Zero é resposta VÁLIDA (fatura quitada) — só descarta o que não veio.
  return n == null ? null : Math.max(0, n);
}

/**
 * Fatura em curso pelo campo NOVO da Celcoin — `unbilled_amount`.
 *
 * ⚠️ BREAKING CHANGE DA POLP EM 24/08/2026: `simulated_bill_total_amount` foi
 * REMOVIDO da raiz do cartão (e das faturas — sumiu de todos os 35 docs). No
 * lugar, cada item de `limits[]` ganhou `unbilled_amount`, definido como "soma
 * do `brazilian_amount` das transações com `bill_id` null e `bill_post_date`
 * posterior a `bill_closing_date + 1 mês`, filtradas pelo
 * `identification_number` daquele limite".
 *
 * Ou seja: o valor deixou de ser do CARTÃO e passou a ser por PLÁSTICO
 * (titular, adicional, virtual). Sem esta função o `faturaSimulada` devolveria
 * null pra todo mundo e a fonte nº 2 do `faturaVista` morreria calada — o
 * painel cairia no fallback de somar transações, que é justamente o que erra
 * quando falta lançamento.
 *
 * ⚠️ SOMA POR `identification_number` DISTINTO, não linha a linha. O mesmo
 * plástico aparece em mais de uma linha de `limits[]` (uma por modalidade), e
 * somar cada linha contaria o mesmo cartão duas vezes — no cartão medido são
 * duas linhas idênticas por plástico. Linhas sem `identification_number`
 * colapsam numa chave só, pra nunca inflar.
 *
 * ⚠️ `null` ≠ `0`. A doc diz que o campo vem null quando o cartão não tem
 * fatura com data de fechamento; virar R$ 0,00 ali é a mentira de "fatura
 * zerada" que já custou um diagnóstico inteiro. Só devolve número quando ao
 * menos uma linha respondeu.
 *
 * ⚠️⚠️ A SOMA É PROVISÓRIA — A PRÓPRIA POLP DESACONSELHA (25/08/2026).
 *
 * Resposta deles, textual: "não recomendamos assumir que a soma de todos os
 * unbilled_amount das linhas seja necessariamente o valor correto do cartão
 * como um todo, justamente por causa desses sub-limites". E completam que não
 * recebem do banco, de forma clara, o limite total do cartão, e que ainda
 * estão ajustando como interpretar essas linhas "para evitar somar linhas que
 * podem representar limites específicos e acabar duplicando ou distorcendo o
 * unbilled_amount".
 *
 * POR QUE A SOMA CONTINUA AQUI ASSIM MESMO: nos dois cartões que hoje fecham
 * no centavo com o app do banco (um Nubank e um Mercado Pago), só UMA linha
 * tem `unbilled_amount` diferente de zero — a soma nunca chega a somar nada de
 * fato. Trocar a regra agora seria calibrá-la no cartão que NÃO fecha e
 * arriscar os dois que fecham.
 *
 * O caso que expõe o problema (Nubank final 3456): duas modalidades reais,
 * "saque nacional e internacional" (unbilled 108,76) e "Limite Pix no Crédito"
 * (unbilled 2.036,49 com teto de 204,34 — dez vezes o próprio limite da
 * linha). Somando dá 2.145,25, e a fatura do banco exigiria 2.342,17. Ali a
 * regra de ouro nem roda, porque `usadoDoCartao` recusa quando as linhas
 * divergem no `used_amount`.
 *
 * PENDENTE: a Polp vai voltar com a interpretação correta. Quando vier,
 * trocar esta agregação — e conferir os DOIS cartões que já fecham antes de
 * subir, não só o que está errado.
 */
/**
 * `used_amount` do CARTÃO, lido DIRETO de `limits[]`.
 *
 * ⚠️ POR QUE NÃO REUSAR O `usado` QUE SAI DO `limiteTotalDoCartao`: aquele vem
 * da linha que venceu a disputa do TETO, e adotar um teto é decisão de
 * EXIBIÇÃO (não mostrar limite falso — ver o caso do "Limite Nupay"). O
 * `used_amount` é um FATO do banco. Amarrar um no outro deixou o Mercado Pago
 * SEM FATURA: como o teto dele é recusado pela trava, `usado` vinha null, a
 * regra de ouro não rodava, e a fatura caía na soma das transações — que sai a
 * menos quando há parcelamento. Medido: 1.925,68 contra 2.325,30 do banco.
 *
 * ⚠️ SÓ DEVOLVE QUANDO TODAS AS LINHAS CONCORDAM. Nos payloads reais o
 * `used_amount` vem IGUAL em toda linha de `limits[]` — é do cartão inteiro,
 * não da modalidade. Quando divergem não há como saber qual é o do cartão, e
 * escolher uma produz o absurdo que apareceu na tela de um cliente: "limite
 * R$ 4.750 · usado R$ 4.836,77", com o teto de uma linha e o usado de outra.
 * Preferir não calcular a calcular errado.
 */
/**
 * MODALIDADE QUE O CARTÃO NÃO TEM — a linha vazia de `limits[]`.
 *
 * CASO REAL (Mercado Pago, 12/09/2026) medido no payload VIVO. O emissor manda
 * TRÊS linhas, todas `MODALIDADE_OPERACAO` e todas do mesmo plástico (4430):
 *
 *     SAQUE_CREDITO_EXTERIOR   limite      0,00   usado      0,00
 *     SAQUE_CREDITO_BRASIL     limite      0,00   usado      0,00
 *     CREDITO_A_VISTA          limite  2.900,00   usado    655,93
 *
 * As duas de saque são modalidades que o cliente NÃO CONTRATOU: "usou 0 de 0"
 * não informa nada. Mas elas DERRUBAVAM as duas regras que exigem consenso:
 *
 *   · `usadoDoCartao` via {0, 0, 655.93} → discordam → null → a REGRA DE OURO
 *     não roda → `saldoFatura` null → e aí o golpe: `patchSaldo` do
 *     `upsertWallet` não grava `null`, então `wallets.saldo` ficava com o
 *     valor de um sync ANTIGO. PARA SEMPRE. A tela exibia R$ 4.274,85 (uma
 *     fatura de agosto, já paga) onde o banco cobrava R$ 689,23.
 *   · `limitePorModalidade` via tetos {0, 2900} → "DISCORDAM do teto" → o
 *     cartão não tinha limite usado nenhum, e por isso nem o
 *     `simuladoEhOLimiteUsado` do `faturaVista` conseguia barrar o fóssil.
 *
 * Medido na base: 9 cartões de OF nesse estado, R$ 11.346,27 exibidos por
 * valores que a API não confirma mais — SETE deles Mercado Pago.
 *
 * ⚠️ A PROVA de que a linha sobrevivente é a do cartão é a aritmética do
 * próprio banco: 2.900,00 − 655,93 = 2.244,07 = `available_amount`. É o mesmo
 * teste que `tetoEfetivo` já usa pra desempatar limite × customizado.
 * E o 655,93 bate AO CENTAVO com a nossa soma auditável do ciclo aberto.
 *
 * ⚠️ NÃO DESCARTA LINHA QUE CARREGA INFORMAÇÃO. Exige os três zeros (teto,
 * usado e o `unbilled_amount`, quando vem). Sem a cláusula do unbilled eu
 * jogaria fora o subtraendo da regra de ouro num cartão que informasse
 * `unbilled` numa linha de teto zero — e a fatura sairia MAIOR que a do banco,
 * que é o bug do Banco Inter ao contrário.
 *
 * ⚠️ `null` NÃO É ZERO. Campo ausente é "não sei", e `money()` devolve null;
 * tratá-lo como 0 apagaria a linha boa de um emissor que simplesmente não
 * manda o teto por modalidade.
 */
function modalidadeVazia(l) {
  if (!l) return true;
  if (money(l.limit_amount) !== 0) return false;
  if (money(l.used_amount) !== 0) return false;
  const unb = money(l.unbilled_amount != null ? l.unbilled_amount : l.unbilledAmount);
  return unb == null || unb === 0;
}

/**
 * Tira as modalidades vazias de `limits[]`.
 *
 * ⚠️ SE SOBRAR NADA, DEVOLVE O ORIGINAL. Cartão cujas linhas são TODAS vazias
 * tem de continuar decidindo exatamente como decidia antes desta função — o
 * filtro existe pra restaurar um consenso que o ruído derrubava, nunca pra
 * criar um caminho novo onde não havia dado nenhum.
 */
function semModalidadeVazia(arr) {
  const todas = (arr || []).filter(Boolean);
  const uteis = todas.filter((l) => !modalidadeVazia(l));
  return uteis.length ? uteis : todas;
}
function usadoDoCartao(card) {
  const arr = semModalidadeVazia(Array.isArray(card && card.limits) ? card.limits : []);

  // Se o emissor publica a linha do CARTÃO INTEIRO, o `used_amount` dela é o do
  // cartão por definição — não precisa de consenso com as modalidades, que
  // podem legitimamente ter usados diferentes. Sem este ramo, todo cartão com
  // TOTAL + modalidades perderia a regra de ouro que já funciona hoje.
  const totais = arr.filter((l) => l && l.credit_line_limit_type === 'LIMITE_CREDITO_TOTAL');
  const doTotal = totais.find((l) => l.consolidation_type === 'CONSOLIDADO') || totais[0] || null;
  if (doTotal) {
    const v = money(doTotal.used_amount);
    if (v != null) return cent(v);
  }

  const vals = arr.map((l) => money(l && l.used_amount)).filter((v) => v != null);
  if (!vals.length) return null;
  return new Set(vals.map((v) => cent(v))).size === 1 ? cent(vals[0]) : null;
}

function unbilledDoCartao(card) {
  const arr = semModalidadeVazia(Array.isArray(card && card.limits) ? card.limits : []);

  // ⚠️ `LIMITE_CREDITO_TOTAL` **NÃO É A LINHA DO CARTÃO INTEIRO** — ela vem UMA
  // POR PLÁSTICO. Esta função assumia o contrário e ESCOLHIA uma delas, o que
  // descartava o `unbilled` dos outros plásticos.
  //
  // CASO REAL (Nubank, 12/09/2026) medido no payload VIVO. Duas linhas TOTAL,
  // as duas `CONSOLIDADO`:
  //
  //     plástico 4351 → unbilled_amount      0,00   ← o `.find()` pegava ESTA
  //     plástico 6967 → unbilled_amount    733,82   ← e jogava fora esta
  //
  // O resultado era 0 — e com `unbilled = 0` a regra de ouro degenera:
  // `used − 0` devolve o limite usado inteiro. A Sora mostrava R$ 1.618,18 (o
  // limite usado) onde o banco cobrava R$ 884,36. Com o valor certo a conta
  // fecha AO CENTAVO:  1.618,18 − 733,82 = 884,36.
  //
  // ⚠️ A ASSIMETRIA COM `usadoDoCartao` É REAL E É O PONTO DA FUNÇÃO. O
  // `used_amount` vem IGUAL em todas as linhas (é consolidado do cartão), então
  // lá se ESCOLHE uma. O `unbilled_amount` VARIA por plástico, então aqui se
  // SOMA — uma leitura por plástico, nunca a mesma duas vezes. Somar as 6
  // linhas deste payload daria 733,82 × 3 = 2.201,46 e a fatura sairia
  // NEGATIVA.
  //
  // ⚠️ E isto também elimina a dependência de ORDEM que o ramo antigo queria
  // evitar: agrupando por plástico, a ordem em que o emissor manda as linhas
  // deixa de importar.
  const somaPorPlastico = (linhas) => {
    const porPlastico = new Map();
    for (const l of linhas) {
      if (!l) continue;
      const v = money(l.unbilled_amount != null ? l.unbilled_amount : l.unbilledAmount);
      if (v == null) continue;
      const chave = l.identification_number != null ? String(l.identification_number) : '__sem_id';
      // A mesma linha repetida em `INDIVIDUAL` e `CONSOLIDADO` é o MESMO
      // dinheiro — uma leitura por plástico.
      if (!porPlastico.has(chave)) porPlastico.set(chave, v);
    }
    if (!porPlastico.size) return null;
    const total = [...porPlastico.values()].reduce((s, v) => s + v, 0);
    return Math.max(0, cent(total));
  };

  // As linhas TOTAL, quando existem, são a visão mais confiável — mas ainda POR
  // PLÁSTICO. Sem elas, vale qualquer linha que traga o campo.
  const totais = arr.filter((l) => l && l.credit_line_limit_type === 'LIMITE_CREDITO_TOTAL');
  return somaPorPlastico(totais.length ? totais : arr);
}

/**
 * Fatura em ABERTO = a de vencimento mais próximo que ainda NÃO passou.
 *
 * ⚠️ NÃO tem fallback pra "a mais recente". Isso era um bug caro: o `List Bills`
 * do emissor só publica a fatura DEPOIS que ela fecha (bug conhecido da Polp —
 * ver CLAUDE.md), então no meio do ciclo a lista termina na fatura PASSADA.
 * Com fallback, essa fatura já vencida virava `of_bill_atual`, e a tela somava
 * as compras dela + as compras do ciclo novo como se fossem uma fatura só.
 * Medido numa conta real: R$ 3.143,75 (fatura de julho, já paga) + R$ 1.870,24
 * (ciclo de agosto) = R$ 5.013,99 exibidos onde o banco mostrava R$ 3.423,57.
 *
 * Sem fatura publicada, o certo é devolver `null` e deixar o valor vir do
 * LIMITE USADO (regra de ouro) — não fingir que uma fatura fechada é a atual.
 */
function escolherFaturaAberta(bills, hoje) {
  const arr = (Array.isArray(bills) ? bills : []).filter((b) => b && b.due_date);
  if (!arr.length) return null;
  const ordenadas = arr.slice().sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)));
  return ordenadas.find((b) => ymd(b.due_date) >= hoje) || null;
}

/** Fatura mais recente publicada — serve pras DATAS (dia de fechamento e de
 *  vencimento mudam pouco), nunca pro VALOR da fatura atual. */
function ultimaFaturaPublicada(bills) {
  const arr = (Array.isArray(bills) ? bills : []).filter((b) => b && b.due_date);
  if (!arr.length) return null;
  return arr.slice().sort((a, b) => String(a.due_date).localeCompare(String(b.due_date))).pop();
}

/**
 * Dia do mês MAIS FREQUENTE entre as faturas conhecidas (fechamento ou
 * vencimento, conforme `campo`).
 *
 * PROBLEMA REAL que isto corrige: `dia_fechamento`/`dia_vencimento` vinham de
 * UMA fatura só — a mais recente (aberta, ou a última publicada quando não há
 * aberta). O Mercado Pago NUNCA publica fatura em aberto (documentado no
 * CLAUDE.md — "List Bills para no mês passado, já pago"), então cartão MP
 * sempre caía no caminho frágil: se aquela ÚNICA fatura fechou num dia
 * deslocado (fim de semana, feriado, atraso do banco), o app inteiro herdava
 * a anomalia como se fosse a regra — e o dia podia MUDAR de sync pra sync,
 * conforme qual fatura calhasse de ser "a mais recente" na hora.
 *
 * Medido numa conta real: o app do Mercado Pago mostra fechamento dia 8; o
 * painel mostrou 12 (puxado de uma única fatura) e, num sync anterior com
 * outro dia isolado, o ciclo ficou curto demais e sumiu uma transação real
 * (05/08) da tela de detalhes do cartão.
 *
 * A moda (dia que mais se repete) filtra o desvio pontual. Empate desempata
 * pela ocorrência mais recente — `bills` vem em ordem DESC de vencimento
 * (doc da Polp), então a primeira ocorrência de um dia já é a mais nova.
 */
/**
 * ⚠️ A moda considera só as faturas RECENTES (`JANELA_MODA`), não a história
 * toda. Quando o banco MUDA o dia de fechamento/vencimento — e o Mercado Pago
 * muda —, a moda de 12 faturas antigas continua vencendo a realidade por meses,
 * e o painel fica preso na data velha (caso real: painel 12/17, app 8/14).
 *
 * A janela é de 6 e não de 2 de propósito: com poucas faturas, UMA anomalia
 * (fechamento adiado por feriado) empata com a regra e o desempate por
 * recência elegeria justamente a anomalia — que é o bug que a moda veio
 * corrigir. Com 6, a anomalia perde; com uma mudança real, ela vira maioria em
 * ~3 ciclos. Se não houver faturas recentes com o campo, cai pra lista toda.
 */
const JANELA_MODA = 6;

function recentes(bills, campo) {
  // Ordena SEMPRE (não confia na ordem que a API mandou): o desempate por
  // recência depende de o índice 0 ser mesmo a fatura mais nova.
  return (Array.isArray(bills) ? bills : [])
    .filter((b) => b && b[campo] && b.due_date)
    .sort((a, b) => String(b.due_date).localeCompare(String(a.due_date)))
    .slice(0, JANELA_MODA);
}

function diaMaisFrequente(bills, campo) {
  const janela = recentes(bills, campo);
  const arr = janela.length ? janela : (Array.isArray(bills) ? bills : []);
  const cont = new Map(); // dia → { n, pos: índice da 1ª ocorrência }
  arr.forEach((b, i) => {
    const d = diaDoMes(b && b[campo]);
    if (d == null) return;
    if (!cont.has(d)) cont.set(d, { n: 0, pos: i });
    cont.get(d).n += 1;
  });
  if (!cont.size) return null;
  let melhor = null;
  for (const [d, { n, pos }] of cont) {
    if (!melhor || n > melhor.n || (n === melhor.n && pos < melhor.pos)) melhor = { d, n, pos };
  }
  return melhor.d;
}

/**
 * REGRA DE OURO da fatura de cartão (CLAUDE.md):
 *
 *     fatura = limite usado − parcelas a vencer
 *
 * O limite usado é o único número que o emissor mantém correto ANTES de a
 * fatura fechar. Ele inclui as parcelas futuras (que ocupam limite mas não estão
 * nesta fatura), então elas são descontadas — medidas nas transações com data no
 * FUTURO que a API manda, nunca projetadas (projetar já deu 6.379 onde o real
 * era 2.504).
 *
 * Somar as transações importadas NÃO resolve: as parcelas que compõem a fatura
 * aberta só chegam quando ela é publicada. Por isso a soma sai sempre a MENOS.
 *
 * ⚠️ ATÉ AGO/2026 ESTA REGRA NÃO FECHAVA no trilho Celcoin, e o CLAUDE.md
 * registrava isso como limitação: faltava um número confiável pras "parcelas a
 * vencer". Transação com data futura vinha ZERO (a Celcoin manda toda parcela
 * com a data da COMPRA) e o endpoint `parcelamentos` vinha duplicado. Sem
 * subtraendo, a fatura tinha de sair da soma das transações — que erra a menos.
 *
 * O `unbilled_amount` (breaking change de 24/08/2026) É esse subtraendo: por
 * definição da doc, "transações com `bill_id` null", ou seja, o que ocupa
 * limite e ainda NÃO está em fatura nenhuma. Medido no cartão da cliente:
 *
 *     used_amount 3.155,80 − unbilled_amount 1.381,16 = 1.774,64
 *
 * que é exatamente, no centavo, a fatura que o app do Nubank mostrava.
 */
function faturaPorLimite(usado, futuras) {
  if (usado == null) return null;
  return Math.max(0, cent(usado - (futuras || 0)));
}

/**
 * Fatura em aberto somada pelas TRANSAÇÕES — usada quando o banco ainda não
 * publicou o `bill_total_amount`, que é o normal ENQUANTO O CICLO NÃO FECHA
 * (o Mercado Pago manda 0/null o ciclo inteiro; era isso que deixava "R$ 0,00"
 * no painel com 26 compras já importadas).
 *
 * Preferimos o `bill_id`: a Celcoin marca em cada transação a fatura a que ela
 * pertence, então é o agrupamento EXATO do emissor — sem aritmética nossa.
 * Sem ele, cai no CICLO REAL de fechamento, a mesma conta do resto da Sora.
 *
 * Soma só GASTOS, igual ao painel e ao modal do cartão — assim o valor do card,
 * da lista por categoria e do WhatsApp é o MESMO número. Estorno/cashback não
 * abatem aqui (viram transferência); quando o ciclo fecha, o `bill_total_amount`
 * oficial do banco assume e corrige. `null` = não há como agrupar.
 */
function faturaPorTransacoes(normalizadas, crus, n, hoje) {
  const pares = [];
  normalizadas.forEach((norm, i) => { if (norm) pares.push({ norm, cru: crus[i] || {} }); });

  // 1. Exato: agrupamento do próprio emissor.
  // A soma é ASSINADA (services/valorFatura.js): compra soma, estorno/cashback
  // ABATE, pagamento de fatura é neutro. Antes só entrava `ehGasto` e todo
  // crédito era descartado — a fatura da Sora ficava maior que a do banco.
  const naFatura = (p) => valorNaFatura({
    tipo: p.norm.ehGasto ? 'Gasto' : 'Recebimento',
    valor: p.norm.valor,
    categoria: p.norm.categoria,
    transferencia: p.norm.transferencia,
  });

  const billId = n.faturaAberta && n.faturaAberta.billId;
  if (billId && pares.some((p) => String(p.cru.bill_id || '') === billId)) {
    n.fonteFatura = 'bill_id';
    return Math.max(0, cent(pares
      .filter((p) => String(p.cru.bill_id || '') === billId)
      .reduce((s, p) => s + naFatura(p), 0)));
  }
  n.fonteFatura = 'ciclo';

  // 2. Ciclo real de fechamento (precisa da data de fechamento do banco).
  const cartao = { dia_fechamento: n.extras.dia_fechamento, dia_vencimento: n.extras.dia_vencimento };
  if (!cartao.dia_fechamento) return null;
  const ciclo = cicloPorCompetencia(cartao, competenciaAtual(cartao, hoje));
  n.cicloLabel = ciclo.label;
  return Math.max(0, cent(pares
    .filter((p) => ymd(p.norm.data) >= ciclo.ini && ymd(p.norm.data) < ciclo.fimExcl)
    .reduce((s, p) => s + naFatura(p), 0)));
}

// ── Parcelamentos: detecção de duplicata + parcelas a vencer ────────────────
//
// CONTEXTO (suporte da Polp, ago/2026): o Open Finance NÃO tem identificador
// único da compra parcelada, então a Polp agrupa as parcelas por heurística
// (descrição + valor + data + nº de parcelas). No Nubank, parcelas da MESMA
// compra chegam com datas diferentes → a mesma compra virava DOIS
// parcelamentos. Eles aplicaram uma correção que resolve ~90% dos casos.
//
// Esta função existe pra MEDIR se a correção chegou, em vez de conferir JSON
// a olho: ela reagrupa por conta própria e diz quantas duplicatas sobraram.

/** Campos do parcelamento, tolerante a camelCase (doc) e snake_case. */
function normalizeParcelamento(p) {
  const g = (...ks) => { for (const k of ks) if (p && p[k] != null) return p[k]; return null; };
  const total = Number(g('totalInstallments', 'total_installments')) || 0;
  const achadas = Number(g('paidInstallments', 'paid_installments')) || 0;
  const ocorrencias = g('occurrences') || [];
  const nOcor = Array.isArray(ocorrencias) ? ocorrencias.length : 0;
  return {
    descricao: String(g('description') || '').trim(),
    valorParcela: Math.abs(money0(g('amount'))),
    totalParcelas: total,
    // ⚠️ NÃO é "pagas" — é quantas parcelas a Polp ENCONTROU (len(occurrences)).
    parcelasEncontradas: achadas || nOcor,
    ocorrencias: nOcor,
  };
}

/**
 * Assinatura da COMPRA (não da linha). Tira o marcador de parcela da descrição
 * ("HOTEIS.COM 12/12" → "HOTEIS.COM"), que é justamente o que faz duas linhas
 * da mesma compra parecerem compras diferentes.
 */
function assinaturaCompra(it) {
  const desc = it.descricao
    .normalize('NFD').replace(/\p{Diacritic}/gu, '')         // tira acento
    .toUpperCase()
    .replace(/\b\d{1,2}\s*\/\s*\d{1,2}\b/g, '')          // marcador "3/12"
    .replace(/\s+/g, ' ')
    .trim();
  return `${desc}|${it.valorParcela.toFixed(2)}|${it.totalParcelas}`;
}

/**
 * Analisa a lista de parcelamentos de um cartão.
 *
 * Devolve as DUAS leituras de "parcelas a vencer" porque elas divergem e só a
 * comparação com o app do banco decide qual vale:
 *   · `todas_restantes` = (total − encontradas) × valor — tudo que falta;
 *   · `fora_da_aberta`  = (total − encontradas − 1) × valor — desconta a
 *      parcela que já está caindo na fatura em aberto.
 *
 * Cada uma é calculada com a lista CRUA e com a DEDUPLICADA (mantendo, em cada
 * grupo, a linha com mais parcelas encontradas — a mais completa). Se a
 * correção da Polp chegou, `duplicatas` é 0 e as duas colunas se igualam.
 */
function analisarParcelamentos(lista) {
  const itens = (Array.isArray(lista) ? lista : []).map(normalizeParcelamento)
    .filter((it) => it.totalParcelas > 0 && it.valorParcela > 0);

  const grupos = new Map();
  for (const it of itens) {
    const k = assinaturaCompra(it);
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(it);
  }

  const duplicados = [];
  const deduplicado = [];
  for (const [chave, g] of grupos) {
    // Mais parcelas encontradas = leitura mais completa daquela compra.
    const melhor = g.slice().sort((a, b) => b.parcelasEncontradas - a.parcelasEncontradas)[0];
    deduplicado.push(melhor);
    if (g.length > 1) {
      duplicados.push({
        chave,
        linhas: g.length,
        descricoes: g.map((x) => x.descricao),
        parcelas_encontradas: g.map((x) => x.parcelasEncontradas),
        valor_parcela: melhor.valorParcela,
        total_parcelas: melhor.totalParcelas,
      });
    }
  }

  const somar = (arr, descontarAberta) => cent(arr.reduce((s, it) => {
    const restantes = Math.max(0, it.totalParcelas - it.parcelasEncontradas - (descontarAberta ? 1 : 0));
    return s + restantes * it.valorParcela;
  }, 0));

  return {
    parcelamentos: itens.length,
    compras_distintas: grupos.size,
    duplicatas: duplicados.length,          // 0 = correção da Polp chegou
    detalhe_duplicatas: duplicados,
    // Uma linha por compra. Serve pra CONFERIR a plausibilidade do agrupamento:
    // se todas as compras aparecem com exatamente 1 parcela restante, é sinal de
    // que `paidInstallments` está contando a parcela da fatura em aberto — e aí
    // "parcelas a vencer" não pode ser lido como (total − encontradas).
    detalhe: deduplicado.map((it) => ({
      descricao: it.descricao,
      valor_parcela: it.valorParcela,
      total: it.totalParcelas,
      encontradas: it.parcelasEncontradas,
      restantes: Math.max(0, it.totalParcelas - it.parcelasEncontradas),
    })),
    futuras: {
      cru:         { todas_restantes: somar(itens, false),       fora_da_aberta: somar(itens, true) },
      deduplicado: { todas_restantes: somar(deduplicado, false), fora_da_aberta: somar(deduplicado, true) },
    },
  };
}

/**
 * Nome do cartão: `"<Banco> Crédito"`.
 *
 * O emissor manda o nome COMERCIAL do produto — o Nubank chama de "gold" e
 * "platinum", o Itaú de "UNICLASS MULTIPLO BLACK PONTOS". Três problemas:
 * ninguém reconhece de relance de que banco é; dois cartões de bancos
 * diferentes podem se chamar igual ("gold"); e o casador de logo do painel
 * (`marcaDe`, em components/ui/IconeMarca.tsx) procura o nome do banco DENTRO
 * do nome da carteira — "gold" não casa com nada, "Nubank Crédito" casa com
 * `/brands/nubank.png`.
 *
 * É a MESMA regra que `normalizeConta` já usa há tempos ("Nubank", "Nubank
 * Poupança"); o cartão é que tinha ficado de fora.
 *
 * ⚠️ A instituição vem do CONSENTIMENTO (`of_conexoes.instituicao`), não do
 * payload do cartão: `brand_name` vem vazio em boa parte dos cartões, do mesmo
 * jeito que vinha nas contas. Sem instituição nenhuma, preserva o nome do
 * emissor — melhor "gold" do que "Cartão", que não identifica nada.
 */

// Palavras do nome do produto que NÃO distinguem um cartão de outro: bandeira
// e nível. Dois cartões do mesmo banco chamados "gold" e "platinum" não dizem
// nada ao dono; "Personnalité" e "Uniclass" dizem tudo.
//
// ⚠️ NÃO entram aqui: `prime`, `personnalite`, `uniclass`, `click`, `eqi`,
// `empresarial`, `corporativo`. Essas são SEGMENTOS do banco — jogar fora
// faria dois cartões diferentes virarem o mesmo nome.
const RUIDO_CARTAO = new Set([
  'visa', 'mastercard', 'master', 'mc', 'elo', 'amex', 'american', 'express',
  'hipercard', 'diners', 'gold', 'platinum', 'plat', 'black', 'classic',
  'classico', 'infinite', 'signature', 'internacional', 'nacional', 'standard',
  'multiplo', 'cartao', 'credito', 'pontos', 'basico', 'de', 'do', 'da',
  // 'of' e' o sufixo que NOS mesmos poriamos pra desempatar nome duplicado
  // ("Mercado Pago (OF)"). Sem isto ele vazava pro nome novo: "Mercado Pago OF".
  'of',
]);

// Sufixos de titularidade que o consentimento carrega e que não são o nome do
// banco: a instituição do Bradesco vem "Bradesco Pessoa Física", e o cartão
// sairia "Bradesco Pessoa Física Crédito".
const SUFIXO_INSTITUICAO = /\s+(pessoa\s+f[ií]sica|pessoa\s+jur[ií]dica|banking|s\.?a\.?|pf|pj)$/i;

const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');

/**
 * Caixa de exibição do pedaço distintivo, trabalhando no token ORIGINAL (com
 * acento) e não na versão normalizada usada pra comparar.
 *
 * ⚠️ Sigla curta fica em CAIXA ALTA: "Cartão EQI BLACK" tem de virar "BTG EQI",
 * não "BTG Eqi". Nome comprido em caixa alta vira Título ("PERSONNALITE" →
 * "Personnalite"), que é como a pessoa lê.
 */
function caixaDeExibicao(token) {
  if (token.length <= 3 && token === token.toUpperCase()) return token;
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/**
 * Nome do cartão: `"<Banco> <Produto>"`, ou `"<Banco> Crédito"` quando o
 * produto não distingue nada.
 *
 * O emissor manda o nome COMERCIAL — o Nubank chama de "gold" e "platinum", o
 * Itaú de "UNICLASS MULTIPLO BLACK PONTOS". Três problemas: ninguém reconhece
 * de que banco é; dois bancos diferentes usam o mesmo nome ("gold"); e o
 * casador de logo do painel (`marcaDe`, em components/ui/IconeMarca.tsx)
 * procura o nome do banco DENTRO do nome da carteira — "gold" não casa com
 * nada, "Nubank Crédito" casa com `/brands/nubank.png`.
 *
 * ⚠️ O PRODUTO SÓ SAI SE FOR RUÍDO. Medido nos cartões reais: três clientes
 * têm 2 ou 3 cartões Itaú, e jogar o produto fora faria todos virarem "Itaú
 * Crédito" — indistinguíveis para o dono E na lista de transações, que casa
 * por NOME. "Personnalité" e "Uniclass" ficam; "gold" e "VISA INFINITE" saem.
 *
 * ⚠️ A instituição vem do CONSENTIMENTO, não do payload do cartão:
 * `brand_name` vem vazio em boa parte deles, do mesmo jeito que vinha nas
 * contas. Sem instituição, preserva o nome do emissor — melhor "gold" do que
 * "Cartão", que não identifica nada.
 */
function nomeDoCartao(card, instituicao) {
  const ident = card.identification || {};
  const produtoCru = (ident.name || card.name || '').toString().trim();
  const banco = (instituicao || card.brand_name || '')
    .toString().trim().replace(SUFIXO_INSTITUICAO, '').trim();

  if (!banco) return produtoCru.slice(0, 60) || 'Cartão';

  // Tira do produto o que é ruído e o que repete o próprio banco ("Nubank
  // pessoal" viraria "Nubank Nubank pessoal").
  // Compara sem acento e em minúsculas, mas EXIBE o token original — senão
  // "Cartão EQI BLACK" viraria "Eqi" e a sigla se perde.
  const doBanco = new Set(semAcento(banco).toLowerCase().split(/\s+/));
  const distintivo = produtoCru
    .split(/[^\p{L}\p{N}]+/u)
    .filter((tok) => {
      const chave = semAcento(tok).toLowerCase();
      return chave && !RUIDO_CARTAO.has(chave) && !doBanco.has(chave);
    })
    .map(caixaDeExibicao).join(' ');

  return (distintivo ? `${banco} ${distintivo}` : `${banco} Crédito`).slice(0, 60);
}

function normalizeCartao(card, bills, hoje, instituicao) {
  const ident = card.identification || {};
  const nome = nomeDoCartao(card, instituicao);
  // ⚠️ `usoConhecido` é a régua da trava anti-sublimite (ver limitePorModalidade):
  // um teto menor do que a fatura do próprio cartão é impossível e não pode ser
  // adotado. Por isso o limite precisa das `bills`, não só de `card.limits`.
  const { limite, usado, disponivel, respondeu: limiteRespondeu } =
    limiteTotalDoCartao(card.limits, usoConhecido(card, bills));
  const aberta = escolherFaturaAberta(bills, hoje);
  // O VALOR só sai de uma fatura de fato aberta. A DATA (dia_fechamento/
  // dia_vencimento) usa a MODA entre as faturas conhecidas (diaMaisFrequente),
  // não uma fatura só — ver o porquê no comentário da função. `paraDatas`
  // segue existindo como fallback quando não há bills suficientes pra moda.
  const paraDatas = aberta || ultimaFaturaPublicada(bills);
  const diaFechamentoRecorrente = diaMaisFrequente(bills, 'bill_closing_date');
  const diaVencimentoRecorrente = diaMaisFrequente(bills, 'due_date');

  // Últimos 4 dígitos: pega o 1º método de pagamento (titular).
  const pm = Array.isArray(ident.payment_methods) ? ident.payment_methods[0] : null;
  const ultimos4 = pm && pm.identification_number
    ? String(pm.identification_number).replace(/\D/g, '').slice(-4) || null
    : null;

  // A FATURA vem do banco: total − o que já foi pago nela.
  const totalFatura = aberta ? money(aberta.bill_total_amount) : null;
  const publicadaRestante = totalFatura == null ? null : Math.max(0, cent(totalFatura - pagoDaFatura(aberta)));

  // ⭐ FATURA SIMULADA (campo novo da Polp, ago/2026) TEM PRIORIDADE.
  //
  // É o valor da fatura EM ANDAMENTO, já líquido de pagamentos. Resolve de uma
  // vez os dois furos que sobravam no trilho Celcoin:
  //   · o emissor só publica `bill_total_amount` depois que a fatura FECHA, e
  //     o Mercado Pago nunca publica a aberta — a tela tinha de somar as
  //     transações do ciclo, que sai a menos quando há parcelamento;
  //   · fatura paga continuava aparecendo cheia, porque o MP não manda
  //     `payments[]` e não havia o que descontar.
  //
  // Procuro na fatura aberta E no cartão: sem fatura publicada (o caso do MP)
  // só o cartão pode trazer. Ausente = `null` e tudo segue como antes.
  //
  // ⚠️ O `unbilled_amount` NÃO É A FATURA — é o SUBTRAENDO dela.
  //
  // Foi o erro que custou dois dias: eu li o breaking change de 24/08/2026,
  // troquei `simulated_bill_total_amount` por `unbilled_amount` e exibi o campo
  // novo direto, como se fosse o valor da fatura. Deu R$ 1.381,16 onde o banco
  // mostrava R$ 1.774,64.
  //
  // A doc define o campo como "soma das transações com `bill_id` null E
  // `bill_post_date` posterior a `bill_closing_date` + 1 mês". A cláusula do MÊS
  // é o que importa: sem ela o campo parece "o que está em aberto agora"; com
  // ela é "o que já está lançado para depois do próximo fechamento" — ou seja,
  // justamente a "parcela a vencer" que a REGRA DE OURO manda descontar:
  //
  //     fatura = used_amount − unbilled_amount
  //     3.155,80 − 1.381,16 = 1.774,64   ← o número do app do Nubank, no centavo
  //
  // `usado` sai de `limiteTotalDoCartao` (é card-level: vem igual em todas as
  // linhas de limits[]); o `unbilled` é POR PLÁSTICO e por isso é somado.
  // ⚠️ `unbilled_amount` É DERIVADO DAS TRANSAÇÕES. Emissor que não entrega
  // transação manda 0 — e aí `used − 0` devolve o LIMITE USADO INTEIRO como se
  // fosse a fatura. Medido no Banco Inter de um cliente: a Polp deu 4 transações
  // no cartão (1 no ciclo aberto), `unbilled_amount: 0`, e a regra de ouro deu
  // R$ 10.217,60 numa fatura que o banco cobrava em R$ 1.995,24. O consentimento
  // vinha `PARTIAL_SUCCESS` + `PARTIALLY_UNAVAILABLE_RESOURCES`. É falha de dado
  // da origem, não de conta — quem barra o valor absurdo é o
  // `simuladoEhOLimiteUsado` do `faturaVista`, e a tela cai no ciclo.
  const unbilled = unbilledDoCartao(card);
  // ⚠️ `usadoDoCartao` lê `used_amount` DIRETO de limits[], sem depender de o
  // teto ter sido adotado. Usar o `usado` do `limiteTotalDoCartao` amarrava a
  // fatura a uma decisão de exibição e deixava o Mercado Pago sem fatura.
  const usadoReal = usadoDoCartao(card);
  const simulada = (unbilled != null && usadoReal != null)
    ? faturaPorLimite(usadoReal, unbilled)
    // Sem um dos dois não dá pra aplicar a regra de ouro. O campo legado fica
    // de reserva pra payload antigo em cache; ausente = null e nada muda.
    : (faturaSimulada(aberta) ?? faturaSimulada(card));
  const faturaRestante = simulada != null ? simulada : publicadaRestante;

  return {
    externalId: String(card.id),
    nome,
    tipo: 'Crédito',
    // Convenção da Sora pro cartão: saldo negativo = fatura a pagar.
    // (O painel lê `Math.max(-saldo, 0)` como fatura do cartão OF.)
    saldoFatura: faturaRestante == null ? null : -faturaRestante,
    // Limite USADO informado pelo emissor — é a base da regra de ouro e o único
    // número correto enquanto a fatura não fecha. Guardado pra tela poder usar.
    limiteUsado: usado,
    limiteDisponivel: disponivel,
    extras: {
      limite,
      // ⭐ A Celcoin ENTREGA as datas — a Pluggy mandava balanceCloseDate null e
      // nos obrigava a pedir o fechamento na mão. A MODA entre as faturas
      // conhecidas é o dia recorrente de verdade; cai pra `paraDatas` (fatura
      // única) só quando não há bills suficientes pra calcular moda nenhuma —
      // zerar isso quando a fatura aberta ainda não foi publicada quebraria o
      // ciclo da tela inteira.
      dia_fechamento: diaFechamentoRecorrente ?? (paraDatas ? diaDoMes(paraDatas.bill_closing_date) : null),
      dia_vencimento: diaVencimentoRecorrente ?? (paraDatas ? diaDoMes(paraDatas.due_date) : null),
      bandeira: BANDEIRA[(card.credit_card_network || ident.credit_card_network || '').toString().toUpperCase()] || null,
      ultimos4,
      pagamento_minimo: aberta ? money(aberta.bill_minimum_amount) : null,
      // Qual fatura está em aberto (migration 101). Só quando ela EXISTE de
      // verdade: apontar pra uma fatura fechada fazia a tela somar as compras
      // dela junto com as do ciclo novo (R$ 5.013,99 no lugar de R$ 3.423,57).
      of_bill_atual: aberta ? String(aberta.id) : null,
      of_limite_usado: usado,
      // ⚠️ Marca que o banco RESPONDEU sobre limites. Não é coluna: o
      // `upsertWallet` lê e remove antes de gravar. Serve pra distinguir
      // "não tem limite total" (grava null, limpando um limite errado — o
      // caso do "Limite Nupay" de R$ 300,45 virando teto do cartão) de
      // "limits ainda não sincronizou" (a doc avisa que vem null), onde
      // apagar o limite bom seria pior.
      _limiteRespondeu: limiteRespondeu,
    },
    // Quanto a fatura simulada disse (ou `null`). Vai pro relatório do sync e
    // pro diagnóstico — é como a gente confere se o campo novo bate com o app
    // do banco sem ter de ler o JSON cru inteiro.
    faturaSimulada: simulada,
    faturaAberta: aberta
      ? {
          billId: String(aberta.id),
          total: totalFatura,
          pago: pagoDaFatura(aberta),
          restante: faturaRestante,
          simulada,
          fechamento: ymd(aberta.bill_closing_date),
          vencimento: ymd(aberta.due_date),
          parcelada: !!aberta.is_instalment,
        }
      // Sem fatura publicada (o caso do Mercado Pago) o simulado ainda vale:
      // é o único número do banco disponível pro ciclo em andamento.
      : (simulada != null
        ? { billId: null, total: null, pago: 0, restante: simulada, simulada, estimada: false, fonte: 'simulada' }
        : null),
  };
}

// ── Normalização: TRANSAÇÕES ────────────────────────────────────────────────

/**
 * Lançamentos que ainda NÃO são movimentação de verdade:
 *   LANCAMENTO_FUTURO     → agendado, não aconteceu (viraria despesa no futuro);
 *   TRANSACAO_PROCESSANDO → autorizada, ainda não efetivada. É a pré-autorização
 *     do maquininha/gateway: o emissor manda ela E depois a captura, com IDs
 *     diferentes e centavos diferentes (caso real: "PayU *ADI" R$139,99 e
 *     "PayU *ADIDAS" R$140,00 no mesmo segundo) — importar as duas inflava a
 *     fatura. Não se perde nada: quando efetiva, entra no sync seguinte.
 */
const NAO_EFETIVADA = new Set(['LANCAMENTO_FUTURO', 'TRANSACAO_PROCESSANDO']);
const efetivada = (tx) => !NAO_EFETIVADA.has(String(tx && tx.completed_authorised_payment_type || ''));

/** Transação de CONTA. Devolve `null` quando não deve ser importada. */
// Nomes que o banco manda como "descrição" mas não descrevem NADA — são o tipo
// da operação, não com quem ela foi feita. Medido numa conta real: 115 de 377
// transações tinham a descrição literal "Pix", e o cliente reclamou que não
// dava pra revisar categoria nenhuma ("não trazem para onde o pix foi feito").
const RE_DESC_GENERICA = /^\s*(?:pix|ted|doc|transfer[êe]ncia|transferencia|pagamento|dep[óo]sito|deposito|saque|d[ée]bito|debito|cr[ée]dito|credito|compra|boleto|tarifa|estorno|recebimento|envio)\s*$/i;

/** Só os dígitos, mascarado no meio: 12345678901 → •••.456.789-•• */
function documentoMascarado(doc) {
  const d = String(doc || '').replace(/\D/g, '');
  if (d.length === 11) return `•••.${d.slice(3, 6)}.${d.slice(6, 9)}-••`;      // CPF
  if (d.length === 14) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/••••-••`; // CNPJ
  return null;
}

/**
 * Descrição legível de uma transação de conta.
 *
 * ⚠️ A ORDEM É O BUG QUE ISTO CORRIGE. Antes era
 * `transaction_name || cp.alias || cp.name` — e como o banco manda
 * `transaction_name: "Pix"` em TODO pix, a contraparte NUNCA era usada, mesmo
 * quando existia (Netflix, iFood…). O nome genérico vencia o nome real.
 *
 * ⚠️ A doc avisa que `counterparty` só é enriquecida quando
 * `partie_cnpj_cpf` é **CNPJ**: pix pra pessoa física não tem nome, e nunca
 * vai ter. Pra esses, o melhor possível é o TIPO + o documento mascarado —
 * some o "Pix" solto e vira algo que dá pra reconhecer no extrato.
 */
function descricaoTx(tx) {
  const cp = tx.counterparty || {};
  const bruta = String(tx.transaction_name || '').trim();
  const generica = !bruta || RE_DESC_GENERICA.test(bruta);

  // Contraparte real vence — `alias` (nome fantasia, "Netflix") antes de
  // `name` (razão social, "NETFLIX ENTRETENIMENTO BRASIL LTDA.").
  const nome = String(cp.alias || cp.name || '').trim();
  if (nome) return generica && bruta ? `${bruta} · ${nome}` : nome;

  // Sem contraparte: a descrição do banco serve, desde que diga algo.
  if (!generica) return bruta;

  // Genérica e sem contraparte — monta o melhor identificador possível.
  const partes = [bruta || String(tx.type || '').replace(/_/g, ' ')].filter(Boolean);
  const extra = String(tx.type_additional_info || '').trim();
  if (extra && !RE_DESC_GENERICA.test(extra)) partes.push(extra);
  else {
    const doc = documentoMascarado(tx.partie_cnpj_cpf);
    if (doc) partes.push(doc);
  }
  return partes.join(' · ').slice(0, 200) || 'Transação';
}

/**
 * Pix de terceiro que o banco chamou de "entre contas próprias": o nome da
 * pessoa/empresa na descrição não tem palavra-chave e o mapa da Celcoin cai em
 * "Transferências" — e essa CATEGORIA sozinha já tira a linha das somas
 * (resumoTransacoes.ehTransferencia). A linha corrigida precisa CONTAR.
 */
function categoriaDeTerceiro(categoria, deTerceiro, ehGasto) {
  if (!deTerceiro || categoria !== 'Transferências') return categoria;
  return ehGasto ? require('./categorizar').ajustarPorDirecao('PIX', true) : 'Transferência recebida';
}

/**
 * @param ctx.titularHash  hash do CPF do titular (services/titularConta.js).
 *   Com ele, "entre contas próprias" de OUTRO documento vira Pix comum. Sem
 *   ele (ou em conexão de empresa), a regra antiga: confia no banco.
 */
function normalizeTxConta(tx, ctx = {}) {
  if (!efetivada(tx)) return null;

  const valor = money(tx.transaction_amount);
  if (valor == null) return null;
  const ehGasto = (tx.credit_debit_type || '').toString().toUpperCase() === 'DEBITO';
  const descricao = descricaoTx(tx);

  // Transferência entre contas próprias / aporte não é consumo.
  // ⚠️ O banco chama de "entre contas próprias" Pix de OUTRAS pessoas (caso do
  // dono, Mercado Pago, 22/12/2026): com o titular conhecido, documento
  // diferente → categoria de Pix comum por app (receita/gasto de verdade).
  const deTerceiro = titularConta.ehDeTerceiro(tx, ctx && ctx.titularHash);
  const ref = deTerceiro ? titularConta.refSemEngano(tx) : (tx.category_ref || '');

  // ⚠️ O `category_ref` NÃO pode ser a única prova de pagamento de fatura: o
  // Mercado Pago manda "Pagamento Cartão de crédito" SEM
  // LOAN_PAYMENTS_CREDIT_CARD_PAYMENT, e a linha caía como Gasto/Outros —
  // inflando o relatório e o gráfico por categoria em R$ 2.243,60 (caso real).
  // A fatura é paga uma vez e aparece nos DOIS lados; contar o pagamento como
  // gasto conta em dobro, porque cada compra dela já foi categorizada.
  // A detecção por descrição existia no trilho Pluggy e não tinha sido portada.
  const pagouFatura = ref === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
    || ehPagamentoFaturaDescricao(descricao, ref);

  // ⚠️ APLICAR/RESGATAR TAMBÉM NÃO É GASTO NEM RENDA — o dinheiro só muda de
  // bolso (conta → investimento). Medido antes de ligar: 264 aplicações
  // entravam como R$ 126.769 de DESPESA e 409 resgates como R$ 101.377 de
  // RECEITA. Quem usa Cofrinho do Inter ou CDB de liquidez diária tinha o
  // relatório inteiro distorcido — um cliente com 132 aplicações inflava os
  // dois lados a cada ciclo de entra-e-sai na mesma conta.
  //
  // ⚠️ Rendimento, dividendo e imposto NÃO entram aqui: esses mudam o
  // patrimônio de verdade e seguem como receita/despesa. Quem separa é o
  // `ehMovimentoInvestimento` (evals/movimentoInvestimento.eval.js).
  //
  // ⚠️ Só nesta função (CONTA). Não existe "aplicar" a partir de um cartão, e
  // marcar transferência em carteira de crédito mexeria no valor da fatura.
  const movInvestimento = ehMovimentoInvestimento(descricao, ref);

  const ehTransferencia = pagouFatura || movInvestimento
    || ref === 'TRANSFER_OUT_ACCOUNT_TRANSFER' || ref === 'TRANSFER_IN_ACCOUNT_TRANSFER';

  return {
    externalId: String(tx.id),
    ehGasto,
    valor: Math.abs(valor),
    descricao,
    // Movimentação de investimento MANTÉM a categoria descritiva
    // ("Investimentos" / "Resgate") em vez de virar "Transferências": a flag
    // já tira do cálculo, e achatar o rótulo faria a pessoa perder de vista
    // pra ONDE o dinheiro foi.
    categoria: ehTransferencia
      ? (pagouFatura ? CATEGORIA_FATURA
        : movInvestimento ? categoriaDe(descricao, ref, ehGasto)
        : 'Transferências')
      : categoriaDeTerceiro(categoriaDe(descricao, ref, ehGasto), deTerceiro, ehGasto),
    data: tx.transaction_date_time || tx.created_at,
    transferencia: ehTransferencia,
    card: null,
  };
}

// ── Parcelas do cartão: redistribuir pelos meses ────────────────────────────
//
// PROBLEMA (medido na conta de um cliente, ago/2026): a Celcoin manda as N
// parcelas de uma compra como N transações separadas, TODAS carimbadas com a
// data da COMPRA — não com a data em que cada parcela é cobrada. Uma compra de
// 03/08 em 12x virou 12 gastos de R$29,90 no dia 03/08. Medido nessa conta:
// 16 compras parceladas, 47 linhas, R$ 2.055,67 inflados no histórico e
// R$ 380,40 só no ciclo aberto.
//
// A defesa que existia era o `bill_id` (a fatura que o emissor vinculou à
// linha), mas ele quase nunca vem: 80 de 577 transações (14%) — e ZERO nas
// parcelas da fatura ainda não publicada, que é exatamente onde importa.
//
// Solução: ler o marcador "N/M" que o emissor põe na descrição e datar cada
// parcela em compra + (N−1) meses. A parcela do mês cai na fatura certa e as
// futuras ficam agendadas, aparecendo como previstas até a cobrança chegar.

/** Tira o marcador "3/12" do fim da descrição. */
function baseSemMarcador(descricao) {
  return String(descricao || '').trim().replace(/\s+\d{1,2}\/\d{1,2}$/, '').trim();
}

/** "Amazon Br Digital 3/12" → { base: 'Amazon Br Digital', n: 3, total: 12 } */
function parcelaDaDescricao(descricao) {
  const m = String(descricao || '').trim().match(/^(.*?)\s+(\d{1,2})\/(\d{1,2})$/);
  if (!m) return null;
  const n = Number(m[2]);
  const total = Number(m[3]);
  // total ≥ 2: "1/1" não é parcelamento. n ≤ total: descarta lixo tipo "13/12".
  if (!(n >= 1 && total >= 2 && n <= total)) return null;
  const base = m[1].trim();
  if (!base) return null;
  return { base, n, total };
}

/**
 * Número e total da parcela de uma transação de cartão.
 *
 * PREFERE os campos ESTRUTURADOS que a Celcoin manda (`charge_identificator` =
 * parcela atual, `charge_number` = total — docs/CELCOIN-API.md §5.2) e só cai
 * na descrição quando eles não vêm. Parse de texto é o último recurso: o
 * marcador depende de o emissor escrever "3/12" no nome, o que nem todo banco
 * faz e nenhum garante.
 */
function parcelaDaTx(tx, descricao) {
  const n = Number(tx && tx.charge_identificator);
  const total = Number(tx && tx.charge_number);
  if (Number.isInteger(n) && Number.isInteger(total) && total >= 2 && n >= 1 && n <= total) {
    const base = baseSemMarcador(descricao);
    if (base) return { base, n, total, fonte: 'campo' };
  }
  const p = parcelaDaDescricao(descricao);
  return p ? { ...p, fonte: 'descricao' } : null;
}

/**
 * `bill_post_date` — a data em que o EMISSOR lançou a compra na fatura.
 *
 * ⚠️ VALIDA DE VERDADE, e não é preciosismo: o Mercado Pago manda um
  * PLACEHOLDER nesse campo. Medido na primeira carga, 88 de 89 linhas de um
 * cartão real vieram com ano 0001 — e foram gravadas como `0001-01-01`, que
 * é pior que não ter nada: agrupar a fatura por essa data jogaria a linha
 * inteira pra fora de qualquer ciclo.
 *
 * Por isso o corte é por ANO PLAUSÍVEL, não por "parece uma data". Cartão de
 * crédito não tem lançamento antes de 2000, e o que vier fora disso é ruído
 * do emissor — devolve null e a linha volta a ser agrupada pela data da
 * compra, que é o comportamento de sempre.
 */
function dataDeLancamento(valor) {
  const d = String(valor || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const ano = Number(d.slice(0, 4));
  if (!(ano >= 2000 && ano <= 2100)) return null;
  return d;
}

/**
 * MÊS DE FATURAMENTO declarado pelo emissor (`bill_forecast_date`, AAAA-MM).
 *
 * ⚠️ SÓ COLETA (migration 162). Nenhum cálculo lê isto ainda — é o campo que a
 * doc da Celcoin descreve como "sempre preenchido, inclusive para parcelas
 * futuras e lançamentos agendados", ou seja, exatamente o que `cicloFatura` +
 * `bill_post_date` + as regras de borda reconstroem na mão hoje. Guardar
 * primeiro, medir contra a nossa reconstrução, e só então considerar trocar.
 *
 * ⚠️ Aceita 'AAAA-MM' e 'AAAA-MM-DD' (a doc diz AAAA-MM, mas payload real de
 * data costuma vir completo) e devolve sempre 'AAAA-MM'. A sentinela
 * '0001-01-01' que a Celcoin usa em data não lançada morre no teste do ano.
 */
function mesDeFaturamento(valor) {
  const s = String(valor || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(s)) return null;
  const ano = Number(s.slice(0, 4));
  const mes = Number(s.slice(5, 7));
  if (!(ano >= 2000 && ano <= 2100)) return null;
  if (!(mes >= 1 && mes <= 12)) return null;
  return s;
}

/**
 * Data em que a parcela N é cobrada = compra + (N−1) meses.
 * Clampa o dia em 28 e ancora ao meio-dia UTC — MESMA regra do parcelamento
 * manual (handlers/parcelas.js), pra compra parcelada digitada e importada
 * caírem no mesmo dia. Sem o clamp, compra dia 31 pularia de mês em fevereiro;
 * sem o meio-dia, o fuso viraria o dia (o painel usa America/Sao_Paulo).
 */
function dataDaParcela(dataCompra, n) {
  const d = new Date(dataCompra);
  if (Number.isNaN(d.getTime())) return null;
  // ⚠️ Dia no fuso de SÃO PAULO, nunca em UTC (regra do CLAUDE.md). Medido na
  // conta real: a compra foi 03/08 às 21h39 no Brasil, que em UTC já é 04/08 —
  // com getUTCDate() as 12 parcelas cairiam todas um dia pra frente.
  const [Y, M, D] = d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).split('-').map(Number);
  return new Date(Date.UTC(Y, (M - 1) + (n - 1), Math.min(D, 28), 12)).toISOString();
}

/**
 * Identificador do parcelamento. Tem de ser DETERMINÍSTICO: as parcelas podem
 * ser importadas em syncs diferentes e precisam cair no mesmo grupo (é ele que
 * faz o "excluir todas", a badge "3/12" e a exclusão da detecção de recorrência
 * funcionarem). Por isso é hash, não aleatório como no parcelamento manual.
 *
 * ⚠️ O valor entra ARREDONDADO AO REAL de propósito: o emissor manda a mesma
 * compra com centavos diferentes entre as parcelas (medido: 52,19 · 52,20 ·
 * 52,23), e usar centavo exato quebraria uma compra em vários grupos. O preço
 * disso é que duas compras distintas na mesma loja, no mesmo dia, com o mesmo
 * número de parcelas e valor próximo caem no mesmo grupo — é o mesmo limite
 * que a Polp relatou no algoritmo deles, e não há identificador de compra no
 * Open Finance pra resolver isso direito.
 *
 * Não entra identificador de cartão na chave: a transação de cartão da Celcoin
 * não publica um (docs §5.2) e o grupo já é sempre consultado dentro de um
 * `grupo_id`. Assim o hash também fica reproduzível fora do sync (backfill).
 */
function grupoDaParcela(base, total, valor, dataCompra) {
  const chave = [
    String(base || '').toUpperCase(),
    total,
    Math.round(Number(valor) || 0),
    String(dataCompra || '').slice(0, 10),
  ].join('|');
  return 'OF' + crypto.createHash('sha1').update(chave).digest('hex').slice(0, 10).toUpperCase();
}

/** Transação de CARTÃO. Devolve `null` quando não deve ser importada. */
function normalizeTxCartao(tx, hoje) {
  // Pré-autorização/agendamento não entra na fatura (ver NAO_EFETIVADA).
  if (!efetivada(tx)) return null;

  // ⚠️ brazilian_amount (BRL). `amount` é a moeda ORIGINAL (compra internacional).
  const valor = money(tx.brazilian_amount) ?? money(tx.amount);
  if (valor == null) return null;

  const tipoTx = (tx.transaction_type || '').toString().toUpperCase();
  const ehCredito = (tx.credit_debit_type || '').toString().toUpperCase() === 'CREDITO';
  const cp = tx.counterparty || {};
  const descricao = (tx.transaction_name || cp.alias || cp.name || '').toString();

  const dataCompra = tx.transaction_date_time || tx.bill_post_date;
  const jaEraFutura = !!(ymd(dataCompra) && ymd(dataCompra) > hoje);
  const p = parcelaDaTx(tx, descricao);

  // Redistribui a parcela pelo mês em que ela é cobrada. Só quando a data crua
  // NÃO é futura: se o emissor já datou a parcela lá na frente (é o que o
  // trilho Pluggy faz), deslocar de novo dobraria o salto.
  let data = dataCompra;
  let redistribuida = false;
  // ⚠️ ANUIDADE fica na data em que veio: o banco cobra uma por mês, com a data
  // do próprio mês (ver services/anuidade.js).
  const cobrancaMensal = !!(p && p.n > 1 && ehAnuidadeDoCartao(descricao, tx.fee_type));
  if (p && p.n > 1 && !jaEraFutura && !cobrancaMensal) {
    const d = dataDaParcela(dataCompra, p.n);
    if (d) { data = d; redistribuida = true; }
  }

  // Futura e NÃO redistribuída por nós → continua fora, como sempre foi.
  //
  // A diferença entre os dois casos é a JANELA DO SYNC (90 dias, filtrada por
  // transaction_date_time):
  //   · linha que o emissor JÁ datou no futuro (ex.: "HOTEIS.COM 12/12" em
  //     2027) segue sendo devolvida em todo sync — quando a data chegar, ela
  //     entra sozinha. Não precisa (nem deve) ser importada antes.
  //   · linha que redistribuímos carrega a data da COMPRA. Uma compra em 12x
  //     sai da janela de 90 dias em ~3 meses, então as parcelas 5 a 12 NUNCA
  //     seriam importadas se esperássemos a data delas chegar. Ou entra agora,
  //     ou se perde.
  if (!redistribuida && ymd(data) && ymd(data) > hoje) return null;

  // ⚠️ PAGAMENTO DE FATURA e CRÉDITO/ESTORNO são coisas DIFERENTES e não podem
  // sair com a mesma cara — era o que acontecia (tudo virava categoria
  // 'Fatura'), e por isso "Crédito de parcelamento de compra" aparecia como
  // pagamento de fatura e o estorno não abatia nada:
  //   · pagamento da fatura → NEUTRO na fatura (abate via `pagamentos_fatura`;
  //     somar aqui contaria em dobro);
  //   · estorno/cashback/crédito de parcelamento → ABATE a fatura (é consumo
  //     que voltou; devolve limite também).
  // Quem lê essa diferença é `services/valorFatura.js`, pela dupla
  // `transferencia = true` + categoria.
  // ⚠️ `ehPagamentoNoCartao` é EXCLUSIVO desta função (transações de CARTÃO).
  //
  // BUG REAL, e o mais caro que este arquivo já teve: o Nubank descreve o
  // pagamento da fatura como **"Pagamento recebido"** — sem a palavra "fatura"
  // nem "cartão". O `ehPagamentoFaturaDescricao` (compartilhado com as contas)
  // exige as duas palavras juntas, de propósito, então não casava. A linha caía
  // em `creditoAjuste` → categoria Reembolso → e ABATIA a fatura.
  //
  // Efeito medido na conta do relato: um pagamento de R$ 2.293,71 entrando como
  // abatimento derrubava a soma do ciclo pra −R$ 2.256,09. É exatamente o
  // sintoma que o cliente descreveu — a fatura do app MENOR que a do banco.
  //
  // Por que não pôr "pagamento recebido" no regex compartilhado: numa CONTA
  // bancária "Pagamento recebido" é uma receita de verdade (alguém te pagou), e
  // marcá-la como transferência a apagaria do dashboard. Aqui é seguro porque
  // um CRÉDITO num cartão de crédito com essa descrição só pode ser a quitação
  // da fatura — cartão não recebe salário.
  // ⚠️ CADA BANCO TEM A SUA FRASE, e nenhuma delas diz "fatura".
  // Medido na base (1.037 créditos em carteira de cartão): 12 pagamentos de
  // fatura entravam como estorno, R$ 35.516,30 abatendo fatura que já tinha
  // sido paga por fora. A prova de que são quitação e não crédito: o valor
  // BATE com o total de uma fatura publicada pelo banco —
  //   · "PAGAMENTO DEBITO AUTOMATICO" (Itaú) ....... 4x, R$ 30.384,92
  //   · "Obrigado pelo pagamento" (Visa Infinite) ... 3x, R$  2.188,71
  //   · "Pagamento com saldo" (Itaú Click) .......... 3x, R$    917,77
  //   · "PAGAMENTO ON LINE" (Gold) .................. 1x, R$  2.024,90
  //   · "Pagamento recebido" (Nubank) ............... o caso de origem
  //
  // ⚠️ E O QUE NÃO PODE ENTRAR: "PAGAMENTO CASHBACK TAG" (R$ 5,00 todo mês
  // num cartão da base) tem a palavra "pagamento" e NÃO é quitação — é
  // cashback, ou seja, consumo que voltou, e tem de seguir ABATENDO a fatura.
  // Por isso a lista é de FRASES INTEIRAS, não da palavra solta, e o cashback
  // é barrado explicitamente.
  const descNorm = String(descricao || '').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
  // ⚠️ OS BANCOS ABREVIAM: "PAGTO", "PGTO". A regra exigia a palavra inteira
  // "pagamento" e por isso deixava passar 12 quitações — R$ 57.566,13 abatendo
  // fatura que já tinha sido paga. Nove delas batem NO CENTAVO com o total de
  // uma fatura publicada pelo banco (a prova exigida aqui); as outras três são
  // pagamentos PARCIAIS, que por definição não batem com um total — e a própria
  // doc da Celcoin descreve o caso ("pagamentos avulsos feitos antes do
  // fechamento, ex.: para liberação de limite").
  //   · "PAGTO DEBITO AUTOMATICO" (Inter) ......... 5x
  //   · "PAGTO. POR DEB EM C/C" (Bradesco/Visa) ... 3x, até R$ 21.707,68
  //   · "PAGTO ANTECIPADO PIX" (Bradesco) ......... 2x
  //   · "PGTO.BOLETO REGISTRADO" (Caixa) .......... 2x
  //
  // ⚠️ CONTINUA SENDO LISTA DE FRASES, não da palavra solta. "PAGAMENTO
  // CASHBACK TAG" tem "pagamento" e NÃO é quitação (é consumo que voltou, tem
  // de seguir abatendo) — por isso o cashback é barrado antes de tudo. Medido:
  // a regra nova pega 75 dos 145 créditos em cartão e deixa de fora estorno,
  // "Crédito de SHEIN" e Uber, que é o comportamento certo.
  const PAGTO = '(?:pagamento|pagto|pgto)';
  const ehPagamentoNoCartao = ehCredito
    && !/\bcashback\b/.test(descNorm)
    && (/\bpagamento\s+recebido\b/.test(descNorm)
      || new RegExp(`\\b${PAGTO}\\b[\\s\\S]*\\bdebito\\s+automatico\\b`).test(descNorm)
      || new RegExp(`\\b${PAGTO}\\.?\\s+por\\s+deb\\b`).test(descNorm)
      || new RegExp(`\\b${PAGTO}\\.?\\s+antecipado\\b`).test(descNorm)
      || new RegExp(`\\b${PAGTO}\\.?\\s*boleto\\s+registrado\\b`).test(descNorm)
      || /\bobrigado\s+pelo\s+pagamento\b/.test(descNorm)
      || /\bpagamento\s+com\s+saldo\b/.test(descNorm)
      || /\bpagamento\s+on\s*-?\s*line\b/.test(descNorm));

  const pagouFatura = tipoTx === 'PAGAMENTO_FATURA'
    || tx.category_ref === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
    || ehPagamentoNoCartao
    || ehPagamentoFaturaDescricao(descricao, tx.category_ref);
  // Exige `ehCredito`: um "ESTORNO" que venha como DÉBITO é cobrança de
  // verdade (estorno de um crédito anterior) e tem de seguir como Gasto.
  const creditoAjuste = ehCredito && !pagouFatura;

  // Os DOIS ficam fora de receita/gasto do dashboard (resumoTransacoes trata
  // `transferencia` assim) — estorno não pode virar "receita comum".
  const ehTransferencia = pagouFatura || creditoAjuste;

  return {
    externalId: String(tx.id),
    ehGasto: !ehCredito,
    valor: Math.abs(valor),
    descricao,
    categoria: pagouFatura ? CATEGORIA_FATURA
      : creditoAjuste ? CATEGORIA_ESTORNO
        : categoriaDe(descricao, tx.category_ref, !ehCredito),
    data,
    transferencia: ehTransferencia,
    // Parcela que ainda não foi cobrada nasce NÃO paga (o resto do cartão nasce
    // pago — ver CLAUDE.md). É o que faz ela contar como prevista, igual à
    // compra parcelada digitada à mão.
    pago: !(ymd(data) && ymd(data) > hoje),
    // Quem consome: a reconciliação do histórico (ver reconciliarParcelas).
    redistribuida,
    // Anuidade: a reconciliação devolve pra data certa a que foi deslocada antes.
    cobrancaMensal,
    parcelaNum: p ? p.n : null,
    parcelaTotal: p ? p.total : null,
    parcelaGrupo: p && !ehTransferencia
      ? grupoDaParcela(p.base, p.total, Math.abs(valor), dataCompra)
      : null,
    // Cartão virtual/adicional (a Sora já mostra isso em of_card).
    card: tx.identification_number ? String(tx.identification_number).slice(-4) : null,
    // Fatura a que o EMISSOR vinculou esta linha (migration 101). Continua
    // sendo o dado mais confiável quando vem — mas vem em só ~14% das linhas,
    // por isso a redistribuição acima não pode depender dele.
    billId: tx.bill_id ? String(tx.bill_id) : null,
    // ⚠️ A DATA EM QUE O BANCO LANÇOU a compra na fatura (migration 130). Não
    // é a data da compra: uma compra do dia 04 processada dia 09 tem
    // `bill_post_date` = 09, e é POR ELA que o emissor decide a fatura.
    // Guardada à parte de propósito — `data` continua sendo a da COMPRA, que é
    // a que o usuário reconhece e que o resto do painel usa.
    billPostDate: dataDeLancamento(tx.bill_post_date),
    // ⚠️ SÓ COLETA (migration 162) — nenhum cálculo lê. É o mês de faturamento
    // que o EMISSOR declara; guardado pra medir contra a nossa reconstrução.
    billForecast: mesDeFaturamento(tx.bill_forecast_date),
  };
}

// ── Normalização: EMPRÉSTIMO / FINANCIAMENTO → dividas ──────────────────────
const TIPO_DIVIDA_SUB = {
  CREDITO_PESSOAL_COM_CONSIGNACAO: 'consignado',
  CHEQUE_ESPECIAL: 'cheque_especial',
  CONTA_GARANTIDA: 'cheque_especial',
  FINANCIAMENTO_HABITACIONAL_SFH: 'financiamento',
  FINANCIAMENTO_HABITACIONAL_EXCETO_SFH: 'financiamento',
  AQUISICAO_BENS_VEICULOS_AUTOMOTORES: 'financiamento',
};
const INDEXADOR_DIVIDA = {
  PRE_FIXADO: 'pre', CDI: 'cdi', SELIC: 'selic', IPCA: 'ipca', IGPM: 'ipca',
};

/**
 * `kind` = 'emprestimo' | 'financiamento'.
 * Devolve `null` se não houver valor contratado (a tabela exige valor_total > 0).
 */
/**
 * ⚠️ CAMPOS DO CONTRATO NA RAIZ; `contract` É LEGADO.
 *
 * A doc da Celcoin é explícita: "contract legado — preferir os campos do
 * contrato na raiz" e "contract, warranties, scheduled_instalments e payments
 * PODEM SER NULL se ainda não sincronizados". Este ponto lia SÓ o legado, e
 * quando ele vinha vazio ou defasado a dívida perdia as datas do cronograma
 * de uma vez — inclusive a da 1ª parcela, de onde sai o dia de vencimento.
 *
 * É a MESMA armadilha que já tinha custado os investimentos (produtoDe lê raiz
 * primeiro, legado como último recurso). Aqui só faltava aplicar.
 */
function contratoDe(item) {
  const legado = item.contract || {};
  const CAMPOS = [
    'contract_number', 'ipoc_code', 'product_name', 'product_type', 'product_sub_type',
    'product_sub_type_category', 'contract_date', 'contract_amount', 'instalment_periodicity',
    'cet', 'amortization_scheduled', 'interest_rates', 'contracted_fees',
    'contracted_finance_charges', 'disbursement_dates', 'settlement_date', 'currency',
    'due_date', 'first_instalment_due_date', 'next_instalment_amount',
    'has_insurance_contracted', 'cnpj_consignee',
  ];
  const out = {};
  for (const k of CAMPOS) out[k] = item[k] ?? legado[k] ?? null;
  return out;
}

// `fmtSaldo` (opcional): formata o "Saldo devedor" da observação. O sync passa
// um que já leva pra moeda do grupo — senão a linha diria real numa dívida
// gravada em dólar. Sem ele, o real de sempre.
function normalizeDivida(item, kind, fmtSaldo = (v) => `R$ ${Number(v || 0).toFixed(2)}`) {
  const c   = contratoDe(item);
  const sch = item.scheduled_instalments || {};
  const pay = item.payments || {};

  const valorTotal = money(c.contract_amount);
  if (!valorTotal || valorTotal <= 0) return null;   // CHECK valor_total > 0

  const tipo = TIPO_DIVIDA_SUB[item.product_sub_type] || (kind === 'financiamento' ? 'financiamento' : 'emprestimo');
  const titulo = (c.product_name || item.product_sub_type || (kind === 'financiamento' ? 'Financiamento' : 'Empréstimo'))
    .toString().replace(/_/g, ' ').slice(0, 120);

  const totalParcelas = Number(sch.total_number_of_instalments) || null;
  const pagas = Number(sch.paid_instalments ?? pay.paid_instalments) || 0;
  const vencidas = Number(sch.past_due_instalments) || 0;

  const status = c.settlement_date ? 'quitada' : vencidas > 0 ? 'em_atraso' : 'ativa';

  // ── PRÓXIMA PARCELA, PELO CRONOGRAMA DO EMISSOR (migration 154) ──────────
  //
  // Sem isto o card derivava a data de "próxima ocorrência do dia N no
  // calendário", que é o melhor possível numa dívida lançada à mão e ERRADO
  // aqui: o banco conhece o cronograma e a Sora não registra pagamento
  // nenhum (as pagas chegam como CONTAGEM, não como registro).
  //
  // ⚠️ E o caso que quebra o calendário é o mais comum em empréstimo:
  // ANTECIPAÇÃO. Quem adianta parcelas fica com a próxima meses à frente,
  // enquanto o calendário segue apontando o mês que vem — foi exatamente o
  // relato ("vence só dia 06/10" contra "em 2 dias" na tela).
  // ── PRÓXIMA PARCELA, PELO CRONOGRAMA DO EMISSOR (migration 154) ─────────
  //
  // O card derivava a data do calendário — "a próxima ocorrência do dia N que
  // ainda não passou". Isso é o melhor possível numa dívida lançada à mão e
  // erra aqui, porque a Sora não registra pagamento de dívida do Open Finance
  // (as pagas chegam do banco como contagem) e ANTECIPAÇÃO é comum: o cliente
  // adianta parcelas e a próxima pula meses à frente.
  //
  // ⚠️ E AMORTIZAR NÃO É PAGAR AS PRIMEIRAS. No Nubank a antecipação quita as
  // ÚLTIMAS parcelas: medido nesta conta, 8 pagas de 36 eram os índices 0, 1 e
  // 30..35. Por isso a data sai do MENOR índice em aberto (2 → 06/10/2026, que
  // é o que o app do banco mostra) e não de "primeira + 8", que dava 06/04/2027.
  const proximoVenc = proximaParcelaAberta(
    pay.releases, ymd(c.first_instalment_due_date), totalParcelas, ymd(c.due_date),
  );

  // Saldo devedor REAL do banco (antes calculávamos restantes × parcela).
  const saldoDevedor = money(pay.contract_outstanding_balance);
  const taxaIndexador = Array.isArray(c.interest_rates) && c.interest_rates[0]
    ? c.interest_rates[0].referential_rate_indexer_sub_type || c.interest_rates[0].referential_rate_indexer_type
    : null;

  const obs = [
    saldoDevedor != null ? `Saldo devedor: ${fmtSaldo(saldoDevedor)}` : null,
    c.cet ? `CET ${(pct(c.cet) ?? 0).toFixed(2)}% a.a.` : null,
    c.amortization_scheduled ? `Amortização ${c.amortization_scheduled}` : null,
    vencidas > 0 ? `${vencidas} parcela(s) em atraso` : null,
    c.contract_number ? `Contrato ${c.contract_number}` : null,
    'Importado do Open Finance',
  ].filter(Boolean).join(' · ').slice(0, 500);

  return {
    externalId: String(item.id),
    titulo,
    credor: (item.brand_name || '').toString().slice(0, 120) || null,
    tipo,
    valor_total: cent(valorTotal),
    valor_parcela: money(c.next_instalment_amount),
    parcelas_total: totalParcelas,
    parcelas_pagas: totalParcelas ? Math.min(pagas, totalParcelas) : pagas,
    // A Sora guarda % ao MÊS; a Celcoin dá CET anual.
    taxa_juros: cetParaMensal(c.cet),
    indexador: INDEXADOR_DIVIDA[(taxaIndexador || '').toString().toUpperCase()] || null,
    dia_vencimento: diaDoMes(c.first_instalment_due_date) || diaDoMes(c.due_date),
    proximo_vencimento: proximoVenc,

    // ⚠️ O SALDO DEVEDOR DO BANCO, NÃO O NOSSO (migration 155).
    //
    // O painel calculava `(total - pagas) × parcela`, que mede outra coisa (a
    // soma do que ainda será pago, juros futuros dentro) e ainda por cima
    // depende de `parcelas_pagas` — contagem que o emissor manda furada.
    // Resultado medido: R$ 28.165,88 no card contra R$ 9.069,95 que o próprio
    // payload informa, e que a observação da dívida já imprimia ao lado.
    saldo_devedor: saldoDevedor,
    data_inicio: ymd(c.contract_date),
    data_quitacao: ymd(c.settlement_date),
    status,
    observacao: obs,
  };
}

// ── Normalização: INVESTIMENTO → investimentos ──────────────────────────────
// `tipo` tem que ser um dos que a aba de Investimentos conhece (cor + emoji):
// Ações · FIIs · ETFs · Cripto · Tesouro Direto · CDB · Previdência · Reserva ·
// Imóveis · Negócio · Caixa · Renda Fixa · Fundos  (os 2 últimos entram junto
// com este trilho — ver CORES_TIPO no InvestimentosClient).
/**
 * Campos do produto: RAIZ primeiro, `product` aninhado como último recurso.
 *
 * ⚠️ A doc da Celcoin (versão atual) é explícita: "Campos de `product` passam a
 * existir na raiz. O objeto `product` aninhado é LEGADO — preferir os campos da
 * raiz" e "`product` (legado) pode retornar **null** se o Product Identification
 * ainda não foi sincronizado".
 *
 * Lendo só o legado (como era), todo investimento cujo produto ainda não
 * sincronizou perdia ticker, nome, ISIN e datas de uma vez — virava
 * "Investimento" genérico, e em renda variável caía como "Ações" mesmo sendo
 * FII, porque a classificação depende do ticker.
 */
// ⚠️ CAMPO NOVO PRECISA ENTRAR NESTA LISTA. `produtoDe` só copia o que está
// aqui — ler `p.grace_period_date` sem incluí-lo devolve `undefined` em
// silêncio, tanto na raiz quanto no `product` legado. Foi o que fez a carência
// e a data de emissão saírem vazias na primeira tentativa.
const CAMPOS_PRODUTO = [
  'product_name', 'name', 'ticker', 'isin_code', 'due_date', 'purchase_date',
  'remuneration', 'anbima_category', 'issuer_institution_cnpj_number',
  // migration 138
  'grace_period_date', 'issue_date', 'clearing_code', 'anbima_class',
];
function produtoDe(inv) {
  const legado = inv.product || {};
  const p = {};
  for (const k of CAMPOS_PRODUTO) p[k] = inv[k] != null ? inv[k] : legado[k];
  return p;
}

/**
 * ⚠️ LIMITE CONHECIDO em renda variável: a Celcoin **não manda tipo de ativo** —
 * o recurso só tem `ticker` e `isin_code` (conferido na doc de
 * variable-incomes/show). Então FII × ETF × ação sai de heurística de ticker:
 * final 11 → FII. Isso classifica **ETF como FII** (BOVA11, IVVB11) e direito
 * de subscrição (final 12/13) como ação. Sem campo de tipo na origem não dá pra
 * resolver direito — e chutar uma lista de ETFs conhecidos envelhece mal.
 */
// Papéis que o emissor nomeia direto em `investment_type` e que agora têm tipo
// próprio (migration 137). Antes tudo isso virava 'CDB' — e como TODA caixinha
// do Nubank é um RDB, a carteira de quem usa banco digital saía inteira
// rotulada errado.
const TIPO_PELO_NOME = {
  RDB: 'RDB', CDB: 'CDB', LCI: 'LCI', LCA: 'LCA', LC: 'LC',
  COE: 'COE', CRI: 'CRI', CRA: 'CRA',
  POUPANCA: 'Poupança', 'POUPANÇA': 'Poupança',
  // ⚠️ "DEBENTURES" (plural) é como a Celcoin manda — foi o valor que apareceu
  // no payload real. Deixo os dois: o singular é o que um humano digitaria.
  DEBENTURES: 'Debênture', DEBENTURE: 'Debênture', 'DEBÊNTURE': 'Debênture',
};

function tipoInvestimento(inv) {
  const fam = inv.__familia;
  // O nome do produto ganha da família quando ele é específico: a família diz
  // "renda fixa bancária", o `investment_type` diz "RDB".
  const bruto = String(inv.investment_type || '').trim().toUpperCase();
  const preciso = TIPO_PELO_NOME[bruto];
  if (preciso && (fam === 'bank_fixed_income' || fam === 'credit_fixed_income')) return preciso;

  if (fam === 'treasure_title') return 'Tesouro Direto';
  if (fam === 'bank_fixed_income') return 'CDB';        // CDB/RDB/LCI/LCA
  if (fam === 'credit_fixed_income') return 'Renda Fixa'; // Debêntures/CRI/CRA
  if (fam === 'fund') return 'Fundos';
  if (fam === 'variable_income') {
    const t = produtoDe(inv).ticker || '';
    return /11$/.test(String(t)) ? 'FIIs' : 'Ações';    // FII normalmente termina em 11
  }
  return 'Renda Fixa';
}

/* ═══════════════════════════════════════════════════════════════════════
   MOVIMENTAÇÕES DE INVESTIMENTO (migration 139)

   Como a Sora LÊ cada `transaction_type` das 5 famílias. Os enums saíram dos
   docs em docs/celcoin/*__transactions.txt.

   ⚠️ AS TRANSFERÊNCIAS SÃO A ARMADILHA. `TRANSFERENCIA_TITULARIDADE`,
   `TRANSFERENCIA_CUSTODIA` e `TRANSFERENCIA_COTAS` são o papel MUDANDO DE
   CORRETORA — dinheiro nenhum se move. Lidas como aporte, inflariam o total
   investido de quem portou a carteira, e a rentabilidade (valor − aportado)
   desabaria junto. Ficam 'neutro'.

   ⚠️ `COME_COTAS` é IMPOSTO, não resgate: o governo leva cotas e o investidor
   não recebe nada. Somado aos resgates, viraria "você tirou R$ X" numa conta
   em que ninguém tirou.

   ⚠️ PROVENTO NÃO É APORTE. DIVIDENDOS/JCP/ALUGUEIS/PAGAMENTO_JUROS são
   dinheiro saindo do ativo pro bolso — se entrassem como aporte, cada
   dividendo recebido PIORARIA a rentabilidade exibida.
   ═══════════════════════════════════════════════════════════════════════ */
const CLASSE_MOVIMENTO = {
  // Dinheiro entrando no ativo
  APLICACAO: 'aporte',
  COMPRA:    'aporte',
  // Dinheiro saindo do ativo pro bolso
  RESGATE:      'resgate',
  VENDA:        'resgate',
  VENCIMENTO:   'resgate',
  AMORTIZACAO:  'resgate',
  // Rendimento distribuído — dinheiro do ativo pro bolso, sem reduzir posição
  DIVIDENDOS:      'provento',
  JCP:             'provento',
  ALUGUEIS:        'provento',
  PAGAMENTO_JUROS: 'provento',
  PREMIO:          'provento',
  // Imposto retido na fonte
  COME_COTAS: 'imposto',
  MULTA:      'imposto',
  // Não movimenta dinheiro
  TRANSFERENCIA_TITULARIDADE: 'neutro',
  TRANSFERENCIA_CUSTODIA:     'neutro',
  TRANSFERENCIA_COTAS:        'neutro',
  CANCELAMENTO:               'neutro',
  OUTROS:                     'neutro',
};

/**
 * Classe de uma movimentação. Cai em 'neutro' quando o tipo é desconhecido —
 * de propósito: enum novo da Celcoin entrando como aporte silenciosamente
 * estragaria o total investido, e neutro só deixa de contar.
 */
function classeMovimento(transactionType, direcao) {
  const t = String(transactionType || '').trim().toUpperCase();
  const c = CLASSE_MOVIMENTO[t];
  if (c) return c;
  // Sem `transaction_type` reconhecido, a direção ainda diz algo — mas só
  // quando ela existe. ENTRADA/SAIDA é o campo `type` do doc.
  const d = String(direcao || '').trim().toUpperCase();
  if (d === 'ENTRADA') return 'aporte';
  if (d === 'SAIDA') return 'resgate';
  return 'neutro';
}

/** Uma linha de `/{familia}/{id}/transactions` → linha de investimento_movimentos. */
function normalizeMovimento(mov) {
  const liquido = money(mov.transaction_net_value);
  const bruto = money(mov.transaction_gross_value);
  return {
    externalId: String(mov.id),
    data: ymd(mov.transaction_date),
    direcao: mov.type ? String(mov.type).toUpperCase() : null,
    operacao: mov.transaction_type ? String(mov.transaction_type).toUpperCase() : null,
    classe: classeMovimento(mov.transaction_type, mov.type),
    // O líquido é o que de fato entrou/saiu da conta; o bruto vira fallback
    // quando o emissor não manda o líquido.
    valor: liquido ?? bruto ?? 0,
    valor_bruto: bruto,
    ir: money(mov.income_tax),
    iof: money(mov.financial_transaction_tax),
    quantidade: money(mov.transaction_quantity),
    preco_unitario: money(mov.transaction_unit_price),
  };
}

function normalizeInvestimento(inv) {
  const p = produtoDe(inv);
  const b = inv.balance || {};
  const rem = p.remuneration || {};
  const fam = inv.__familia;

  // Posição: net_amount é o líquido (o que o usuário resgataria). Renda variável
  // só tem gross_amount.
  const atual = money(b.net_amount) ?? money(b.gross_amount);
  const quantidade = money(b.quantity) ?? money(b.quota_quantity);
  const precoUnit = money(b.updated_unit_price) ?? money(b.quota_gross_price_value) ?? money(b.closing_price);
  const precoCompra = money(b.purchase_unit_price);

  // Aportado: quantidade × preço de compra quando o banco informa; senão fica
  // igual ao atual (rentabilidade 0 é melhor que rentabilidade inventada).
  const aportado = precoCompra != null && quantidade != null
    ? cent(precoCompra * quantidade)
    : (atual ?? null);

  const nome = (
    p.product_name || p.name ||
    (fam === 'variable_income' && p.ticker) ||
    inv.investment_type || 'Investimento'
  ).toString().slice(0, 120);

  // ⚠️ FRAÇÃO, NÃO PERCENTUAL. A coluna `rentabilidade` é lida pelo painel como
  // fração (ele faz `rentabilidade * 100` pra exibir) e a rota de cotações
  // (`routes/investimentos.js`) grava assim. Este ponto gravava em PERCENTUAL,
  // e as duas unidades conviviam na mesma coluna: o painel multiplicava por 100
  // o que já estava em %, e um CDB que rendeu 6,76% aparecia como **676%**.
  // Medido antes de corrigir: 49 linhas na base em percentual contra 2 em
  // fração. Migration 136 normaliza o histórico.
  // ⚠️ ARREDONDADA NA ESCALA DA COLUNA (6 casas — medido na base: nenhuma das
  // 633 linhas do OF passa disso). Com o float cru, "0,0676234512…" nunca era
  // igual aos "0,067623" que o banco devolvia, e o sync REGRAVAVA todo
  // investimento com rendimento a cada rodada (medido em 18/09: 31.880 leituras,
  // 31.879 UPDATEs). O banco arredondaria de qualquer jeito — nada se perde.
  const rentabilidade = aportado && atual != null && aportado > 0
    ? Math.round(((atual - aportado) / aportado) * 1e6) / 1e6
    : 0;

  return {
    externalId: String(inv.id),
    tipo: tipoInvestimento(inv),
    nome,
    nome_completo: [p.name, p.isin_code, inv.investment_type, inv.brand_name]
      .filter(Boolean).join(' · ').slice(0, 200) || null,
    ticker: (p.ticker || null),
    quantidade,
    preco_unitario: precoUnit,
    valor_aportado: aportado,
    // numeric(12,2) no banco: com mais casas que isso a comparação nunca batia.
    valor_atual: atual == null ? null : cent(atual),
    rentabilidade,
    moeda: moeda(b.net_amount || b.gross_amount),
    data_compra: ymd(p.purchase_date) || ymd(b.reference_date_time || b.reference_date),
    data_vencimento: ymd(p.due_date),
    indexador: rem.indexer ? String(rem.indexer).replace(/_/g, ' ') : null,
    percentual_indexador: pct(rem.post_fixed_indexer_percentage),
    taxa_anual: pct(rem.pre_fixed_rate),
    setor: fam === 'fund' ? (inv.anbima_category || (p.anbima_category || null)) : null,

    // ── Detalhes que o Open Finance já mandava e a Sora descartava (138) ──
    //
    // ⚠️ CADA FAMÍLIA NOMEIA O MESMO CAMPO DE UM JEITO. Conferido nos 5 docs:
    // renda fixa e Tesouro usam `income_tax`/`blocked_balance`; fundos usam
    // `income_tax_provision`/`blocked_amount`. Ler só um nome deixaria metade
    // das carteiras sem o dado.
    valor_bruto:      money(b.gross_amount),
    ir_provisionado:  money(b.income_tax) ?? money(b.income_tax_provision),
    iof_provisionado: money(b.financial_transaction_tax) ?? money(b.financial_transaction_tax_provision),
    saldo_bloqueado:  money(b.blocked_balance) ?? money(b.blocked_amount),

    // ⚠️ O CAMPO MAIS ÚTIL DA LEVA. Quem guarda em caixinha pergunta uma coisa
    // só: "posso sacar sem perder?". Só a renda fixa bancária informa.
    carencia_ate: ymd(p.grace_period_date),
    data_emissao: ymd(p.issue_date),

    // `brand_name` é o nome da instituição no consentimento. Sem ele o card não
    // tinha como dizer "Nubank" e todo papel parecia vir do nada.
    instituicao: inv.brand_name || inv.__instituicao || null,
    categoria_anbima: fam === 'fund'
      ? (inv.anbima_category || p.anbima_category || inv.anbima_class || null)
      : null,

    sincronizado: !!(inv.balance),
  };
}

// ── Upserts na Sora ─────────────────────────────────────────────────────────

/** Cria/atualiza a wallet da conta ou cartão. Devolve o NOME (chave das transações). */
// ⚠️ `consentId` (migration 133): sem ele, num grupo com 2+ bancos conectados
// não há como saber de QUE banco é a carteira — e foi isso que impediu 16 dos
// 29 cartões de receberem o nome "<Banco> Crédito".
// ⚠️ A MOEDA DA CONTA VINDA DO BANCO — e por que ela precisa passar por aqui.
//
// `normalizeConta` já lia `currency` do payload, mas o `upsertWallet` NUNCA
// gravava: toda conta criada pelo Open Finance nascia com o default 'BRL'. Numa
// conta internacional (Wise, Nomad, Revolut, Avenue) isso mostraria US$ 1.200
// como R$ 1.200 — e o patrimônio sairia errado sem nada na tela indicando.
//
// Medido em 03/09/2026 antes de corrigir: 93 carteiras de OF na base, TODAS
// BRL, nenhuma internacional. Ou seja, o defeito era latente — a correção não
// muda uma linha sequer hoje e passa a valer na primeira conta em outra moeda.
//
// ⚠️ Moeda que a Sora não suporta NÃO vira BRL em silêncio. `normalizarMoeda`
// cai em BRL pra desconhecida, e aceitar isso calado transformaria pesos em
// reais. Aqui a divergência é registrada no log, que é o sinal pra somar a
// moeda na lista de `services/moeda.js` (é uma linha).
/**
 * Os campos de DINHEIRO de um item do banco levados pra moeda base do grupo
 * (migration 168) — empréstimo, investimento, movimentação, caixinha.
 *
 * `taxa === 1` (item já na base: todo grupo em real hoje) devolve o MESMO
 * objeto, sem cópia. Preço unitário NÃO arredonda em centavo (a base tem cota
 * de R$ 0,0101 — ver aporteInvestimento); o resto arredonda em centavo.
 */
function comDinheiroNaBase(obj, campos, taxa, camposPreco = []) {
  if (!obj || taxa === 1) return obj;
  const out = { ...obj };
  for (const c of campos) if (typeof out[c] === 'number') out[c] = cent(out[c] * taxa);
  for (const c of camposPreco) if (typeof out[c] === 'number') out[c] = Math.round(out[c] * taxa * 1e8) / 1e8;
  return out;
}

function moedaDaConta(n) {
  const bruta = String(n && n.moeda ? n.moeda : 'BRL').toUpperCase().trim();
  const ok = normalizarMoeda(bruta);
  if (bruta && bruta !== ok && !MOEDAS[bruta]) {
    console.warn('[of] moeda "%s" não está na lista da Sora (conta %s) — caiu em %s. Some em services/moeda.js.',
      bruta, n && n.nome, ok);
  }
  return ok;
}

/**
 * O QUE O SYNC GRAVA EM `wallets.saldo` — E QUANDO ELE SE CALA.
 *
 * ⚠️ ESTA FUNÇÃO EXISTE POR CAUSA DE UM VALOR FÓSSIL. O patch era
 * `saldo == null ? {} : { saldo }`: quando o cartão não produzia valor, o
 * sync não tocava na coluna — e `wallets.saldo` ficava com o número de um
 * sync ANTIGO, para sempre, com a tela exibindo-o como se fosse a fatura de
 * hoje. Num Mercado Pago real isso mostrou R$ 4.274,85 (uma fatura de agosto,
 * JÁ PAGA) onde o banco cobrava R$ 689,23. Medido na base em 12/09/2026:
 * 9 cartões de OF nesse estado, R$ 11.346,27 exibidos sem confirmação da API.
 *
 * O pulo do gato é distinguir os dois silêncios, exatamente como
 * `limite`/`of_limite_usado` já fazem logo acima:
 *
 *   · o banco NÃO RESPONDEU sobre limites (`limits` null — a doc avisa que
 *     vem null enquanto não sincroniza, e a chamada pode simplesmente ter
 *     falhado). Aí `null` é AUSÊNCIA DE DADO e não pode apagar nada: um
 *     soluço de rede zeraria a fatura de todo mundo, que é justamente o que
 *     o patch antigo protegia. Continua sem tocar na coluna.
 *
 *   · o banco RESPONDEU e mesmo assim não deu pra derivar o valor. Aí `null`
 *     é RESPOSTA: "hoje eu não sei quanto é esta fatura". Gravar o null faz
 *     a tela cair no ciclo — que erra a menos quando há parcela sem
 *     marcador, mas é AUDITÁVEL (bate com a lista de lançamentos logo
 *     abaixo) e nunca exibe um número que o cliente não reconhece.
 *
 * ⚠️ ESCOPADO A CARTÃO DE GRAÇA, e isso é de propósito: `_limiteRespondeu` só
 * existe em `normalizeCartao`. Em CONTA BANCÁRIA `saldo` é o dinheiro da
 * pessoa e `null` apagaria o extrato inteiro da tela — lá o comportamento
 * antigo tem de valer sempre, e vale, porque a flag nunca é true.
 *
 * ⚠️ TODO CONSUMIDOR DE `saldo` FOI CONFERIDO antes de liberar o null:
 * `faturaVista` (ramo do simulado e `simuladoEhOLimiteUsado`), `CartaoClient`
 * e `DetalhesCartaoModal` exigem `typeof saldo === 'number'` antes de
 * qualquer aritmética; `ssr-data` e `ResumoCards` usam `Number(saldo) || 0`.
 * Nenhum deles quebra, e em todos o número que manda vem do `faturaVista`.
 */
function patchDoSaldo(saldo, limiteRespondeu) {
  if (saldo != null) return { saldo };
  return limiteRespondeu === true ? { saldo: null } : {};
}
async function upsertWallet(grupoId, userId, n, saldo, consentId, opcoes = {}) {
  const nomeBase = (n.nome || 'Conta').toString().trim().slice(0, 60);
  // Conexão de EMPRESA (migration 188): a carteira NOVA nasce "Mercado Pago PJ"
  // em vez de virar "Mercado Pago (OF)" no meio das pessoais. Vale também pra
  // ADOÇÃO logo abaixo: a conta PJ só adota uma manual "… PJ", nunca a
  // pessoal de mesmo nome do banco. Carteira já vinculada (`ja`) não muda de
  // nome — o sync nunca renomeia. Sem a flag, o nome é EXATAMENTE o de antes.
  const nome = opcoes.empresarial === true
    ? nomeDaContaOf(nomeBase, { empresarial: true })
    : nomeBase;

  // Campos em que `null` é RESPOSTA, não ausência de dado — precisam ser
  // GRAVADOS como null em vez de ignorados.
  //
  // ⚠️ `of_bill_atual` é o caso caro. O filtro geral de nulos existe pra não
  // zerar o que o banco não mandou (ex.: dia_fechamento), mas nele null quer
  // dizer "não há fatura publicada em aberto" — e como nunca era gravado, o
  // cartão ficava apontando pra uma fatura VELHA pra sempre. O painel então
  // filtrava as transações por aquela fatura morta e escondia tudo que veio
  // depois do fechamento dela (caso real: fatura fechada em 08/08 mostrando
  // lançamentos só até 31/07).
  // `limite`/`of_limite_usado` entram na lista SÓ quando o banco respondeu
  // sobre limites (`_limiteRespondeu`) — aí `null` quer dizer "este cartão não
  // tem LIMITE_CREDITO_TOTAL", e gravar null LIMPA um limite errado guardado
  // antes (o "Limite Nupay" de R$ 300,45 que virava teto do cartão). Quando o
  // banco não respondeu, `null` é ausência de dado e não pode apagar o que já
  // está lá — a doc avisa que `limits` vem null enquanto não sincroniza.
  const limiteRespondeu = n.extras && n.extras._limiteRespondeu === true;
  const NULO_VALIDO = new Set(
    limiteRespondeu ? ['of_bill_atual', 'limite', 'of_limite_usado'] : ['of_bill_atual']);
  const extras = Object.fromEntries(
    Object.entries(n.extras || {})
      .filter(([k]) => k !== '_limiteRespondeu')        // flag interna, não é coluna
      .filter(([k, v]) => v != null || NULO_VALIDO.has(k)));
  // `extras` só traz o que o normalize mandou; garante o null explícito.
  if (n.extras && 'of_bill_atual' in n.extras) extras.of_bill_atual = n.extras.of_bill_atual ?? null;
  if (limiteRespondeu) {
    extras.limite = n.extras.limite ?? null;
    extras.of_limite_usado = n.extras.of_limite_usado ?? null;
  }

  const patchSaldo = patchDoSaldo(saldo, limiteRespondeu);
  // ⚠️ NA ADOÇÃO DE CARTEIRA MANUAL O NULL NÃO VALE. O `saldo` que está lá foi
  // DIGITADO PELO USUÁRIO, e é o único número que existe se o banco não
  // souber dizer a fatura — apagá-lo no instante em que ele conecta o banco
  // seria a mesma armadilha do `limite` logo abaixo ("editava à mão, salvava,
  // e o sync seguinte zerava"). `false` = comportamento conservador de sempre.
  const patchSaldoAdocao = patchDoSaldo(saldo, false);

  // ⚠️ Se UMA coluna dos extras não existir (migration nova ainda não rodada), o
  // update inteiro falha — e levaria o SALDO junto, zerando a fatura na tela.
  // Por isso: tenta com tudo e, no erro, repete só com o essencial.
  const atualizar = async (id) => {
    // ⚠️ A moeda entra nas DUAS tentativas. O retry existe pra uma coluna de
    // extras que a migration ainda não criou não derrubar o sync — mas
    // `wallets.moeda` é da 144 e existe, então deixá-la só na primeira faria a
    // conta internacional voltar a BRL justamente quando algo deu errado.
    //
    // ⚠️ E ela É atualizada, não só criada: numa conta conectada o banco é a
    // fonte da verdade (mesma regra do saldo, que o CLAUDE.md chama de regra de
    // ouro). Se o usuário trocou a moeda à mão, foi porque a nossa estava errada.
    const moeda = moedaDaConta(n);
    const { error } = await supabase.from('wallets')
      .update({ tipo: n.tipo, moeda, ...patchSaldo, ...extras }).eq('id', id);
    if (error) await supabase.from('wallets').update({ tipo: n.tipo, moeda, ...patchSaldo }).eq('id', id);
  };

  // ⚠️ `select('*')` de propósito: `datas_manuais` é da migration 114 e, se ela
  // ainda não rodou, um select POR NOME de coluna falha inteiro — `ja` viria
  // null e o sync criaria uma carteira NOVA, duplicando o cartão do usuário.
  // Com '*', a coluna ausente simplesmente não vem e o `if` abaixo é falso.
  let { data: ja } = await supabase.from('wallets')
    .select('*').eq('grupo_id', grupoId).eq('of_conta_id', n.externalId).maybeSingle();

  // ⚠️ RECONEXÃO: ids novos pra MESMA conta. Sem isto o sync criava outra
  // carteira ("Nubank (OF)") e o histórico entrava em dobro — ver
  // services/adocaoCarteiraOf.js. A carteira antiga, com o que o cliente
  // editou, passa a seguir a conexão nova e cai no ramo `ja` abaixo.
  // Falhar aqui não pode derrubar o sync: segue o caminho antigo.
  if (!ja && consentId) {
    try {
      const [{ data: carteiras }, { data: conexoes }] = await Promise.all([
        supabase.from('wallets').select('*').eq('grupo_id', grupoId).eq('of_provider', PROVIDER)
          .not('of_conta_id', 'is', null),
        supabase.from('of_conexoes').select('external_id').eq('grupo_id', grupoId),
      ]);
      const orfa = conexoes ? escolherCarteiraOrfa({
        carteiras: carteiras || [], nome, tipo: n.tipo,
        ultimos4: n.extras && n.extras.ultimos4, externalId: n.externalId, consentId,
        provider: PROVIDER, consentsVivos: conexoes.map((c) => c.external_id),
      }) : null;
      if (orfa) {
        const { error } = await supabase.from('wallets')
          .update({ of_conta_id: n.externalId, of_consent_id: consentId }).eq('id', orfa.id);
        if (!error) {
          console.log(`[of/reconexao] "${orfa.nome}" adotada pela conexão nova (${orfa.of_conta_id} → ${n.externalId})`);
          ja = { ...orfa, of_conta_id: n.externalId, of_consent_id: consentId };
        }
      }
    } catch (e) {
      console.warn('[of/reconexao] adoção falhou, segue criando:', e && e.message);
    }
  }

  if (ja) {
    // ⚠️ Data corrigida À MÃO tem a palavra final (migration 114). O banco às
    // vezes está errado: o Mercado Pago publica "fecha 12 / vence 17" em TODAS
    // as faturas enquanto o app dele mostra 8 / 14 — ele mudou o ciclo e ainda
    // não publicou fatura nenhuma no ciclo novo, então a API não tem como saber.
    // Sem esta trava, a correção do usuário voltava atrás no sync seguinte.
    if (ja.datas_manuais) {
      delete extras.dia_fechamento;
      delete extras.dia_vencimento;
    }

    // ⚠️ NUNCA APAGA UM LIMITE QUE JÁ EXISTE. O sync escrevia `limite = null`
    // sempre que o banco respondia sobre limites SEM publicar um
    // `LIMITE_CREDITO_TOTAL` — e é exatamente o caso do Mercado Pago. Resultado:
    // o usuário editava o limite à mão, salvava, e o sync seguinte zerava. Como
    // ele roda por webhook, a edição sumia em minutos e parecia que "não salva".
    // Medido em 25/08/2026: 15 dos 29 cartões de OF estavam com limite nulo, 3
    // deles Mercado Pago.
    //
    // O null-write nasceu pra LIMPAR um teto falso (o "Limite Nupay" de R$
    // 300,45 que virou limite de um cartão com fatura de R$ 2.293,71). Essa
    // proteção não depende mais dele: hoje a trava anti-sublimite recusa o
    // candidato na origem (ver `limitePorModalidade`), então o teto falso nem
    // chega a ser gravado.
    //
    // Preço consciente: um limite errado gravado ANTES daquela trava não se
    // limpa sozinho. É reversível pelo usuário em dois toques; perder a edição
    // dele a cada sync não era.
    if (extras.limite == null && ja.limite != null) delete extras.limite;

    // Backfill natural: carteira antiga aprende de qual consentimento veio na
    // primeira sincronização depois da migration 133. A do grupo com um banco
    // só a SQL já preencheu; esta pega as de grupo multi-banco.
    if (consentId && !ja.of_consent_id) extras.of_consent_id = consentId;

    await atualizar(ja.id);
    return ja.nome;
  }
  // Adota carteira manual de mesmo nome (evita duplicar o que o usuário já criou).
  const { data: mesmoNome } = await supabase.from('wallets')
    .select('id, nome').eq('grupo_id', grupoId).ilike('nome', nome).is('of_conta_id', null).maybeSingle();
  if (mesmoNome) {
    const vinculo = { of_conta_id: n.externalId, of_provider: PROVIDER, ...(consentId ? { of_consent_id: consentId } : {}) };
    const { error } = await supabase.from('wallets')
      .update({ tipo: n.tipo, ...vinculo, ...patchSaldoAdocao, ...extras }).eq('id', mesmoNome.id);
    if (error) {
      await supabase.from('wallets')
        .update({ tipo: n.tipo, ...vinculo, ...patchSaldoAdocao }).eq('id', mesmoNome.id);
    }
    return mesmoNome.nome;
  }
  const row = {
    grupo_id: grupoId, nome, tipo: n.tipo, saldo: saldo ?? 0, moeda: moedaDaConta(n),
    of_conta_id: n.externalId, of_provider: PROVIDER,
    ...(consentId ? { of_consent_id: consentId } : {}), ...extras,
  };
  if (userId) row.criado_por = userId;
  let { data: nova, error } = await supabase.from('wallets').insert(row).select('nome').single();
  if (error) {
    // Nome duplicado no grupo → desempata. Se falhar de novo, tenta sem os
    // extras (coluna que a migration ainda não criou não pode derrubar o sync).
    //
    // ⚠️ Com o cartão passando a se chamar "<Banco> Crédito", DOIS cartões do
    // mesmo banco colidem por construção — antes cada um vinha com o nome
    // comercial do emissor ("gold" × "platinum") e a colisão era rara. Os
    // últimos 4 dígitos desempatam de um jeito que a pessoa reconhece; "(OF)"
    // não diz nada e deixa os dois indistinguíveis na lista de transações, que
    // casa por NOME.
    const desempate = ((n.extras && n.extras.ultimos4)
      ? `${nome} ${n.extras.ultimos4}`
      : `${nome} (OF)`).slice(0, 60);
    ({ data: nova, error } = await supabase.from('wallets')
      .insert({ ...row, nome: desempate }).select('nome').single());
    if (error) {
      const { grupo_id, criado_por, tipo, saldo: s, of_conta_id, of_provider } = row;
      ({ data: nova } = await supabase.from('wallets')
        .insert({ grupo_id, criado_por, nome: desempate, tipo, saldo: s, of_conta_id, of_provider })
        .select('nome').single());
    }
  }
  return (nova && nova.nome) || nome;
}

/**
 * BACKFILL da data de lançamento (migration 130).
 *
 * O sync não reescreve linha existente, então tudo que já foi importado ficou
 * sem `of_bill_post_date` — e é justamente o histórico que a gente precisa pra
 * medir e pra agrupar a fatura direito.
 *
 * ⚠️ É ADITIVO E SÓ ISSO: preenche onde está NULL e nunca sobrescreve. Não
 * toca em data, categoria, valor nem em nada que o usuário possa ter mexido.
 * Some sozinho quando o histórico estiver completo (não acha mais nulos).
 *
 * Tolerante: sem a migration, não faz nada e o sync segue igual.
 */
// ── LEITURA EM LOTE DAS LINHAS JÁ IMPORTADAS ──────────────────────────────
//
// ⚠️ EGRESS. Os quatro passos que tocam linha já importada (backfill do mês
// de faturamento, backfill do lançamento, reconciliação de parcela e melhora
// da descrição) faziam UMA consulta por transação, a cada sync, mesmo quando
// não havia nada a mudar. A Celcoin dispara o webhook de hora em hora por
// conexão, e cada sync relê 90 dias: medido em 14/09/2026, ~18.400 consultas
// por rodada, cada uma ~1,1 KB no fio (1.029 bytes são só cabeçalho HTTP) —
// ~19 MB por rodada, que é a ordem do egress diário do projeto.
//
// Agora é uma leitura por lote de 300, e o FILTRO vai pro banco: só voltam as
// linhas que ainda têm o que fazer (coluna vazia, descrição genérica). O que
// cada passo decide e grava não mudou.
//
// ⚠️ "Exatamente uma linha" é o que o `maybeSingle` antigo exigia: com duas
// linhas do mesmo `of_tx_id` no grupo ele devolvia erro e a linha era pulada.
// `linhaUnica` pula igual. (Medido: 0 casos em 15.872 linhas — o rateio só
// deixa a 1ª parte herdar o `of_tx_id`.)
const LOTE_OF_TX = 300;

/**
 * Linhas do grupo cujo `of_tx_id` está em `ids`, agrupadas por `of_tx_id`.
 * `filtrar(q)` acrescenta o filtro de servidor. LANÇA em erro de leitura —
 * quem chama decide (os backfills param, como paravam com a coluna ausente).
 */
async function linhasPorOfTxId(grupoId, ids, colunas, filtrar) {
  const mapa = new Map();
  const unicos = [...new Set((ids || []).filter(Boolean))];
  for (let i = 0; i < unicos.length; i += LOTE_OF_TX) {
    let q = supabase.from('transacoes').select(`of_tx_id, ${colunas}`)
      .eq('grupo_id', grupoId).in('of_tx_id', unicos.slice(i, i + LOTE_OF_TX));
    if (filtrar) q = filtrar(q);
    const { data, error } = await q;
    if (error) throw error;
    for (const r of data || []) {
      const arr = mapa.get(r.of_tx_id) || [];
      arr.push(r);
      mapa.set(r.of_tx_id, arr);
    }
  }
  return mapa;
}

/** A linha daquele `of_tx_id` — null se não veio ou se veio mais de uma. */
function linhaUnica(mapa, ofTxId) {
  const arr = mapa.get(ofTxId);
  return arr && arr.length === 1 ? arr[0] : null;
}

// A mesma regra de RE_DESC_GENERICA, na sintaxe do Postgres, pra o banco só
// devolver as linhas que PODEM ser melhoradas. ⚠️ Conferido na base: casa as
// mesmas 11 linhas que a regra JS em 15.874 (zero divergência). O JS continua
// reconferindo cada linha antes de gravar — o banco só estreita a leitura.
const PG_DESC_GENERICA = '^[[:space:]]*(pix|ted|doc|transfer[êÊe]ncia|transferencia|pagamento|dep[óÓo]sito|deposito|saque|d[éÉe]bito|debito|cr[éÉe]dito|credito|compra|boleto|tarifa|estorno|recebimento|envio)[[:space:]]*$';
/**
 * Mês de faturamento declarado pelo emissor (migration 162), SEMPRE o atual.
 *
 * Irmão do `backfillBillPostDate` logo abaixo, e SEPARADO de propósito: se a
 * 162 ainda não rodou, o update desta coluna falha — e num update conjunto ele
 * levaria junto o preenchimento do `of_bill_post_date`, que já funciona.
 *
 * ⚠️ ACOMPANHA O BANCO, NÃO SÓ PREENCHE O VAZIO (mudou em 14/12/2026). Nasceu
 * aditivo ("preenche onde está NULL, nunca sobrescreve") quando nenhum cálculo
 * lia a coluna. Desde 27/11 a FATURA CONFERIDA PELO LIMITE (marcaDoBanco.js)
 * lê — e o emissor MUDA a marcação depois: compra feita no dia do fechamento
 * nasce marcada pra fatura que fecha e, lançada depois, passa pra seguinte; o
 * Mercado Pago remarca parcelas. Com a marcação congelada da 1ª vez, a soma
 * "aberta + depois" deixava de bater com o limite usado e a fatura caía no
 * limite usado INTEIRO. RELATO (Breno, MP): uma corrida de R$ 31,00 congelada
 * em 2026-12 (o banco já dizia 2027-01) fez a tela mostrar R$ 618,34 — o limite
 * usado com as parcelas de fev a mai — no lugar de R$ 322,79. Medição antes de
 * subir: docs/claude/cartoes-faturas.md, "Marcação do emissor acompanha o banco".
 * Só a coluna da marcação muda; data, valor e categoria da linha não.
 */
async function backfillBillForecast(grupoId, normalizadas) {
  const linhas = (normalizadas || []).filter((t) => t && t.externalId && t.billForecast);
  if (!linhas.length) return 0;
  let mapa;
  try {
    mapa = await linhasPorOfTxId(grupoId, linhas.map((t) => t.externalId), 'id, of_bill_forecast');
  } catch { return 0; }                     // migration 162 pendente: para
  let n = 0;
  for (const t of linhas) {
    try {
      const atual = linhaUnica(mapa, t.externalId);
      if (!atual || atual.of_bill_forecast === t.billForecast) continue;   // igual ao banco: não mexe
      const { error: e2 } = await supabase.from('transacoes')
        .update({ of_bill_forecast: t.billForecast }).eq('id', atual.id);
      if (e2) return n;                        // coluna ausente: para, sem ruído
      atual.of_bill_forecast = t.billForecast; // repetida no payload: já tem
      n++;
    } catch { return n; }
  }
  return n;
}

async function backfillBillPostDate(grupoId, normalizadas) {
  const linhas = (normalizadas || []).filter((t) => t && t.externalId && t.billPostDate);
  if (!linhas.length) return 0;
  let mapa;
  try {
    mapa = await linhasPorOfTxId(grupoId, linhas.map((t) => t.externalId),
      'id, of_bill_post_date', (q) => q.is('of_bill_post_date', null));
  } catch { return 0; }                     // migration 130 pendente: para
  let n = 0;
  for (const t of linhas) {
    try {
      const atual = linhaUnica(mapa, t.externalId);
      if (!atual || atual.of_bill_post_date) continue;   // já tem, não mexe
      const { error: e2 } = await supabase.from('transacoes')
        .update({ of_bill_post_date: t.billPostDate }).eq('id', atual.id);
      if (!e2) { atual.of_bill_post_date = t.billPostDate; n++; }
    } catch { return n; }
  }
  return n;
}

/**
 * O que a reconciliação grava numa parcela JÁ importada — ou null se nada.
 *
 * DATA ERRADA → reescreve data, `pago` e marcador (o caso original: linha
 * importada na data da COMPRA, antes da redistribuição existir).
 *
 * DATA CERTA → só `pago`, e ele SÓ ANDA DE false PRA true. A parcela futura
 * nasce não paga e só era reescrita quando a data divergia: a que já nasceu na
 * data certa ficava "não paga" pra sempre (medido: 30 linhas, R$ 14.270,19,
 * 13 clientes). O caminho inverso fica fechado de propósito — parcela ANTECIPADA
 * pelo usuário é paga com data futura, e o sync a devolveria pra "a pagar".
 */
function patchReconciliacaoParcela(atual, t) {
  if (!atual || !t || !t.data) return null;
  // ⚠️ DATA TRAVADA (migration 208): linha corrigida à mão a partir do dado do
  // próprio banco (ex.: parcelas de compra ESTORNADA que o banco cobrou todas
  // de uma vez — o deslocamento por `charge_identificator` as espalharia de
  // novo pelos meses seguintes). Nada desta linha é reescrito aqui.
  if (atual.data_travada === true) return null;
  if (ymd(atual.data) !== ymd(t.data)) {
    return {
      data: t.data,
      pago: t.pago,
      parcela_num: t.parcelaNum || null,
      parcela_total: t.parcelaTotal || null,
      parcela_grupo: t.parcelaGrupo || null,
    };
  }
  if (t.pago === true && atual.pago === false) return { pago: true };
  return null;
}

/**
 * RECONCILIA a data das parcelas JÁ IMPORTADAS.
 *
 * ⚠️ ESTE É O CONSERTO DA FATURA DIVERGENTE, e a causa é banal: o cálculo
 * sempre esteve certo, o histórico é que não era reescrito.
 *
 * A API manda `charge_identificator`/`charge_number` (doc de
 * /credit-cards/{id}/transactions: "número da parcela atual" / "quantidade
 * total"), `parcelaDaTx` lê, e `normalizeTxCartao` já desloca a parcela N pra
 * compra + (N−1) meses. Medido no cartão do relato, com o payload VIVO:
 *
 *   CHINOCA 1/3   data crua 2026-06-20 → calculada 2026-06-20
 *   CHINOCA 2/3   data crua 2026-06-20 → calculada 2026-07-20
 *   CHINOCA 3/3   data crua 2026-06-20 → calculada 2026-08-20
 *   PayU    2/2   data crua 2026-07-14 → calculada 2026-08-13
 *   PROSED  2/2   data crua 2026-08-03 → calculada 2026-09-03
 *
 * Tudo certo. Só que essas linhas já existiam no banco com a data da COMPRA
 * (importadas antes desse cálculo existir), e `inserirTransacoes` dedupa por
 * `of_tx_id` — então a data certa nunca chegava à tabela. Resultado: a fatura
 * da compra inflada e as seguintes vazias, para sempre. Fatura em aberto
 * R$ 1.319,66 na Sora contra R$ 1.596,17 no app; a diferença eram exatamente
 * as parcelas presas no passado.
 *
 * ⚠️ É EXCEÇÃO ESTREITA à regra de "o sync nunca reescreve linha existente".
 * A regra existe pra não apagar a CATEGORIA que o usuário corrigiu à mão —
 * aqui só `data`, `pago` e os campos de parcela são tocados. Categoria, valor
 * e observação ficam intactos. Mesmo espírito da melhora de descrição abaixo.
 *
 * Tolerante em tudo: falhar aqui não pode derrubar o sync.
 */
async function reconciliarParcelas(grupoId, normalizadas) {
  let corrigidas = 0;
  // Só parcela que o sync DESLOCOU (2ª em diante). A 1ª fica na data da compra
  // e não tem o que reconciliar.
  // A anuidade entra porque, até 15/12/2026, também era deslocada.
  const linhas = (normalizadas || []).filter((t) => t && (t.redistribuida || t.cobrancaMensal) && t.externalId && t.data);
  if (!linhas.length) return 0;
  let mapa;
  try {
    // `data_travada` é da migration 208. Sem ela a 1ª leitura falha e a 2ª
    // segue exatamente como antes (nenhuma linha travada).
    const ids = linhas.map((t) => t.externalId);
    try { mapa = await linhasPorOfTxId(grupoId, ids, 'id, data, pago, data_travada'); }
    catch { mapa = await linhasPorOfTxId(grupoId, ids, 'id, data, pago'); }
  } catch { return 0; }                         // leitura falhou: nada a reconciliar agora
  for (const t of linhas) {
    try {
      const atual = linhaUnica(mapa, t.externalId);
      if (!atual) continue;                       // ainda não importada: entra já certa
      const patch = patchReconciliacaoParcela(atual, t);
      if (!patch) continue;                       // data certa e `pago` em dia
      const { error } = await supabase.from('transacoes').update(patch).eq('id', atual.id);
      if (!error) { corrigidas++; Object.assign(atual, patch); }
    } catch { /* ignora */ }
  }
  return corrigidas;
}

// ── Reconciliação de REPROCESSO do agregador ────────────────────────────────
//
// O agregador às vezes regrava as transações do cartão/conta com `of_tx_id`
// NOVO. Como o dedup é por id, as cópias velhas ficam e a conta DOBRA (medido:
// 1.094 linhas, R$ 302.953, 39 usuários). Aqui, por ORIGEM (ver
// services/dedupReprocesso): apaga a cópia cujo id o agregador NÃO manda mais
// quando ele re-enviou a mesma transação com id novo (gêmea no batch atual).
//
// ⚠️ Roda sobre a JANELA do batch (as datas que o agregador mandou agora). Como
// o batch traz os ids NOVOS (atuais), a cópia velha vira "fora do batch" → isto
// também LIMPA duplicata já existente no próximo sync, sem migration (dentro da
// janela de 90 dias; o que é mais antigo vem por limpeza à parte).
//
// ⚠️ NUNCA apaga sem gêmea no batch (origem), nunca toca linha manual, e NÃO
// afirma nada se a leitura falhar. Interruptor: OF_DEDUP_REPROCESSO=0.
async function reconciliarReprocesso(grupoId, walletNome, normalizadas) {
  if (process.env.OF_DEDUP_REPROCESSO === '0') return { apagadas: 0, reclassificadas: 0 };
  const batch = (normalizadas || []).filter((t) => t && t.externalId && t.data);
  if (!batch.length) return { apagadas: 0, reclassificadas: 0 };

  const batchIds = new Set(batch.map((t) => t.externalId));
  const datas = batch.map((t) => String(t.data).slice(0, 10)).sort();
  const minD = datas[0];
  const maxExcl = (() => {
    const d = new Date(datas[datas.length - 1] + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  })();

  let rows;
  try {
    const { data, error } = await supabase.from('transacoes')
      .select('id, of_tx_id, data, valor, observacao, categoria, parcela_num, parcela_total')
      .eq('grupo_id', grupoId).eq('carteira_nome', walletNome)
      .not('of_tx_id', 'is', null)
      .gte('data', minD).lt('data', maxExcl);
    if (error) return { apagadas: 0, reclassificadas: 0 };   // leitura falhou: não apaga nada
    rows = data || [];
  } catch { return { apagadas: 0, reclassificadas: 0 }; }

  const { aDeletar, reclassificar } = planejarDedupReprocesso({ dbRows: rows, batchIds });
  if (!aDeletar.length && !reclassificar.length) return { apagadas: 0, reclassificadas: 0 };

  let apagadas = 0, reclassificadas = 0;
  // Reclassifica ANTES de apagar — leva a categoria corrigida à mão pro sobrevivente.
  for (const { id, categoria } of reclassificar) {
    try {
      const { error } = await supabase.from('transacoes').update({ categoria }).eq('id', id);
      if (!error) reclassificadas++;
    } catch { /* ignora: cosmético */ }
  }
  for (let i = 0; i < aDeletar.length; i += 200) {
    const lote = aDeletar.slice(i, i + 200);
    try {
      const { error } = await supabase.from('transacoes').delete().in('id', lote);
      if (!error) apagadas += lote.length;
    } catch { /* ignora: tenta no próximo sync */ }
  }
  if (apagadas || reclassificadas) {
    console.log(`[of/dedup-reprocesso] ${walletNome}: ${apagadas} cópia(s) velha(s) apagada(s), ${reclassificadas} reclassificada(s)`);
  }
  return { apagadas, reclassificadas };
}

/** Insere transações novas (dedup por of_tx_id). Devolve quantas entraram. */
// `cambio` (opcional): `{ moedaConta, base, tabela }` quando a conta NÃO está na
// moeda base do grupo (migration 168) — o lançamento é gravado convertido, com o
// valor original ao lado, igual à conta em moeda estrangeira lançada à mão. Sem
// ele (todo grupo em real, com conta em real), a linha sai idêntica à de antes.
// `desde` (opcional): a data de corte da conexão (migration 202, "trazer
// movimentações a partir de"). Linha de dia anterior NÃO é gravada — por
// nenhuma sincronização, nem a do botão Atualizar (180 dias). Só a GRAVAÇÃO é
// filtrada: fatura, parcelas e dedup seguem vendo o lote inteiro.
async function inserirTransacoes(grupoId, userId, walletNome, txs, cambio = null, { desde = null } = {}) {
  const validas = filtrarPorCorte(txs, desde);
  if (!validas.length) return 0;

  const ids = validas.map((t) => t.externalId);
  const existentes = new Set();
  for (let i = 0; i < ids.length; i += 300) {
    const { data } = await supabase.from('transacoes')
      .select('of_tx_id').in('of_tx_id', ids.slice(i, i + 300));
    (data || []).forEach((d) => existentes.add(d.of_tx_id));
  }

  // ⚠️ O que o usuário APAGOU não pode voltar (migration 113). O dedup acima
  // olha a tabela `transacoes`: linha apagada não é encontrada e o sync
  // reimportaria como nova — excluir transação do Open Finance não adiantava
  // nada. Tolerante: sem a migration, segue o comportamento antigo.
  try {
    for (let i = 0; i < ids.length; i += 300) {
      const { data } = await supabase.from('of_tx_ignoradas')
        .select('of_tx_id').eq('grupo_id', grupoId).in('of_tx_id', ids.slice(i, i + 300));
      (data || []).forEach((d) => existentes.add(d.of_tx_id));
    }
  } catch { /* migration 113 pendente */ }

  // ── Melhora a descrição das linhas JÁ importadas ────────────────────────
  //
  // O sync nunca reescreve linha existente (de propósito — senão apagaria a
  // categoria que o usuário corrigiu à mão). Mas a descrição genérica é um
  // caso à parte: quem já importou 115 pix chamados só "Pix" ficaria com eles
  // pra sempre, mesmo depois do fix — e foi exatamente essa a queixa.
  //
  // ⚠️ ESTREITO DE PROPÓSITO: só troca quando a descrição GUARDADA é genérica
  // ("Pix", "TED"…) E a nova diz mais. Nunca toca em descrição que o usuário
  // escreveu ou corrigiu — pra isso ela teria de ser exatamente "Pix", o que
  // ninguém digita. Tolerante: falhar aqui não pode derrubar a importação.
  try {
    const melhoraveis = validas.filter((t) => existentes.has(t.externalId)
      && t.descricao && !RE_DESC_GENERICA.test(t.descricao));
    // Uma leitura por lote, e só das linhas com descrição GENÉRICA guardada
    // (ver linhasPorOfTxId). O teste JS abaixo continua valendo.
    const mapa = melhoraveis.length
      ? await linhasPorOfTxId(grupoId, melhoraveis.map((t) => t.externalId), 'id, observacao',
        (q) => q.filter('observacao', 'imatch', PG_DESC_GENERICA))
      : new Map();
    for (const t of melhoraveis) {
      const atual = linhaUnica(mapa, t.externalId);
      if (!atual || !RE_DESC_GENERICA.test(String(atual.observacao || ''))) continue;
      const nova = t.descricao.slice(0, 200);
      await supabase.from('transacoes')
        .update({ observacao: nova }).eq('id', atual.id);
      atual.observacao = nova;
    }
  } catch { /* melhoria cosmética: nunca derruba o sync */ }

  const converter = !!cambio && normalizarMoeda(cambio.moedaConta) !== normalizarMoeda(cambio.base);
  let novas = validas.filter((t) => !existentes.has(t.externalId)).map((t) => ({
    id_curto: idCurto(), grupo_id: grupoId, criado_por: userId || null,
    tipo: t.ehGasto ? 'Gasto' : 'Recebimento',
    categoria: t.categoria || 'Outros',
    valor: t.valor,
    // ⚠️ Conta fora da moeda base: `valor` na base, o original em `valor_moeda`
    //    (ver services/moeda.camposTransacao). Sem isto, num grupo em dólar
    //    R$ 100 do banco contariam como US$ 100 em todo o painel.
    ...(converter ? (({ valor, moeda, valor_moeda, taxa_brl }) => ({ valor, moeda, valor_moeda, taxa_brl }))(
      camposTransacao(t.valor, cambio.moedaConta, cambio.tabela, cambio.base)) : {}),
    observacao: (t.descricao || '').slice(0, 200),
    carteira_nome: walletNome,
    // Gasto em cartão nasce pago (ver CLAUDE.md). A exceção é a parcela ainda
    // não cobrada, que o normalize marca como não paga pra contar como prevista.
    pago: t.pago !== undefined ? t.pago : true,
    transferencia: !!t.transferencia,
    data: t.data,
    of_tx_id: t.externalId,
    of_card: t.card || null,
    of_bill_id: t.billId || null,
    of_bill_post_date: t.billPostDate || null,
    of_bill_forecast: t.billForecast || null,
    parcela_num: t.parcelaNum ?? null,
    parcela_total: t.parcelaTotal ?? null,
    parcela_grupo: t.parcelaGrupo ?? null,
  }));
  if (!novas.length) return 0;

  // Regra do usuário manda sobre o motor de palavras (migration 104): se ele já
  // corrigiu "FernandoPeixoto" pra Autocuidado, a importação nova não volta pra
  // "Outros". Best-effort — sem a migration, segue com a categoria automática.
  try {
    const { aplicarRegrasEmLote } = require('./regrasCategoria');
    await aplicarRegrasEmLote(grupoId, novas);
  } catch { /* migration 104 pendente */ }

  // A cobrança real ASSUME a previsão da recorrência (mesma conta, valor e
  // data próximos) em vez de virar uma linha nova — senão o gasto conta duas
  // vezes: uma projetada pelo cron, outra importada do banco.
  try {
    const { reconciliar } = require('./reconciliarPrevisto');
    const r = await reconciliar(grupoId, novas);
    if (r.reconciliadas) novas = r.restantes;
    if (!novas.length) return r.reconciliadas;
  } catch { /* sem reconciliação: insere tudo, como antes */ }

  // E o mesmo pro PREVISTO MANUAL (digitado à mão): a cobrança do banco assume
  // a previsão pendente quando é, COM PROVA (ehDuplicata), a mesma — em vez de
  // virar linha nova. Roda sobre o que a reconciliação de recorrência deixou,
  // é tolerante (nunca derruba o sync) e tem interruptor OF_ABSORVER_MANUAL=0.
  try {
    const { absorverManuais } = require('./reconciliarPrevisto');
    const m = await absorverManuais(grupoId, novas);
    if (m.absorvidas) novas = m.restantes;
    if (!novas.length) return m.absorvidas;
  } catch { /* sem absorção: insere tudo, como antes */ }

  // Colunas que podem não existir no ambiente (of_bill_id = migration 101,
  // parcela_* = migration 071). Se faltarem, reinsere sem elas em vez de
  // derrubar a sincronização inteira — são extras, não o dado principal.
  // ⚠️ Colunas de migration: se alguma não existir, o insert INTEIRO falha e a
  // importação perde o lote. Aqui o erro é reconhecido e o lote repetido sem
  // elas. `of_bill_post_date` é a 130; `of_bill_forecast` é a 162.
  const COLUNAS_OPCIONAIS = /of_bill_id|of_bill_post_date|of_bill_forecast|parcela_num|parcela_total|parcela_grupo/i;
  const semOpcionais = (r) => {
    const {
      of_bill_id, of_bill_post_date, of_bill_forecast,
      parcela_num, parcela_total, parcela_grupo, ...resto
    } = r;
    return resto;
  };

  let { error } = await supabase.from('transacoes').insert(novas);
  if (error && COLUNAS_OPCIONAIS.test(error.message || '')) {
    const limpas = novas.map(semOpcionais);
    ({ error } = await supabase.from('transacoes').insert(limpas));
    if (!error) return limpas.length;
  }
  if (error) {
    // Fallback 1 a 1 — a unique de of_tx_id ignora corrida entre syncs.
    let ok = 0;
    for (const row of novas) {
      let { error: e } = await supabase.from('transacoes').insert(row);
      if (e && COLUNAS_OPCIONAIS.test(e.message || '')) {
        ({ error: e } = await supabase.from('transacoes').insert(semOpcionais(row)));
      }
      if (!e) ok++;
    }
    return ok;
  }
  return novas.length;
}

/** Cria/atualiza a dívida (empréstimo/financiamento) vinda do OF. */
/** Texto comparável: sem acento, minúsculo, só letras/números. */
function normTexto(s) {
  return String(s || '').normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * A dívida MANUAL `m` é o mesmo contrato que a dívida `d` vinda do Open Finance?
 *
 * Os três critérios juntos (mesmo nº de parcelas + mesma parcela + mesmo banco)
 * são propositalmente estreitos: é muito mais barato deixar uma duplicata
 * passar do que FUNDIR duas dívidas diferentes do usuário. Note que o VALOR
 * TOTAL fica de fora de propósito — é justamente onde os dois divergem (o
 * usuário costuma anotar o saldo devedor; o banco manda o valor contratado).
 */
function mesmaDividaManual(m, d) {
  if (!m || !d || m.of_id) return false;
  if (m.status === 'quitada') return false;             // quitada não é a dívida em curso

  const parcelasM = Number(m.parcelas_total);
  const parcelasD = Number(d.parcelas_total);
  if (!parcelasM || !parcelasD || parcelasM !== parcelasD) return false;

  const vpM = Number(m.valor_parcela);
  const vpD = Number(d.valor_parcela);
  if (!vpM || !vpD || Math.abs(vpM - vpD) > 1) return false;  // centavos de diferença passam

  // O banco tem de aparecer no credor OU no título que o usuário digitou.
  const banco = normTexto(d.credor);
  if (!banco) return false;
  return `${normTexto(m.credor)} ${normTexto(m.titulo)}`.includes(banco);
}

/** Procura no banco a dívida manual gêmea de `d`. Tolerante à migration 100. */
async function gemeaManual(grupoId, d) {
  try {
    const { data, error } = await supabase.from('dividas')
      .select('id, titulo, credor, valor_parcela, parcelas_total, status, of_id')
      .eq('grupo_id', grupoId).is('of_id', null);
    if (error) return null;                              // 100 ainda não rodou
    return (data || []).find((m) => mesmaDividaManual(m, d)) || null;
  } catch { return null; }
}

async function upsertDivida(grupoId, userId, d) {
  const base = {
    grupo_id: grupoId, titulo: d.titulo, credor: d.credor, tipo: d.tipo,
    valor_total: d.valor_total, valor_parcela: d.valor_parcela,
    parcelas_total: d.parcelas_total, parcelas_pagas: d.parcelas_pagas,
    taxa_juros: d.taxa_juros, indexador: d.indexador,
    dia_vencimento: d.dia_vencimento, data_inicio: d.data_inicio,
    data_quitacao: d.data_quitacao, status: d.status, observacao: d.observacao,
  };

  // ⚠️ SEPARADO do `base` de propósito: a coluna é da migration 154 e, se ela
  // ainda não rodou, mencioná-la faria o upsert inteiro falhar e a dívida
  // sumir do painel. Mesma lição da 138 (detalhes do investimento) e da 120.
  const extra = {};
  if (d.proximo_vencimento) extra.proximo_vencimento = d.proximo_vencimento;
  if (d.saldo_devedor != null) extra.saldo_devedor = d.saldo_devedor;
  const semColuna = (e) => /proximo_vencimento|saldo_devedor/i.test(e && e.message || '');

  const { data: ja } = await supabase.from('dividas')
    .select('id').eq('grupo_id', grupoId).eq('of_id', d.externalId).maybeSingle();
  if (ja) {
    const { error } = await supabase.from('dividas').update({ ...base, ...extra }).eq('id', ja.id);
    if (error && semColuna(error)) await supabase.from('dividas').update(base).eq('id', ja.id);
    return 'atualizada';
  }

  // O usuário já tinha cadastrado essa dívida À MÃO? Então ADOTA a linha dele
  // em vez de criar uma segunda. Sem isto, quem lançou os empréstimos
  // manualmente e depois conectou o banco fica com a dívida DUPLICADA — e a
  // cópia manual normalmente traz o SALDO DEVEDOR no lugar do valor
  // contratado, o que infla o total devido do painel (caso real: um empréstimo
  // Nubank de 36×629,51 lançado como "R$ 18.255,88" convivendo com o
  // "Credito Pessoal · R$ 8.000" que o Open Finance trouxe do mesmo contrato).
  //
  // Adotar preserva o id — ou seja, o histórico de `divida_pagamentos`, a foto
  // e o lembrete que o usuário já tinha continuam valendo.
  const gemea = await gemeaManual(grupoId, d);
  if (gemea) {
    const of = { of_id: d.externalId, of_provider: PROVIDER, origem: 'of' };
    const { error } = await supabase.from('dividas')
      .update({ ...base, ...extra, ...of }).eq('id', gemea.id);
    if (error && semColuna(error)) {
      await supabase.from('dividas').update({ ...base, ...of }).eq('id', gemea.id);
    }
    return 'adotada';
  }

  const row = { ...base, ...extra, of_id: d.externalId, of_provider: PROVIDER, origem: 'of' };
  if (userId) row.criado_por = userId;
  let { error } = await supabase.from('dividas').insert(row);
  if (error && semColuna(error)) {
    const { proximo_vencimento: _pv, saldo_devedor: _sd, ...semPv } = row;
    ({ error } = await supabase.from('dividas').insert(semPv));
  }
  if (error && /of_id|of_provider|origem/i.test(error.message || '')) {
    // Migration 100 ainda não rodou: grava sem os campos OF (sem dedup, mas o
    // usuário vê a dívida). O aviso sai no retorno do sync.
    ({ error } = await supabase.from('dividas').insert({ ...base, criado_por: userId || null }));
    if (!error) return 'sem_migration';
  }
  if (error) throw new Error(`dívida: ${error.message}`);
  return 'criada';
}

/** Cria/atualiza o investimento vindo do OF. */
async function upsertInvestimento(grupoId, n) {
  const base = {
    grupo_id: grupoId, tipo: n.tipo, nome: n.nome, ticker: n.ticker,
    quantidade: n.quantidade, preco_unitario: n.preco_unitario,
    valor_aportado: n.valor_aportado, valor_atual: n.valor_atual,
    rentabilidade: n.rentabilidade, moeda: n.moeda,
    data_compra: n.data_compra, data_vencimento: n.data_vencimento,
    indexador: n.indexador, percentual_indexador: n.percentual_indexador,
    taxa_anual: n.taxa_anual, nome_completo: n.nome_completo, setor: n.setor,
    ultima_atualizacao: new Date().toISOString(),
  };
  // Detalhes da migration 138, separados de propósito: se ela ainda não rodou,
  // o insert falha por coluna inexistente e a gente REFAZ sem eles, em vez de
  // perder o investimento inteiro. É a mesma lição do `datas_manuais` e da 120
  // — coluna nova em caminho crítico não pode derrubar a feature.
  const extras = Object.fromEntries(Object.entries({
    valor_bruto: n.valor_bruto, ir_provisionado: n.ir_provisionado,
    iof_provisionado: n.iof_provisionado, saldo_bloqueado: n.saldo_bloqueado,
    carencia_ate: n.carencia_ate, data_emissao: n.data_emissao,
    instituicao: n.instituicao, categoria_anbima: n.categoria_anbima,
  }).filter(([, v]) => v !== undefined && v !== null));

  const limpo = Object.fromEntries(Object.entries(base).filter(([, v]) => v !== undefined));
  const colunaNova = (e) => /valor_bruto|ir_provisionado|iof_provisionado|saldo_bloqueado|carencia_ate|data_emissao|instituicao|categoria_anbima/i.test(e?.message || '');

  // ⚠️ LÊ OS CAMPOS QUE ESCREVERIA, não só o `id`. É o que permite PULAR o
  // UPDATE quando nada mudou — e era metade do egress da base: medido em
  // 16/09/2026, o sync fazia 52 mil UPDATEs por dia reescrevendo 700
  // investimentos de hora em hora com os mesmos valores.
  //
  // ⚠️ SÓ AS COLUNAS COMPARADAS, nunca `select('*')`. Medido na base: a linha
  // inteira são 950 bytes (39 colunas), e pedir tudo devolveria quase todo o
  // ganho do UPDATE evitado pela porta de trás — o custo aqui é byte que sai,
  // não número de campos. Sem base64 escondido: o maior campo é o nome, 66 B.
  const alvoCampos = { ...limpo, ...extras };
  const colunas = ['id', ...Object.keys(alvoCampos)].join(', ');
  let { data: ja, error: eLer } = await supabase.from('investimentos')
    .select(colunas).eq('grupo_id', grupoId).eq('of_id', n.externalId).maybeSingle();
  // Migration 138 pendente: pedir coluna que não existe derruba a leitura
  // inteira. Cai pro `*`, que sempre existe — ali os campos novos vêm ausentes,
  // a comparação acusa "mudou" e o caminho antigo (update + fallback) assume.
  if (eLer && colunaNova(eLer)) {
    ({ data: ja } = await supabase.from('investimentos')
      .select('*').eq('grupo_id', grupoId).eq('of_id', n.externalId).maybeSingle());
  }
  if (ja) {
    // ⚠️ `ultima_atualizacao` FICA DE FORA da comparação: ela muda a cada sync
    // por construção, então incluí-la faria "mudou" ser sempre verdade e a
    // economia seria zero. O efeito colateral é assumido e foi decidido pelo
    // dono: o campo passa a marcar "quando mudou de verdade", não "quando o
    // sync passou por aqui".
    if (!algoMudou(ja, alvoCampos)) return { resultado: 'inalterado', id: ja.id };

    const { error } = await supabase.from('investimentos').update(alvoCampos).eq('id', ja.id);
    if (error && colunaNova(error)) await supabase.from('investimentos').update(limpo).eq('id', ja.id);
    return { resultado: 'atualizado', id: ja.id };
  }
  const novo = { ...limpo, ...extras, of_id: n.externalId, of_provider: PROVIDER, origem: 'of' };
  // `.select('id')` não custa requisição nova (é a mesma), e o id evita a
  // SEGUNDA leitura que `sincronizarMovimentos` fazia logo em seguida.
  let { data: criado, error } = await supabase.from('investimentos').insert(novo).select('id').single();
  if (error && colunaNova(error)) {
    ({ data: criado, error } = await supabase.from('investimentos')
      .insert({ ...limpo, of_id: n.externalId, of_provider: PROVIDER, origem: 'of' })
      .select('id').single());
  }
  if (error) throw new Error(`investimento: ${error.message}`);
  return { resultado: 'criado', id: criado?.id || null };
}

/**
 * Algum campo que o sync escreveria está diferente do que já está gravado?
 *
 * ⚠️ NA DÚVIDA, DIZ QUE MUDOU. O erro de dizer "mudou" quando não mudou custa
 * uma requisição; o erro contrário congela o dado do cliente em silêncio, que é
 * o modo de falha que este projeto não perdoa. Por isso tipo inesperado,
 * objeto, array — tudo cai em `true`.
 */
function algoMudou(atual, alvo) {
  for (const [campo, novo] of Object.entries(alvo)) {
    if (campo === 'ultima_atualizacao') continue;
    if (!mesmoValor(atual ? atual[campo] : undefined, novo)) return true;
  }
  return false;
}

/**
 * 'YYYY-MM-DD' se o valor é uma data PURA — escrita assim, ou como a meia-noite
 * UTC que o Postgres devolve quando a coluna é `timestamptz`. Senão, null.
 */
function diaPuro(v) {
  if (typeof v !== 'string') return null;
  const m = v.match(/^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.0+)?(?:Z|[+-]00(?::?00)?))?$/);
  return m ? m[1] : null;
}

function mesmoValor(a, b) {
  if (a === b) return true;
  const vazioA = a === null || a === undefined;
  const vazioB = b === null || b === undefined;
  if (vazioA || vazioB) return vazioA && vazioB;
  // ⚠️ DATA GRAVADA × DATA LIDA. `investimentos.data_compra` é `timestamptz`:
  // o sync escreve "2026-01-15" e o banco devolve "2026-01-15T00:00:00+00:00".
  // Comparando como texto, TODO investimento com data de compra era regravado
  // a cada sync — foi o que manteve o UPDATE em 1:1 com a leitura depois da
  // correção de 16/09. Só meia-noite UTC conta como a mesma data: um horário
  // de verdade segue comparado ao pé da letra.
  const da = diaPuro(a);
  const db = diaPuro(b);
  if (da && db) return da === db;
  // Booleano nunca compara por número: `Number(true)` é 1, e 1 === true diria
  // "igual" pra coisas diferentes.
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b;
  if (typeof a === 'object' || typeof b === 'object') return false;   // na dúvida
  const na = Number(a);
  const nb = Number(b);
  // ⚠️ Numérico do PostgREST pode chegar como string ("1234.56"). Comparar como
  // texto diria que 1234.5 e 1234.50 são diferentes e o UPDATE nunca seria
  // pulado. A folga de 1e-9 é de ponto flutuante, não de dinheiro.
  if (Number.isFinite(na) && Number.isFinite(nb) && String(a).trim() !== '' && String(b).trim() !== '') {
    return Math.abs(na - nb) < 1e-9;
  }
  return String(a) === String(b);
}

/**
 * Grava a foto do patrimônio do dia (migration 140).
 *
 * ⚠️ UM PONTO POR DIA. O sync pode rodar várias vezes — cron, botão
 * "Atualizar", reconexão. Um ponto por execução faria a linha virar serrote
 * sobre um valor que mal mudou, e o gráfico contaria uma volatilidade que não
 * existe. Se já existe ponto de hoje, ele é ATUALIZADO.
 */
async function fotografarPatrimonio(grupoId) {
  // Sem investimento nenhum, a foto da noite (JOB 4) basta.
  return require('./patrimonio').fotografar(grupoId, { supabase, soComInvestimento: true });
}

/**
 * Busca e grava as movimentações de UM investimento (migration 139).
 *
 * ⚠️ NUNCA APAGA E REGRAVA. Diferente das parcelas previstas — que são
 * projeção — isto é HISTÓRICO: o banco pode parar de devolver uma movimentação
 * antiga (janela da API, mudança de custódia) e apagá-la deixaria o extrato do
 * usuário com buraco. Insere o que é novo, atualiza o que mudou, não toca no
 * resto. A `unique (investimento_id, of_mov_id)` é quem garante isso.
 *
 * Devolve quantas linhas novas entraram (0 quando não há nada ou a migration
 * ainda não rodou).
 */
// `taxa` (opcional): leva a movimentação pra moeda base do grupo, a mesma do
// investimento. Congelada na entrada — a linha nunca é regravada.
async function sincronizarMovimentos(grupoId, path, ofId, investimentoId, taxa = 1) {
  if (!path || !ofId) return 0;

  // O investimento tem de existir no nosso banco — é a FK da tabela. O id vem
  // pronto de `upsertInvestimento`, que acabou de ler a linha: sem isso eram
  // DUAS leituras do mesmo investimento a cada sync.
  let invId = investimentoId || null;
  if (!invId) {
    const { data: inv } = await supabase.from('investimentos')
      .select('id').eq('grupo_id', grupoId).eq('of_id', ofId).maybeSingle();
    if (!inv) return 0;
    invId = inv.id;
  }

  // `max: 3` páginas de 500 = até 1500 movimentações por papel. Quem tem mais
  // que isso num único investimento é caso de biblioteca, não de tela.
  const brutos = await celcoin.listarTransacoesInvestimento(path, ofId, { max: 3 });
  if (!brutos?.length) return 0;

  // ⚠️ MONTA TUDO ANTES DE ESCREVER. Antes era um upsert POR MOVIMENTAÇÃO, em
  // laço: medido em 16/09/2026, 23.900 gravações em 51,5h numa tabela com 502
  // linhas — quase toda gravação batendo na constraint sem mudar nada. É o
  // mesmo defeito que as transações tiveram (`linhasPorOfTxId`, 14/09) e que
  // as movimentações de investimento não chegaram a receber.
  const linhas = [];
  const vistos = new Set();
  for (const b of brutos) {
    const m = comDinheiroNaBase(normalizeMovimento(b), ['valor', 'valor_bruto', 'ir', 'iof'], taxa, ['preco_unitario']);
    if (!m.externalId || !m.data) continue;
    if (vistos.has(m.externalId)) continue;   // o payload repete o mesmo id
    vistos.add(m.externalId);
    linhas.push({
      grupo_id: grupoId, investimento_id: invId, of_mov_id: m.externalId,
      data: m.data, direcao: m.direcao, operacao: m.operacao, classe: m.classe,
      valor: m.valor, valor_bruto: m.valor_bruto, ir: m.ir, iof: m.iof,
      quantidade: m.quantidade, preco_unitario: m.preco_unitario,
    });
  }
  if (!linhas.length) return 0;

  // Uma leitura no lugar de N gravações. Migration 139 pendente sai calado,
  // igual a antes — não pode derrubar o sync, que já gravou o investimento.
  let jaGravados;
  try {
    jaGravados = await movimentosJaGravados(invId);
  } catch (e) {
    if (/investimento_movimentos/i.test(e?.message || '')) return 0;
    throw e;
  }

  const novas = linhas.filter((l) => !jaGravados.has(l.of_mov_id));
  if (!novas.length) return 0;

  // ⚠️ Continua UPSERT, não INSERT: dois syncs da mesma conexão podem se
  // cruzar, e a leitura acima é uma foto de um instante atrás. A constraint é
  // quem garante de verdade; o lote só evita bater nela 500 vezes à toa.
  const { error } = await supabase.from('investimento_movimentos')
    .upsert(novas, { onConflict: 'investimento_id,of_mov_id' });
  if (error) {
    if (/investimento_movimentos/i.test(error.message || '')) return 0;
    throw new Error(`movimentos de investimento: ${error.message}`);
  }
  return novas.length;
}

/**
 * Os `of_mov_id` que este investimento já tem gravados.
 *
 * ⚠️ PAGINADO. O PostgREST corta a resposta em 1.000 linhas EM SILÊNCIO, e um
 * papel antigo pode passar disso (o sync busca até 1.500 por rodada). Sem a
 * paginação, as de cima seriam consideradas ausentes e regravadas a cada sync —
 * o bug que esta função existe pra matar, de volta pela porta dos fundos.
 */
async function movimentosJaGravados(invId) {
  const vistos = new Set();
  for (let de = 0; de <= 5000; de += 1000) {
    const { data, error } = await supabase.from('investimento_movimentos')
      .select('of_mov_id').eq('investimento_id', invId).range(de, de + 999);
    if (error) throw new Error(error.message);
    for (const r of data || []) vistos.add(r.of_mov_id);
    if (!data || data.length < 1000) break;
  }
  return vistos;
}

/**
 * Cria/atualiza a caixinha e devolve o external id (pra reconciliação).
 *
 * ⚠️ Tolerante à migration 120 ainda não rodada: as colunas de remuneração são
 * novas, e a lição da casa é que coluna nova em caminho crítico derruba a
 * feature inteira antes do SQL rodar. Se o insert completo falhar, regrava só
 * com o que a 069 já tinha — a caixinha aparece no painel sem o "rende X% do
 * CDI", em vez de não aparecer.
 */
async function upsertCaixinha(grupoId, userId, conexaoId, n) {
  const base = {
    conexao_id: conexaoId, user_id: userId, grupo_id: grupoId,
    provider: PROVIDER, external_id: n.externalId,
    nome: n.nome, tipo: n.tipo, saldo: n.saldo, moeda: n.moeda,
    atualizado_em: n.atualizado_em || new Date().toISOString(),
  };
  const completo = {
    ...base,
    of_conta_id: n.of_conta_id,
    indexador: n.indexador, indexador_pct: n.indexador_pct, taxa_pre: n.taxa_pre,
    rate_type: n.rate_type, periodicidade: n.periodicidade, calculo: n.calculo,
  };

  const { error } = await supabase.from('of_caixinhas')
    .upsert(completo, { onConflict: 'provider,external_id' });
  if (!error) return n.externalId;

  const { error: e2 } = await supabase.from('of_caixinhas')
    .upsert(base, { onConflict: 'provider,external_id' });
  if (e2) throw new Error(`caixinha: ${e2.message}`);
  return n.externalId;
}

/**
 * Apaga as caixinhas da conta que o banco não mandou mais (o usuário fechou a
 * caixinha). É PROJEÇÃO do estado do banco, igual `of_faturas` — não há dado do
 * usuário aqui pra preservar.
 *
 * ⚠️ Só é chamado quando a leitura na Polp DEU CERTO. Reconciliar em cima de
 * uma falha de rede apagaria todas as caixinhas do cliente.
 */
async function reconciliarCaixinhas(grupoId, ofContaId, idsVistos) {
  if (!ofContaId) return 0;
  try {
    let q = supabase.from('of_caixinhas').delete()
      .eq('grupo_id', grupoId).eq('provider', PROVIDER).eq('of_conta_id', String(ofContaId));
    if (idsVistos.length) q = q.not('external_id', 'in', `(${idsVistos.map((i) => `"${i}"`).join(',')})`);
    const { error } = await q;
    return error ? 0 : 1;
  } catch { return 0; }   // migration 120 pendente (sem of_conta_id) → não reconcilia
}

// ── Orquestração ────────────────────────────────────────────────────────────

const repetidor = require('./repetirSyncOF').criarRepetidor({
  sincronizar: (id) => sincronizarConsentimento(id, { dias: 90 }),
});

/**
 * Sincroniza um consentimento inteiro. Cada bloco é tolerante: falha numa parte
 * não derruba o resto (e o motivo vai no relatório).
 *
 * @param {string} consentId  id do consentimento na Polp
 * @param {object} opts       { dias = 90 } janela de transações
 */
async function sincronizarConsentimento(consentId, { dias = 90 } = {}) {
  const { data: conexao } = await supabase.from('of_conexoes')
    .select('*').eq('provider', PROVIDER).eq('external_id', String(consentId)).maybeSingle();
  if (!conexao) return { erro: 'conexão desconhecida' };

  const { grupo_id: grupoId, user_id: userId } = conexao;
  // Conexão de empresa (migration 188): conta/cartão novo nasce "… PJ". Sem a
  // coluna, `select('*')` não a traz e isto é false — o sync segue igual.
  const empresarial = conexaoEmpresarial(conexao);
  // Data de corte (migration 202). Sem a coluna, `select('*')` não a traz e o
  // sync grava tudo, como sempre.
  const desdeCorte = conexao.importar_desde || null;
  // Titular da conexão (migration 239): hash do CPF digitado ao conectar ou
  // aprendido nos lançamentos. Sem a coluna, `select('*')` não a traz e a
  // conta aprende de novo a cada sync. Empresa fica de fora (ver titularConta).
  const titular = { hash: empresarial ? null : (conexao.titular_doc_hash || null) };
  let nomeDoUsuario;
  const hoje = hojeSP();
  const fromDate = new Date(Date.now() - dias * 864e5).toISOString().slice(0, 10);
  const relatorio = { contas: [], caixinhas: [], cartoes: [], dividas: [], investimentos: [], avisos: [] };

  // ── Moeda base do grupo (migration 168) ─────────────────────────────────
  //
  // ⚠️ GRUPO FORA DO REAL IMPORTA TUDO, CONVERTIDO (decisões do dono,
  // 17/09/2026). O Open Finance brasileiro só fala real:
  //   · CONTA e CARTÃO entram EM REAL dentro do grupo, e cada lançamento é
  //     gravado convertido pra base, com o original ao lado — igual à conta em
  //     dólar lançada à mão num grupo em real. O cartão fica na moeda dele
  //     (fatura, limite, pagamentos em real) e pagar/antecipar pela Sora é
  //     travado nele (`moeda.cartaoForaDaBase`).
  //   · EMPRÉSTIMO, INVESTIMENTO, MOVIMENTAÇÃO E CAIXINHA vivem em tabelas que
  //     o painel soma como moeda do grupo, sem coluna de original: entram
  //     CONVERTIDOS pelo câmbio do dia e são regravados a cada sync (o valor
  //     em dólar de um CDB em real muda com o câmbio — é o certo). Sem câmbio
  //     o item NÃO entra: gravar real como dólar é o erro que isto impede.
  //
  // Num grupo em real todo item do banco já está na base: taxa 1, nada muda.
  const base = await moedaBaseDoGrupo(grupoId);
  const grupoForaDoReal = base !== 'BRL';
  // Taxa da moeda de um item do banco pra base. 1 na base, `null` sem câmbio.
  const taxaDoBanco = async (moedaItem) => {
    const m = normalizarMoeda(moedaItem);
    if (m === base) return 1;
    return taxaEntre(m, base, await taxasParaBase([m], base));
  };

  // 1. Estado do consentimento. Sem AUTHORISED não há dado pra importar.
  let consent = null;
  try { consent = await celcoin.getConsentimento(consentId); }
  catch (e) { relatorio.avisos.push(`status: ${e.message}`); }

  const status = ((consent && consent.status) || '').toString().toUpperCase();
  if (status && status !== 'AUTHORISED') {
    await supabase.from('of_conexoes').update({
      status: status.toLowerCase(),
      ultimo_erro: status === 'REJECTED' ? 'Autorização recusada no banco. Conecte de novo e confira o CPF do titular.'
        : status === 'EXPIRED' ? 'Consentimento expirado. Conecte de novo.' : null,
    }).eq('id', conexao.id);
    return {
      pendente: status,
      urlToAuthenticate: (consent && consent.url_to_authenticate) || null,
      novas: 0,
    };
  }

  // LISTA que o provedor não entregou (500/rede, já repetida pelo cliente): as
  // outras partes seguem, nada é tratado como "não existe" e a conexão NÃO vira
  // erro. Relato de 27/11/2026: um 500 na lista de cartões abortava o sync
  // inteiro e o cliente lia "Erro no login". Recusa (4xx) segue abortando.
  const falhasDoProvedor = [];
  const listaOuFalha = async (parte, ler) => {
    try { return await ler(); }
    catch (e) {
      if (!celcoin.ehInstabilidade(e)) throw e;
      falhasDoProvedor.push({ parte, erro: String(e.message).trim() });
      return [];
    }
  };

  try {
    let novasTx = 0;

    if (grupoForaDoReal) {
      relatorio.avisos.push(
        `grupo em ${base}: valores do banco (em real) convertidos pra ${base} pelo câmbio do dia`);
    }

    // 2. CONTAS → wallet + transações
    // ⚠️ CONEXÃO SÓ DE CARTÃO (escopoConexaoOF): não pergunta pelas contas.
    // Sem conta no consentimento, a lista pode voltar 403 — e recusa aborta o
    // sync inteiro. Só pula quando o PROVEDOR confirma que é só cartão; lista
    // de produtos ausente ou desconhecida lê as contas como sempre.
    // ⚠️ Banco que obriga a marcar a conta (Itaú): a escolha da pessoa vale
    // também pelo que a nossa linha guardou ao conectar (`produtos`, 175).
    const soCartao = require('./escopoConexaoOF')
      .conexaoSoCartao(consent && consent.products, conexao.produtos);
    if (soCartao) relatorio.avisos.push('conexão só de cartão: contas não consultadas');
    for (const raw of soCartao ? [] : await listaOuFalha('contas', () => celcoin.listarContas(consentId))) {
      try {
        const n = normalizeConta(raw, conexao.instituicao);
        const walletNome = await upsertWallet(grupoId, userId, n, n.saldo, consentId, { empresarial });
        const txs = await celcoin.listarTransacoesConta(n.externalId, { fromDate });
        // Conta fora da moeda base: lançamentos convertidos (ver inserirTransacoes).
        const moedaConta = moedaDaConta(n);
        const cambio = moedaConta === base ? null
          : { moedaConta, base, tabela: await taxasParaBase([moedaConta], base) };
        if (!empresarial && !titular.hash) {
          if (nomeDoUsuario === undefined) {
            const { data: u } = await supabase.from('users').select('nome').eq('id', userId).maybeSingle();
            nomeDoUsuario = (u && u.nome) || '';
          }
          const doc = titularConta.aprenderTitular(txs, nomeDoUsuario);
          if (doc) {
            titular.hash = titularConta.hashDoc(doc);
            // Tolerante à 239 pendente: sem a coluna, só não fica guardado.
            const { error: eTit } = await supabase.from('of_conexoes')
              .update({ titular_doc_hash: titular.hash }).eq('id', conexao.id);
            if (eTit && !/titular_doc_hash/.test(eTit.message || '')) console.warn('[of] titular:', eTit.message);
          }
        }
        const normalizadasConta = txs.map((t) => normalizeTxConta(t, { titularHash: titular.hash }));
        const novas = await inserirTransacoes(grupoId, userId, walletNome, normalizadasConta, cambio, { desde: desdeCorte });
        novasTx += novas;
        // Limpa cópias velhas de reprocesso do agregador também na conta.
        await reconciliarReprocesso(grupoId, walletNome, normalizadasConta);
        relatorio.contas.push({
          conta: walletNome, saldo: n.saldo, txs: txs.length, novas,
          pendente_sync: !n.sincronizado || undefined,
        });

        // 2b. CAIXINHAS (saldos reservados) — só quando o banco diz que existem.
        // Bloco à parte e tolerante: caixinha é informativa, e falha aqui não
        // pode derrubar a conta nem as transações, que são o essencial.
        if (raw.balance && raw.balance.has_reserved_balance === true) {
          try {
            const reservas = await celcoin.listarSaldosReservados(n.externalId);
            const vistos = [];
            let total = 0;
            for (const r of reservas) {
              const c0 = normalizeCaixinha(r, n.externalId);
              if (!c0) continue;
              // ⚠️ Sem câmbio a caixinha não é regravada, mas CONTA como vista:
              // a reconciliação abaixo apagaria a que já existe.
              vistos.push(c0.externalId);
              const tCx = await taxaDoBanco(c0.moeda);
              if (tCx === null) {
                relatorio.avisos.push(`${c0.nome}: sem câmbio pra ${base} — caixinha não atualizada`);
                continue;
              }
              const c = tCx === 1 ? c0 : { ...comDinheiroNaBase(c0, ['saldo'], tCx), moeda: base };
              await upsertCaixinha(grupoId, userId, conexao.id, c);
              total = cent(total + c.saldo);
            }
            // Lista vazia é resposta VÁLIDA ("tem o produto, não tem reserva") —
            // e aí a reconciliação limpa o que sobrou de um sync anterior.
            await reconciliarCaixinhas(grupoId, n.externalId, vistos);
            relatorio.caixinhas.push({ conta: walletNome, quantidade: vistos.length, total });
          } catch (e) { relatorio.caixinhas.push({ conta: walletNome, erro: e.message }); }
        }
      } catch (e) { relatorio.contas.push({ erro: e.message }); }
    }

    // 3. CARTÕES → wallet 'Crédito' + fatura (datas reais!) + transações
    for (const raw of await listaOuFalha('cartoes', () => celcoin.listarCartoes(consentId))) {
      try {
        const bills = await celcoin.listarFaturas(raw.id);
        const n = normalizeCartao(raw, bills, hoje, conexao.instituicao);
        const walletNome = await upsertWallet(grupoId, userId, n, n.saldoFatura, consentId, { empresarial });

        const txs = await celcoin.listarTransacoesCartao(n.externalId, { fromDate });
        const normalizadas = txs.map((t) => normalizeTxCartao(t, hoje));

        // ⚠️ SIMULADO COM PLÁSTICO DE FORA (ver services/unbilledForaDoLimite.js).
        // O `unbilled_amount` só cobre os plásticos que o `limits[]` lista; o
        // `used_amount` cobre todos. Parcela futura num plástico ausente prova
        // que o simulado está inflado (Ricardo, Itaú, 28/12/2026: R$ 13.923,59
        // numa fatura de R$ 3.187,80). Aí ele é descartado e o saldo vai a 0:
        // o único leitor do saldo do cartão é o `faturaVista`, que com saldo 0
        // não entra no ramo do simulado e soma o ciclo + parcelas previstas
        // (a conta de todo mês futuro). Fatura já publicada não depende disto.
        // ⚠️ 0, e não "o que falta da publicada": se o cliente paga a anterior
        // pela Sora antes de o banco publicar o pagamento, aquele valor seria
        // lido como simulado da fatura seguinte.
        // ⚠️ SÓ NO ITAÚ, MEDIDO: o Itaú manda cada parcela com a data dela, então
        // a soma do ciclo é completa e é ela que bate com o app (Ricardo: 2.965,73
        // + compras do dia = 3.187,80). No Nubank a parcela só chega quando a
        // fatura é publicada, o ciclo sai a MENOS e trocar o simulado por ele
        // criaria valor errado (medido em 28/12: 6 cartões Nubank cairiam, um de
        // 1.517 pra 975). Lá o simulado inflado segue como estava.
        let simuladoDescartado = false;
        if (n.faturaSimulada != null && /^itau\b/i.test(semAcento(conexao.instituicao || ''))) {
          try {
            const fora = unbilledForaDoLimite(raw.limits, txs, bills);
            if (fora.valor > 0) {
              const fa = n.faturaAberta;
              const publicadaRestante = fa && fa.total != null
                ? Math.max(0, cent(fa.total - (fa.pago || 0))) : null;
              n.faturaSimulada = null;
              n.saldoFatura = 0;
              simuladoDescartado = true;
              if (fa) { fa.simulada = null; fa.restante = publicadaRestante; }
              await upsertWallet(grupoId, userId, n, n.saldoFatura, consentId, { empresarial });
              relatorio.avisos.push(
                `${walletNome}: fatura simulada descartada — parcelas futuras de plásticos fora do limite (${fora.plasticos.join(', ')}): ${formatar(fora.valor, moedaDaConta(n))}`);
            }
          } catch (e) { console.error('[of/simulado-plastico]', e.message); }
        }

        // `null` quando a leitura FALHA — diferente de [] ("não tem parcelamento").
        // Com null a projeção gravada fica intacta (ver gravarParcelasPrevistas).
        let parcelamentos = null;
        let parcelamentosErro = null;
        try { parcelamentos = await celcoin.listarParcelamentos(n.externalId, { estrito: true }); }
        catch (e) { parcelamentos = null; parcelamentosErro = e.message; }

        // Cartão fora da moeda base (o do OF é em real): lançamento convertido,
        // original em `valor_moeda` — é dele que a fatura soma. Na base, `null`
        // e a linha sai idêntica à de antes.
        const moedaCartao = moedaDaConta(n);
        const cambioCartao = moedaCartao === base ? null
          : { moedaConta: moedaCartao, base, tabela: await taxasParaBase([moedaCartao], base) };
        const novas = await inserirTransacoes(grupoId, userId, walletNome, normalizadas, cambioCartao, { desde: desdeCorte });
        // ⚠️ O HISTÓRICO JÁ IMPORTADO FICOU NA DATA DA COMPRA. Ver
        // reconciliarParcelas: sem isto a fatura do cliente nunca fecha com a
        // do banco, por mais certo que o cálculo esteja.
        const parcelasCorrigidas = await reconciliarParcelas(grupoId, normalizadas);
        // Limpa cópias velhas de reprocesso do agregador (ver reconciliarReprocesso).
        await reconciliarReprocesso(grupoId, walletNome, normalizadas);
        // Preenche a data de lançamento do emissor no histórico já importado
        // (migration 130). Aditivo: só onde está null.
        const bpdPreenchidas = await backfillBillPostDate(grupoId, normalizadas);
        // Mês de faturamento declarado pelo emissor (migration 162), sempre o
        // ATUAL: a fatura conferida pelo limite, logo abaixo, lê esta coluna e o
        // emissor remarca linhas depois do 1º envio (ver o comentário da função).
        await backfillBillForecast(grupoId, normalizadas);
        novasTx += novas;

        // ⚠️ A fatura AINDA ABERTA quase nunca tem `bill_total_amount` — o banco
        // só publica o total quando ela FECHA. Aí vale a REGRA DE OURO:
        //
        //     fatura = limite usado − parcelas a vencer
        //
        // NÃO some as transações importadas aqui. As parcelas que compõem a
        // fatura aberta só chegam quando ela é publicada, então a soma sai
        // sempre a MENOS (medido: R$ 1.870,24 numa fatura real de R$ 3.423,57).
        // A soma por transação fica como último recurso, pra emissor que não
        // informa limite usado.
        // ⭐ Com a FATURA SIMULADA da Polp não há nada a estimar: o banco disse
        // quanto é a fatura em andamento. Todo o bloco abaixo (limite usado,
        // parcelas a vencer, soma das transações) existe só porque esse número
        // não existia. Tendo ele, qualquer estimativa nossa seria pior.
        // ⚠️ declarada AQUI de propósito: o relatório logo abaixo a lê, e com
        // ela dentro do `if` o bloco inteiro estourava ReferenceError — o
        // try/catch engolia e o cartão saía do sync como { erro: ... }.
        let estimada = null;
        const temSimulada = n.faturaSimulada != null;
        if (!temSimulada && !simuladoDescartado && !(n.faturaAberta && n.faturaAberta.total > 0)) {
          // Parcela a vencer = transação com data no FUTURO. Medida, nunca
          // projetada (projetar já deu 6.379 onde o real era 2.504).
          const futuras = cent((txs || []).reduce((s, t) => {
            const d = ymd(t.transaction_date_time || t.bill_post_date);
            if (!d || d <= hoje) return s;
            const v = money(t.brazilian_amount) ?? money(t.amount);
            const credito = (t.credit_debit_type || '').toString().toUpperCase() === 'CREDITO';
            return (v == null || credito) ? s : s + Math.abs(v);
          }, 0));

          // ⚠️ O LIMITE USADO **NÃO** É A FATURA — e não dá pra converter um no
          // outro com o que o emissor entrega. Medido num Nubank real:
          //   limite usado 4.061,99 · fatura no app 3.423,57 → sobram 638,42
          // de parcelas de faturas FUTURAS ocupando limite hoje. Pra descontar,
          // precisaríamos saber quais são, e nenhuma fonte serve:
          //   · transações com data futura: a Celcoin manda parcela com a data
          //     da COMPRA, então vieram ZERO;
          //   · `parcelamentos`: devolve o mesmo parcelamento DUPLICADO (três
          //     linhas pro mesmo Mercado Livre, com paidInstallments 5, 3 e 1) —
          //     somando dá 2.887,67 ou 1.159,49 conforme a leitura, nenhuma
          //     perto de 638,42.
          // Ficar procurando a combinação que fecha é ajustar número até bater,
          // e isso com dinheiro na tela do cliente não se faz.
          //
          // Então a fatura em aberto sai do que dá pra AUDITAR: as transações
          // que o próprio usuário vê na lista logo abaixo do valor. Sai a menos
          // quando há parcelamento (a parcela desta fatura vem com a data da
          // compra) — e a tela diz isso, em vez de exibir um número redondo e
          // errado. O limite usado vai pra barra de limite, que é o lugar dele.
          estimada = faturaPorTransacoes(normalizadas, txs, n, hoje);
          const fonte = n.fonteFatura || 'ciclo';

          if (estimada != null) {
            const pago = n.faturaAberta ? n.faturaAberta.pago : 0;
            const restante = Math.max(0, cent(estimada - pago));
            await upsertWallet(grupoId, userId, n, -restante, consentId, { empresarial });
            relatorio.avisos.push(
              // Números do CARTÃO, na moeda dele (migration 168).
              `${walletNome}: banco não publicou o total da fatura em aberto — somada por ${fonte} = ${formatar(restante, moedaCartao)}` +
              ` · limite usado informado pelo emissor: ${n.limiteUsado == null ? 'não informado' : formatar(Number(n.limiteUsado), moedaCartao)}` +
              (futuras ? ` · parcelas datadas no futuro: ${formatar(futuras, moedaCartao)}` : ''));
            if (n.faturaAberta) { n.faturaAberta.total = estimada; n.faturaAberta.fonte = fonte; }
            else n.faturaAberta = { estimada: true, restante, fonte };
          }
        }

        // O pagamento da fatura JÁ vinha como transação, mas nunca chegava em
        // `pagamentos_fatura` — que é de onde sai `restante = fatura − pago`.
        // Sem isto a fatura ficava eternamente "em aberto" no painel mesmo
        // depois de paga (queixa real). Tolerante: não derruba o sync.
        let pagamentosRegistrados = 0;
        // Parcelas que o BANCO já sabe que vão cair e a Sora não: o Mercado
        // Pago manda parcela sem o marcador "N/M", então a 2ª nunca vira
        // transação e a fatura FUTURA saía a menos (medido: 282,27 onde o app
        // mostrava 558,78). Projeção — não vira transação.
        let parcelasProjetadas = 0;
        // Faturas PUBLICADAS pelo banco (migration 118). É o valor oficial —
        // até aqui a Sora recebia `bill_total_amount` a cada sync e descartava,
        // reconstruindo o número pela soma das transações importadas. Guardar
        // tira o valor da fatura do terreno da reconstrução (ver faturasBanco.js).
        let faturasSalvas = 0;
        let faturaConferida = null;
        try {
          const { data: w } = await supabase.from('wallets')
            .select('*')                       // '*': colunas novas (114) podem não existir
            .eq('grupo_id', grupoId).eq('of_conta_id', n.externalId).maybeSingle();
          if (w) {
            faturasSalvas = await salvarFaturas(grupoId, w.id, bills);
            pagamentosRegistrados = await registrarPagamentosDoOF(grupoId, w);
            // já buscado acima (antes do insert) — não pagar a chamada duas vezes
            // `normalizadas` entra pra NÃO projetar por cima do que o sync já
            // lançou: cartão que manda "N/M" tem a parcela futura redistribuída
            // como transação, e projetar de novo contaria em dobro.
            // As parcelas que JÁ estão gravadas neste cartão: o lote só traz
            // compra dos últimos `dias` (ver gravarParcelasPrevistas). Leitura
            // que falha = lista vazia = o comportamento de antes.
            const { data: jaGravadas } = await supabase.from('transacoes')
              .select('valor, data, observacao, parcela_num, parcela_total')
              .eq('grupo_id', grupoId).eq('carteira_nome', w.nome).gt('parcela_total', 1);
            parcelasProjetadas = await gravarParcelasPrevistas(
              grupoId, w, parcelamentos, hoje, normalizadas, jaGravadas || []);

            // ⭐ FATURA ABERTA CONFERIDA PELO LIMITE (services/marcaDoBanco.js).
            // Quando a marcação de fatura do EMISSOR (aberta + o que ele marcou
            // pra depois) bate AO CENTAVO com o limite usado que o banco informa,
            // a fatura aberta é a da marcação — é o caso do Mercado Pago (o
            // `unbilled_amount` da Polp vem 0) e do Nubank com mais de uma linha
            // de limite. Sem a coincidência, NADA muda. Lê o BANCO DE DADOS, não
            // o lote: parcela de compra antiga (fora dos 90 dias) também conta.
            // Interruptor: OF_FATURA_CONFERIDA=0.
            if (process.env.OF_FATURA_CONFERIDA !== '0' && w.dia_fechamento) {
              // ⚠️ A MESMA fatura em que a tela mostra o saldo: a SEGUINTE à
              // última publicada (`faturaVista` → `competenciaDoSimulado`), NÃO
              // a "atual". Entre o fechamento e o vencimento a "atual" é a fatura
              // já FECHADA — calcular por ela gravaria o valor da fechada no
              // lugar do da aberta.
              const comp = competenciaDoSimulado(w, await faturasDoCartao(w.id)) || competenciaAtual(w, hoje);
              const { data: abertas, error: eAb } = await supabase.from('transacoes')
                .select('tipo, valor, valor_moeda, categoria, observacao, of_bill_id, of_bill_forecast')
                .eq('grupo_id', grupoId).eq('carteira_nome', w.nome)
                .is('of_bill_id', null).gte('of_bill_forecast', comp);
              const conf = eAb ? null : faturaConferidaPeloLimite({
                linhas: abertas || [], competencia: comp, usados: usadosDoLimite(raw.limits, money),
              });
              if (conf && Math.abs(-Number(w.saldo) - conf.valor) > 0.01) {
                const { error: eSaldo } = await supabase.from('wallets').update({ saldo: -conf.valor }).eq('id', w.id);
                if (!eSaldo) faturaConferida = conf;
              }
            }
          }
        } catch { /* ignora */ }

        relatorio.cartoes.push({
          cartao: walletNome, limite: n.extras.limite,
          fatura: n.faturaAberta, estimada: estimada != null || undefined,
          txs: txs.length, novas,
          pagamentos_fatura: pagamentosRegistrados || undefined,
          parcelas_previstas: parcelasProjetadas || undefined,
          fatura_conferida: faturaConferida || undefined,
          // ⚠️ Observabilidade da redistribuição. Sem estes três campos, "a
          // fatura continua errada depois do sync" vira adivinhação: não dá pra
          // saber se a API não devolveu plano, se devolveu e nada casou, ou se
          // casou e o update falhou. Foi exatamente o que aconteceu.
          parcelamentos_lidos: parcelamentosErro ? `ERRO: ${parcelamentosErro}`
            : (parcelamentos ? parcelamentos.length : 0),
          parcelas_reconciliadas: parcelasCorrigidas || undefined,
          bill_post_date_preenchidas: bpdPreenchidas || undefined,
          faturas_banco: faturasSalvas || undefined,
        });
      } catch (e) { relatorio.cartoes.push({ erro: e.message }); }
    }

    // 4. EMPRÉSTIMOS + FINANCIAMENTOS → aba Dívidas
    for (const [kind, lista] of [
      ['emprestimo', await celcoin.listarEmprestimos(consentId)],
      ['financiamento', await celcoin.listarFinanciamentos(consentId)],
    ]) {
      for (const raw of lista) {
        try {
          // A moeda do contrato sai antes: o texto do saldo devedor precisa dela.
          const tSaldo = await taxaDoBanco(contratoDe(raw).currency || moeda(contratoDe(raw).contract_amount));
          const d0 = normalizeDivida(raw, kind,
            (v) => formatar(tSaldo === null || tSaldo === 1 ? v : cent(v * tSaldo), tSaldo === null ? null : base));
          if (!d0) { relatorio.dividas.push({ pulado: 'sem valor contratado', id: raw.id }); continue; }
          // Moeda do contrato (o Open Finance brasileiro manda real) → base do grupo.
          const contrato = contratoDe(raw);
          const tDiv = await taxaDoBanco(contrato.currency || moeda(contrato.contract_amount));
          if (tDiv === null) { relatorio.dividas.push({ pulado: `sem câmbio pra ${base}`, titulo: d0.titulo }); continue; }
          const d = comDinheiroNaBase(d0, ['valor_total', 'valor_parcela', 'saldo_devedor'], tDiv);
          const r = await upsertDivida(grupoId, userId, d);
          if (r === 'sem_migration') relatorio.avisos.push('rode sql/100_dividas_open_finance.sql (dívidas sem dedup até então)');
          if (r === 'adotada') {
            relatorio.avisos.push(
              `${d.titulo}: já existia cadastrada à mão — a linha do usuário foi vinculada ao contrato do banco `
              + `(sem duplicar; valor e parcelas passam a vir do ${d.credor || 'banco'})`);
          }
          relatorio.dividas.push({ titulo: d.titulo, tipo: d.tipo, valor: d.valor_total, resultado: r });
        } catch (e) { relatorio.dividas.push({ erro: e.message }); }
      }
    }

    // 5. INVESTIMENTOS (5 famílias) → aba Investimentos
    for (const raw of await celcoin.listarInvestimentos(consentId)) {
      try {
        const n0 = normalizeInvestimento(raw);
        if (n0.valor_atual == null) {
          relatorio.investimentos.push({ pulado: 'saldo ainda não sincronizado', nome: n0.nome });
          continue;
        }
        // Moeda da posição → base do grupo. `rentabilidade` é razão (não muda)
        // e `quantidade` não é dinheiro.
        const tInv = await taxaDoBanco(n0.moeda);
        if (tInv === null) {
          relatorio.investimentos.push({ pulado: `sem câmbio pra ${base}`, nome: n0.nome });
          continue;
        }
        const n = tInv === 1 ? n0 : {
          ...comDinheiroNaBase(n0,
            ['valor_aportado', 'valor_atual', 'valor_bruto', 'ir_provisionado', 'iof_provisionado', 'saldo_bloqueado'],
            tInv, ['preco_unitario']),
          moeda: base,
        };
        const r = await upsertInvestimento(grupoId, n);
        relatorio.investimentos.push({ nome: n.nome, tipo: n.tipo, valor: n.valor_atual, resultado: r.resultado });

        // 5B. MOVIMENTAÇÕES do investimento (migration 139) — aportes,
        //     resgates e proventos. É daqui que saem a aba Aportes, o card de
        //     dividendos e o gráfico de evolução, todos vazios até hoje.
        //
        // ⚠️ SÓ POSIÇÃO VIVA. É UMA CHAMADA POR INVESTIMENTO, e o Open Finance
        // devolve o histórico inteiro do produto: medido na base, 434
        // investimentos dos quais só 102 têm saldo. Buscar todos custaria 4×
        // mais rede pra trazer o extrato de papel que já foi resgatado e não
        // aparece na tela. Pior caso de um usuário: 27 chamadas.
        //
        // Tolerante de propósito: falhar aqui não pode derrubar o sync, que já
        // gravou o investimento logo acima.
        if ((n.valor_atual || 0) > 0.005) {
          try {
            // O id vem de `upsertInvestimento`, que acabou de ler a linha —
            // uma leitura a menos por investimento, por sync.
            await sincronizarMovimentos(grupoId, raw.__path, n.externalId, r.id, tInv);
          } catch (e) {
            console.warn('[celcoin] movimentos de investimento:', e.message);
          }
        }
      } catch (e) { relatorio.investimentos.push({ erro: e.message }); }
    }

    // 5C. FOTO DO PATRIMÔNIO. O cron diário já grava isso, mas ele roda uma vez
    // por dia: quem acabou de conectar o banco esperaria até a meia-noite pra
    // ver o primeiro ponto do gráfico. Aqui o ponto nasce no mesmo instante em
    // que os valores chegam.
    //
    // ⚠️ UM PONTO POR DIA, por grupo. Sem isso, quem sincroniza cinco vezes
    // numa tarde criaria cinco pontos no mesmo dia e a linha viraria serrote
    // sobre um valor que mal mudou.
    try { await fotografarPatrimonio(grupoId); } catch { /* nunca derruba o sync */ }

    // 5D. CONTA DA EMPRESA (migration 189). Conta do banco vinculada a uma
    // conta do Sora Negócios: as transações que acabaram de chegar entram no
    // caixa da empresa. Tolerante por dentro — nunca derruba o sync, e sem a
    // 189 não acha vínculo nenhum e não faz nada.
    {
      const espelho = await espelharDoConsentimento(consentId);
      for (const e of espelho) {
        if (e.inseridos || e.juntados || e.atualizados) {
          relatorio.avisos.push(`empresa: +${e.inseridos} no caixa, ${e.juntados} juntados, ${e.atualizados} atualizados`);
        }
      }
    }

    // Sincronização INCOMPLETA: `ultima_sync` não anda (ela afirma que veio
    // tudo) e o motivo fica gravado. Consentimento confirmado como autorizado
    // segue "updated" — marcar erro ofereceria "Autorizar" numa conexão boa e
    // deixaria o /conectar tratá-la como tentativa morta (recriar REVOGA). Sem
    // essa confirmação, o status não é mexido.
    const incompleto = falhasDoProvedor.length > 0;
    if (incompleto) relatorio.falhas = falhasDoProvedor;
    await supabase.from('of_conexoes').update(incompleto ? {
      ...(status === 'AUTHORISED' ? { status: 'updated' } : {}),
      ultimo_erro: falhasDoProvedor.map((f) => f.erro).join(' | ').slice(0, 300),
    } : {
      status: 'updated', ultima_sync: new Date().toISOString(), ultimo_erro: null,
    }).eq('id', conexao.id);
    // O próximo webhook pode demorar horas: tenta de novo por conta própria.
    if (incompleto) repetidor.falhou(String(consentId));
    else repetidor.deuCerto(String(consentId));

    // ── O QUE O BANCO DE FATO LIBEROU (migration 175) ──────────────────────
    //
    // Relato de cliente (25/09/2026): o cartão do BTG não aparece, e ele já
    // reconectou três vezes — inclusive limpando tudo pelo app do banco. A
    // conta vem, o cartão não, e nada na tela explicava por quê. Cada volta
    // dessas cria um consentimento novo, que a Polp cobra.
    //
    // `GET /consents/{id}/resources` responde exatamente essa pergunta: o
    // status de cada recurso NA INSTITUIÇÃO, consultado em tempo real. É o
    // que distingue "este banco não expõe esse cartão no Open Finance" de
    // "está fora no momento" — e a doc é explícita que TEMPORARILY_UNAVAILABLE
    // pede retry, não aviso ao usuário.
    //
    // ⚠️ SÓ QUANDO NENHUM CARTÃO VEIO. É uma chamada por sync, e a Celcoin
    // dispara o webhook de hora em hora por conexão: consultar sempre seriam
    // ~1.000 chamadas/dia pra confirmar o óbvio em quem já recebe o cartão.
    // Aqui ela roda no único caso em que a resposta muda alguma coisa.
    // ⚠️ Lista de cartões que FALHOU não é "nenhum cartão veio".
    if (!relatorio.cartoes.length && !falhasDoProvedor.some((f) => f.parte === 'cartoes')) {
      try {
        const rs = await celcoin.listarResources(consentId);
        const enxuto = (Array.isArray(rs) ? rs : []).map((r) => ({ type: r.type, status: r.status }));
        const { error } = await supabase.from('of_conexoes')
          .update({ recursos: enxuto, recursos_em: new Date().toISOString() })
          .eq('id', conexao.id);
        if (error) relatorio.avisos.push(`recursos não gravados: ${error.message}`);
      } catch (e) {
        // Só funciona com o consentimento AUTHORISED (a doc avisa). Falhar
        // aqui custa o diagnóstico, nunca o sync.
        relatorio.avisos.push(`resources: ${e.message}`);
      }
    }

    // Limite de gasto: com o Open Finance a maior parte das despesas passa a
    // entrar por AQUI, e o alerta de teto não existia neste caminho.
    // Chamado UMA vez no fim do sync, não por transação: a dedup do serviço já
    // garante um aviso por limite por mês, mas chamar a cada linha importada
    // seria dezenas de leituras à toa.
    if (novasTx > 0) {
      require('./limites').verificarLimiteEmBackground(grupoId, null);
      // Duplicata nasce AQUI: ou o provedor mandou a mesma compra duas vezes,
      // ou a pessoa já tinha digitado o que o banco acabou de trazer. Este é o
      // instante certo pro Watson olhar — e ele só fala do que apareceu nas
      // últimas 24h, pra não repetir o mesmo alerta a cada sync.
      require('./duplicadas').avisarDuplicadasEmBackground(grupoId, null);
    }

    // BAIXA AUTOMATICA DAS PREVISOES (migration 165).
    //
    // ⚠️ SO AGE COM A CHAVE LIGADA, que nasce `false` — pra quem nao ligou,
    // esta linha e um SELECT e nada mais. E mesmo ligada, ela nunca cria
    // transacao: a cobranca do banco JA E o pagamento, e criar outra linha
    // seria a duplicata que este trabalho existe pra eliminar. Ela so amarra
    // a transacao existente a ocorrencia.
    //
    // ⚠️ Ambiguidade e conta de valor variavel continuam esperando
    // confirmacao humana — ver as travas em `services/casarPrevisao.js`.
    //
    // Tolerante de proposito: e conveniencia no fim do sync; derrubar a
    // sincronizacao inteira por causa dela trocaria um problema pequeno por
    // um grande.
    try {
      await require('./baixaPrevisao').aplicarBaixaAutomatica(grupoId, userId);
    } catch { /* nunca derruba o sync */ }

    return { novas: novasTx, ...relatorio };
  } catch (e) {
    await supabase.from('of_conexoes').update({
      status: 'error', ultimo_erro: String(e.message).slice(0, 300),
    }).eq('id', conexao.id);
    return { erro: e.message, ...relatorio };
  }
}

module.exports = {
  PROVIDER,
  sincronizarConsentimento,
  // expostos pra teste/diagnóstico (puros, sem banco)
  money, pct, cetParaMensal, diaDoMes, categoriaDe,
  ehPagamentoFatura: require('./categorizar').ehPagamentoFatura,
  normalizeConta, normalizeCaixinha, normalizeCartao, normalizeTxConta, normalizeTxCartao, faturaPorTransacoes,
  descricaoTx, documentoMascarado,
  normalizeDivida, normalizeInvestimento, normalizeMovimento, classeMovimento,
  ultimaFaturaPublicada, faturaPorLimite,
  mesmaDividaManual, normTexto,
  limiteTotalDoCartao, escolherFaturaAberta, pagoDaFatura, tipoInvestimento, diaMaisFrequente,
  faturaSimulada, unbilledDoCartao, usadoDoCartao, usoConhecido, nomeDoCartao,
  modalidadeVazia, semModalidadeVazia, patchDoSaldo, patchReconciliacaoParcela,
  reconciliarParcelas, backfillBillPostDate, backfillBillForecast, inserirTransacoes,
  RE_DESC_GENERICA, PG_DESC_GENERICA,
  analisarParcelamentos, normalizeParcelamento, assinaturaCompra,
  parcelaDaDescricao, parcelaDaTx, baseSemMarcador, dataDaParcela, grupoDaParcela,
  // Corte de egress dos investimentos (16/09/2026) — `npm run eval:sync-investimentos`.
  // As duas primeiras são puras; as outras tocam banco e são exercitadas com o
  // Supabase falso do eval.
  algoMudou, mesmoValor, upsertInvestimento, sincronizarMovimentos,
  comDinheiroNaBase,
  // Conta PJ do Open Finance (migration 188) — `npm run eval:conta-pj` (banco falso).
  upsertWallet,
};
