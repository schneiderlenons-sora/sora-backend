// =====================================================================
// cicloFatura — CICLO REAL da fatura do cartão (fonte única da verdade).
//
// A fatura NÃO é o mês-calendário: ela vai do dia seguinte ao fechamento
// anterior até o dia do fechamento. Ex.: cartão que fecha dia 5 →
// ciclo 06/07 a 05/08 (uma compra em 30/07 e outra em 01/08 caem na MESMA
// fatura — era exatamente a queixa do cliente).
//
// CONVENÇÃO DE IDENTIDADE: `competencia` = 'YYYY-MM' do **VENCIMENTO**
// ("fatura de agosto" = a que vence em agosto, igual Nubank/Itaú). É a chave
// usada em pagamentos_fatura e fatura_rollover (migration 096) — e é única
// por ciclo, porque o vencimento avança exatamente 1 mês por ciclo.
//
// ⚠️ Aritmética: clamp ao ÚLTIMO DIA DO MÊS (nunca a 28). Cartão que fecha
// dia 31 fecha em 28/02 em fevereiro. O helper antigo (handlers/parcelas.js)
// clampava em 28 e estourava o mês em datas altas — 10 cartões da base têm
// fechamento > 28. Ciclos consecutivos são CONTÍGUOS (sem gap nem overlap).
//
// Cartão SEM dia_fechamento → cai no mês-calendário (comportamento legado),
// então quem não configurou o ciclo não sente mudança nenhuma.
//
// Espelhado em sora-frontend/lib/ciclo-fatura.ts — manter os dois em sincronia
// (há bateria de casos comparando as duas saídas).
// =====================================================================

const TZ = 'America/Sao_Paulo';

// Dias do mês (M0 = mês 0-based). Aceita M0 fora de 0..11 (normaliza o ano).
function ultimoDia(Y, M0) {
  return new Date(Date.UTC(Y, M0 + 1, 0)).getUTCDate();
}

// Meio-dia UTC evita que fuso/DST empurre a data pro dia vizinho.
function dataUTC(Y, M0, D) {
  return new Date(Date.UTC(Y, M0, D, 12));
}

const iso = (d) => d.toISOString().slice(0, 10);
const ym  = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const dm  = (d) => `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

// Hoje no fuso de São Paulo, como 'YYYY-MM-DD' (não usar toISOString: é UTC).
function hojeSP() {
  return new Date().toLocaleDateString('en-CA', { timeZone: TZ });
}

// Data do fechamento no mês (Y,M0), clampada ao último dia do mês.
function fechamentoDe(Y, M0, diaFechamento) {
  const dia = Math.max(1, Math.min(parseInt(diaFechamento, 10) || 1, 31));
  return dataUTC(Y, M0, Math.min(dia, ultimoDia(Y, M0)));
}

// Vencimento da fatura que fechou em `fim`: o próximo `diaVencimento` APÓS o
// fechamento (mesmo mês se cair depois; senão mês seguinte). Clampado.
function vencimentoApos(fim, diaVencimento) {
  const dia = Math.max(1, Math.min(parseInt(diaVencimento, 10) || 10, 31));
  let Y = fim.getUTCFullYear();
  let M0 = fim.getUTCMonth();
  let v = dataUTC(Y, M0, Math.min(dia, ultimoDia(Y, M0)));
  if (v <= fim) {
    M0 += 1;
    if (M0 > 11) { M0 = 0; Y += 1; }
    v = dataUTC(Y, M0, Math.min(dia, ultimoDia(Y, M0)));
  }
  return v;
}

// ── A COMPRA FEITA NO DIA DO FECHAMENTO: em qual fatura? ─────────────────────
//
// Padrão (a regra de sempre): o dia do fechamento ENTRA na fatura que fecha.
// Opção do cartão (`fechamento_dia_proxima`, migration 200): o dia do
// fechamento já é da PRÓXIMA fatura — é como Nubank, C6, Mercado Pago e boa
// parte do Itaú fazem (sugestão do Arisson, nov/2026, cartão Itaú manual).
//
// ⚠️ É POR CARTÃO, NUNCA GLOBAL — e isso foi MEDIDO. Comparando com a fatura
// que o BANCO usou (8.336 compras com fatura publicada):
//   · cartão MANUAL (só a data da compra): 92,6% de acerto hoje × 94,3% com a
//     regra nova — mas Caixa, BB, Inter e Bradesco PIORAM;
//   · trocar pra todos os cartões manuais fazia 11 faturas JÁ PAGAS (pago =
//     total, ao centavo) aparecerem atrasadas: pra esses bancos a regra de
//     sempre é a certa.
//
// ⚠️ OPEN FINANCE IGNORA A OPÇÃO: lá a data que decide é a do LANÇAMENTO no
// banco (`dataDaFatura`), que já empurra a compra do dia do fechamento pra
// próxima. Aplicar a opção por cima empurraria DUAS vezes — medido: 95,1% →
// 92,6%.
//
// `fim` continua sendo a DATA DO FECHAMENTO nos dois modos (é dela que saem o
// vencimento, a competência e o "fecha hoje"). O último dia que ENTRA na
// fatura é `ultimo` — use `fimExcl` pra filtrar e `ultimo` pra mostrar.
function diaNaProximaDe(cartao) {
  return !!(cartao && cartao.fechamento_dia_proxima === true && !cartao.of_conta_id);
}
const opcoesDo = (cartao) => ({ diaNaProxima: diaNaProximaDe(cartao) });

// Ciclo cujo FECHAMENTO cai no mês (Y,M0).
// Retorna { ini, fim, fimExcl, ultimo, venc, competencia, label } — datas 'YYYY-MM-DD'.
// `fimExcl` é exclusivo (pra usar direto em .lt('data', fimExcl)).
function cicloPorFechamento(Y, M0, diaFechamento, diaVencimento, opcoes = {}) {
  const naProxima = !!(opcoes && opcoes.diaNaProxima);
  const fim = fechamentoDe(Y, M0, diaFechamento);
  // Padrão: fechamento anterior + 1 dia. Com a opção: o próprio fechamento
  // anterior (ele já é desta fatura). Contíguo nos dois modos, mesmo em mês curto.
  const antY = M0 === 0 ? Y - 1 : Y;
  const antM = M0 === 0 ? 11 : M0 - 1;
  const ini = new Date(fechamentoDe(antY, antM, diaFechamento));
  if (!naProxima) ini.setUTCDate(ini.getUTCDate() + 1);
  const fimExcl = new Date(fim);
  if (!naProxima) fimExcl.setUTCDate(fimExcl.getUTCDate() + 1);
  const ultimo = new Date(fimExcl);
  ultimo.setUTCDate(ultimo.getUTCDate() - 1);
  const venc = vencimentoApos(fim, diaVencimento);
  return {
    ini: iso(ini), fim: iso(fim), fimExcl: iso(fimExcl), ultimo: iso(ultimo),
    venc: iso(venc), competencia: ym(venc),
    label: `${dm(ini)} a ${dm(ultimo)}`,
    porCiclo: true,
  };
}

// Fallback do mês-calendário (cartão sem dia_fechamento) — comportamento legado.
// Aqui competência = o próprio mês, e o "vencimento" é só rótulo.
function cicloMesCalendario(ym0, diaVencimento) {
  const [Y, M] = ym0.split('-').map(Number);
  const M0 = M - 1;
  const ini = dataUTC(Y, M0, 1);
  const fim = dataUTC(Y, M0, ultimoDia(Y, M0));
  const fimExcl = dataUTC(Y, M0 + 1, 1);
  const venc = diaVencimento
    ? dataUTC(Y, M0, Math.min(Math.max(parseInt(diaVencimento, 10) || 10, 1), ultimoDia(Y, M0)))
    : fim;
  return {
    ini: iso(ini), fim: iso(fim), fimExcl: iso(fimExcl), ultimo: iso(fim),
    venc: iso(venc), competencia: ym0,
    label: `${dm(ini)} a ${dm(fim)}`,
    porCiclo: false,
  };
}

// ── TROCA DE DIAS SEM MEXER NO PASSADO (Arisson, dez/2026; migration 250) ────
//
// "Quando muda a data de fechamento e vencimento bagunça todas as faturas pra
// trás." Antes, TODA fatura era calculada com os dias de hoje do cartão: trocar
// o fechamento de 25 pra 29 movia as compras de 26 a 29 de cada mês antigo pra
// outra fatura — totais e faturas pagas do passado mudavam.
//
// `cartao.ciclos_anteriores` = [{ ate, fechamento, vencimento }]: os dias que
// valeram até o fechamento `ate` (inclusive). Faturas que fecharam até ali usam
// esses dias; depois, os do cartão. A fatura que ABRIU depois de `ate` vai do
// dia seguinte a ele até o 1º fechamento novo — mais longa ou mais curta, como
// no banco.
//
// ⚠️ COMPETÊNCIA É ÚNICA. Se o 1º fechamento novo vencesse no mesmo mês da
// última fatura antiga (ex.: fecha 25/12 vence 01/01 → fecha 29/12 vence
// 05/01), ele é ABSORVIDO e a fatura vai até o fechamento seguinte (26/12 a
// 29/01, vence 05/02) — é o caso do Arisson.
// ⚠️ SEM HISTÓRICO, NADA MUDA: os caminhos antigos seguem intactos (eval
// compara as saídas). Só cartão com `ciclos_anteriores` passa por aqui.

/** Os regimes antigos válidos, em ordem, ou null (cartão sem troca registrada). */
function regimesDo(cartao) {
  if (!cartao?.dia_fechamento) return null;
  let l = cartao.ciclos_anteriores;
  if (typeof l === 'string') { try { l = JSON.parse(l); } catch { l = null; } }
  if (!Array.isArray(l)) return null;
  const ok = l.filter((r) => r && /^\d{4}-\d{2}-\d{2}$/.test(r.ate || '') && Number(r.fechamento) >= 1 && Number(r.fechamento) <= 31)
    .map((r) => ({ ate: r.ate, desde: /^\d{4}-\d{2}-\d{2}$/.test(r.desde || '') ? r.desde : null, fechamento: Number(r.fechamento), vencimento: Number(r.vencimento) || null }))
    .sort((a, b) => a.ate.localeCompare(b.ate));
  return ok.length ? ok : null;
}

const mesIdx = (isoStr) => { const [Y, M] = isoStr.split('-').map(Number); return Y * 12 + (M - 1); };
const deIdx = (k) => [Math.floor(k / 12), ((k % 12) + 12) % 12];
const dUTC = (isoStr) => { const [Y, M, D] = isoStr.split('-').map(Number); return dataUTC(Y, M - 1, D); };

/** Os fechamentos válidos com os meses de `k0` a `k1`, cada um com o regime dele. */
function fechamentosComHistorico(cartao, regs, k0, k1) {
  const todos = [...regs, { ate: null, fechamento: cartao.dia_fechamento, vencimento: cartao.dia_vencimento }];
  const out = [];
  for (let i = 0; i < todos.length; i++) {
    const r = todos[i], ant = todos[i - 1];
    for (let k = k0; k <= k1; k++) {
      const [Y, M0] = deIdx(k);
      const f = iso(fechamentoDe(Y, M0, r.fechamento));
      // Depois do último fechamento antigo E não antes do dia da troca: os dias
      // novos nunca criam uma fatura que já teria fechado quando a pessoa trocou.
      if (ant && (f <= ant.ate || (ant.desde && f < ant.desde))) continue;
      if (r.ate && f > r.ate) break;
      out.push({ fim: f, venc: iso(vencimentoApos(dUTC(f), r.vencimento)) });
    }
  }
  out.sort((a, b) => a.fim.localeCompare(b.fim));
  // Competência única: o fechamento que venceria no mesmo mês do anterior é
  // ABSORVIDO (a fatura vai até o fechamento seguinte). Sempre o MAIS NOVO —
  // a fatura antiga nunca muda. É a transição do Arisson; o mesmo vale pros
  // dias que já repetiam o mês sozinhos (fecha 30 vence 31: fevereiro).
  const unicos = [];
  for (const x of out) {
    if (unicos.length && x.venc.slice(0, 7) <= unicos[unicos.length - 1].venc.slice(0, 7)) continue;
    unicos.push(x);
  }
  return unicos;
}

/** Os ciclos (mesmo formato de cicloPorFechamento) que fecham nos meses k0..k1. */
function ciclosComHistorico(cartao, regs, k0, k1) {
  const naProxima = diaNaProximaDe(cartao);
  // 3 meses antes pra todo ciclo da janela ter o fechamento anterior (o absorvido pode pular um).
  const fs = fechamentosComHistorico(cartao, regs, k0 - 3, k1);
  const out = [];
  for (let i = 1; i < fs.length; i++) {
    if (mesIdx(fs[i].fim) < k0) continue;
    const ini = dUTC(fs[i - 1].fim);
    if (!naProxima) ini.setUTCDate(ini.getUTCDate() + 1);
    const fimExcl = dUTC(fs[i].fim);
    if (!naProxima) fimExcl.setUTCDate(fimExcl.getUTCDate() + 1);
    const ultimo = new Date(fimExcl); ultimo.setUTCDate(ultimo.getUTCDate() - 1);
    out.push({
      ini: iso(ini), fim: fs[i].fim, fimExcl: iso(fimExcl), ultimo: iso(ultimo),
      venc: fs[i].venc, competencia: fs[i].venc.slice(0, 7),
      label: `${dm(ini)} a ${dm(ultimo)}`, porCiclo: true,
    });
  }
  return out;
}

/**
 * O que gravar em `ciclos_anteriores` quando os dias do cartão mudam (rota de
 * editar). `antes` = o cartão como está (com o histórico); `hoje` 'YYYY-MM-DD'.
 * Devolve a lista nova, ou undefined quando não há o que guardar:
 *   - cartão sem fechamento antes (mês-calendário) ou dias iguais;
 *   - nenhum fechamento passou desde a última troca (os dias do meio nunca
 *     fecharam uma fatura — a troca anterior continua valendo).
 * `ate` = o último fechamento ANTERIOR a hoje: a fatura que fecha hoje ainda
 * está aberta e já pega os dias novos.
 */
function historicoAoTrocar(antes, novos, hoje) {
  const fAntes = Number(antes?.dia_fechamento) || null;
  if (!fAntes) return undefined;
  const fNovo = novos.dia_fechamento === undefined ? fAntes : (Number(novos.dia_fechamento) || null);
  const vAntes = Number(antes.dia_vencimento) || null;
  const vNovo = novos.dia_vencimento === undefined ? vAntes : (Number(novos.dia_vencimento) || null);
  if (fNovo === fAntes && vNovo === vAntes) return undefined;
  if (!fNovo) return undefined; // virou mês-calendário: fora do escopo
  const regs = regimesDo(antes) || [];
  const k = mesIdx(hoje);
  const fs = regs.length
    ? fechamentosComHistorico(antes, regs, k - 3, k + 1)
    : Array.from({ length: 5 }, (_, i) => { const [Y, M0] = deIdx(k - 3 + i); return { fim: iso(fechamentoDe(Y, M0, fAntes)) }; });
  const passados = fs.filter((x) => x.fim < hoje);
  const ate = passados.length ? passados[passados.length - 1].fim : null;
  if (!ate) return undefined;
  // Nenhuma fatura fechou com os dias do meio: vale a troca anterior, só com a
  // data nova (os dias novos começam a contar de hoje).
  if (regs.length && regs[regs.length - 1].ate >= ate) {
    return [...regs.slice(0, -1), { ...regs[regs.length - 1], desde: hoje }];
  }
  return [...regs, { ate, desde: hoje, fechamento: fAntes, vencimento: vAntes }];
}

// Competência (YYYY-MM) da fatura "atual" de um cartão = a do PRÓXIMO
// vencimento a partir de hoje. Ex.: fecha 21 / vence 28, hoje 26/07 → a fatura
// que fechou em 21/07 vence 28/07 (ainda não venceu) → é a atual (comp 2026-07).
// Já em 29/07 a atual passa a ser a que fecha 21/08 (comp 2026-08).
function competenciaAtual(cartao, hojeStr) {
  const hoje = hojeStr || hojeSP();
  if (!cartao?.dia_fechamento) return hoje.slice(0, 7);
  const regs = regimesDo(cartao);
  if (regs) {
    const k = mesIdx(hoje);
    const c = ciclosComHistorico(cartao, regs, k - 1, k + 3).find((x) => x.venc >= hoje);
    if (c) return c.competencia;
  }
  const [Y, M] = hoje.split('-').map(Number);
  // Começa no ciclo que fechou no mês ANTERIOR: quando o vencimento é antes do
  // fechamento (ex.: fecha 24, vence 5), a fatura que vence hoje fechou no mês
  // passado — começar no mês de hoje pularia ela. Avança até venc >= hoje.
  const op = opcoesDo(cartao);
  for (let i = -1; i < 4; i++) {
    const c = cicloPorFechamento(Y, (M - 1) + i, cartao.dia_fechamento, cartao.dia_vencimento, op);
    if (c.venc >= hoje) return c.competencia;
  }
  return cicloPorFechamento(Y, M - 1, cartao.dia_fechamento, cartao.dia_vencimento, op).competencia;
}

// Resolve o ciclo de um cartão para uma competência ('YYYY-MM' do vencimento).
// Cartão sem dia_fechamento → mês-calendário. Sempre retorna um ciclo.
function cicloPorCompetencia(cartao, competencia) {
  const comp = /^\d{4}-\d{2}$/.test(competencia || '') ? competencia : hojeSP().slice(0, 7);
  if (!cartao?.dia_fechamento) return cicloMesCalendario(comp, cartao?.dia_vencimento);
  const regs = regimesDo(cartao);
  if (regs) {
    // Fecha no mês do vencimento ou até 2 antes (a transição pode ser longa).
    const k = mesIdx(comp + '-01');
    const cs = ciclosComHistorico(cartao, regs, k - 3, k + 1);
    const c = cs.find((x) => x.competencia === comp) || cs.find((x) => x.competencia > comp);
    if (c) return c;
  }
  const [Y, M] = comp.split('-').map(Number);
  const op = opcoesDo(cartao);
  // O ciclo que vence em `comp` fecha no mesmo mês ou no anterior — testa os
  // dois (e vizinhos, por segurança) e devolve o que casa a competência.
  for (const off of [0, -1, 1, -2]) {
    const c = cicloPorFechamento(Y, (M - 1) + off, cartao.dia_fechamento, cartao.dia_vencimento, op);
    if (c.competencia === comp) return c;
  }
  // Não deveria acontecer; devolve o do mês pra nunca retornar null.
  return cicloPorFechamento(Y, M - 1, cartao.dia_fechamento, cartao.dia_vencimento, op);
}

// Navega entre faturas (delta em ciclos: -1 = anterior, +1 = próxima).
function competenciaVizinha(cartao, competencia, delta) {
  const base = cicloPorCompetencia(cartao, competencia);
  if (!cartao?.dia_fechamento) {
    const [Y, M] = base.competencia.split('-').map(Number);
    const d = new Date(Date.UTC(Y, (M - 1) + delta, 1, 12));
    return ym(d);
  }
  const regs = regimesDo(cartao);
  if (regs) {
    const k = mesIdx(base.fim);
    const cs = ciclosComHistorico(cartao, regs, Math.min(k, k + delta) - 2, Math.max(k, k + delta) + 2);
    const i = cs.findIndex((x) => x.fim === base.fim);
    if (i >= 0 && cs[i + delta]) return cs[i + delta].competencia;
  }
  const [fY, fM] = base.fim.split('-').map(Number);
  return cicloPorFechamento(fY, (fM - 1) + delta, cartao.dia_fechamento, cartao.dia_vencimento, opcoesDo(cartao)).competencia;
}

/**
 * QUAL DATA DECIDE A FATURA de uma transação.
 *
 * O banco NÃO agrupa pela data da compra: agrupa pela data em que ELE lançou
 * a compra na fatura (`bill_post_date`, "Data de lançamento na fatura" na doc
 * da Celcoin). Compra feita NO DIA DO FECHAMENTO e processada no dia seguinte
 * entra na fatura NOVA — e é aí que a nossa conta divergia da do app.
 *
 * Caso real (cartão `gold`, fecha dia 7): quatro compras de 07/08 com
 * `bill_post_date` 08/08. Pela data da compra caíam na fatura anterior; o
 * banco as cobrou na atual.
 *
 * ⚠️ DUAS GUARDAS, e as duas são obrigatórias:
 *
 * 1. SÓ ATÉ 7 DIAS de diferença. Atraso de processamento é de DIAS — medido
 *    na base: +1 dia domina (327 de 578 divergências). Diferença de semanas
 *    não é atraso, é outra coisa, e mover a linha por causa dela seria chute.
 *
 * 2. NUNCA em parcela que NÓS redistribuímos (`parcela_num > 1`). Nessas, o
 *    `bill_post_date` é o lançamento da compra ORIGINAL, não o daquela
 *    parcela — medido: uma parcela nossa de 03/09 vinha com post_date 07/08,
 *    27 dias ANTES. Sem esta guarda, toda parcela futura seria arrastada pra
 *    fatura de hoje e o valor explodiria.
 *
 * Medido antes de ligar (26 cartões de Open Finance): 3 faturas ficam mais
 * perto do valor que o próprio banco informa, 12 não mudam e NENHUMA piora.
 * Em dois cartões o erro cai de R$ 134,17 → R$ 0,00 e de R$ 182,59 → R$ 5,00.
 */
/**
 * Em que fatura (competência) cai um DIA, neste cartão: o ciclo que o contém.
 * Sem histórico de troca devolve undefined — quem chama segue a conta de antes.
 */
function competenciaDoDiaComHistorico(cartao, dia) {
  const regs = regimesDo(cartao);
  if (!regs || !/^\d{4}-\d{2}-\d{2}$/.test(dia || '')) return undefined;
  const k = mesIdx(dia);
  const c = ciclosComHistorico(cartao, regs, k, k + 2).find((x) => dia >= x.ini && dia < x.fimExcl);
  return c ? c.competencia : undefined;
}

function dataDaFatura(tx) {
  const d = String((tx && tx.data) || '').slice(0, 10);
  const p = tx && tx.of_bill_post_date ? String(tx.of_bill_post_date).slice(0, 10) : null;
  if (!p || !d) return d;
  if (Number(tx.parcela_num) > 1) return d;
  const delta = Math.abs(Math.round((new Date(p) - new Date(d)) / 86400000));
  return delta > 7 ? d : p;
}

module.exports = {
  TZ, hojeSP, ultimoDia, fechamentoDe, vencimentoApos,
  cicloPorFechamento, cicloMesCalendario, diaNaProximaDe,
  competenciaAtual, cicloPorCompetencia, competenciaVizinha, dataDaFatura,
  regimesDo, ciclosComHistorico, historicoAoTrocar, competenciaDoDiaComHistorico,
};
