// =============================================================================
// faturaVista — QUAL VALOR A TELA MOSTRA numa fatura, e se ela já foi paga.
//
// FONTE ÚNICA das duas rotas de fatura (`/fatura/status` e `/faturas`) e do
// feed da agenda. Antes cada uma decidia a sua e as telas divergiam no mesmo
// cartão.
//
// ── A ORDEM DE PRIORIDADE (do mais confiável pro menos) ─────────────────────
//
// 1. FATURA PUBLICADA PELO BANCO (of_faturas, migration 118) — a VERDADE.
//    `bill_total_amount` menos `payments[]`. É literalmente o número que o
//    cliente vê no app do banco, então não há o que reconstruir.
//    Isto entrou porque reconstruir falhava de três jeitos diferentes, todos
//    vistos em produção: transação faltando (app R$ 1.035,55 × banco
//    R$ 1.788,00), carteira duplicada contando a mesma compra duas vezes, e
//    parcela sem marcador "N/M" sumindo da fatura.
//
// 2. FATURA SIMULADA (`simulated_bill_total_amount`, chega em `wallets.saldo`
//    como `−fatura`) — pro ciclo que o emissor ainda NÃO publicou.
//    ⚠️ E SÓ NA COMPETÊNCIA CERTA. A doc da Polp define o campo como "soma dos
//    débitos SEM FATURA no ciclo atual (após o último `bill_closing_date`, até
//    +31 dias)" — ou seja, é o ciclo SEGUINTE ao da última fatura publicada,
//    que nem sempre é a competência atual. Quando o emissor atrasa (o Mercado
//    Pago nunca publica a fatura em aberto), o simulado é uma fatura que já
//    FECHOU; pendurá-lo na competência atual mostrava o valor de uma fatura em
//    cima dos lançamentos de outra (R$ 560,68 de agosto exibido como setembro).
//    ⚠️ O simulado já vem LÍQUIDO de pagamentos — descontar `pago` de novo
//    zeraria fatura que ainda está de pé.
//
// 3. SOMA DO CICLO + parcelas previstas (of_parcelas_previstas, migration 116)
//    — o fallback pra fatura que ninguém publicou nem simulou (tipicamente a
//    futura). Medido: 282,27 + 276,51 = 558,78, igual ao app do MP.
//
// 4. CARTÃO MANUAL → `fatura − pago`, como sempre foi.
//
// `quitada` é sinal de NAVEGAÇÃO (a tela pula pra fatura seguinte) e segue a
// regra literal: só encerra a fatura o pagamento feito DEPOIS do fechamento.
// =============================================================================
const { competenciaAtual, competenciaVizinha, hojeSP } = require('./cicloFatura');
const competenciaVizinhaDe = (c, comp) => competenciaVizinha(c, comp, 1);
const { pagamentosDaFatura, quitadaDepoisDoFechamento, pagamentosDoCartao } = require('./faturaRollover');
const { faturasDoCartao, competenciaDoSimulado, pagoPorCompetencia } = require('./faturasBanco');

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Pagamentos depois da última fatura PUBLICADA, na ordem em que o banco os
 * aplica: primeiro quitam a publicada; o que SOBRA abate o ciclo seguinte
 * (se foi pago até o fechamento dele) ou paga esse ciclo (se foi depois).
 *
 * RELATO (dono, nov/2026): fatura do Mercado Pago fechada em R$ 1.872,06 no
 * banco e R$ 5.771,63 na Sora. O MP deixa abater a fatura em curso, e o banco
 * fecha a fatura LÍQUIDA desses abatimentos. Ao centavo:
 *   5.771,63 (compras do ciclo) − 2.899,57 (25/10) − 500 (07/11) − 500 (08/11)
 *   = 1.872,06
 * A Sora atribuía cada pagamento pela "fatura de vencimento mais próximo"
 * (`competenciaDoPagamento`) — o de 25/10 caía em OUTUBRO, já quitada pelo de
 * 09/10, e novembro ficava sem abatimento nenhum.
 *
 * ⚠️ Só vale quando a ANTERIOR está publicada: é o total dela que diz quanto
 * de cada pagamento ia pra ela. Sem esse total não há como separar.
 *
 * ⚠️ E SÓ NO MERCADO PAGO (`ehMercadoPago`). A versão pra todo emissor foi
 * MEDIDA antes de subir (324 faturas, 5 mudavam) e errava nas outras 4: o
 * CAIXA manda o mesmo boleto DUAS vezes ("PGTO.BOLETO" + "AUT. PGTO. BOLETO")
 * e crédito de RENEGOCIAÇÃO como pagamento; no Bradesco convivem o "paga"
 * manual e o PIX do banco da mesma fatura. Somados em sequência, esses
 * duplicados viravam "abatimento" e ZERAVAM faturas em aberto (R$ 75,50 do
 * CAIXA Platinum, R$ 906,93 do Bradesco). Abater a fatura em curso é recurso
 * do MP, e lá a conta fecha ao centavo. Com o recorte: 1 de 324 muda.
 * Conferido também em outubro (publicada): 4.846,53 − 2.100 = 2.746,53 contra
 * 2.792,67 publicados — a diferença (46,14) é a mesma que setembro tem no
 * sentido oposto, uma compra que nós e o banco pomos em ciclos vizinhos.
 *
 * @param {{ totalAnterior:number, fechAnterior:string, fimCiclo:string,
 *           pagamentos: {valor:number, data:string}[] }} p   datas 'YYYY-MM-DD'
 * @returns {{ abatido:number, pagoDepois:number }}
 */
/**
 * O cartão é do Mercado Pago? Pela INSTITUIÇÃO da conexão (`of_conexoes`),
 * nunca pelo nome da carteira — o cliente pode renomeá-la. Na dúvida, false
 * (fica o cálculo de sempre).
 */
// ⚠️ Sem barra invertida de propósito: um `s` já se perdeu em escape aqui
// (virou `s*` e deixava "Mercado Pago" de fora). Travado no eval.
const instituicaoEhMercadoPago = (nome) => /mercado[ _-]*pago/i.test(String(nome || ''));

async function ehMercadoPago(cartao) {
  if (!cartao) return false;
  try {
    const supabase = require('../db/supabase');
    // ⚠️ `undefined` = o chamador não pediu a coluna (mesma lição do
    // `comLimiteUsado`). O detalhe da fatura, o zap e a agenda liam o cartão
    // sem ela, e o mesmo cartão do MP saía com um valor na lista e outro ali.
    let consent = cartao.of_consent_id;
    if (consent === undefined && cartao.id) {
      const lida = await supabase.from('wallets').select('of_consent_id').eq('id', cartao.id).maybeSingle();
      consent = lida.data && lida.data.of_consent_id;
    }
    if (!consent) return false;
    const { data } = await supabase.from('of_conexoes').select('instituicao')
      .eq('external_id', String(consent)).maybeSingle();
    return instituicaoEhMercadoPago(data && data.instituicao);
  } catch { return false; }
}

function abatimentosDoCiclo({ totalAnterior, fechAnterior, fimCiclo, pagamentos }) {
  let falta = Math.max(0, cent(totalAnterior));
  let abatido = 0, pagoDepois = 0;
  const ordem = [...(pagamentos || [])]
    .filter((p) => p && p.data && String(p.data).slice(0, 10) > fechAnterior)
    .sort((a, b) => String(a.data).localeCompare(String(b.data)));
  for (const p of ordem) {
    let v = cent(p.valor);
    if (v <= 0) continue;
    const usa = Math.min(falta, v);
    falta = cent(falta - usa);
    v = cent(v - usa);
    if (v <= 0) continue;
    if (String(p.data).slice(0, 10) <= fimCiclo) abatido = cent(abatido + v);
    else pagoDepois = cent(pagoDepois + v);
  }
  return { abatido, pagoDepois };
}

/**
 * @param {object} cartao  wallet ({ id, saldo, of_conta_id, dia_fechamento, dia_vencimento })
 * @param {string} competencia  'YYYY-MM'
 * @param {object} st  saída de faturaRollover.statusFatura (fatura/pago/restante/ciclo)
 * @param {object} deps  injeção pra teste:
 *        { parcelasPrevistas(cartaoId, competencia) -> {total},
 *          faturasBanco(cartaoId) -> [ {competencia,total,pago,...} ] }
 */
/**
 * O "simulado" é, na verdade, o LIMITE USADO cru?
 *
 * ⚠️ ESTA É A TRAVA DA REGRA DE OURO — "nunca exibir o limite usado como Fatura
 * atual". A fatura simulada nasce de `used_amount − unbilled_amount`. Quando o
 * emissor manda `unbilled_amount: 0`, a conta degenera e o resultado É o limite
 * usado, sem mais nada.
 *
 * Zero pode ser legítimo: a fatura fechou e ninguém comprou nada desde então.
 * O que denuncia o dado ruim é a CONTRADIÇÃO — o emissor dizer que nada está
 * sem faturar enquanto o ciclo ABERTO tem lançamento. Compra em ciclo aberto é,
 * por definição, não faturada. Se há uma, `unbilled` não podia ser 0.
 *
 * CASO REAL (Inter, set/2026) que trouxe esta função:
 *   used_amount ..... R$ 10.217,60
 *   unbilled_amount . R$ 0,00        ← o emissor
 *   ciclo aberto .... R$ 180,00 numa compra, sem bill_id
 *   histórico ....... faturas de R$ 135 a R$ 870/mês, 24 meses
 * A Sora exibia R$ 10.217,60 — dezesseis vezes a fatura típica do cartão.
 *
 * ⚠️ NÃO é "todo simulado igual ao usado é suspeito". Sem movimento no ciclo, a
 * igualdade é esperada e o número é adotado como antes — é o caso que o
 * `eval:fatura-of` trava (`faturaPorLimite(3423.57, 0) = 3423.57`).
 */
function simuladoEhOLimiteUsado(cartao, st, previstas = null) {
  const usado = Number(cartao && cartao.of_limite_usado);
  if (!Number.isFinite(usado) || usado <= 0) return false;
  // O simulado é exatamente o limite usado?
  if (Math.abs(cent(-cartao.saldo) - cent(usado)) > 0.01) return false;
  // …e existe movimento no ciclo aberto, que o emissor deveria ter contado?
  if (cent(st && st.fatura) > 0) return true;
  // ⚠️ PARCELA DE FATURA SEGUINTE DENTRO DO LIMITE USADO é a mesma contradição:
  // ela ocupa o limite e não é desta fatura, então o usado não pode ser o valor
  // dela. Sem isto, nos dias logo após o fechamento (ciclo sem compra nova) a
  // fatura mostrava o limite usado inteiro. Medido em 15/12/2026: R$ 7.160,70
  // num cartão cuja parcela do mês é 529,15 e as seguintes somam 6.631,55 —
  // exatamente 7.160,70. As parcelas têm de CABER no usado (folga de R$ 1 pelo
  // arredondamento): se não cabem, a projeção é que está velha, e o banco vale.
  const nesta = cent(previstas && previstas.nesta), depois = cent(previstas && previstas.depois);
  return depois > 0 && nesta + depois <= usado + 1;
}

/**
 * O simulado SEM a fatura anterior que fechou e ainda não foi paga.
 *
 * ⚠️ O LIMITE USADO CONTA A FATURA FECHADA ATÉ ELA SER PAGA. O simulado nasce de
 * `used_amount − unbilled_amount` (ver `faturaPorLimite` no sync), então entre o
 * FECHAMENTO de uma fatura e o PAGAMENTO dela ele traz as duas: a fechada e a
 * que está correndo. A regra de ouro foi medida com a anterior já paga.
 *
 * CASO REAL (Ricardo, Itaú, 28/12/2026): fatura de janeiro fechada em 25/12 e
 * vencendo 04/01, R$ 6.573,64 em aberto. Fevereiro aparecia com R$ 13.923,59
 * contra R$ 3.187,80 no app do banco. Medido em 47 cartões no mesmo dia: 17
 * estavam nessa janela; descontada a anterior, 15 caem no que o ciclo soma —
 * um Nubank de R$ 2.965,44 vai a 745,91 com o ciclo somando 745,99.
 *
 * ⚠️ SÓ VALE PRO SIMULADO DO LIMITE USADO. Sem `of_limite_usado` (Mercado Pago)
 * o número vem do campo legado do banco, que é só a fatura em andamento: lá a
 * anterior NÃO está dentro, e descontá-la zeraria uma fatura certa (medido:
 * simulados de 499,54 e 10.400 com anteriores de 561,75 e 12.884,28).
 *
 * ⚠️ PISO: as compras que NÓS vemos no ciclo (líquidas do que já foi pago). O
 * limite usado contém essas linhas, então o simulado da fatura em andamento não
 * pode ficar abaixo delas. Se ficar, o desconto tirou dinheiro que não estava lá
 * (o banco já liberou o limite da anterior e o pagamento ainda não chegou à
 * Sora) — aí nenhum dos dois números é confiável e a tela cai no ciclo.
 *
 * Devolve o simulado que sobra; 0 = não usar o simulado (a tela cai no ciclo).
 * Sem anterior em aberto devolve o simulado intacto: nada muda pra ninguém.
 * Eval: evals/simuladoAnterior.eval.js
 */
function simuladoSemAAnterior(simulado, usado, emAbertoAnterior, pisoDasLinhas = 0) {
  const s = cent(simulado), a = cent(emAbertoAnterior);
  if (!(Number(usado) > 0) || !(a > 0.005)) return s;
  // Se a anterior nem cabe no limite usado, ela já não está nele.
  if (a > cent(usado) + 0.01) return s;
  const liquido = Math.max(0, cent(s - a));
  if (liquido < cent(pisoDasLinhas) - 1) return 0;
  return liquido;
}

/**
 * Quanto falta pagar da fatura PUBLICADA imediatamente anterior a `competencia`
 * — a mesma conta do ramo 1, pra ela, então é o "restante" que a tela mostra
 * naquela fatura. 0 quando não há anterior vizinha publicada ou a leitura falha.
 */
async function emAbertoDaAnterior(cartao, faturas, competencia, st, deps) {
  try {
    const anterior = (faturas || [])
      .filter((f) => f && f.competencia < competencia && f.total != null && f.fechamento)
      .sort((a, b) => b.competencia.localeCompare(a.competencia))[0];
    if (!anterior || competenciaVizinhaDe(cartao, anterior.competencia) !== competencia) return 0;
    if (st && st.ciclo && st.ciclo.ini && !(String(anterior.fechamento).slice(0, 10) < st.ciclo.ini)) return 0;
    const porData = pagoPorCompetencia(cartao, faturas, anterior.competencia);
    const pagoBanco = porData == null ? cent(anterior.pago || 0) : porData;
    const nossos = await (deps.pagamentosDaFatura || pagamentosDaFatura)(cartao.id, anterior.competencia);
    const pago = pagoDaPublicada(pagoBanco, nossos, anterior.fechamento);
    return Math.max(0, cent(cent(anterior.total) - pago));
  } catch {
    return 0;
  }
}

/** { nesta, depois } das parcelas previstas; só lê quando muda a decisão. */
async function previstasPraTrava(cartao, competencia, st, deps) {
  if (cent(st && st.fatura) > 0) return null;
  const usado = Number(cartao && cartao.of_limite_usado);
  if (!(usado > 0) || Math.abs(cent(-cartao.saldo) - cent(usado)) > 0.01) return null;
  try {
    const ler = deps.previstasDesde || require('./parcelasPrevistas').previstasDesde;
    return await ler(cartao.id, competencia);
  } catch { return null; }
}

/**
 * Quanto foi PAGO de uma fatura PUBLICADA pelo banco.
 *
 * RELATO (Vander, 16/10/2026): fatura do Inter de outubro, R$ 3.655,35, paga em
 * 15/10 — e o card, o Extrato Futuro e o "fatura em aberto" seguiam cobrando
 * os R$ 3.655,35. O pagamento ESTAVA registrado em `pagamentos_fatura` (veio
 * do próprio cartão como "PAGAMENTO DE FATURA"); este ramo é que não o lia.
 *
 * O ramo da fatura publicada só ouvia o `payments[]` do EMISSOR — e o emissor
 * publica a fatura no FECHAMENTO, antes de ela ser paga. O pagamento vai pra
 * fatura SEGUINTE (contrato da Celcoin, ver CLAUDE.md), que ainda não existe.
 * Na janela fechamento → publicação da próxima, a fatura paga aparecia em
 * aberto (a lacuna registrada como "medido, NÃO corrigido": Itaú, R$ 28 mil).
 *
 * A regra: o MAIOR entre o que o banco diz e o que a Sora registrou DEPOIS do
 * fechamento.
 *   · MAIOR, nunca soma: são o MESMO dinheiro visto por duas fontes. Somar
 *     contaria o pagamento duas vezes quando o banco o publicar.
 *   · Só DEPOIS do fechamento: abatimento feito ANTES (comum no Mercado Pago)
 *     já está descontado no TOTAL publicado. Contá-lo de novo daria fatura
 *     "paga" com saldo de pé — o caso de R$ 2.243,60 em `faturaRollover`.
 *
 * Eval: npm run eval:fatura-vista §11
 */
function pagoDaPublicada(pagoBanco, pagamentosNossos, fechamento) {
  const banco = cent(pagoBanco);
  if (!fechamento) return banco;               // sem fechamento não dá pra separar o abatimento
  const nosso = cent((pagamentosNossos || [])
    .filter((p) => p && String(p.data || '').slice(0, 10) > String(fechamento).slice(0, 10))
    .reduce((s, p) => s + (Number(p.valor) || 0), 0));
  return Math.max(banco, nosso);
}

/**
 * Garante que o cartão traz `of_limite_usado` — a coluna de que a trava
 * `simuladoEhOLimiteUsado` depende.
 *
 * RELATO (Robert, out/2026): o card do Mercado Pago mostrava a fatura e o botão
 * "Pagar fatura" abria com R$ 1.982,33 — o LIMITE USADO. A trava existia, mas
 * `/fatura/status` (a rota do modal) lia o cartão com uma lista de colunas SEM
 * `of_limite_usado`: o campo chegava `undefined` e a trava respondia "não é o
 * limite" sem nem comparar. Medido: 5 chamadores neste estado (modal, fatura
 * pelo WhatsApp, Agenda, Oráculo, "o que tenho pra pagar"), e em vários cartões
 * da base o saldo É o limite usado — um deles R$ 212.871.
 *
 * Por isso a trava não depende mais de cada chamador lembrar da coluna: se ela
 * não veio, é lida aqui (UMA ida, só no cartão de banco e só quando faltou).
 * ⚠️ `undefined` ≠ `null`: null é "o banco não informou" e vale como está;
 * undefined é "ninguém pediu a coluna".
 */
async function comLimiteUsado(cartao, deps = {}) {
  if (!cartao || !cartao.of_conta_id || cartao.of_limite_usado !== undefined) return cartao;
  try {
    const ler = deps.lerLimiteUsado || (async (id) => {
      const supabase = require('../db/supabase');
      const { data, error } = await supabase.from('wallets')
        .select('of_limite_usado').eq('id', id).maybeSingle();
      if (error) throw error;
      return data ? data.of_limite_usado : null;
    });
    return { ...cartao, of_limite_usado: await ler(cartao.id) };
  } catch {
    return cartao;                           // sem a leitura, fica como era
  }
}

async function valorExibido(cartaoIn, competencia, st, deps = {}) {
  const cartao = await comLimiteUsado(cartaoIn, deps);
  const ehOF = !!cartao.of_conta_id;
  const lerFaturas = deps.faturasBanco || faturasDoCartao;

  let fatura = st.fatura, pago = st.pago, restante = st.restante;
  let fonte = 'ciclo';                       // de onde saiu o número (diagnóstico)
  let pagamentosLidos = null;                // lidos no ramo 1 → reaproveitados no fim
  let simuladoLiquido = null;                // ramo 2: o simulado sem a anterior em aberto

  // ⚠️ CARTÃO SOLTO DO BANCO (migration 229): a fatura que o banco FECHOU segue
  // valendo pelo número dele, mesmo com o cartão já manual. Trocar pela nossa
  // soma mudaria o valor de uma fatura fechada só porque a conexão acabou.
  // `null` = nunca foi do banco (não pergunta); `undefined` = quem chamou não
  // trouxe a coluna, então confere. Cartão manual comum não tem linha lá.
  const podeTerSidoDoBanco = !ehOF && cartao.of_solto_em !== null;

  if (ehOF || podeTerSidoDoBanco) {
    const faturas = await lerFaturas(cartao.id);
    const publicada = (faturas || []).find((f) => f && f.competencia === competencia);

    if (publicada && publicada.total != null) {
      // ── 1. O banco publicou esta fatura: usa o número dele, ponto.
      fatura   = cent(publicada.total);
      // ⚠️ MAS O `pago` DELE NÃO É DESTA FATURA. O `payments[]` que o emissor
      // pendura numa fatura é o que passou pela conta enquanto ela era a
      // publicada — inclui pagamento de fatura anterior E de posterior. Medido:
      // uma fatura de R$ 3,13 vinha com `pago` de R$ 2.812,41 (dois pagamentos
      // de agosto pendurados na de julho); outra, fechada em 15/08, vinha com um
      // pagamento datado de 20/07, 26 dias antes de ela existir.
      // `pagoPorCompetencia` atribui cada pagamento pela DATA, com a mesma regra
      // que `registrarPagamentosDoOF` já usa. Devolve null enquanto o cartão não
      // tem as datas gravadas (migration 128 + um sync) — e aí fica tudo como era.
      const porData = pagoPorCompetencia(cartao, faturas, competencia);
      const pagoBanco = porData == null ? cent(publicada.pago || 0) : porData;
      // + o pagamento que a SORA registrou depois do fechamento (ver
      // `pagoDaPublicada`): o emissor só o publica na fatura seguinte.
      const lerPags = deps.pagamentosDaFatura || pagamentosDaFatura;
      const nossos  = await lerPags(cartao.id, competencia);
      pagamentosLidos = nossos;
      pago     = pagoDaPublicada(pagoBanco, nossos, publicada.fechamento || (st.ciclo && st.ciclo.fim));
      restante = Math.max(0, cent(fatura - pago));
      fonte    = (porData == null ? 'banco' : 'banco+datas') + (pago > pagoBanco + 0.005 ? '+sora' : '');
    } else if (
      // ── 2. Ciclo ainda não publicado: o simulado vale, mas SÓ na competência
      //      a que ele se refere (a seguinte à última publicada). Sem fatura
      //      publicada nenhuma não dá pra saber a qual ciclo ele pertence —
      //      aí cai no comportamento antigo (competência atual), que é o
      //      melhor palpite disponível.
      ehOF && typeof cartao.saldo === 'number' && cartao.saldo < 0
      && competencia === (competenciaDoSimulado(cartao, faturas) || competenciaAtual(cartao))
      && !simuladoEhOLimiteUsado(cartao, st, await previstasPraTrava(cartao, competencia, st, deps))
      // Tirada a fatura anterior que ainda ocupa o limite, sobrou alguma coisa
      // desta? Se não sobrou, o simulado não diz nada sobre ela → ramo 3.
      && (simuladoLiquido = simuladoSemAAnterior(-cartao.saldo, cartao.of_limite_usado,
        await emAbertoDaAnterior(cartao, faturas, competencia, st, deps),
        cent((st.fatura || 0) - (st.pago || 0)))) > 0.005
    ) {
      // ⚠️ O SIMULADO MANDA SOZINHO — NÃO SOMAR NADA EM CIMA DELE.
      //
      // Este é o número que o cliente vê no app do banco, e chegar nele custou
      // muita investigação. Numa conta real ele bate ao centavo com a regra de
      // ouro (`used_amount − unbilled_amount` = R$ 1.774,64) E com o que a
      // cliente leu no próprio app do banco.
      //
      // ⚠️ JÁ SOMEI PARCELA PREVISTA AQUI E ESTAVA ERRADO. A hipótese era que
      // o simulado ("soma dos débitos SEM fatura no ciclo") não incluísse
      // parcela a vencer — medida num cartão onde ele veio IGUAL à soma das
      // transações do ciclo. Onde o simulado DIFERE da nossa soma, porém, ele
      // já traz o que a gente não tem, e somar a projeção conta duas vezes:
      // levou a fatura de R$ 1.774,64 pra R$ 2.716,75 e fez a Sora contradizer
      // o banco — exatamente o que este arquivo existe pra impedir.
      //
      // A regra: o banco é a FONTE. A projeção não corrige a fonte, ela só
      // preenche onde a fonte não existe (ramo 3, abaixo).
      const simulado = simuladoLiquido;

      // ── EXCEÇÃO MEDIDA: pagamento no ciclo que o simulado não conhece ────
      //
      // RELATO: fatura do Mercado Pago R$ 3.363,39 na Sora contra R$ 908,31
      // no app do banco. A conta que reproduz o banco AO CENTAVO é a NOSSA:
      // soma do ciclo 3.763,01 − pagamento de 2.854,70 feito em 01/09.
      //
      // Duas coisas quebram o simulado aqui. Ele não desconta esse pagamento
      // — a premissa de que "já vem líquido" vale pra fatura PUBLICADA, não
      // pra ele. E a janela dele está ancorada num fechamento VELHO: a
      // diferença de R$ 399,62 pra nossa soma é exatamente as compras de 09 a
      // 11/08, ou seja ele conta a partir de 12/08 (o ciclo antigo do MP, que
      // fechava dia 12) enquanto o cartão hoje fecha dia 8.
      //
      // ⚠️ O GUARD É ESTREITO PORQUE A VERSÃO INGÊNUA QUEBRA 3 DE 4 CARTÕES.
      // Medido na base: 28 cartões caem neste ramo, 4 têm pagamento na
      // competência. Trocar em todos levaria `platinum` de 6.005,07 pra
      // 1.574,99 (nossa soma é 4× menor — nos falta lançamento, o simulado
      // sabe mais) e zeraria `gold` e outro `Mercado Pago`, onde o pagamento
      // registrado é MAIOR que o ciclo inteiro, sinal de que ele quitou a
      // fatura anterior. As duas condições abaixo separam exatamente esses:
      //
      //   · soma >= simulado → não estamos perdendo lançamento nenhum;
      //   · 0 < pago <= soma → o pagamento cabe NESTA fatura.
      //
      // Com elas, dos 4 só o do relato muda — e vai pro número do banco.
      // Mantém de pé a regra deste arquivo: o banco é a fonte, e a nossa
      // conta só entra onde ela é comprovadamente mais completa.
      // ⚠️ A COMPLETUDE É POR TOLERÂNCIA, NÃO POR IGUALDADE — e a diferença
      // entre as duas coisas custou R$ 4.045,44 numa fatura real.
      //
      // RELATO (set/2026, cartão do dono): banco R$ 472,66, painel
      // R$ 4.091,58 — "não tenho nem limite pra isso". Medido no cartão:
      //
      //   simulado (banco) ......... 4.091,58
      //   nossa soma do ciclo ...... 4.064,68   ← 26,90 a menos (0,7%)
      //   pagamentos registrados ... 4.018,54   (2.854,70 em 01/09 + 1.163,84 em 09/09)
      //   sobra de verdade .........    46,14
      //
      // Com a exigência de `>=` estrita, esses 0,7% de diferença reprovavam a
      // nossa soma inteira — e o `else` abaixo então DESCARTA os R$ 4.018,54
      // já pagos (`pago = 0`), exibindo a fatura BRUTA. Ou seja: uma lacuna de
      // R$ 26,90 virava um erro de R$ 4.045,44, oitenta vezes maior que ela.
      //
      // A prova de que a nossa conta é a certa aqui está no ciclo seguinte:
      // 426,52 (nossa soma) + 46,14 (a sobra que o banco rolou) = **472,66**,
      // exatamente o que o app do banco mostra. Ao centavo.
      //
      // ⚠️ 5% SEPARA OS DOIS MUNDOS COM FOLGA, e isso foi MEDIDO, não
      // escolhido no olho: dos 56 cartões de OF, 16 caem neste ramo, e os
      // desvios são 0%, 0%, 0%, 0%, **0,7%**, 9,8%, 25,2%, 25,2%, 27,1%,
      // 59,3%, 70,3%, 86,3% e 100% (×4). O caso do relato é o único abaixo de
      // 5%; o vizinho mais próximo está em 9,8%. Os casos grandes são aqueles
      // em que realmente FALTA lançamento pra nós (o `platinum` com a nossa
      // soma 4× menor, citado logo acima) e seguem usando o número do banco,
      // como devem.
      //
      // ⚠️ E a tolerância SÓ TEM EFEITO junto com `pagoCabe`. Sem pagamento
      // registrado os dois ramos entregam o mesmo número, então nada muda pra
      // quem não pagou nada — medido: **1 dos 16 cartões** muda de valor, e é
      // o do relato (4.091,58 → 46,14). Zero regressão nos outros 15.
      const TOLERANCIA_SOMA = 0.95;
      const somaCompleta = st.fatura >= simulado * TOLERANCIA_SOMA - 0.005;
      const pagoCabe     = st.pago > 0.005 && st.pago <= st.fatura + 0.005;

      if (somaCompleta && pagoCabe) {
        fatura   = cent(st.fatura);
        pago     = cent(st.pago);
        restante = Math.max(0, cent(fatura - pago));
        fonte    = 'ciclo-pago';
      } else {
        fatura   = simulado;
        pago     = 0;                        // simulado já é líquido de pagamentos
        restante = fatura;
        fonte    = 'simulada';
      }
    } else if (ehOF && deps.parcelasPrevistas) {
      // ── 3. Nem publicada nem simulada (fatura futura): soma do ciclo mais as
      //      parcelas que só o banco conhece.
      const prev = await deps.parcelasPrevistas(cartao.id, competencia);
      fatura   = cent(st.fatura + (prev?.total || 0));
      restante = Math.max(0, cent(fatura - pago));
      fonte    = 'ciclo+previstas';

      // ⚠️ A ANTERIOR ESTÁ PUBLICADA: os pagamentos seguem a ordem do banco
      // (ver `abatimentosDoCiclo`). Abatimento no ciclo SAI DA FATURA (é como
      // o banco a fecha); pagamento depois do fechamento é `pago`. Leitura que
      // falha devolve null → fica o cálculo de cima, como sempre foi.
      const anterior = (faturas || [])
        .filter((f) => f && f.competencia < competencia && f.total != null && f.fechamento)
        .sort((a, b) => b.competencia.localeCompare(a.competencia))[0];
      const ehAVizinha = anterior && st.ciclo && st.ciclo.ini && anterior.fechamento < st.ciclo.ini;
      if (ehAVizinha && competenciaVizinhaDe(cartao, anterior.competencia) === competencia
          && await (deps.ehMercadoPago || ehMercadoPago)(cartao)) {
        const lerTodos = deps.pagamentosDoCartao || pagamentosDoCartao;
        const pgs = await lerTodos(cartao.id, String(anterior.fechamento).slice(0, 10));
        if (Array.isArray(pgs)) {
          const { abatido, pagoDepois } = abatimentosDoCiclo({
            totalAnterior: anterior.total,
            fechAnterior: String(anterior.fechamento).slice(0, 10),
            fimCiclo: st.ciclo.fim,
            pagamentos: pgs,
          });
          fatura   = Math.max(0, cent(fatura - abatido));
          pago     = pagoDepois;
          restante = Math.max(0, cent(fatura - pago));
          fonte    = 'ciclo+previstas+ordem';
        }
      }
    }
  }

  const pagamentos = pagamentosLidos || await (deps.pagamentosDaFatura || pagamentosDaFatura)(cartao.id, competencia);
  // Com o valor vindo do BANCO, `restante` já reflete os pagamentos que ele
  // conhece — quitada é simplesmente "não sobrou nada". Nos outros casos vale
  // a regra do pagamento DEPOIS do fechamento (o simulado é líquido, então
  // `restante` sozinho nunca zera).
  const quitada = fonte.startsWith('banco')
    ? (fatura > 0.01 && restante <= 0.01)
    : fonte.startsWith('simulada')
      ? quitadaDepoisDoFechamento(pagamentos, fatura, st.ciclo)
      : (fatura > 0.01 && restante <= 0.01 && (st.ciclo.ultimo || st.ciclo.fim) < hojeSP());

  return {
    fatura, pago, restante, quitada,
    fechada: (st.ciclo.ultimo || st.ciclo.fim) < hojeSP(),
    // `doBanco` = o número não saiu da nossa soma de transações. A tela usa
    // isso pra decidir se pode confiar no valor (e pra rotular a origem).
    doBanco: fonte.startsWith('banco') || fonte.startsWith('simulada'),
    fonte,
  };
}

/**
 * `statusFatura` do cartão MANUAL, respeitando a fatura que o banco fechou antes
 * de o cartão ser solto. Pra quem nunca foi do banco é o próprio statusFatura.
 */
async function statusDoManual(grupoId, cartao, competencia) {
  const st = await require('./faturaRollover').statusFatura(grupoId, cartao, competencia);
  if (cartao.of_conta_id || cartao.of_solto_em === null) return st;
  const { fatura, pago, restante } = await valorExibido(cartao, competencia, st);
  return { ...st, fatura, pago, restante };
}

module.exports = { statusDoManual, valorExibido, pagoDaPublicada, abatimentosDoCiclo, instituicaoEhMercadoPago, ehMercadoPago, cent, simuladoSemAAnterior };
