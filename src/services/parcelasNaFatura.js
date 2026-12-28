// =============================================================================
// Uma parcela por fatura depois de trocar o fechamento (Arisson, 28/12/2026).
//
// Relato: "mudei a data do fechamento e a fatura de fevereiro ficou com algumas
// compras parceladas com duas parcelas na mesma fatura; no app do cartão não
// ficou assim."
//
// A parcela N é gravada com a data da compra + (N−1) meses, e é a DATA que
// decide a fatura. Com os dias fixos dá uma parcela por fatura. Trocar o
// fechamento cria uma fatura de transição mais longa (25 → 29: de 25/12 a
// 28/01), que pega duas datas (27/12 e 27/01). O fevereiro curto faz o mesmo
// com fechamento 29 a 31. No banco é sempre UMA parcela por fatura, em
// sequência.
//
// O que se faz, ao trocar os dias de um cartão MANUAL: cada compra parcelada
// volta a ter uma parcela por fatura, a partir da última parcela numa fatura
// que JÁ FECHOU (ou da 1ª, se nenhuma fechou). A parcela fora do lugar ganha um
// dia dentro da fatura certa: o mesmo dia do mês, se couber, senão a ponta do
// ciclo mais perto. Só muda o dia (a hora gravada fica).
//
// ⚠️ NUNCA mexe em: fatura que já fechou, a parcela de referência, parcela que
//    já está na fatura certa. Sem troca de dias o plano sai vazio (eval).
// ⚠️ Só cartão manual: no Open Finance as parcelas e as faturas vêm do banco.
// =============================================================================
const C = require('./cicloFatura');

const DIA = /^\d{4}-\d{2}-\d{2}$/;
const ultimoDiaDoMes = (Y, M) => new Date(Date.UTC(Y, M, 0)).getUTCDate(); // M 1..12
const p2 = (n) => String(n).padStart(2, '0');
const distancia = (a, b) => Math.abs(Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`));

/** A competência (fatura) em que um dia cai neste cartão. */
function competenciaDoDia(cartao, dia) {
  const h = C.competenciaDoDiaComHistorico(cartao, dia);
  if (h !== undefined) return h;
  // Sem histórico: o ciclo que contém o dia (mesma conta do resto da Sora).
  const [Y, M] = dia.split('-').map(Number);
  for (const off of [0, 1, -1, 2]) {
    const k = Y * 12 + (M - 1) + off;
    const comp = `${Math.floor(k / 12)}-${p2(k % 12 + 1)}`;
    const c = C.cicloPorCompetencia(cartao, comp);
    if (dia >= c.ini && dia < c.fimExcl) return c.competencia;
  }
  return null;
}

/** Um dia dentro do ciclo, com o dia do mês `d` se couber; senão a ponta mais perto de `perto`. */
function diaNoCiclo(ciclo, d, perto) {
  const cands = [];
  for (const base of [ciclo.ini, ciclo.ultimo]) {
    const [Y, M] = base.split('-').map(Number);
    const x = `${Y}-${p2(M)}-${p2(Math.min(d, ultimoDiaDoMes(Y, M)))}`;
    if (x >= ciclo.ini && x <= ciclo.ultimo && !cands.includes(x)) cands.push(x);
  }
  if (!cands.length) return distancia(ciclo.ini, perto) <= distancia(ciclo.ultimo, perto) ? ciclo.ini : ciclo.ultimo;
  return cands.sort((a, b) => distancia(a, perto) - distancia(b, perto))[0];
}

/** Quantas faturas separam `de` de `ate` neste cartão (null se não chega em 60). */
function faturasEntre(cartao, de, ate) {
  let c = de;
  for (let n = 0; n <= 60; n++) {
    if (c === ate) return n;
    if (c > ate) return null;
    c = C.competenciaVizinha(cartao, c, 1);
  }
  return null;
}

/**
 * Pura: o que mover pra que cada compra parcelada mantenha, com os dias NOVOS,
 * a mesma distância em faturas entre as parcelas que tinha com os ANTIGOS.
 *
 * ⚠️ É A DISTÂNCIA DE ANTES, não "uma por fatura". Medido em 28/12/2026: 6 de
 *    164 cartões manuais têm séries que já pulam uma fatura de propósito (a
 *    parcela 2 duas faturas depois da compra, compra lançada antes das
 *    parcelas). "Arrumar" essas mudaria o que a pessoa combinou com o banco.
 *    Com `antes` igual a `cartao`, o plano sai vazio por construção.
 * Sem `antes` (só no eval): uma fatura por número de parcela.
 *
 * @param cartao   wallet de crédito com os dias novos (e `ciclos_anteriores`)
 * @param parcelas linhas { id, data, parcela_num, parcela_total, parcela_grupo }
 * @param hoje     'AAAA-MM-DD' (São Paulo)
 * @param antes    a wallet com os dias de antes da troca
 * @returns [{ id, parcela_grupo, parcela_num, de, para }]  (`de`/`para` = o valor de `data`)
 */
function planoDeParcelas(cartao, parcelas, hoje, antes = null) {
  if (!cartao?.dia_fechamento || cartao.of_conta_id || !DIA.test(hoje || '')) return [];
  const grupos = new Map();
  for (const p of parcelas || []) {
    const dia = String(p?.data || '').slice(0, 10);
    if (!p?.parcela_grupo || !DIA.test(dia) || !(Number(p.parcela_num) >= 1)) continue;
    if (!grupos.has(p.parcela_grupo)) grupos.set(p.parcela_grupo, []);
    grupos.get(p.parcela_grupo).push({ ...p, dia, num: Number(p.parcela_num) });
  }
  const mover = [];
  for (const [grupo, lista] of grupos) {
    lista.sort((a, b) => a.num - b.num);
    // Duas linhas com o mesmo número = dado estranho: não adivinha.
    if (new Set(lista.map((x) => x.num)).size !== lista.length) continue;
    const comps = lista.map((x) => competenciaDoDia(cartao, x.dia));
    if (comps.some((c) => !c)) continue;
    // Fatura fechada = o ciclo terminou antes de hoje. Não se mexe nela.
    const fechada = comps.map((c) => C.cicloPorCompetencia(cartao, c).fimExcl <= hoje);
    let ref = -1;
    for (let i = 0; i < lista.length; i++) if (fechada[i]) ref = i;
    if (ref < 0) ref = 0;
    // Distância de cada parcela até a de referência, em faturas, nos dias ANTIGOS.
    let dist = lista.map((x) => x.num - lista[ref].num);
    if (antes) {
      const velhas = lista.map((x) => competenciaDoDia(antes, x.dia));
      if (velhas.some((c) => !c)) continue;
      dist = velhas.map((c, i) => (i <= ref ? 0 : faturasEntre(antes, velhas[ref], c)));
      if (dist.some((d) => d === null)) continue;
    }
    for (let i = ref + 1; i < lista.length; i++) {
      let alvo = comps[ref];
      for (let n = 0; n < dist[i]; n++) alvo = C.competenciaVizinha(cartao, alvo, 1);
      if (comps[i] === alvo || fechada[i]) continue;
      const ciclo = C.cicloPorCompetencia(cartao, alvo);
      if (ciclo.competencia !== alvo) continue; // competência que não existe: não chuta
      // O dia do mês da PRÓPRIA parcela (é o que a pessoa já vê nela).
      const novo = diaNoCiclo(ciclo, Number(lista[i].dia.slice(8, 10)), lista[i].dia);
      if (novo === lista[i].dia) continue;
      const de = String(lista[i].data);
      mover.push({ id: lista[i].id, parcela_grupo: grupo, parcela_num: lista[i].num, de, para: novo + de.slice(10) });
    }
  }
  return mover;
}

/**
 * Lê as parcelas do cartão e aplica o plano. Só depois de trocar os dias.
 * `aplicar: false` só mede. Falha de leitura/escrita: devolve o erro, não lança.
 */
async function redistribuirParcelas({ supabase, grupoId, cartao, antes, hoje, aplicar = true }) {
  if (!antes) return { movidas: 0, plano: [] }; // sem os dias de antes não há o que preservar
  if (!cartao?.dia_fechamento || cartao.of_conta_id) return { movidas: 0, plano: [] };
  // Só séries com parcela de uns 2 meses pra cá: o resto já fechou inteiro.
  const desde = new Date(Date.parse(`${hoje}T12:00:00Z`) - 70 * 86400000).toISOString().slice(0, 10);
  const { data: recentes, error } = await supabase.from('transacoes').select('parcela_grupo')
    .eq('grupo_id', grupoId).eq('carteira_nome', cartao.nome).not('parcela_grupo', 'is', null).gte('data', desde);
  if (error) return { erro: error.message, movidas: 0, plano: [] };
  const ids = [...new Set((recentes || []).map((r) => r.parcela_grupo))];
  const linhas = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error: e2 } = await supabase.from('transacoes')
      .select('id, data, parcela_num, parcela_total, parcela_grupo, carteira_nome')
      .eq('grupo_id', grupoId).in('parcela_grupo', ids.slice(i, i + 100));
    if (e2) return { erro: e2.message, movidas: 0, plano: [] };
    // Parcela de outra carteira (série movida de cartão) fica de fora.
    linhas.push(...(data || []).filter((t) => t.carteira_nome === cartao.nome));
  }
  const plano = planoDeParcelas(cartao, linhas, hoje, antes);
  if (!aplicar) return { movidas: 0, plano };
  let movidas = 0;
  for (const m of plano) {
    // `.eq('data', m.de)`: se a linha mudou no meio, não sobrescreve.
    const { data, error: e3 } = await supabase.from('transacoes').update({ data: m.para })
      .eq('id', m.id).eq('grupo_id', grupoId).eq('data', m.de).select('id');
    if (e3) return { erro: e3.message, movidas, plano };
    if (data && data.length) movidas++;
  }
  return { movidas, plano };
}

module.exports = { planoDeParcelas, redistribuirParcelas, diaNoCiclo, competenciaDoDia, faturasEntre };
