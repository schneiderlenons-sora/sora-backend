// =============================================================================
// faturaRollover — pagamento parcial da fatura + rollover do saldo (SEM juros).
//
// Modelo (cartão MANUAL; Open Finance fica de fora — traz a fatura do banco):
//   • fatura(comp)   = soma ASSINADA do cartão no CICLO daquela competência
//                      (compra soma, estorno/crédito ABATE, pagamento é
//                       neutro — ver services/valorFatura.js)
//   • pago(comp)     = soma de pagamentos_fatura do cartão naquela competência
//   • restante(comp) = max(0, fatura − pago)
//
// ⚠️ O período é o CICLO REAL de fechamento (services/cicloFatura.js), não o
// mês-calendário: uma compra em 30/07 e outra em 01/08 caem na MESMA fatura
// quando o cartão fecha dia 5. `competencia` = 'YYYY-MM' do VENCIMENTO.
// Cartão sem dia_fechamento cai no mês-calendário (comportamento legado).
//
// Rollover: no vencimento, se restante > 0, abre fatura_rollover 'aguardando'
// (24h pra confirmar no WhatsApp). Confirmou OU passou 24h → materializa: cria
// um Gasto "Fatura anterior" no cartão no INÍCIO do ciclo seguinte, com o valor
// que sobrou. É marcado `transferencia:true` → entra na SOMA da fatura (que
// filtra por tipo 'Gasto') mas fica FORA dos relatórios de gasto (a compra
// original já contou no mês dela). SEM juros (decisão de produto).
// =============================================================================
const supabase = require('../db/supabase');
const { cicloPorCompetencia, competenciaVizinha, dataDaFatura, hojeSP } = require('./cicloFatura');
const { somarFatura } = require('./valorFatura');

const TZ = 'America/Sao_Paulo';

function ymHoje() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: TZ }).slice(0, 7);
}
function mesSeguinte(ym) {
  const [y, m] = ym.split('-').map(Number);   // m é 1-based; new Date(y, m, 1) = mês seguinte
  const d = new Date(y, m, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// Soma a fatura do cartão dentro de um intervalo [ini, fimExcl) — o ciclo.
//
// A soma é ASSINADA (services/valorFatura.js): compra soma, estorno/cashback
// ABATE, pagamento de fatura é neutro (já entra por `pagamentos_fatura`).
// Antes filtrava `tipo='Gasto'` no SQL e todo crédito era descartado.
//
// NÃO filtra `transferencia` no lado do Gasto: de propósito, pra o "Fatura
// anterior" (rollover) entrar na soma da fatura seguinte.
//
// ⚠️ QUEM DECIDE A FATURA É `dataDaFatura`, NÃO O CAMPO `data`. O banco agrupa
// pela data em que ELE lançou a compra (`bill_post_date`), então uma compra do
// DIA DO FECHAMENTO processada no dia seguinte pertence à fatura nova. Ver o
// helper em `cicloFatura.js` — inclusive as duas guardas contra arrastar
// parcela redistribuída.
//
// ⚠️ POR ISSO A JANELA DA QUERY É MAIOR QUE O CICLO. Filtrar no SQL por
// `data` entre `ini` e `fimExcl` nunca leria a linha de 07/08 que o banco
// lançou em 08/08 — ela ficaria de fora antes de a regra ser aplicada. Os 8
// dias de folga cobrem com sobra o teto de 7 do helper.
// ⚠️ `of_bill_post_date` VAZIO NUM CICLO QUE JÁ FOI FATURADO SIGNIFICA "NÃO
// ENTROU NESTA FATURA" — e é essa leitura que faltava.
//
// `dataDaFatura` usa o `bill_post_date` quando ele EXISTE. Mas o emissor só o
// preenche na linha que ele já lançou numa fatura; a compra que ficou pra
// próxima vem com o campo VAZIO, e aí o helper cai na data da compra — que,
// sendo do dia do fechamento, devolve a linha justamente pra fatura de onde o
// banco a tirou.
//
// RELATO (set/2026, cartão do dono): banco R$ 472,66, painel R$ 4.091,58.
// Medido no cartão, na virada do ciclo que fechou em 08/09:
//
//   03/09 FACEBK 117,60 ... post_date 2026-09-08  → entrou na fatura de set
//   05/09 GOOGLE 132,74 ... post_date 2026-09-08  → entrou
//   07/09 ELÓI     5,49 ... post_date 2026-09-08  → entrou
//   08/09 IFOOD   41,14 ... post_date VAZIO       → o banco jogou pra outubro
//   08/09 APPLE    5,00 ... post_date VAZIO       → idem
//
// Sem estas duas, setembro soma 4.018,54 — EXATAMENTE o que foi pago
// (2.854,70 + 1.163,84) — e outubro fica 426,52 + 46,14 = **472,66**, o
// número que o app do banco mostra. Ao centavo, dos dois lados.
//
// ⚠️ A REGRA SÓ VALE ONDE HÁ REFERÊNCIA. Se NENHUMA linha do trecho tem
// post_date, não dá pra afirmar nada (é o caso da maioria do histórico, e de
// todo ciclo ainda ABERTO, que o emissor não faturou) — e aí nada muda. Isso é
// o que mantém a mudança inerte fora da borda: medido nas 502 competências com
// fatura publicada, só 2 linhas se movem, 1 competência fica mais perto do
// banco e NENHUMA piora.
//
// ⚠️ E o corte é `>= maiorPost`, não "sem post_date". Linha antiga sem o campo
// (o histórico anterior à coleta) fica onde está — só a que é POSTERIOR ao
// último lançamento conhecido do ciclo é candidata a ter ficado de fora.
// ⚠️ E VAZIO NEM SEMPRE QUER DIZER "AINDA NÃO FATURADO" — ÀS VEZES É SÓ VELHO.
//
// O sync dedupa por `of_tx_id` e NUNCA reescreve linha existente (regra que
// protege a categoria corrigida à mão). Então o `bill_post_date` é gravado UMA
// VEZ, no import: a linha que chegou antes de o emissor faturá-la fica com o
// campo vazio PARA SEMPRE, mesmo depois de ser cobrada.
//
// Medido no mesmo cartão, um mês antes: APPLE.COM/BILL de 08/08 (dia do
// fechamento) também está com o campo vazio. Sem esta guarda ela seria
// "empurrada" pra setembro e a fatura fecharia R$ 5,00 acima do banco.
//
// O que separa os dois casos é o RELÓGIO DO EMISSOR, não o nosso: se já existe
// lançamento posterior à linha por mais de meio ciclo, o emissor evidentemente
// já faturou aquele período — o vazio dela é resíduo do import, não informação.
// Na linha de 08/09 o lançamento mais recente conhecido é 08/09, então o vazio
// ainda significa "não faturada". Na de 08/08, o mais recente é 08/09 — um mês
// depois —, então ela já foi cobrada e fica onde está.
const MEIO_CICLO_DIAS = 20;

function separarEmpurradas(linhas, ini, fimExcl, ultimoPostConhecido) {
  const doTrecho = (linhas || []).filter((t) => {
    const d = dataDaFatura(t);
    return d >= ini && d < fimExcl;
  });
  const posts = doTrecho
    .map((t) => (t.of_bill_post_date ? String(t.of_bill_post_date).slice(0, 10) : null))
    .filter(Boolean)
    .sort();
  const maiorPost = posts[posts.length - 1];
  if (!maiorPost) return { fica: doTrecho, sai: [] };

  const fica = [], sai = [];
  for (const t of doTrecho) {
    const dia = String(t.data).slice(0, 10);
    const semPost = !t.of_bill_post_date;
    // Vazio obsoleto: o emissor já faturou período MUITO posterior a esta
    // linha, logo ela não está "esperando" fatura nenhuma.
    const vazioVelho = semPost && ultimoPostConhecido &&
      (new Date(ultimoPostConhecido) - new Date(dia)) / 86400000 > MEIO_CICLO_DIAS;

    if (semPost && !vazioVelho && dia >= maiorPost) sai.push(t);
    else fica.push(t);
  }
  return { fica, sai };
}

const folgaDias = (dia, n) => {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** O ciclo anterior só EMPURRA linhas pra este se já fechou (ver somaFaturaCiclo). */
function anteriorQueEmpurra(ciclo, cicloAnterior) {
  return cicloAnterior && cicloAnterior.ini && cicloAnterior.fimExcl <= ciclo.ini
    && (cicloAnterior.ultimo || cicloAnterior.fim) < hojeSP()
    ? cicloAnterior
    : null;
}

/**
 * As linhas que formam a fatura de `ciclo`, dentre `linhas` (já lidas do
 * cartão, cobrindo o ciclo anterior inteiro). É EXATAMENTE a escolha que
 * `somaFaturaCiclo` soma — exposta pra quem precisa das LINHAS, não do total
 * (as compras parceladas, services/comprasParceladas.js). Pura.
 */
function linhasDoCiclo(linhas, ciclo, cicloAnterior, ultimoPost) {
  const anterior = anteriorQueEmpurra(ciclo, cicloAnterior);
  // ⚠️ CICLO QUE AINDA NÃO FECHOU NÃO EMPURRA NINGUÉM. Sem isto a linha saía da
  // fatura dela e não entrava em nenhuma outra (a seguinte só herda de ciclo
  // fechado): parcela futura sem post_date sumia quando uma vizinha o trazia.
  // Medido em 15/12/2026: 27 faturas de 10 cartões, nenhuma já fechada — uma
  // saía R$ 90,04 no lugar de R$ 1.793,92.
  const fechou = (ciclo.ultimo || ciclo.fim) < hojeSP();
  const proprias = separarEmpurradas(linhas, ciclo.ini, ciclo.fimExcl, ultimoPost);
  const fica = fechou ? proprias.fica : [...proprias.fica, ...proprias.sai];
  const { sai: herdadas } = anterior
    ? separarEmpurradas(linhas, anterior.ini, anterior.fimExcl, ultimoPost)
    : { sai: [] };
  return [...fica, ...herdadas];
}

async function somaFaturaCiclo(grupoId, cartaoNome, ciclo, cicloAnterior) {
  const folga = folgaDias;
  // ⚠️ HERDA DO CICLO ANTERIOR DE VERDADE, NUNCA DE "35 DIAS ATRÁS".
  //
  // Primeira versão disto usava uma janela fixa pra trás, e ela ATRAVESSA dois
  // ciclos: num cartão a fatura de novembro herdou o mês de outubro INTEIRO e
  // dobrou (R$ 1.340,85 → R$ 2.681,70). O trecho de origem tem de ser
  // exatamente [anterior.ini, anterior.fimExcl).
  //
  // ⚠️ E SÓ CICLO JÁ FECHADO EMPURRA. Ciclo aberto não foi faturado por
  // ninguém, então não tem como ter deixado nada de fora — era o que fazia
  // fatura FUTURA ganhar valor do nada (três cartões, R$ 67,11 e R$ 254,29).
  const anterior = anteriorQueEmpurra(ciclo, cicloAnterior);
  const inicioBusca = anterior ? anterior.ini : ciclo.ini;
  // ⚠️ A JANELA ABRE 35 DIAS ANTES, não 8. Além da folga do `dataDaFatura`,
  // ela precisa alcançar o CICLO ANTERIOR INTEIRO — é lá que se descobre qual
  // foi o último lançamento dele e, portanto, o que ele empurrou pra cá. Com
  // só 8 dias, o `maiorPost` do trecho anterior sairia de um pedaço do ciclo e
  // poderia não existir.
  // ⚠️ AS DUAS CONSULTAS SAEM JUNTAS (`Promise.all`). Render (Oregon) e
  // Supabase (Ohio) — o custo aqui é a TRAVESSIA, não a query; em série isso
  // seriam duas idas pra cada fatura calculada.
  const [{ data }, { data: ult }] = await Promise.all([
    supabase.from('transacoes')
      .select('valor, valor_moeda, tipo, categoria, observacao, of_tx_id, transferencia, data, of_bill_post_date, parcela_num')
      .eq('grupo_id', grupoId).ilike('carteira_nome', cartaoNome)
      .gte('data', folga(inicioBusca, -8)).lt('data', folga(ciclo.fimExcl, 8)),
    // ⚠️ O RELÓGIO DO EMISSOR É DO CARTÃO, NUNCA DA JANELA — e essa distinção
    // é o que impede uma linha de SUMIR das duas faturas.
    //
    // Tirando o `ultimoPost` da janela deslizante, agosto e setembro
    // enxergavam relógios diferentes para a MESMA linha: no cálculo de agosto
    // (janela até 16/08) ela parecia "ainda não faturada" e era empurrada pra
    // frente; no de setembro (janela até 17/09, já com lançamento de 08/09) ela
    // parecia "vazio velho" e não era herdada. Resultado: R$ 5,00 saíam de
    // agosto e não entravam em setembro — dinheiro evaporando entre faturas.
    supabase.from('transacoes')
      .select('of_bill_post_date')
      .eq('grupo_id', grupoId).ilike('carteira_nome', cartaoNome)
      .not('of_bill_post_date', 'is', null)
      .order('of_bill_post_date', { ascending: false }).limit(1),
  ]);

  const ultimoPost = ult && ult[0] && ult[0].of_bill_post_date
    ? String(ult[0].of_bill_post_date).slice(0, 10)
    : null;

  // O que é deste ciclo, menos o que o emissor empurrou pra frente, mais o
  // que o ciclo ANTERIOR empurrou pra cá (`linhasDoCiclo`). As duas metades
  // usam a MESMA função e o MESMO `ultimoPost` de propósito: o que sai de um
  // lado tem de entrar do outro, senão a linha desaparece das duas faturas.
  return somarFatura(linhasDoCiclo(data, ciclo, cicloAnterior, ultimoPost));
}

async function pagoDaFatura(cartaoId, ym) {
  const { data, error } = await supabase.from('pagamentos_fatura')
    .select('valor').eq('cartao_id', cartaoId).eq('competencia', ym);
  if (error) return 0; // tolerante à migration 096
  return (data || []).reduce((s, p) => s + (Number(p.valor) || 0), 0);
}

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;

// Status da fatura de uma competência. `cartao` precisa de { id, nome,
// dia_fechamento, dia_vencimento } — o ciclo sai daí. Devolve o `ciclo` junto
// pra quem chama poder exibir o período sem recalcular.
async function statusFatura(grupoId, cartao, ym) {
  const ciclo = cicloPorCompetencia(cartao, ym);
  // O ciclo anterior entra porque o emissor pode ter empurrado linhas DELE pra
  // esta fatura (ver `somaFaturaCiclo`). Tolerante: se a vizinhança falhar, a
  // soma segue valendo sem a herança, que é o comportamento de antes.
  let anterior = null;
  try {
    anterior = cicloPorCompetencia(cartao, competenciaVizinha(cartao, ym, -1));
  } catch { anterior = null; }
  // ⚠️ A SOMA E O PAGO SAEM JUNTOS (nov/2026): são leituras independentes
  // (transações do ciclo × pagamentos_fatura da competência), e em série cada
  // fatura calculada pagava uma ida a mais ao banco — medido na linha do tempo
  // da rota de faturas, onde isto se repete na fatura atual, em CADA mês da
  // corrente de atrasadas, na agenda e no WhatsApp. O resultado é o mesmo:
  // `pagoDaFatura` nunca rejeita (erro vira 0), e erro na soma continua subindo.
  const [somaBruta, pagoBruto] = await Promise.all([
    somaFaturaCiclo(grupoId, cartao.nome, ciclo, anterior),
    pagoDaFatura(cartao.id, ym),
  ]);
  const fatura = cent(somaBruta);
  const pago = cent(pagoBruto);
  const restante = Math.max(0, cent(fatura - pago));
  return { fatura, pago, restante, ciclo };
}

// Cria o lançamento "Fatura anterior" na fatura SEGUINTE e marca o rollover
// rolado. A data é o INÍCIO do ciclo seguinte (antes era o dia 1 do mês, que
// com ciclo real podia cair na fatura errada).
async function materializarRollover(row, cartaoNome, cartao) {
  const compAlvo = cartao?.dia_fechamento
    ? competenciaVizinha(cartao, row.competencia, 1)
    : mesSeguinte(row.competencia);
  const cicloAlvo = cicloPorCompetencia(
    cartao || { dia_vencimento: null }, compAlvo,
  );
  const idCurto = Math.random().toString(36).substring(2, 8).toUpperCase();
  const base = {
    id_curto:      idCurto,
    grupo_id:      row.grupo_id,
    criado_por:    row.user_id || null,
    tipo:          'Gasto',
    categoria:     'Fatura anterior',
    valor:         Number(row.valor),
    observacao:    `Saldo não pago da fatura ${row.competencia}`,
    carteira_nome: cartaoNome,
    pago:          true,
    data:          `${cicloAlvo.ini}T12:00:00.000Z`,
  };
  // transferencia:true → soma na fatura (filtro por tipo 'Gasto') mas fora dos
  // relatórios de gasto. Tolerante se a coluna 046 não existir.
  let { data: tx, error } = await supabase.from('transacoes')
    .insert({ ...base, transferencia: true }).select('id').single();
  if (error && /transferencia/i.test(error.message || '')) {
    ({ data: tx, error } = await supabase.from('transacoes').insert(base).select('id').single());
  }
  if (error) throw error;

  await supabase.from('fatura_rollover').update({
    status: 'rolado', rolado_em: new Date().toISOString(),
    transacao_rollover_id: tx?.id || null,
  }).eq('id', row.id);
  return tx;
}

// =============================================================================
// PASSAR A FATURA ATRASADA PRA PRÓXIMA — sempre por ESCOLHA da pessoa (nov/2026).
//
// Fonte única do painel (`POST /fatura/rolar`) e do "passar" no WhatsApp.
// Antes cada um chamava `materializarRollover` com o valor GRAVADO no aviso —
// que podia estar velho (a pessoa pagou parte depois) — e dois toques rolavam
// duas vezes. Agora:
//   • o valor é RECALCULADO na hora (`statusFatura`);
//   • só rola fatura VENCIDA de cartão MANUAL;
//   • a RESERVA é o update condicional `aguardando → rolado`: só um toque passa;
//     se o lançamento falhar, a reserva é desfeita;
//   • juros (opcional) viram um GASTO de verdade ("Juros"), que entra nos
//     relatórios — é dinheiro novo. O saldo rolado segue `transferencia: true`
//     (a compra original já contou no mês dela).
// Travado em `npm run eval:fatura-atrasada`.
// =============================================================================
async function rolarFatura({ grupoId, cartao, competencia, juros = 0, userId = null, hoje = hojeSP() }) {
  const { validarJuros, nomeDoMes } = require('./faturaAtrasada');
  if (!cartao) return { ok: false, codigo: 'cartao', erro: 'Cartão não encontrado.' };
  if (cartao.of_conta_id) {
    return { ok: false, codigo: 'open_finance', erro: 'Este cartão vem do banco: o próprio banco leva o saldo não pago pra próxima fatura.' };
  }
  if (!/^\d{4}-\d{2}$/.test(competencia || '')) return { ok: false, codigo: 'competencia', erro: 'Fatura inválida.' };
  const vj = validarJuros(juros);
  if (!vj.ok) return { ok: false, codigo: 'juros', erro: vj.erro };

  const ciclo = cicloPorCompetencia(cartao, competencia);
  if (!(ciclo.venc < hoje)) return { ok: false, codigo: 'nao_vencida', erro: 'Essa fatura ainda não venceu.' };

  const st = await require('./faturaVista').statusDoManual(grupoId, cartao, competencia);
  if (!(st.restante > 0.01)) return { ok: false, codigo: 'quitada', erro: 'Essa fatura já está paga — não há o que passar.' };

  // Linha de controle (pode já existir: o aviso do JOB 1L a cria).
  let { data: row } = await supabase.from('fatura_rollover')
    .select('*').eq('cartao_id', cartao.id).eq('competencia', competencia).maybeSingle();
  if (row && row.status === 'rolado') return { ok: true, jaRolado: true, valor: Number(row.valor) || 0 };
  if (!row) {
    const { data: novo, error } = await supabase.from('fatura_rollover').insert({
      grupo_id: grupoId, user_id: userId, cartao_id: cartao.id, competencia,
      valor: st.restante, status: 'aguardando',
    }).select('*').maybeSingle();
    if (error) {
      // Corrida com outro toque (unique cartao_id+competencia): relê.
      ({ data: row } = await supabase.from('fatura_rollover')
        .select('*').eq('cartao_id', cartao.id).eq('competencia', competencia).maybeSingle());
      if (!row) throw error;
      if (row.status === 'rolado') return { ok: true, jaRolado: true, valor: Number(row.valor) || 0 };
    } else {
      row = novo;
    }
  }

  // ⚠️ RESERVA ATÔMICA: só quem vira o status leva. Dois toques = um rollover.
  const { data: pego, error: errPego } = await supabase.from('fatura_rollover')
    .update({ status: 'rolado', valor: st.restante, rolado_em: new Date().toISOString() })
    .eq('id', row.id).in('status', ['aguardando', 'cancelado'])
    .select('id');
  if (errPego) throw errPego;
  if (!pego || !pego.length) return { ok: true, jaRolado: true, valor: Number(row.valor) || 0 };

  const compAlvo = cartao.dia_fechamento
    ? competenciaVizinha(cartao, competencia, 1)
    : mesSeguinte(competencia);
  const cicloAlvo = cicloPorCompetencia(cartao, compAlvo);
  const data = `${cicloAlvo.ini}T12:00:00.000Z`;
  const idCurto = () => Math.random().toString(36).substring(2, 8).toUpperCase();
  const mes = nomeDoMes(competencia);

  const inserirTx = async (campos) => {
    let { data: tx, error } = await supabase.from('transacoes').insert(campos).select('id').single();
    if (error && /transferencia/i.test(error.message || '') && 'transferencia' in campos) {
      const { transferencia, ...semColuna } = campos;
      ({ data: tx, error } = await supabase.from('transacoes').insert(semColuna).select('id').single());
    }
    if (error) throw error;
    return tx;
  };

  let txPrincipal = null, txJuros = null;
  try {
    txPrincipal = await inserirTx({
      id_curto: idCurto(), grupo_id: grupoId, criado_por: userId || row.user_id || null,
      tipo: 'Gasto', categoria: 'Fatura anterior', valor: st.restante,
      observacao: `Saldo não pago da fatura de ${mes} (${competencia})`,
      carteira_nome: cartao.nome, pago: true, data, transferencia: true,
    });
    if (vj.valor > 0) {
      txJuros = await inserirTx({
        id_curto: idCurto(), grupo_id: grupoId, criado_por: userId || row.user_id || null,
        tipo: 'Gasto', categoria: 'Juros', valor: vj.valor,
        observacao: `Juros por passar a fatura de ${mes} pra próxima`,
        carteira_nome: cartao.nome, pago: true, data, transferencia: false,
      });
    }
  } catch (e) {
    // Desfaz o que entrou e devolve a reserva — a fatura volta a ser atrasada,
    // em vez de ficar "rolada" sem lançamento nenhum na seguinte.
    const criadas = [txPrincipal, txJuros].filter(Boolean).map((t) => t.id);
    if (criadas.length) await supabase.from('transacoes').delete().in('id', criadas);
    await supabase.from('fatura_rollover')
      .update({ status: 'aguardando', rolado_em: null }).eq('id', row.id);
    throw e;
  }

  await supabase.from('fatura_rollover')
    .update({ transacao_rollover_id: txPrincipal.id }).eq('id', row.id);

  return {
    ok: true, valor: st.restante, juros: vj.valor, competenciaDestino: compAlvo,
    transacao_id: txPrincipal.id, transacao_juros_id: txJuros ? txJuros.id : null,
  };
}

module.exports = { TZ, ymHoje, mesSeguinte, somaFaturaCiclo, pagoDaFatura, statusFatura, materializarRollover, rolarFatura, cent };

// =============================================================================
// PAGAMENTO DE FATURA VINDO DO OPEN FINANCE
//
// BUG QUE ISTO CORRIGE: o sync já importava o pagamento da fatura como
// transação (`Recebimento` + `transferencia`, categoria Fatura) — medido numa
// conta real: R$ 2.243,60 em 03/08 e R$ 565,68 em 09/08. Mas NADA disso chegava
// em `pagamentos_fatura`, que é a tabela que o `statusFatura` consulta pra
// calcular `restante = fatura − pago`. Resultado: `pago = 0` pra sempre, a
// fatura nunca ficava quitada e o painel continuava parado nela.
// =============================================================================

/**
 * Competência que um pagamento feito em `dataPg` quitou.
 *
 * É a fatura de vencimento MAIS PRÓXIMO da data do pagamento — a mesma ideia de
 * `vencimentoCoberto` em services/vencimentoDivida.js. Pagar dia 09 uma fatura
 * que vence dia 13 é "pagou a de agosto" (adiantado); pagar dia 20 é "pagou a
 * de agosto atrasado", não a de setembro. Escolher sempre a próxima a vencer
 * jogaria todo pagamento atrasado pra fatura errada.
 */
function competenciaDoPagamento(cartao, dataPg) {
  const { competenciaAtual, competenciaVizinha } = require('./cicloFatura');
  // Sem dia de vencimento o ciclo cai no mês-calendário (legado) e o "mais
  // próximo" passa a comparar com o ÚLTIMO DIA do mês — pagar 09/08 daria a
  // competência de julho. Melhor não gravar do que gravar na fatura errada.
  if (!cartao || !cartao.dia_vencimento) return null;
  const dia = String(dataPg).slice(0, 10);
  const proxima = competenciaAtual(cartao, dia);
  if (!proxima) return null;
  const anterior = competenciaVizinha(cartao, proxima, -1);

  const dist = (comp) => {
    const c = cicloPorCompetencia(cartao, comp);
    if (!c || !c.venc) return Infinity;
    return Math.abs(Date.parse(`${c.venc}T12:00:00Z`) - Date.parse(`${dia}T12:00:00Z`));
  };
  return dist(anterior) < dist(proxima) ? anterior : proxima;
}

/** TODOS os pagamentos do cartão desde `desde` (YYYY-MM-DD), do mais antigo. */
async function pagamentosDoCartao(cartaoId, desde) {
  try {
    const { data, error } = await supabase.from('pagamentos_fatura')
      .select('valor, data').eq('cartao_id', cartaoId).gte('data', desde)
      .order('data', { ascending: true });
    return error ? null : (data || []);
  } catch { return null; }
}
module.exports.pagamentosDoCartao = pagamentosDoCartao;

/** Pagamentos registrados numa competência (valor + data), do mais novo. */
async function pagamentosDaFatura(cartaoId, competencia) {
  try {
    const { data, error } = await supabase.from('pagamentos_fatura')
      .select('valor, data').eq('cartao_id', cartaoId).eq('competencia', competencia)
      .order('data', { ascending: false });
    return error ? [] : (data || []);
  } catch { return []; }
}

/**
 * A fatura foi PAGA depois de fechar?
 *
 * É a regra que o usuário pediu, literal: só se pode dar a fatura por encerrada
 * (e passar pra seguinte) quando existe pagamento DEPOIS da data de fechamento
 * que cobre o valor dela. Pagamento feito ANTES do fechamento não conta: no
 * Mercado Pago é comum abater a fatura em curso aos poucos (medido nesta conta:
 * R$ 2.243,60 no dia 03, com a fatura fechando dia 08) — e ela continua aberta
 * até fechar e ser quitada.
 *
 * ⚠️ No cartão de Open Finance, o valor da fatura já vem LÍQUIDO de pagamentos
 * (o `simulated_bill_total_amount` desconta os abatimentos do ciclo). Por isso
 * comparamos só com o que entrou DEPOIS do fechamento — descontar tudo de novo
 * zeraria fatura que ainda está de pé.
 */
function quitadaDepoisDoFechamento(pagamentos, fatura, ciclo) {
  if (!(Number(fatura) > 0.01) || !ciclo?.fim) return false;
  const depois = (pagamentos || [])
    .filter((p) => String(p.data).slice(0, 10) > (ciclo.ultimo || ciclo.fim))
    .reduce((s, p) => s + (Number(p.valor) || 0), 0);
  return cent(depois) >= cent(fatura) - 0.01;
}

/**
 * Registra em `pagamentos_fatura` os pagamentos que o Open Finance trouxe.
 *
 * Idempotente por `transacao_id` — o sync roda todo dia e não pode empilhar o
 * mesmo pagamento. Tolerante de ponta a ponta: nada aqui derruba o sync.
 *
 * @returns {Promise<number>} quantos pagamentos NOVOS foram registrados
 */
async function registrarPagamentosDoOF(grupoId, cartao) {
  try {
    if (!grupoId || !cartao?.id || !cartao?.nome) return 0;
    // ⚠️ `ehPagamentoFaturaCat` (valorFatura.js), NÃO o `ehPagamentoFatura` do
    // catálogo: aquele compara a string EXATA e devolve false pra '💳 Fatura'.
    // E pela DESCRIÇÃO do banco também (`ehPagamentoDeFatura`): o pagamento
    // gravado com a categoria do cliente saía da soma da fatura (valorFatura)
    // e tem de entrar aqui como pago — senão a fatura paga apareceria em aberto.
    const { ehPagamentoDeFatura } = require('./valorFatura');

    // Só o que veio do banco (`of_tx_id`) e é reconhecidamente pagamento de
    // fatura. Lançamento manual continua entrando pelo fluxo do painel.
    const { data: pgs } = await supabase.from('transacoes')
      .select('id, tipo, valor, valor_moeda, data, categoria, observacao, transferencia, of_tx_id')
      .eq('grupo_id', grupoId).ilike('carteira_nome', cartao.nome)
      .eq('tipo', 'Recebimento').not('of_tx_id', 'is', null)
      .order('data', { ascending: false }).limit(200);
    const candidatos = (pgs || []).filter(
      (t) => t.transferencia === true && ehPagamentoDeFatura(t) && Number(t.valor_moeda ?? t.valor) > 0);
    if (!candidatos.length) return 0;

    // Quais já foram registrados (chave: transacao_id).
    const { data: jaTem } = await supabase.from('pagamentos_fatura')
      .select('transacao_id').eq('cartao_id', cartao.id)
      .in('transacao_id', candidatos.map((t) => t.id));
    const registrados = new Set((jaTem || []).map((p) => p.transacao_id));

    const novos = [];
    for (const t of candidatos) {
      if (registrados.has(t.id)) continue;
      // ⚠️ DIA EM SÃO PAULO, nunca `slice(0, 10)` do instante: pagamento às 21h06
      // de 08/11 virava 09/11 (UTC) — DEPOIS do fechamento — e a fatura do dono
      // saía sem esse abatimento (nov/2026). Mesma regra de lib/data-br.ts.
      const { diaSP } = require('./consultaParcela');
      const dia = diaSP(t.data);
      const competencia = competenciaDoPagamento(cartao, dia);
      if (!competencia) continue;
      novos.push({
        grupo_id: grupoId, cartao_id: cartao.id, competencia,
        // Na moeda do CARTÃO (o original), igual à fatura que ele abate.
        valor: cent(t.valor_moeda ?? t.valor), data: dia, transacao_id: t.id,
      });
    }
    if (!novos.length) return 0;

    // ⚠️ RELIGA EM VEZ DE DUPLICAR (dez/2026, caso Bruno). Quando o banco
    // regrava a transação com id novo (reprocesso, reconexão), a cópia velha é
    // apagada e o pagamento dela fica com `transacao_id` null (FK set null). A
    // cópia nova gerava OUTRO pagamento igual → fatura paga duas vezes (2
    // casos medidos na base). Agora o órfão de mesmo cartão, competência,
    // valor e dia é religado à transação nova. Ver planejarPagamentosOF.
    let inserir = novos;
    try {
      const { data: orfaos } = await supabase.from('pagamentos_fatura')
        .select('id, competencia, valor, data').eq('cartao_id', cartao.id).is('transacao_id', null);
      const plano = planejarPagamentosOF(novos, orfaos || []);
      inserir = plano.inserir.slice();
      for (const { id, transacao_id } of plano.religar) {
        const { error: eR } = await supabase.from('pagamentos_fatura')
          .update({ transacao_id }).eq('id', id).is('transacao_id', null);
        // Não religou: entra como novo, exatamente como era antes.
        if (eR) inserir.push(novos.find((n) => n.transacao_id === transacao_id));
      }
    } catch { inserir = novos; }
    if (!inserir.length) return novos.length;

    const { error } = await supabase.from('pagamentos_fatura').insert(inserir);
    if (error) return 0;                     // migration 096 pendente, p.ex.
    return novos.length;
  } catch { return 0; }
}

/**
 * Dos pagamentos que o banco trouxe, quais RELIGAM um órfão (pagamento cuja
 * transação foi apagada) e quais entram novos. Pura (eval: pagamentosOF).
 * Casa 1-a-1 por competência + valor (centavo) + dia.
 */
function planejarPagamentosOF(novos, orfaos) {
  const chave = (p) => `${p.competencia}|${Math.round(Number(p.valor) * 100)}|${String(p.data).slice(0, 10)}`;
  const livres = new Map();
  for (const o of orfaos || []) {
    const k = chave(o);
    (livres.get(k) || livres.set(k, []).get(k)).push(o.id);
  }
  const religar = [], inserir = [];
  for (const n of novos || []) {
    const fila = livres.get(chave(n));
    if (fila && fila.length) religar.push({ id: fila.shift(), transacao_id: n.transacao_id });
    else inserir.push(n);
  }
  return { religar, inserir };
}

module.exports.planejarPagamentosOF = planejarPagamentosOF;
module.exports.competenciaDoPagamento = competenciaDoPagamento;
module.exports.registrarPagamentosDoOF = registrarPagamentosDoOF;
module.exports.pagamentosDaFatura = pagamentosDaFatura;
module.exports.quitadaDepoisDoFechamento = quitadaDepoisDoFechamento;
// Exposto pra eval: a regra de "o emissor empurrou esta linha pra fatura seguinte".
module.exports.separarEmpurradas = separarEmpurradas;
// As LINHAS da fatura (a mesma escolha da soma) — usado pelas compras parceladas.
module.exports.linhasDoCiclo = linhasDoCiclo;
module.exports.folgaDias = folgaDias;
module.exports.anteriorQueEmpurra = anteriorQueEmpurra;
