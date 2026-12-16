// =============================================================================
// UMA CATEGORIA, UMA LINHA — mesmo quando ela foi gravada de jeitos diferentes.
//
// RELATO (Cleiton, 15/12/2026): "algumas despesas aparecem em Compras e outras
// em outra categoria com o nome de Compras também". `transacoes.categoria` é
// texto livre: o "Nova transação" do painel gravava "🛍️ Compras" e o WhatsApp,
// a importação e o banco gravam "Compras". Quem somava pelo texto cru via duas
// categorias. Medido (16/12/2026, desde set/2026): 92 dos 278 grupos, 412
// categorias, 3.839 lançamentos. E não era só visual: a aba Categorias e os
// Limites dos Relatórios pegavam UMA das linhas e ignoravam a outra.
//
// A correção tem dois lados: quem SOMA ou FILTRA compara por `chaveCategoria`
// (o passado fica certo sem mexer em dado), e quem GRAVA passa por
// `categoriaParaGravar` (as grafias param de se dividir).
//
// ⚠️ "Farmacia" e "Farmácia" continuam DUAS: são categorias que a pessoa criou
// e vê separadas na árvore. Aqui só somem o emoji e a caixa.
// ⚠️ Espelho em sora-frontend/lib/por-categoria.ts (eval:por-categoria dos dois).
// =============================================================================
const { ehPagamentoFatura, ehPagamentoFaturaLegado, ehAjusteSaldo } = require('./categorizar');

/** Nome sem emoji. `Extended_Pictographic`, nunca `Emoji` (que inclui dígitos: "99"). */
function nomeLimpo(categoria) {
  return String(categoria || '').replace(/[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu, '').replace(/\s+/g, ' ').trim();
}

/** Chave de comparação. Categoria só de emoji continua sendo ela mesma. */
function chaveCategoria(categoria) {
  return (nomeLimpo(categoria) || String(categoria)).toLowerCase();
}

/**
 * Soma por categoria, da maior pra menor. O rótulo é a grafia que mais somou:
 * com uma grafia só, a saída é idêntica à de antes.
 */
function somarPorCategoria(linhas, { padrao } = {}) {
  const mapa = new Map();
  for (const l of linhas || []) {
    const cat = padrao !== undefined ? (l.categoria || padrao) : String(l.categoria);
    const k = chaveCategoria(cat);
    const a = mapa.get(k) || mapa.set(k, { total: 0, grafias: {} }).get(k);
    const v = Number(l.valor) || 0;
    a.total += v;
    a.grafias[cat] = (a.grafias[cat] || 0) + v;
  }
  return [...mapa.values()]
    .map(({ total, grafias }) => ({ categoria: Object.entries(grafias).sort((x, y) => y[1] - x[1])[0][0], total }))
    .sort((a, b) => b.total - a.total);
}

const contaDiferente = (c) => c === 'Transferências' || ehPagamentoFatura(c) || ehPagamentoFaturaLegado(c) || ehAjusteSaldo(c);

/**
 * A grafia que vai pro banco: sem emoji (é assim que 85% da base já está).
 * ⚠️ Exceção: quando tirar o emoji MUDARIA A CONTA. "Transferências" exata fica
 * fora de receita e despesa; "🔄 Transferências" conta. Um gasto que a pessoa
 * lançou pelo painel não pode sumir do total só por causa da limpeza.
 */
function categoriaParaGravar(categoria) {
  if (typeof categoria !== 'string') return categoria;
  const limpo = nomeLimpo(categoria);
  if (!limpo) return categoria;
  return contaDiferente(limpo) !== contaDiferente(categoria) ? categoria : limpo;
}

/**
 * Filtro de categoria numa query do Supabase que acha todas as grafias.
 * A âncora `^…$` impede "Compras" de trazer "Minhas Compras".
 */
function filtrarCategoria(query, categoria) {
  const nome = nomeLimpo(categoria);
  if (!nome) return query.eq('categoria', categoria);
  const escapado = nome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return query.filter('categoria', 'imatch', `^[^[:alnum:]]*${escapado}[^[:alnum:]]*$`);
}

/**
 * A conta fixa já foi lançada hoje? (dedup do cron). `linhas` = lançamentos do
 * dia com o MESMO valor. Texto igual vale sempre (a regra antiga); grafia
 * diferente da mesma categoria só vale se a linha não é de OUTRA conta fixa.
 */
function jaLancadoHoje(linhas, rec) {
  return (linhas || []).some((t) => t.categoria === rec.categoria
    || (chaveCategoria(t.categoria) === chaveCategoria(rec.categoria)
      && (!t.recorrencia_id || t.recorrencia_id === rec.id)));
}

module.exports = {
  nomeLimpo, chaveCategoria, somarPorCategoria, categoriaParaGravar, filtrarCategoria, jaLancadoHoje,
};
