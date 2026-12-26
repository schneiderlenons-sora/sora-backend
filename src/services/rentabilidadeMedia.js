// =============================================================================
// Rentabilidade média desde a compra + a evolução de ANTES do cadastro
// (Cesar, dez/2026).
//
// 1) "Fundos e previdência só têm valor atualizado de tempos em tempos: deixe a
//    rentabilidade como uma média desde a data de compra até hoje."
//    → `mediaDoInvestimento`: a taxa ao ano que leva o que entrou (cada aporte
//      na data dele) ao valor de hoje. É a TIR (taxa interna de retorno) — a
//      conta simples "(atual/aplicado)^(1/anos)" erra quando há aporte no meio,
//      porque trata dinheiro de ontem como se estivesse lá desde a compra.
//
// 2) "A evolução do patrimônio mostra a data em que lancei na plataforma, e não
//    a data de compra." O gráfico é feito de fotos diárias (patrimonio_historico):
//    o que foi cadastrado hoje só existe nas fotos de hoje em diante, então
//    uma carteira antiga aparecia como um salto no dia do cadastro.
//    → `completarHistorico`: nos dias entre a compra e o cadastro, soma uma
//      ESTIMATIVA de cada investimento (o que já tinha entrado, crescendo à
//      taxa média dele). O ponto vai marcado `estimado` e a tela o desenha
//      tracejado: é reconstrução, não foto.
//
// ⚠️ SÓ MANUAL. Investimento do Open Finance tem o histórico do banco.
// ⚠️ RESGATE SEM CUSTO = SEM MÉDIA. Sem o custo do que saiu (só gravado desde
// a migration 248) não dá pra saber quanto entrou no começo; inventar seria
// pior que não mostrar.
// =============================================================================

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const DIA = 86400000;
const diaSP = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const anos = (de, ate) => (Date.parse(`${ate}T12:00:00Z`) - Date.parse(`${de}T12:00:00Z`)) / DIA / 365;
const somarDias = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DIA).toISOString().slice(0, 10);
const ehDoBanco = (inv) => !!(inv?.of_id || inv?.origem === 'of');

/** O dia da compra. Gravada como 'AAAA-MM-DDT00:00:00+00' (dia puro): não passa por fuso. */
const diaDaCompra = (inv) => {
  const s = String(inv?.data_compra || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

/**
 * Pura: o dinheiro que entrou (+) e saiu (−) de um investimento, por dia.
 * `movs` = as linhas de `aportes` DELE ({ tipo, valor, data, custo }).
 * null quando não dá pra montar com honestidade.
 */
function fluxosDoInvestimento(inv, movs = []) {
  if (!inv || ehDoBanco(inv)) return null;
  const compra = diaDaCompra(inv);
  if (!compra) return null;
  const aportes = movs.filter((m) => m.tipo !== 'resgate');
  const resgates = movs.filter((m) => m.tipo === 'resgate');
  if (resgates.some((r) => r.custo === null || r.custo === undefined || !Number.isFinite(Number(r.custo)))) return null;
  if (movs.some((m) => !Number.isFinite(Date.parse(m.data)))) return null; // sem data não há fluxo

  // O cadastro não gera linha de aporte: o valor inicial é o aplicado de hoje
  // menos os aportes, mais o custo do que foi resgatado.
  const inicial = cent((Number(inv.valor_aportado) || 0)
    - aportes.reduce((s, a) => s + (Number(a.valor) || 0), 0)
    + resgates.reduce((s, r) => s + (Number(r.custo) || 0), 0));
  if (inicial < -0.01) return null; // as contas não fecham: não chuta

  const fluxos = [];
  if (inicial > 0.005) fluxos.push({ dia: compra, valor: inicial });
  for (const a of aportes) if (Number(a.valor) > 0) fluxos.push({ dia: diaSP(a.data), valor: cent(a.valor) });
  for (const r of resgates) if (Number(r.valor) > 0) fluxos.push({ dia: diaSP(r.data), valor: -cent(r.valor) });
  if (!fluxos.length) return null;
  fluxos.sort((a, b) => a.dia.localeCompare(b.dia));
  return fluxos;
}

/** Pura: quanto os fluxos valem no dia `d` crescendo a `taxa` ao ano. */
function valorNoDia(fluxos, taxa, d) {
  let v = 0;
  for (const f of fluxos) {
    if (f.dia > d) break;
    v += f.valor * Math.pow(1 + taxa, anos(f.dia, d));
  }
  return v;
}

/**
 * Pura: a taxa ao ano (fração: 0,12 = 12%) que leva os fluxos ao `valorFinal`
 * em `hoje`. Bisseção: sem derivada, sem divergir. null sem solução.
 */
function taxaMedia(fluxos, valorFinal, hoje) {
  if (!fluxos?.length || !(Number(valorFinal) >= 0)) return null;
  const f = (r) => valorNoDia(fluxos, r, hoje) - valorFinal;
  let lo = -0.99, hi = 10;
  let flo = f(lo), fhi = f(hi);
  if (!Number.isFinite(flo) || !Number.isFinite(fhi) || flo * fhi > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const fm = f(mid);
    if (Math.abs(fm) < 1e-7 || hi - lo < 1e-10) return mid;
    if (flo * fm <= 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
  }
  return (lo + hi) / 2;
}

/**
 * A média pra tela. null quando não há o que afirmar:
 *   - menos de 30 dias (um mês de oscilação vira "800% ao ano");
 *   - valor igual ao aplicado ao centavo (ninguém atualizou — "sem custo de
 *     compra" na tela, não "0% ao ano");
 *   - fluxos impossíveis de montar.
 * `periodo`: 'ano' com 1 ano ou mais; 'mes' antes disso (anualizar 3 meses
 * exagera o número e ninguém compara assim).
 */
function mediaDoInvestimento(inv, movs, hoje) {
  const fluxos = fluxosDoInvestimento(inv, movs);
  if (!fluxos) return null;
  const atual = Number(inv.valor_atual) || 0;
  if (Math.abs(atual - (Number(inv.valor_aportado) || 0)) < 0.005) return null;
  const desde = fluxos[0].dia;
  const dias = Math.round(anos(desde, hoje) * 365);
  if (dias < 30) return null;
  const r = taxaMedia(fluxos, atual, hoje);
  if (r === null) return null;
  const mensal = Math.pow(1 + r, 1 / 12) - 1;
  return {
    anual: Math.round(r * 1e6) / 1e6,
    mensal: Math.round(mensal * 1e6) / 1e6,
    periodo: dias >= 365 ? 'ano' : 'mes',
    desde, dias,
  };
}

/**
 * Pura: o histórico com a estimativa de antes do cadastro.
 *   historico     = serieDoPatrimonio (fotos, do mais velho ao mais novo)
 *   investimentos = { id, created_at, data_compra, valor_atual, valor_aportado,
 *                     is_reserva_emergencia, of_id, origem }
 *   movsPorInv    = Map(id → linhas de aportes)
 *   hoje          = 'AAAA-MM-DD' (o ponto de hoje a tela monta com o valor de agora)
 *
 * Dias COM foto: soma a estimativa dos investimentos ainda não cadastrados.
 * Dias ANTES da 1ª foto: um ponto por dia só com "investido" — só quando
 * TODO o investido de hoje é manual (senão faltaria o do banco e a linha
 * daria um salto falso na 1ª foto).
 */
function completarHistorico({ historico = [], investimentos = [], movsPorInv = new Map(), hoje }) {
  const est = [];
  for (const inv of investimentos) {
    const fluxos = fluxosDoInvestimento(inv, movsPorInv.get(inv.id) || []);
    if (!fluxos) continue;
    const atual = Number(inv.valor_atual) || 0;
    // Sem taxa (valor nunca atualizado): a estimativa é o que entrou, sem rendimento.
    const igual = Math.abs(atual - (Number(inv.valor_aportado) || 0)) < 0.005;
    const taxa = igual ? 0 : taxaMedia(fluxos, atual, hoje);
    est.push({
      id: inv.id,
      registro: inv.created_at ? diaSP(inv.created_at) : hoje,
      criado: inv.created_at ? Date.parse(inv.created_at) : NaN,
      inicio: fluxos[0].dia, fluxos, taxa: taxa ?? 0,
      reserva: inv.is_reserva_emergencia === true,
    });
  }
  if (!est.length) return historico;

  const valorDe = (e, d) => Math.max(0, valorNoDia(e.fluxos, e.taxa, d));
  // Falta na foto o que foi cadastrado DEPOIS dela. Pela hora, não pelo dia: a
  // foto é tirada às 20h59 e o que entrou às 22h do mesmo dia não está nela
  // (Cesar, 26/12/2026: três investimentos somando R$ 43 mil viraram uma queda
  // falsa no gráfico). Sem a hora (série antiga), vale o dia.
  const faltaNa = (e, p) => {
    if (e.inicio > p.data) return false;
    const t = p.foto_em ? Date.parse(p.foto_em) : NaN;
    if (Number.isFinite(t) && Number.isFinite(e.criado)) return e.criado > t;
    return p.data < e.registro;
  };
  const saida = historico.map((p) => {
    const faltam = est.filter((e) => faltaNa(e, p));
    if (!faltam.length || p.investido === null || p.investido === undefined) return p;
    const soma = cent(faltam.reduce((s, e) => s + valorDe(e, p.data), 0));
    const res = cent(faltam.filter((e) => e.reserva).reduce((s, e) => s + valorDe(e, p.data), 0));
    return {
      ...p, estimado: true,
      investido: cent(p.investido + soma),
      reserva: p.reserva === null || p.reserva === undefined ? p.reserva : cent(p.reserva + res),
      total: p.total === null || p.total === undefined ? p.total : cent(p.total + soma),
    };
  });

  // Antes da 1ª foto.
  const comFluxo = new Set(est.map((e) => e.id));
  const tudoManual = investimentos.every((i) => !(Number(i.valor_atual) > 0) || comFluxo.has(i.id));
  const primeira = historico[0]?.data || hoje;
  const comeco = est.reduce((m, e) => (e.inicio < m ? e.inicio : m), primeira);
  if (!tudoManual || comeco >= primeira) return saida;
  // O TOTAL também ganha a estimativa (Cesar: a aba "Total" começava na 1ª
  // foto). Contas e caixinhas não têm passado conhecido: ficam com o saldo da
  // 1ª foto, parado. Sem saldo na 1ª foto, o total fica sem estimativa.
  const p0 = historico[0];
  const saldos = p0 && p0.em_conta !== null && p0.em_conta !== undefined
    ? cent((Number(p0.em_conta) || 0) + (Number(p0.caixinhas) || 0)) : null;
  const antes = [];
  for (let d = comeco; d < primeira && d < hoje; d = somarDias(d, 1)) {
    const vivos = est.filter((e) => e.inicio <= d);
    if (!vivos.length) continue;
    const investido = cent(vivos.reduce((s, e) => s + valorDe(e, d), 0));
    antes.push({
      data: d, estimado: true, em_conta: null, caixinhas: null,
      total: saldos === null ? null : cent(investido + saldos),
      investido,
      reserva: cent(vivos.filter((e) => e.reserva).reduce((s, e) => s + valorDe(e, d), 0)),
    });
  }
  return [...antes, ...saida];
}

module.exports = { fluxosDoInvestimento, valorNoDia, taxaMedia, mediaDoInvestimento, completarHistorico, diaDaCompra };
