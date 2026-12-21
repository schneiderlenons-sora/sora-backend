// =============================================================================
// ITENS DO ORÇAMENTO DE UMA META (dez/2026, sugestão de cliente) — migration 235.
//
// "Meta Viagem: hospedagem R$ 2.000, refeições R$ 800, lazer R$ 500 — e no
// final o orçamento geral." Os itens moram em `metas.itens` (jsonb) e, quando
// existem, o valor da meta É a soma deles: o servidor recalcula
// `valor_objetivo` ao gravar, então a tela nunca mostra um total que não bate
// com os itens.
//
// Sem itens a meta funciona como sempre (valor digitado).
// Eval: evals/itensMeta.eval.js (`npm run eval:itens-meta`).
// =============================================================================
const MAX_ITENS = 20;
const cent = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Limpa a lista que a tela manda. Devolve `{ itens, total }` ou `{ erro }`
 * (texto pro cliente). Linha totalmente vazia (sem nome e sem valor) some.
 */
function limparItens(lista) {
  if (!Array.isArray(lista)) return { erro: 'A lista de itens não é válida.' };
  const itens = [];
  const ids = new Set();
  for (let i = 0; i < lista.length; i++) {
    const it = lista[i] || {};
    const nome = String(it.nome || '').trim().slice(0, 40);
    const bruto = it.valor;
    const vazio = bruto === '' || bruto == null;
    const valor = vazio ? 0 : Number(bruto);
    if (!nome && (vazio || valor === 0)) continue;
    if (!nome) return { erro: `Dê um nome ao item ${i + 1} do orçamento.` };
    if (!Number.isFinite(valor) || valor < 0 || valor >= 1e10) return { erro: `O valor de "${nome}" não é válido.` };
    let id = String(it.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || ids.has(id)) id = `i${Date.now().toString(36)}${i}`;
    ids.add(id);
    itens.push({ id, nome, valor: cent(valor) });
  }
  if (itens.length > MAX_ITENS) return { erro: `A meta aceita até ${MAX_ITENS} itens.` };
  // Soma em centavos inteiros: 0,1 + 0,2 não vira 0,30000000000000004.
  const total = itens.reduce((s, x) => s + Math.round(x.valor * 100), 0) / 100;
  return { itens, total };
}

/** A coluna não existe (migration 235 não rodou)? */
const semColunaItens = (e) => /itens/i.test(`${e?.message || ''}`) && /column|schema|coluna/i.test(`${e?.message || ''}`);

module.exports = { limparItens, semColunaItens, MAX_ITENS };
