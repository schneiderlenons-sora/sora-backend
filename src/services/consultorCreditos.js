// ─────────────────────────────────────────────────────────────────────────────
// Créditos do Consultor (IA) — migration 236. Eval: evals/consultorCreditos.eval.js
//
// A REGRA:
//   · Plano mensal inclui créditos por mês (MENSAL), que renovam na virada do
//     mês de São Paulo e não acumulam. Vitalício, Kit, grátis e sem plano: 0.
//   · Créditos comprados (pacotes) somam por cima e não vencem na virada.
//   · 1 crédito cobre até R$ 0,10 de custo de IA. A mensagem gasta o custo
//     REAL arredondado pra cima: pergunta comum = 1, análise grande = 2 a 3,
//     com teto de MAX_POR_MENSAGEM. Se faltar, gasta o que houver (nunca negativo).
//
// ⚠️ Os preços por token vêm de sites que acompanham preço (dez/2026), não da
// página oficial: confirmar antes de vender pacotes. O custo real de cada
// mensagem fica gravado em `consultor_uso` pra medir a margem.
// ─────────────────────────────────────────────────────────────────────────────
// Banco só quando usado: o eval roda as regras puras sem credencial.
const db = () => require('../db/supabase');
const { normalizarPlano } = require('../config/planos');

/** Créditos por mês que cada plano mensal inclui. */
const MENSAL = { basico: 30, premium: 80, platinum: 150 };

/** US$ por milhão de tokens. `cache` = leitura de cache; `cacheEscrita` = gravar no cache. */
const PRECO = {
  'claude-sonnet-5-5': { entrada: 2, cache: 0.10, cacheEscrita: 2.5, saida: 10 },
  'gpt-6.2-sol':       { entrada: 2, cache: 0.20, cacheEscrita: 2,   saida: 10 },
};

const VALOR_DO_CREDITO_BRL = 0.10;
const MAX_POR_MENSAGEM = 5;

const dolar = () => {
  const v = Number(process.env.CONSULTOR_DOLAR);
  return v > 0 ? v : 5.5;
};

/** 'AAAA-MM' em São Paulo. */
function cicloSP(agora = new Date()) {
  return agora.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
}

/** Quantos créditos por mês o plano da pessoa inclui. `row` = linha de `users`. */
function mensalDoPlano(row, agora = new Date()) {
  if (!row || row.vitalicio) return 0;
  const plano = normalizarPlano(row.plano);
  if (!MENSAL[plano]) return 0;
  if (row.plano_valido_ate && new Date(row.plano_valido_ate) < agora) return 0;
  return MENSAL[plano];
}

/**
 * Custo em US$ de uma resposta.
 * `uso` = { entrada (sem cache), cacheLido, cacheEscrito, saida } em tokens.
 */
function custoUsd(modelo, uso) {
  const p = PRECO[modelo];
  if (!p || !uso) return 0;
  const n = (v) => Math.max(0, Number(v) || 0);
  return (n(uso.entrada) * p.entrada + n(uso.cacheLido) * p.cache
    + n(uso.cacheEscrito) * p.cacheEscrita + n(uso.saida) * p.saida) / 1e6;
}

/** Créditos que uma resposta gasta: custo em reais ÷ R$ 0,10, pra cima, entre 1 e o teto. */
function creditosDaMensagem(usd, cotacao = dolar()) {
  const reais = Math.max(0, Number(usd) || 0) * cotacao;
  const c = Math.ceil(reais / VALOR_DO_CREDITO_BRL - 1e-9);
  return Math.min(MAX_POR_MENSAGEM, Math.max(1, c));
}

/** Quantas mensagens o saldo rende, pela média de créditos por mensagem da pessoa. */
function mensagensQueRendem(saldo, media) {
  const m = Number(media) > 0 ? Number(media) : 1;
  return Math.max(0, Math.floor((Number(saldo) || 0) / m + 1e-9));
}

/** Média de créditos por mensagem (as últimas 30). Sem histórico: 1. */
function mediaDeCreditos(usos) {
  const v = (usos || []).map((u) => Math.abs(Number(u))).filter((x) => x > 0);
  if (!v.length) return 1;
  return Math.round((v.reduce((s, x) => s + x, 0) / v.length) * 10) / 10;
}

const semTabela = (e) => /consultor_|42P01|PGRST20[25]|42883/.test(`${e?.code || ''} ${e?.message || ''}`);

/** Renova o mês, debita `qtd` (0 = só ler) e devolve { usou, mensal, saldo_plano, saldo_comprado }. */
async function usarCreditos(userId, row, qtd = 0) {
  const { data, error } = await db().rpc('consultor_usar_creditos', {
    p_user: userId, p_ciclo: cicloSP(), p_mensal: mensalDoPlano(row), p_qtd: qtd,
  });
  if (error) throw error;
  return data;
}

async function mediaDaPessoa(userId) {
  const { data, error } = await db().from('consultor_uso')
    .select('creditos').eq('user_id', userId).eq('motivo', 'mensagem')
    .order('created_at', { ascending: false }).limit(30);
  if (error) throw error;
  return mediaDeCreditos((data || []).map((r) => r.creditos));
}

/** Saldo pronto pra tela. */
async function saldo(userId, row) {
  const [s, media] = await Promise.all([usarCreditos(userId, row, 0), mediaDaPessoa(userId)]);
  const total = (s.saldo_plano || 0) + (s.saldo_comprado || 0);
  return {
    total, do_plano: s.saldo_plano || 0, comprados: s.saldo_comprado || 0,
    mensal: s.mensal || 0, media, rende: mensagensQueRendem(total, media),
    vitalicio: !!row?.vitalicio,
  };
}

module.exports = {
  MENSAL, PRECO, VALOR_DO_CREDITO_BRL, MAX_POR_MENSAGEM,
  cicloSP, mensalDoPlano, custoUsd, creditosDaMensagem, mensagensQueRendem, mediaDeCreditos,
  semTabela, usarCreditos, mediaDaPessoa, saldo, dolar,
};
