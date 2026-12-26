// =============================================================================
// "Quem te deve": TUDO o que o grupo dividiu com outras pessoas, num lugar só
// (sugestão do Arisson, dez/2026: "dividi 5 contas com a esposa, queria ver e
// cobrar todas de uma vez").
//
// Só LEITURA e conta. Duas naturezas, porque os acertos moram em lugares
// diferentes (ver divisaoCompra.js):
//   · GASTO de conta → o acerto aponta o próprio gasto (`gasto_id`);
//   · compra de CARTÃO → o acerto é da FATURA (cartao_id + competencia), então
//     as compras dela viram UM item por fatura e por pessoa.
//
// ⚠️ A FATURA DE CADA COMPRA sai de cicloFatura.js, a mesma régua do detalhe da
// fatura (lib/fatura-lista.ts no painel). Se as duas discordassem, o que foi
// pago aqui não apareceria como pago lá. Comparado caso a caso com o painel em
// `eval:divisao` (repositório do frontend). Única diferença, de propósito: com a
// fatura de hoje agrupada pelo vínculo do banco, o detalhe pode mostrar a mesma
// compra em duas faturas, ou em nenhuma; aqui cada compra cai em UMA só.
//
// Nenhum total do app muda por aqui. Travado em `eval:divisoes-lista`.
// =============================================================================

const C = require('./cicloFatura');
const { chavePessoa, normalizarPessoa, faltaMigracao, faltaMigracao211 } = require('./divisaoCompra');

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const dia = (d) => String(d || '').slice(0, 10);
const nomeCarteira = (s) => String(s || '').trim().toLowerCase();

/**
 * Em qual fatura ('YYYY-MM' do vencimento) esta compra cai.
 * `billVale`: a fatura que o banco aponta como aberta (`of_bill_atual`) serve
 * pro ciclo de hoje — a guarda de `criterioDaFatura` (painel).
 */
function competenciaDaCompra(tx, cartao, { hoje, billVale = false } = {}) {
  if (billVale && tx.of_bill_id && tx.of_bill_id === cartao.of_bill_atual) return C.competenciaAtual(cartao, hoje);
  const d = C.dataDaFatura(tx);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  if (!cartao.dia_fechamento) return d.slice(0, 7);
  // Cartão que trocou os dias (migration 250): a fatura do dia pelo histórico.
  const comHist = C.competenciaDoDiaComHistorico(cartao, d);
  if (comHist !== undefined) return comHist;
  const [Y, M] = d.split('-').map(Number);
  const op = { diaNaProxima: C.diaNaProximaDe(cartao) };
  for (const off of [0, 1, -1]) {
    const base = new Date(Date.UTC(Y, (M - 1) + off, 1, 12));
    const c = C.cicloPorFechamento(base.getUTCFullYear(), base.getUTCMonth(), cartao.dia_fechamento, cartao.dia_vencimento, op);
    if (d >= c.ini && d < c.fimExcl) return c.competencia;
  }
  return null;
}

/** A fatura apontada pelo banco é mesmo a do ciclo de hoje? (guarda do painel) */
function billValeHoje(cartao, txsDaBill, hoje) {
  const ciclo = C.cicloPorCompetencia(cartao, C.competenciaAtual(cartao, hoje));
  return (txsDaBill || []).some((t) => { const d = C.dataDaFatura(t); return d >= ciclo.ini && d < ciclo.fimExcl; });
}

const nomeDoGasto = (t) => String(t.observacao || t.categoria || 'Gasto').replace(/\s+/g, ' ').trim() || 'Gasto';

/**
 * Junta tudo por pessoa.
 * @param linhas    transações divididas do grupo
 * @param acertos   divisoes_acertos do grupo
 * @param carteiras wallets do grupo
 * @param billsValidas Set de cartao_id cuja `of_bill_atual` vale hoje
 */
function montarPessoas({ linhas, acertos, carteiras, hoje, billsValidas = new Set() }) {
  const porNome = new Map();
  for (const w of carteiras || []) if (!porNome.has(nomeCarteira(w.nome))) porNome.set(nomeCarteira(w.nome), w);
  const porId = new Map((carteiras || []).map((w) => [w.id, w]));

  const pessoas = new Map();
  const pessoa = (nome) => {
    const chave = chavePessoa(nome);
    if (!chave) return null;
    if (!pessoas.has(chave)) pessoas.set(chave, { chave, grafias: new Map(), itens: new Map(), acertos: [] });
    return pessoas.get(chave);
  };
  const itemFatura = (p, cartao, competencia) => {
    const chave = `f:${cartao.id}:${competencia}`;
    if (!p.itens.has(chave)) {
      const c = C.cicloPorCompetencia(cartao, competencia);
      p.itens.set(chave, {
        chave, tipo: 'fatura', cartao_id: cartao.id, competencia, conta: cartao.nome,
        descricao: `Fatura ${cartao.nome}`, data: c.venc, parte: 0, recebido: 0, valor: 0,
        // `aberta`: ainda entram compras nela. `futura`: depois da fatura atual.
        aberta: hoje <= c.ultimo, futura: competencia > C.competenciaAtual(cartao, hoje), compras: [],
      });
    }
    return p.itens.get(chave);
  };

  for (const t of linhas || []) {
    const parte = cent(t && t.parte_outro);
    if (!t || t.tipo !== 'Gasto' || !t.dividida_com || !(parte > 0)) continue;
    const p = pessoa(t.dividida_com);
    if (!p) continue;
    const nome = normalizarPessoa(t.dividida_com);
    p.grafias.set(nome, (p.grafias.get(nome) || 0) + 1);
    const cart = porNome.get(nomeCarteira(t.carteira_nome));
    const compra = {
      id: t.id, descricao: nomeDoGasto(t), data: dia(t.data), valor: cent(t.valor), parte,
      parcela: Number(t.parcela_total) > 1 ? `${t.parcela_num}/${t.parcela_total}` : null,
    };
    if (cart && cart.tipo === 'Crédito') {
      const comp = competenciaDaCompra(t, cart, { hoje, billVale: billsValidas.has(cart.id) });
      if (!comp) continue;
      const it = itemFatura(p, cart, comp);
      it.parte = cent(it.parte + parte);
      it.valor = cent(it.valor + compra.valor);
      it.compras.push(compra);
    } else {
      p.itens.set(`g:${t.id}`, {
        chave: `g:${t.id}`, tipo: 'gasto', gasto_id: t.id, conta: t.carteira_nome || null,
        descricao: compra.descricao, data: compra.data, parte, recebido: 0, valor: compra.valor,
        categoria: t.categoria || null, aberta: false, futura: false,
      });
    }
  }

  for (const a of acertos || []) {
    const p = pessoa(a.pessoa);
    if (!p) continue;
    if (!p.grafias.size) p.grafias.set(normalizarPessoa(a.pessoa), 0);
    let it = null;
    if (a.gasto_id) it = p.itens.get(`g:${a.gasto_id}`) || null;
    else if (porId.has(a.cartao_id)) it = itemFatura(p, porId.get(a.cartao_id), a.competencia);
    if (it) it.recebido = cent(it.recebido + Number(a.valor));
    p.acertos.push({ ...a, _item: it });
  }

  return [...pessoas.values()].map((p) => {
    let nome = p.chave, maior = -1;
    for (const [g, n] of p.grafias) if (n > maior) { nome = g; maior = n; }
    const itens = [...p.itens.values()]
      .map((i) => ({
        ...i, falta: Math.max(0, cent(i.parte - i.recebido)),
        ...(i.compras ? { compras: i.compras.sort((a, b) => a.data.localeCompare(b.data)) } : {}),
      }))
      .sort((a, b) => a.data.localeCompare(b.data) || a.chave.localeCompare(b.chave));
    const soma = (f) => cent(itens.filter(f).reduce((s, i) => s + i.falta, 0));
    return {
      chave: p.chave, nome, itens, falta: soma((i) => !i.futura), falta_futura: soma((i) => i.futura),
      pagamentos: agruparPagamentos(p.acertos),
    };
  }).sort((a, b) => b.falta - a.falta || b.falta_futura - a.falta_futura || a.nome.localeCompare(b.nome, 'pt-BR'));
}

/**
 * Um Pix só pode quitar vários itens: são vários acertos apontando a mesma
 * entrada. O que é só registro não tem entrada, mas nasceu num insert só, e no
 * Postgres `now()` é o mesmo pra todas as linhas dele: mesmo `created_at`.
 */
function chaveDoPagamento(a) {
  if (a.transacao_id) return `t:${a.transacao_id}`;
  return a.forma === 'registro' && a.created_at ? `r:${a.created_at}` : `a:${a.id}`;
}
function agruparPagamentos(acertos) {
  const m = new Map();
  for (const a of acertos || []) {
    const k = chaveDoPagamento(a);
    if (!m.has(k)) m.set(k, { id: a.id, forma: a.forma, data: a.created_at || null, valor: 0, itens: [] });
    const g = m.get(k);
    g.valor = cent(g.valor + Number(a.valor));
    g.itens.push({ descricao: a._item ? a._item.descricao : 'Lançamento apagado', competencia: a.competencia || null, valor: cent(a.valor) });
  }
  return [...m.values()].sort((x, y) => String(y.data || '').localeCompare(String(x.data || '')));
}

/**
 * Reparte UM pagamento entre os itens, do mais antigo pro mais novo. Pagou a
 * mais: a sobra fica no último (a entrada é o dinheiro que chegou de verdade, e
 * a soma dos acertos tem de bater com ela).
 */
function distribuirPagamento(itens, valor) {
  const devidos = (itens || []).filter((i) => i.falta > 0.004)
    .sort((a, b) => a.data.localeCompare(b.data) || a.chave.localeCompare(b.chave));
  let resto = Math.round(cent(valor) * 100);
  if (!devidos.length || !(resto > 0)) return [];
  const partes = [];
  for (const i of devidos) {
    const v = Math.min(resto, Math.round(i.falta * 100));
    if (v > 0) partes.push({ item: i, centavos: v });
    resto -= v;
    if (resto <= 0) break;
  }
  if (resto > 0) partes[partes.length - 1].centavos += resto;
  return partes.map((p) => ({ item: p.item, valor: p.centavos / 100 }));
}

const COLUNAS = 'id, tipo, categoria, valor, data, observacao, carteira_nome, parcela_num, parcela_total, of_bill_id, of_bill_post_date, dividida_com, parte_outro';

/** Lê em páginas (o PostgREST corta em 1000). `ler(de, ate)` faz a consulta. */
async function tudo(ler) {
  const out = [];
  for (let i = 0; ; i += 1000) {
    const { data, error } = await ler(i, i + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}

/** Lê o grupo e devolve { liberado, pessoas }. Erro de banco sobe. */
async function carregar({ grupoId, userId, hoje = C.hojeSP() }, { supabase = require('../db/supabase'), arquivadas = require('./arquivadas') } = {}) {
  if (!grupoId) return { liberado: true, pessoas: [] };
  let linhas, acertos;
  try {
    [linhas, acertos] = await Promise.all([
      // Arquivada fica de fora, como no detalhe da fatura.
      // ⚠️ `filtrar` tem de ser o ÚLTIMO passo: ela é async, e devolver a
      // consulta de dentro de uma função async já a executa.
      tudo((de, ate) => arquivadas.filtrar(
        supabase.from('transacoes').select(COLUNAS).eq('grupo_id', grupoId).not('dividida_com', 'is', null)
          .order('id').range(de, ate),
        { userId, mostrar: 'nenhuma' })),
      tudo((de, ate) => supabase.from('divisoes_acertos')
        .select('id, gasto_id, cartao_id, competencia, pessoa, valor, forma, wallet_id, transacao_id, created_at')
        .eq('grupo_id', grupoId).order('id').range(de, ate)),
    ]);
  } catch (e) {
    if (faltaMigracao(e) || faltaMigracao211(e)) return { liberado: false, pessoas: [] };
    throw e;
  }
  if (!linhas.length && !acertos.length) return { liberado: true, pessoas: [] };
  const { data: carteiras, error } = await supabase.from('wallets').select('*').eq('grupo_id', grupoId);
  if (error) throw error;

  // Só cartão cuja fatura aberta do banco tem compra dividida precisa da guarda.
  const usadas = new Set(linhas.map((l) => l.of_bill_id).filter(Boolean));
  const alvo = (carteiras || []).filter((w) => w.tipo === 'Crédito' && w.of_bill_atual && usadas.has(w.of_bill_atual));
  const billsValidas = new Set();
  if (alvo.length) {
    const { data: txs, error: eb } = await supabase.from('transacoes')
      .select('data, of_bill_post_date, parcela_num, of_bill_id').eq('grupo_id', grupoId)
      .in('of_bill_id', alvo.map((w) => w.of_bill_atual)).limit(1000);
    if (eb) throw eb;
    for (const w of alvo) if (billValeHoje(w, (txs || []).filter((t) => t.of_bill_id === w.of_bill_atual), hoje)) billsValidas.add(w.id);
  }
  return { liberado: true, pessoas: montarPessoas({ linhas, acertos, carteiras: carteiras || [], hoje, billsValidas }) };
}

module.exports = { competenciaDaCompra, billValeHoje, montarPessoas, distribuirPagamento, chaveDoPagamento, carregar };
