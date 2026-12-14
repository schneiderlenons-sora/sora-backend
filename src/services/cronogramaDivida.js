// =============================================================================
// cronogramaDivida — a PLANILHA DE PARCELAS que o banco entrega (migration 224).
//
// PEDIDO (Breno, dez/2026): financiamento imobiliário com parcela que muda todo
// mês. "Não teria como importar a planilha das parcelas e registrar o pagamento
// à medida que eu for pagando?" O arquivo é um PDF do banco com número,
// vencimento, valor e saldo devedor de cada parcela.
//
// ── A REGRA ─────────────────────────────────────────────────────────────────
// A planilha NÃO cria uma segunda conta. Com N parcelas pagas:
//   · `valor_parcela`       = valor da primeira parcela depois da N;
//   · `proximo_vencimento`  = vencimento dela;
//   · `saldo_devedor`       = saldo que o banco mostra na última parcela até a N.
// São as colunas que o card, os previstos, a agenda, o WhatsApp, o widget e os
// lembretes JÁ leem, então todos seguem a planilha sem mudança nenhuma.
//
// ⚠️ A numeração pode ter BURACO: o mês em que a pessoa usou "pula parcela" sai
// da tabela do Itaú como uma linha de operação. Por isso é sempre "a primeira
// depois de N" e "a última até N", nunca `numero === N + 1`.
// ⚠️ Dívida do OPEN FINANCE (`of_id`) nunca: ali quem manda é o banco, e o sync
// reescreve essas mesmas colunas.
// ⚠️ Tudo tolera a 224 não ter rodado: sem a tabela, devolve null e a dívida
// segue na regra de sempre (proporção do saldo, saldoDivida.js).
//
// Contas puras travadas em `eval:cronograma-divida`.
// =============================================================================

const MAX_PARCELAS = 600; // 50 anos. A tabela do Breno tem 420.
/** Quantas parcelas adiante vão junto com a dívida (extrato futuro / previstos). */
const JANELA = 24;

const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;

function dataValida(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Confere o que veio da tela. `{ ok, parcelas, erro }`, ordenado por número.
 * Recusa em vez de consertar: gravar metade de uma planilha de 35 anos daria um
 * saldo errado que ninguém vai conferir.
 */
function validarParcelas(lista) {
  if (!Array.isArray(lista) || lista.length < 2) return { ok: false, erro: 'Não recebi as parcelas.' };
  if (lista.length > MAX_PARCELAS) return { ok: false, erro: `A planilha tem mais de ${MAX_PARCELAS} parcelas.` };
  const vistos = new Set();
  const parcelas = [];
  for (const p of lista) {
    const numero = Number(p && p.numero);
    const valor = Number(p && p.valor);
    const temSaldo = p && p.saldo !== null && p.saldo !== undefined && p.saldo !== '';
    const saldo = temSaldo ? Number(p.saldo) : null;
    if (!Number.isInteger(numero) || numero < 1 || numero > 1000) return { ok: false, erro: 'Há uma parcela sem número.' };
    if (vistos.has(numero)) return { ok: false, erro: `A parcela ${numero} aparece duas vezes.` };
    if (!dataValida(p.vencimento)) return { ok: false, erro: `O vencimento da parcela ${numero} está inválido.` };
    if (!Number.isFinite(valor) || valor < 0 || valor >= 1e10) return { ok: false, erro: `O valor da parcela ${numero} está inválido.` };
    if (saldo !== null && (!Number.isFinite(saldo) || saldo < 0 || saldo >= 1e12)) return { ok: false, erro: `O saldo da parcela ${numero} está inválido.` };
    vistos.add(numero);
    parcelas.push({ numero, vencimento: p.vencimento, valor: cent(valor), saldo: saldo === null ? null : cent(saldo) });
  }
  parcelas.sort((a, b) => a.numero - b.numero);
  for (let i = 1; i < parcelas.length; i++) {
    if (parcelas[i].vencimento < parcelas[i - 1].vencimento) {
      return { ok: false, erro: `A parcela ${parcelas[i].numero} vence antes da anterior.` };
    }
  }
  return { ok: true, parcelas };
}

/**
 * O estado da dívida com `pagas` parcelas pagas, segundo a planilha.
 * `null` num campo = a planilha não diz (quem chama mantém o que tinha).
 */
function estadoNaParcela(parcelas, pagas) {
  const n = Number(pagas) || 0;
  const ord = [...(parcelas || [])].sort((a, b) => Number(a.numero) - Number(b.numero));
  if (!ord.length) return null;
  const proxima = ord.find((p) => Number(p.numero) > n && Number(p.valor) > 0) || null;
  const atual = [...ord].reverse().find((p) => Number(p.numero) <= n) || null;
  return {
    valor_parcela: proxima ? cent(proxima.valor) : null,
    proximo_vencimento: proxima ? String(proxima.vencimento).slice(0, 10) : null,
    saldo_devedor: atual && atual.saldo != null ? cent(atual.saldo) : null,
  };
}

/** O dia do mês em que vence (o mais repetido: fevereiro clampa o dia 31 em 28). */
function diaDoVencimento(parcelas) {
  const conta = {};
  for (const p of parcelas || []) {
    const dia = Number(String(p.vencimento).slice(8, 10));
    if (dia) conta[dia] = (conta[dia] || 0) + 1;
  }
  const dias = Object.keys(conta).map(Number);
  if (!dias.length) return null;
  return dias.sort((a, b) => conta[b] - conta[a] || b - a)[0];
}

/** O estado em forma de UPDATE: só o que a planilha sabe, e a data sempre. */
function patchDoEstado(estado) {
  if (!estado) return {};
  return {
    proximo_vencimento: estado.proximo_vencimento,
    ...(estado.valor_parcela != null ? { valor_parcela: estado.valor_parcela } : {}),
    ...(estado.saldo_devedor != null ? { saldo_devedor: estado.saldo_devedor } : {}),
  };
}

/**
 * Busca na planilha o estado com `pagas` parcelas pagas. Só duas consultas
 * curtas (nunca as 420 linhas). `null` = a dívida não tem planilha.
 *
 * ⚠️ `supabase` vem de quem chama (mesmo motivo de `ajustePorDivida`: o banco
 * falso dos evals de rota).
 */
async function estadoDoCronograma(divida, pagas, { supabase, semMarcador = false }) {
  // `semMarcador`: quem buscou a dívida sem a coluna `cronograma_em` (o
  // WhatsApp, que pede colunas fixas) pergunta direto à tabela.
  if (!divida || divida.of_id || (!semMarcador && !divida.cronograma_em)) return null;
  try {
    const n = Number(pagas) || 0;
    const cols = 'numero, vencimento, valor, saldo';
    const [depois, ate] = await Promise.all([
      supabase.from('divida_parcelas').select(cols).eq('divida_id', divida.id)
        .gt('numero', n).order('numero', { ascending: true }).limit(6),
      supabase.from('divida_parcelas').select(cols).eq('divida_id', divida.id)
        .lte('numero', n).order('numero', { ascending: false }).limit(1),
    ]);
    if (depois.error || ate.error) {
      console.warn('[cronograma]', (depois.error || ate.error).message);
      return null;
    }
    return estadoNaParcela([...(ate.data || []), ...(depois.data || [])], n);
  } catch (e) { console.warn('[cronograma]', e.message); return null; }
}

/**
 * Anexa `cronograma_proximas` (da última paga até JANELA adiante) nas dívidas
 * com planilha: é o que dá o valor CERTO de cada mês no extrato futuro e nos
 * previstos. Uma consulta por dívida com planilha — as outras não custam nada.
 */
async function anexarCronograma(dividas, { supabase }) {
  const alvo = (dividas || []).filter((d) => d.cronograma_em && !d.of_id && d.status !== 'quitada');
  await Promise.all(alvo.map(async (d) => {
    const n = Number(d.parcelas_pagas) || 0;
    const { data, error } = await supabase.from('divida_parcelas')
      .select('numero, vencimento, valor, saldo').eq('divida_id', d.id)
      .gte('numero', n).order('numero', { ascending: true }).limit(JANELA + 1);
    if (error) { console.warn('[cronograma] janela:', error.message); return; }
    d.cronograma_proximas = data || [];
  }));
  return dividas;
}

/**
 * As parcelas da planilha que vencem no período, por dívida:
 * `{ [divida_id]: { [vencimento]: { numero, valor } } }`. Pra agenda mostrar o
 * valor certo de cada mês. Erro ou falta da migration = `{}` (regra de sempre).
 */
async function parcelasNoPeriodo(ids, de, ate, { supabase }) {
  if (!ids || !ids.length) return {};
  try {
    const { data, error } = await supabase.from('divida_parcelas')
      .select('divida_id, numero, vencimento, valor').in('divida_id', ids)
      .gte('vencimento', de).lte('vencimento', ate).limit(1000);
    if (error) return {};
    const mapa = {};
    for (const p of data || []) {
      (mapa[p.divida_id] = mapa[p.divida_id] || {})[String(p.vencimento).slice(0, 10)] = { numero: Number(p.numero), valor: cent(p.valor) };
    }
    return mapa;
  } catch { return {}; }
}

const faltaMigrationCronograma = (e) => /divida_parcelas|cronograma_em/i.test((e && e.message) || '');

module.exports = {
  MAX_PARCELAS, JANELA, validarParcelas, estadoNaParcela, patchDoEstado, diaDoVencimento,
  parcelasNoPeriodo, estadoDoCronograma, anexarCronograma, faltaMigrationCronograma,
};
