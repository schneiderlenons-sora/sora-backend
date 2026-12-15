// =============================================================================
// COMPRAS PARCELADAS DO CARTÃO — o que ainda falta pagar, compra a compra.
//
// Pedido do Heraldo (14/12/2026): "comprei em 10 um produto, em 5 outro… quero
// saber onde vai diminuindo meu cartão". As parcelas já existiam, espalhadas
// pelas faturas futuras; faltava a visão por COMPRA e por MÊS.
//
// ⚠️ A LISTA NÃO TEM REGRA PRÓPRIA DE "EM QUE FATURA CAI". Cada parcela entra
// na fatura escolhida por `linhasDoCiclo` (faturaRollover.js), a MESMA escolha
// que a soma da fatura usa — inclusive o "empurrado pelo emissor". Assim a
// parcela que a tela diz cair em março é a que a fatura de março soma. A parte
// que só o banco conhece (`of_parcelas_previstas`, migration 116) entra pela
// competência gravada pelo sync, a mesma que o ramo 3 do `faturaVista` soma.
//
// O que conta como parcela: `Gasto` com `parcela_total > 1` que soma na fatura
// (`valorNaFatura > 0`). Estorno de parcela fica de fora da LISTA (não é
// compra) e segue abatendo a fatura como sempre.
//
// ⚠️ A MESMA COMPRA PODE VIR EM DOBRO. Medido (15/12/2026): 122 dos 3.457
// grupos de parcela têm o mesmo número de parcela repetido — duas compras
// iguais no mesmo dia (2× "BRS*SHEINCOM 6x 29,40") caem no mesmo
// `parcela_grupo`. Elas viram COMPRAS separadas (uma "vaga" por repetição),
// nunca uma compra de 12 parcelas em 6 meses. Nada se perde: a soma das
// compras é, por construção, a soma das linhas.
//
// Eval: npm run eval:compras-parceladas · medição em docs/claude/cartoes-faturas.md
// =============================================================================

const { valorNaFatura } = require('./valorFatura');
const { ehAnuidadeDoCartao } = require('./anuidade');
const { mesmaDescricao, jaEhTransacao } = require('./parcelasPrevistas');

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const MAX_MESES = 72;

/** "MP *DEYSEBEATRPARC04/12" → "MP *DEYSEBEATR"; "RAIA DROGASIL SA  03/03" → "RAIA DROGASIL SA". */
function nomeDaCompra(descricao) {
  let s = String(descricao || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/\s*[-–]?\s*(parcela|parc\.?)?\s*\d{1,2}\s*(\/|de)\s*\d{1,2}\s*$/i, '');
  // Banco do Brasil põe o marcador no MEIO: "LOJA X PARC 05/06 BRASIL".
  s = s.replace(/\s+PARC\s*\d{1,2}\/\d{1,2}(\s+[A-Z ]+)?$/i, '');
  s = s.replace(/PARC\s*\d{1,2}\s*\/\s*\d{1,2}$/i, '');
  s = s.replace(/\s*[.\-–]\s*$/, '').trim();
  return s || String(descricao || '').trim() || 'Compra parcelada';
}

/** Chave de agrupamento de uma linha que não veio com `parcela_grupo`. */
function chaveSemGrupo(t) {
  const nome = nomeDaCompra(t.observacao || t.descricao).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return `F|${nome}|${Number(t.parcela_total) || 0}|${Math.round(Number(t.valor) || 0)}`;
}

/** Mês seguinte de 'YYYY-MM'. */
function mesSeguinte(ym) {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

const indiceMes = (ym) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7));

/**
 * Junta os PEDAÇOS da mesma compra. Pura.
 *
 * O `parcela_grupo` sozinho não basta, por dois motivos medidos (15/12/2026):
 *   · há banco (Itaú) que manda cada parcela com a SUA data; o grupo é um hash
 *     da data da compra, então uma compra em 12x virava 12 compras na lista;
 *   · há banco que lança uma parcela por mês e o resto só existe na previsão:
 *     a 7/10 é transação, a 8, 9 e 10 vêm de `of_parcelas_previstas`.
 *
 * Junta quando TUDO bate: mesmo total, mesmo nome, valor quase igual, números e
 * meses que não se repetem, e a sequência andando UM mês por parcela. Na dúvida
 * ficam separadas — a soma é a mesma de qualquer jeito.
 */
const FOLGA_LANCADA = 0.15;   // centavos do arredondamento entre parcelas
const FOLGA_PREVISTA = 1;     // a previsão traz a parcela nominal

function juntarPedacos(vagas) {
  const ordem = (v) => (v.linhas.every((l) => l.prevista) ? 1 : 0);
  const fila = vagas.slice().sort((x, y) => ordem(x) - ordem(y)
    || x.linhas[0].competencia.localeCompare(y.linhas[0].competencia)
    || (x.linhas[0].num || 0) - (y.linhas[0].num || 0));
  const prontas = [];
  for (const p of fila) {
    const a = p.linhas[0];
    const folga = ordem(p) ? FOLGA_PREVISTA : FOLGA_LANCADA;
    let melhor = null;
    for (const t of a.num ? prontas : []) {
      const b = t.linhas[0];
      if (!b.num || a.total !== b.total) continue;
      const dif = Math.abs(a.valor - b.valor);
      if (dif > folga || (melhor && melhor.dif <= dif)) continue;
      if (indiceMes(a.competencia) - indiceMes(b.competencia) !== a.num - b.num) continue;
      if (!nomeIgual(a.nome, b.nome)) continue;
      if (p.linhas.some((x) => t.linhas.some((y) => y.num === x.num || y.competencia === x.competencia))) continue;
      melhor = { t, dif };
    }
    if (melhor) melhor.t.linhas.push(...p.linhas); else prontas.push({ id: p.id, linhas: p.linhas.slice() });
  }
  return prontas;
}

const nomeIgual = (a, b) => String(a).toUpperCase() === String(b).toUpperCase() || mesmaDescricao(a, b);

function feitasDaCompra(linhas, aPagar, total, proxima) {
  if (!total) return null;
  if (linhas.some((l) => l.num === total) && linhas.every((l) => l.num)) {
    // Conhecendo a última, o que falta é o que está a pagar — desde que a
    // sequência não tenha buraco (parcela que ninguém informou não é "feita").
    const nums = linhas.map((l) => l.num).sort((x, y) => x - y);
    if (nums[nums.length - 1] - nums[0] + 1 === nums.length) return total - aPagar.length;
  }
  if (!proxima || !proxima.num) return null;
  return proxima.num - 1 + linhas.filter((l) => l.antecipada && l.num > proxima.num).length;
}

/**
 * Agrupa as parcelas em COMPRAS. Pura.
 *
 * @param {{ parcelas: Array<{ id?, competencia, valor, parcela_num, parcela_total,
 *            parcela_grupo?, observacao?, antecipada? }>,
 *          previstas: Array<{ competencia, valor, parcela_num, parcela_total,
 *            assinatura?, descricao? }> }} p
 * @returns {{ compras: Array, porCompetencia: Array<{competencia, total, parcelas}>,
 *             total: number }}
 */
function agruparCompras({ parcelas, previstas }) {
  const baldes = new Map();   // chave → linhas
  const pôr = (k, linha) => { if (!baldes.has(k)) baldes.set(k, []); baldes.get(k).push(linha); };

  for (const t of parcelas || []) {
    if (!t || !/^\d{4}-\d{2}$/.test(String(t.competencia || ''))) continue;
    const k = t.parcela_grupo ? `G|${t.parcela_grupo}` : chaveSemGrupo(t);
    pôr(k, {
      competencia: t.competencia, valor: cent(t.valor), num: Number(t.parcela_num) || null,
      total: Number(t.parcela_total) || null, nome: nomeDaCompra(t.observacao),
      prevista: false, antecipada: !!t.antecipada, id: t.id || null,
    });
  }
  for (const p of previstas || []) {
    if (!p || !/^\d{4}-\d{2}$/.test(String(p.competencia || ''))) continue;
    const k = `P|${p.assinatura || chaveSemGrupo({ observacao: p.descricao, parcela_total: p.parcela_total, valor: p.valor })}`;
    pôr(k, {
      competencia: p.competencia, valor: cent(p.valor), num: Number(p.parcela_num) || null,
      total: Number(p.parcela_total) || null, nome: nomeDaCompra(p.descricao),
      prevista: true, antecipada: false, id: null,
    });
  }

  const todas = [];
  for (const [chave, linhas] of baldes) {
    // Uma VAGA por repetição do número da parcela (compras iguais no mesmo
    // grupo). Ordem por competência, então por número: cada vaga anda no tempo.
    linhas.sort((a, b) => a.competencia.localeCompare(b.competencia) || (a.num || 0) - (b.num || 0));
    const vagas = [];
    for (const l of linhas) {
      // Primeiro a vaga em que esta é a parcela SEGUINTE; depois a de número
      // menor mais próximo (faltou uma no meio). Nunca volta o número: compra
      // nova não entra na vaga de uma que já estava adiantada.
      const livres = vagas.filter((x) => !x.nums.has(l.num) && !x.meses.has(l.competencia)
        && (l.num == null || x.ultimo == null || x.ultimo < l.num));
      let v = livres.sort((a, b) => (b.ultimo || 0) - (a.ultimo || 0))[0];
      if (!v) { v = { nums: new Set(), meses: new Set(), linhas: [] }; vagas.push(v); }
      v.nums.add(l.num); v.ultimo = l.num; v.meses.add(l.competencia); v.linhas.push(l);
    }
    vagas.forEach((v, i) => todas.push({ id: `${chave}#${i}`, linhas: v.linhas }));
  }

  const compras = [];
  for (const v of juntarPedacos(todas)) {
    const ls = v.linhas.sort((a, b) => a.competencia.localeCompare(b.competencia));
    const aPagar = ls.filter((l) => !l.antecipada);
    const total = Math.max(...ls.map((l) => l.total || 0)) || null;
    const proxima = aPagar[0] || null;
    const ultima = ls[ls.length - 1];
    compras.push({
      id: v.id,
      nome: (ls.find((l) => !l.prevista) || ls[0]).nome,
      parcelas_total: total,
      valor_parcela: proxima ? proxima.valor : ultima.valor,
      proxima: proxima ? { num: proxima.num, competencia: proxima.competencia, valor: proxima.valor } : null,
      // Pagas = as que vêm ANTES da próxima (o número dela − 1), quando o
      // banco informa o número.
      pagas: proxima && proxima.num ? proxima.num - 1 : null,
      restantes: aPagar.length,
      // Quantas das N já saíram do caminho (pagas + antecipadas), pra barra.
      // Com a última conhecida é conta exata; senão, as pagas e as antecipadas
      // que vêm DEPOIS da próxima (as de antes já estão em `pagas`).
      feitas: feitasDaCompra(ls, aPagar, total, proxima),
      restante: cent(aPagar.reduce((s, l) => s + l.valor, 0)),
      antecipadas: ls.length - aPagar.length,
      termina: ultima.competencia,
      // A última que a Sora conhece é a última da compra? Se não, faltam
      // parcelas que ninguém informou (a tela avisa, não inventa).
      completa: !!total && ls.some((l) => l.num === total),
      // Quantas vêm DEPOIS da última conhecida, pelo "N de M" do próprio banco.
      sem_data: total && ls.every((l) => l.num) ? total - Math.max(...ls.map((l) => l.num)) : 0,
      prevista: ls.every((l) => l.prevista),
      parcelas: ls.map((l) => ({ id: l.id, num: l.num, competencia: l.competencia, valor: l.valor, prevista: l.prevista, antecipada: l.antecipada })),
    });
  }

  // Compra que termina antes ordena primeiro; depois a de maior saldo.
  compras.sort((a, b) => a.termina.localeCompare(b.termina) || b.restante - a.restante || a.nome.localeCompare(b.nome));

  const meses = new Map();
  for (const c of compras) for (const l of c.parcelas) {
    if (l.antecipada) continue;
    const m = meses.get(l.competencia) || { competencia: l.competencia, total: 0, parcelas: 0 };
    m.total = cent(m.total + l.valor); m.parcelas++;
    meses.set(l.competencia, m);
  }
  const porCompetencia = [...meses.values()].sort((a, b) => a.competencia.localeCompare(b.competencia));
  return { compras, porCompetencia, total: cent(compras.reduce((s, c) => s + c.restante, 0)) };
}

/**
 * As compras parceladas EM ABERTO de um cartão, a partir da fatura que ainda
 * vai ser paga. Só leitura.
 *
 * @param {string} grupoId
 * @param {object} cartao  carteira de crédito (precisa de id, nome, dia_fechamento, dia_vencimento)
 * @param {{ hoje?: string, deps?: object }} [op]
 */
async function comprasParceladasDoCartao(grupoId, cartao, op = {}) {
  const supabase = (op.deps && op.deps.supabase) || require('../db/supabase');
  const { competenciaAtual, cicloPorCompetencia, competenciaVizinha, hojeSP } = require('./cicloFatura');
  const { linhasDoCiclo, folgaDias, statusFatura, anteriorQueEmpurra } = require('./faturaRollover');
  const hoje = op.hoje || hojeSP();

  // 1. De qual fatura em diante a parcela ainda "falta pagar": a atual (a que
  //    ainda vai vencer), ou a seguinte se a atual já foi quitada.
  let inicio = competenciaAtual(cartao, hoje);
  if (op.quitadaAtual === undefined) {
    try {
      const { valorExibido } = require('./faturaVista');
      const { lerPrevistas } = require('./parcelasPrevistas');
      const st = await statusFatura(grupoId, cartao, inicio);
      const v = await valorExibido(cartao, inicio, st, { parcelasPrevistas: lerPrevistas });
      if (v && v.quitada) inicio = competenciaVizinha(cartao, inicio, 1);
    } catch { /* sem o status: começa na atual, o mais conservador */ }
  } else if (op.quitadaAtual) {
    inicio = competenciaVizinha(cartao, inicio, 1);
  }

  // 2. Todas as linhas do cartão do ciclo ANTERIOR ao início em diante (a
  //    escolha da fatura precisa dele: é de lá que vem o "empurrado").
  const cicloIni = cicloPorCompetencia(cartao, inicio);
  const cicloAnt = cicloPorCompetencia(cartao, competenciaVizinha(cartao, inicio, -1));
  const desde = folgaDias(cicloAnt.ini, -8);
  const COLS = 'id, valor, valor_moeda, tipo, categoria, observacao, of_tx_id, transferencia, data, of_bill_post_date, parcela_num, parcela_total, parcela_grupo, pago';
  let linhas = [];
  for (let de = 0; de < 20000; de += 1000) {
    const { data, error } = await supabase.from('transacoes').select(COLS)
      .eq('grupo_id', grupoId).ilike('carteira_nome', cartao.nome)
      .gte('data', desde).order('data', { ascending: true }).order('id', { ascending: true })
      .range(de, de + 999);
    if (error) throw error;
    linhas = linhas.concat(data || []);
    if (!data || data.length < 1000) break;
  }
  const { data: ult } = await supabase.from('transacoes').select('of_bill_post_date')
    .eq('grupo_id', grupoId).ilike('carteira_nome', cartao.nome)
    .not('of_bill_post_date', 'is', null)
    .order('of_bill_post_date', { ascending: false }).limit(1);
  const ultimoPost = ult && ult[0] && ult[0].of_bill_post_date ? String(ult[0].of_bill_post_date).slice(0, 10) : null;

  // Parcelas que só o banco conhece (tolerante à migration 116).
  let previstas = [];
  try {
    const { data, error } = await supabase.from('of_parcelas_previstas')
      .select('competencia, descricao, valor, parcela_num, parcela_total, assinatura')
      .eq('cartao_id', cartao.id).gte('competencia', inicio);
    // ⚠️ A MESMA trava do sync contra contar em dobro, refeita na leitura: em
    // cartão cuja sincronização parou, a previsão fica congelada e repete o que
    // já é transação (15/12/2026: 104 parcelas em 6 cartões).
    if (!error) previstas = (data || []).filter((p) => !ehAnuidadeDoCartao(p.descricao)
      && !jaEhTransacao({ parcela: p.parcela_num, total: p.parcela_total, valor: Number(p.valor) }, linhas, cartao));
  } catch { previstas = []; }

  // 3. Fatura por fatura, as linhas que ELA soma (mesma escolha da soma).
  const ultimaData = linhas.reduce((m, t) => (String(t.data).slice(0, 10) > m ? String(t.data).slice(0, 10) : m), cicloIni.fim);
  const ultimaPrev = previstas.reduce((m, p) => (p.competencia > m ? p.competencia : m), inicio);
  const parcelas = [];
  const vistas = new Set();
  let comp = inicio;
  for (let i = 0; i < MAX_MESES; i++) {
    const ciclo = cicloPorCompetencia(cartao, comp);
    const anterior = cicloPorCompetencia(cartao, competenciaVizinha(cartao, comp, -1));
    // A MESMA janela de datas que a soma da fatura lê (somaFaturaCiclo): o
    // que ela não enxerga, a lista também não põe nesta fatura.
    const deData = folgaDias(anteriorQueEmpurra(ciclo, anterior) ? anterior.ini : ciclo.ini, -8);
    const ateData = folgaDias(ciclo.fimExcl, 8);
    const janela = linhas.filter((t) => { const d = String(t.data).slice(0, 10); return d >= deData && d < ateData; });
    for (const t of linhasDoCiclo(janela, ciclo, anterior, ultimoPost)) {
      if (t.tipo !== 'Gasto' || !(Number(t.parcela_total) > 1)) continue;
      if (!(valorNaFatura(t) > 0)) continue;
      // Anuidade é tarifa mensal, não compra (services/anuidade.js). Segue na
      // soma da fatura; só não entra nesta lista.
      if (t.of_tx_id && ehAnuidadeDoCartao(t.observacao)) continue;
      if (vistas.has(t.id)) continue;           // nunca a mesma linha em duas faturas
      vistas.add(t.id);
      parcelas.push({
        id: t.id, competencia: comp, valor: valorNaFatura(t),
        parcela_num: t.parcela_num, parcela_total: t.parcela_total, parcela_grupo: t.parcela_grupo,
        observacao: t.observacao,
        // Paga ANTES da hora ("Antecipar parcelas"): data futura e já paga.
        antecipada: t.pago === true && String(t.data).slice(0, 10) > hoje && comp > inicio,
      });
    }
    if (ciclo.ini > ultimaData && comp >= ultimaPrev) break;
    comp = competenciaVizinha(cartao, comp, 1);
  }

  const r = agruparCompras({ parcelas, previstas });
  return { cartao_id: cartao.id, inicio, ...r };
}

module.exports = { agruparCompras, comprasParceladasDoCartao, nomeDaCompra, mesSeguinte, chaveSemGrupo };
