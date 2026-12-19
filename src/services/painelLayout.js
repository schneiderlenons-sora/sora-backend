// =============================================================================
// PAINEL PERSONALIZADO — o que aceitamos gravar em `users.dash_layout` (232).
//
// Só a FORMA é conferida aqui (ids curtos, tamanhos conhecidos, sem repetição).
// Quais cards existem é assunto da tela: um id que ela não conhece mais é
// ignorado lá, então um card novo não depende de deploy deste backend.
// =============================================================================
const TAMANHOS = new Set(['p', 'm', 'g']);
const MAX = 40;

function lista(v) {
  if (!Array.isArray(v)) return null;
  const vistos = new Set();
  const out = [];
  for (const i of v.slice(0, MAX)) {
    const id = String(i?.id || '');
    if (!/^[a-z0-9_]{2,30}$/.test(id) || vistos.has(id)) continue;
    vistos.add(id);
    out.push({ id, t: TAMANHOS.has(i.t) ? i.t : 'm' });
  }
  return out;
}

/** Layout limpo, `null` (voltar ao padrão) ou `undefined` (inválido). */
function limparLayout(v) {
  if (v === null) return null;
  if (!v || typeof v !== 'object') return undefined;
  const pc = lista(v.pc);
  const cel = lista(v.cel);
  if (!pc && !cel) return undefined;
  return { v: 1, ...(pc ? { pc } : {}), ...(cel ? { cel } : {}) };
}

module.exports = { limparLayout };
