// =============================================================================
// "O QUE JÁ ESTÁ COMPROMETIDO NO MÊS QUE VEM" — bloco da aba Relatórios.
//
// Pedido do Breno (dez/2026): "os gastos com o cartão deveriam entrar como
// projeção para janeiro". O Relatório conta a compra no cartão no mês da
// COMPRA (foi o pedido dele mesmo: separar cartão de conta). Pôr a compra de
// dezembro também como gasto de janeiro contaria o mesmo dinheiro duas vezes.
// Então isto é OUTRA pergunta, com outro nome: quanto do mês que vem já SAI DA
// CONTA com data marcada. Não mexe em total nenhum do Relatório.
//
// Entra, por vencimento dentro do mês:
//   · FATURA   — a fatura de cada cartão cuja competência (= mês do vencimento)
//                é este mês, pela fonte única (`statusFatura` + `valorExibido`).
//                Se o ciclo ainda está aberto, ela ainda cresce: vai marcada.
//   · FIXA     — contas fixas ainda não pagas (mesma regra do "o que tenho pra
//                pagar", services/aPagarPeriodo.js).
//   · DÍVIDA   — parcelas que vencem no mês.
//   · AGENDADO — gasto previsto fora de cartão.
//
// ⚠️ CONTA FIXA LANÇADA NUM CARTÃO NÃO ENTRA COMO FIXA. Ela é paga pela fatura;
//    contar as duas cobraria o mesmo dinheiro duas vezes. Medido em 22/12/2026:
//    63 das 744 fixas ativas (21 grupos) estão num cartão.
// ⚠️ A fatura entra INTEIRA (o valor do banco). "Só a minha parte" (migration
//    233) vale só pros Previstos, por decisão registrada em parteNaFatura.js.
// ⚠️ Fatura em outra moeda sem câmbio fica FORA do total e é contada à parte:
//    nunca somar valor de moeda diferente como se fosse da base.
//
// Parte pura: `resumirComprometido` (eval: evals/comprometidoMes.eval.js).
// =============================================================================

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const chaveNome = (s) => String(s || '').trim().toLowerCase();

function ultimoDiaDoMes(mes) {
  const [Y, M] = mes.split('-').map(Number);
  return new Date(Date.UTC(Y, M, 0)).toISOString().slice(0, 10);
}
function mesSeguinte(mes) {
  const [Y, M] = mes.split('-').map(Number);
  return new Date(Date.UTC(Y, M, 1)).toISOString().slice(0, 7);
}

/** Tira das recorrências as que são pagas num cartão (vão pela fatura). */
function semFixasDeCartao(recorrencias, cartoes) {
  const nomes = new Set((cartoes || []).map((c) => chaveNome(c.nome)));
  return (recorrencias || []).filter((r) => !nomes.has(chaveNome(r.carteira)));
}

/**
 * Junta os itens e soma na moeda do grupo.
 * @param itens  saída de aPagarPeriodo.montarItens (fixa/divida/agendado) + faturas
 *               no formato { data, descricao, origem:'fatura', valor, moeda, aberta, fecha }
 * @param paraBase (valor, moeda) → valor na base, ou null sem câmbio
 */
function resumirComprometido(itens, { mes, base, paraBase = (v) => v } = {}) {
  const por_origem = { fatura: 0, fixa: 0, divida: 0, agendado: 0 };
  let total = 0;
  let sem_valor = 0;
  let sem_cambio = 0;
  const lista = [];
  for (const i of itens || []) {
    if (!i || !i.data || i.data.slice(0, 7) !== mes) continue;
    const fora = !!(i.moeda && base && String(i.moeda).toUpperCase() !== String(base).toUpperCase());
    let valor = i.valor == null ? null : Number(i.valor);
    if (valor !== null && !Number.isFinite(valor)) valor = null;
    let naBase = valor;
    if (valor !== null && fora) {
      const v = paraBase(valor, i.moeda);
      naBase = v == null || !Number.isFinite(v) ? null : v;
      if (naBase === null) sem_cambio += 1;
    } else if (valor === null) {
      sem_valor += 1;
    }
    if (naBase !== null) {
      naBase = cent(naBase);
      if (naBase <= 0) continue;                // quitado ou estorno maior que a fatura
      total += naBase;
      if (por_origem[i.origem] !== undefined) por_origem[i.origem] += naBase;
    }
    const item = { data: i.data, descricao: i.descricao, origem: i.origem, valor: naBase };
    if (fora) { item.moeda = i.moeda; item.valor_moeda = valor; }
    if (i.variavel) item.variavel = true;
    if (i.detalhe) item.detalhe = i.detalhe;
    if (i.origem === 'fatura' && i.aberta) { item.aberta = true; item.fecha = i.fecha || null; }
    lista.push(item);
  }
  for (const k of Object.keys(por_origem)) por_origem[k] = cent(por_origem[k]);
  const ordem = { fatura: 0, divida: 1, fixa: 2, agendado: 3 };
  lista.sort((a, b) => a.data.localeCompare(b.data) || (ordem[a.origem] - ordem[b.origem])
    || String(a.descricao).localeCompare(String(b.descricao)));
  return {
    mes, total: cent(total), por_origem, itens: lista, sem_valor, sem_cambio,
    faturas_abertas: lista.filter((x) => x.aberta).length,
  };
}

/** Lê tudo e monta o bloco. `mes` = 'YYYY-MM' (o mês que vem, normalmente). */
async function comprometidoDoMes({ grupoId, mes, hoje }) {
  const supabase = require('../db/supabase');
  const { coletar, montarItens } = require('./aPagarPeriodo');
  const { cicloPorCompetencia } = require('./cicloFatura');
  const { statusFatura } = require('./faturaRollover');
  const { valorExibido } = require('./faturaVista');
  const { lerPrevistas } = require('./parcelasPrevistas');
  const { mapEmOrdem } = require('./emParalelo');
  const { moedaBaseDoGrupo, taxasParaBase, paraBase, normalizarMoeda } = require('./moeda');

  const janela = { de: `${mes}-01`, ate: ultimoDiaDoMes(mes) };
  // A partir de hoje: o que vence antes de hoje já é atraso, outra conversa.
  if (hoje && janela.de < hoje) janela.de = hoje;

  // ⚠️ `select('*')`: as funções de fatura leem colunas de migrations diferentes
  // (mesma escolha de faturasDoGrupo.js).
  const [dados, cartoesRes, base] = await Promise.all([
    coletar(grupoId, janela, { semFaturas: true }),
    supabase.from('wallets').select('*').eq('grupo_id', grupoId).eq('tipo', 'Crédito'),
    moedaBaseDoGrupo(grupoId),
  ]);
  if (cartoesRes.error) console.warn('[comprometido] cartões não lidos:', cartoesRes.error.message);
  const cartoes = cartoesRes.data || [];

  // `coletar` não lê a carteira das fixas: busca só pra tirar as de cartão.
  if (cartoes.length && dados.recorrencias.length) {
    const { data, error } = await supabase.from('recorrencias').select('id, carteira')
      .in('id', dados.recorrencias.map((r) => r.id));
    if (error) console.warn('[comprometido] carteira das fixas não lida:', error.message);
    const carteira = new Map((data || []).map((r) => [r.id, r.carteira]));
    dados.recorrencias = semFixasDeCartao(
      dados.recorrencias.map((r) => ({ ...r, carteira: carteira.get(r.id) })), cartoes);
  }
  const itens = montarItens(dados, janela, hoje);

  // Faturas que vencem neste mês, uma por cartão.
  const faturas = await mapEmOrdem(cartoes.filter((c) => c.dia_vencimento), 4, async (c) => {
    try {
      const ciclo = cicloPorCompetencia(c, mes);
      if (!ciclo?.venc || ciclo.venc.slice(0, 7) !== mes || ciclo.venc < janela.de) return null;
      const st = await statusFatura(grupoId, c, mes);
      const vista = await valorExibido(c, mes, st, { parcelasPrevistas: lerPrevistas });
      if (vista.quitada || !(Number(vista.restante) > 0.009)) return null;
      const ultimo = ciclo.ultimo || ciclo.fim;
      return {
        data: ciclo.venc, descricao: `Fatura ${c.nome}`, origem: 'fatura',
        valor: Number(vista.restante), moeda: c.moeda || null,
        aberta: !!hoje && ultimo >= hoje, fecha: ultimo,
      };
    } catch (e) {
      console.warn('[comprometido] fatura de', c.id, 'não calculada:', e.message);
      return null;
    }
  });

  const todos = [...itens, ...faturas.filter(Boolean)];
  const moedasFora = todos.filter((i) => i.moeda && normalizarMoeda(i.moeda) !== base).map((i) => i.moeda);
  let tabela = {};
  if (moedasFora.length) {
    try { tabela = await taxasParaBase(moedasFora, base); } catch { tabela = {}; }
  }
  return resumirComprometido(todos, {
    mes, base,
    paraBase: (v, m) => (normalizarMoeda(m) === base ? v : paraBase(v, m, base, tabela)),
  });
}

module.exports = { resumirComprometido, comprometidoDoMes, semFixasDeCartao, mesSeguinte, ultimoDiaDoMes };
