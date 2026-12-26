// =============================================================================
// Renda fixa pós-fixada cadastrada à mão rende sozinha, dia a dia, pelo CDI ou
// pela Selic do Banco Central (Cesar, dez/2026: "coloco que rende 100% e a
// plataforma calcula como se sempre rendesse 0%").
//
// Antes disto NADA lia `indexador`/`percentual_indexador`: eram só texto no
// cartão. O valor de um CDB manual ficava parado no valor de cadastro até a
// pessoa digitar outro.
//
// A conta: valor × Π (1 + taxa_do_dia × percentual), só dias úteis com taxa
// publicada. `rendimento_ate` (migration 249) é o último dia de taxa já
// aplicado — o job da noite continua dali, então um dia sem o BC no ar é
// recuperado no seguinte, sem pular nem repetir dia.
//
// ⚠️ O VALOR É BRUTO (antes do IR e do IOF). O banco mostra o líquido no
// resgate; a tela avisa.
// ⚠️ SÓ MANUAL. Investimento do Open Finance já chega com o valor do banco.
// ⚠️ SEM RETROATIVO PARA O QUE JÁ EXISTIA: quem já tinha CDI a 100% começa a
// render a partir de agora (`rendimento_ate` nulo = começa ontem). Retroativo
// só no CADASTRO NOVO com data de compra antiga e o valor ainda igual ao
// aplicado — aí o valor digitado é sabidamente o da compra.
// =============================================================================

const { rentabilidadeDe } = require('./valorInvestimento');

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const diaSP = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const somarDias = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** 'cdi' | 'selic' | null — o que o texto do indexador quer dizer. */
function indiceDe(indexador) {
  const t = String(indexador || '').trim().toLowerCase();
  if (t === 'cdi' || t === 'di') return 'cdi';
  if (t === 'selic') return 'selic';
  return null;
}

const ehDoBanco = (inv) => !!(inv?.of_id || inv?.origem === 'of');

/** Rende sozinho? Manual, sem código de bolsa, CDI/Selic e um percentual plausível. */
function rendeSozinho(inv) {
  if (!inv || ehDoBanco(inv)) return false;
  if (inv.ticker && String(inv.ticker).trim()) return false;
  if (!indiceDe(inv.indexador)) return false;
  const pct = Number(inv.percentual_indexador);
  // "1" ou "1,1" (fração digitada) não é 1% do CDI: ninguém vende isso. Fora
  // da faixa, não adivinha — fica parado como antes.
  return Number.isFinite(pct) && pct >= 10 && pct <= 300;
}

/** Pura: o fator das taxas DEPOIS de `depoisDe` até `ate` (inclusive). */
function fatorAcumulado(taxas, pct, depoisDe, ate) {
  let fator = 1, ultimo = null, dias = 0;
  for (const t of taxas || []) {
    if (t.data <= depoisDe || t.data > ate) continue;
    fator *= 1 + (t.valor / 100) * (pct / 100);
    ultimo = t.data; dias += 1;
  }
  return { fator, ultimo, dias };
}

/**
 * Pura: o patch de um investimento, ou null quando não há o que fazer.
 * `taxas` = as do índice dele, em ordem.
 */
function planoDeRendimento(inv, taxas, hoje, agora = new Date()) {
  if (!rendeSozinho(inv)) return null;
  // Nunca rendeu por aqui: marca o começo e não mexe no valor (sem retroativo).
  if (!inv.rendimento_ate) return { patch: { rendimento_ate: somarDias(hoje, -1) }, ganho: 0, dias: 0 };
  const base = String(inv.rendimento_ate).slice(0, 10);
  const { fator, ultimo, dias } = fatorAcumulado(taxas, Number(inv.percentual_indexador), base, hoje);
  if (!dias) return null;
  const antes = Number(inv.valor_atual) || 0;
  const novo = cent(antes * fator);
  return {
    patch: {
      valor_atual: novo,
      rentabilidade: rentabilidadeDe(novo, inv.valor_aportado),
      ultima_atualizacao: agora.toISOString(),
      rendimento_ate: ultimo,
    },
    ganho: cent(novo - antes), dias,
  };
}

/**
 * Pura: de onde começa a render um investimento que está NASCENDO.
 * Data de compra antiga + valor igual ao aplicado = o valor é o da compra, então
 * rende desde a compra (a taxa do próprio dia da compra conta). Qualquer outro
 * caso, o valor é o de hoje.
 */
function inicioDoRendimento(linha, hoje) {
  if (!rendeSozinho(linha)) return null;
  const compra = String(linha.data_compra || '').slice(0, 10);
  const igual = Math.abs((Number(linha.valor_atual) || 0) - (Number(linha.valor_aportado) || 0)) < 0.005;
  if (igual && /^\d{4}-\d{2}-\d{2}$/.test(compra) && compra < hoje) return somarDias(compra, -1);
  return somarDias(hoje, -1);
}

const faltaColuna = (e) => /rendimento_ate/i.test(e?.message || '');
const CAMPOS = 'id, grupo_id, ticker, of_id, origem, indexador, percentual_indexador, valor_atual, valor_aportado, rendimento_ate';

/**
 * Aplica o rendimento devido. Com `id`, só aquele investimento (cadastro e
 * edição); com `grupoId`, só o grupo; sem nada, todos (job da noite).
 * Um investimento que falha não leva os outros.
 */
async function renderPosFixados({ supabase = require('../db/supabase'), id = null, grupoId = null, hoje = diaSP(), fetchImpl, timeoutMs } = {}) {
  let q = supabase.from('investimentos').select(CAMPOS).not('percentual_indexador', 'is', null);
  if (id) q = q.eq('id', id);
  if (grupoId) q = q.eq('grupo_id', grupoId);
  const { data, error } = await q;
  if (error) {
    if (faltaColuna(error)) return { pendente: true, atualizados: 0 };
    throw error;
  }
  const alvo = (data || []).filter(rendeSozinho);
  const res = { atualizados: 0, iniciados: 0, falhas: 0, pendente: false };
  if (!alvo.length) return res;

  const { taxasDiarias } = require('./taxasBcb');
  const taxas = {};
  for (const indice of new Set(alvo.map((i) => indiceDe(i.indexador)))) {
    const bases = alvo.filter((i) => indiceDe(i.indexador) === indice && i.rendimento_ate).map((i) => String(i.rendimento_ate).slice(0, 10));
    if (!bases.length) { taxas[indice] = []; continue; }
    const desde = somarDias(bases.sort()[0], 1);
    taxas[indice] = desde > hoje ? [] : await taxasDiarias(indice, desde, hoje, { ...(fetchImpl ? { fetchImpl } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
  }

  for (const inv of alvo) {
    const plano = planoDeRendimento(inv, taxas[indiceDe(inv.indexador)], hoje);
    if (!plano) continue;
    // ⚠️ Só grava se o valor ainda é o que foi lido: se a pessoa digitou um
    // valor novo no meio do caminho, o dela vale e o rendimento fica pra amanhã.
    let up = supabase.from('investimentos').update(plano.patch).eq('id', inv.id)
      .eq('valor_atual', inv.valor_atual);
    up = inv.rendimento_ate ? up.eq('rendimento_ate', inv.rendimento_ate) : up.is('rendimento_ate', null);
    const { data: feito, error: e } = await up.select('id');
    if (e) { res.falhas += 1; console.error('[pos-fixado] não gravou', inv.id, e.message); continue; }
    if (!feito?.length) continue;
    if (plano.dias) res.atualizados += 1; else res.iniciados += 1;
  }
  return res;
}

module.exports = {
  indiceDe, rendeSozinho, fatorAcumulado, planoDeRendimento, inicioDoRendimento,
  renderPosFixados, faltaColuna, diaSP, somarDias,
};
