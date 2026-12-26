// =============================================================================
// A data da COMPRA de uma parcela (Arisson, dez/2026): "comprei em 20/12 em
// 10x; na fatura de maio deve aparecer a parcela 5/10 com a data 20/12, igual
// ao cartão."
//
// A parcela N é gravada com a data em que é COBRADA (compra + N−1 meses) — é
// essa data que decide em qual fatura ela cai, então ela NÃO muda. O que muda
// é o que a tela mostra: `data_compra` vai junto da transação.
//
// De onde vem:
//   1) a parcela 1 do mesmo `parcela_grupo` (exato);
//   2) sem ela (Open Finance conectado no meio da compra, parcela 1 apagada):
//      a data da parcela menos N−1 meses — SÓ com dia até 28. Do 29 ao 31 o
//      mês pode ter "transbordado" (31/01 + 1 mês = 03/03 no JS) ou sido
//      cortado no fim do mês; aí não há como saber, e não se inventa.
//
// ⚠️ Medido em 26/12/2026: 95% das parcelas manuais e 56% das do Open Finance
// têm a parcela 1; em 754 o dia já não bate com o dela (por isso a parcela 1
// vem antes da conta).
// ⚠️ Porte fiel no painel: sora-frontend/lib/data-da-compra.ts (SSR).
// =============================================================================

const diaSP = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

const ehParcelaSeguinte = (t) => Number(t?.parcela_num) > 1 && Number(t?.parcela_total) > 1;

/** Pura: 'AAAA-MM-DD' menos `n` meses, só se o dia for até 28; senão null. */
function voltarMeses(dia, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dia || '');
  if (!m || Number(m[3]) > 28) return null;
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) - n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}-${m[3]}`;
}

/**
 * Pura: as transações com `data_compra` ('AAAA-MM-DD') nas parcelas 2+.
 * `primeiras` = Map(parcela_grupo → data da parcela 1, crua do banco).
 */
function marcarDataDaCompra(txs, primeiras = new Map()) {
  return (txs || []).map((t) => {
    if (!ehParcelaSeguinte(t) || !t.data) return t;
    let compra = null;
    if (t.parcela_grupo && primeiras.has(t.parcela_grupo)) compra = diaSP(primeiras.get(t.parcela_grupo));
    else compra = voltarMeses(diaSP(t.data), Number(t.parcela_num) - 1);
    // Compra "depois" da cobrança seria dado quebrado: não mostra.
    if (!compra || compra > diaSP(t.data)) return t;
    return { ...t, data_compra: compra };
  });
}

/** Lê as parcelas 1 que faltam e marca. Falha de leitura = segue sem a data (nunca derruba a lista). */
async function comDataDaCompra(supabase, grupoId, txs) {
  const grupos = [...new Set((txs || []).filter((t) => ehParcelaSeguinte(t) && t.parcela_grupo).map((t) => t.parcela_grupo))];
  if (!grupos.length) return txs;
  const primeiras = new Map();
  for (const t of txs) if (Number(t.parcela_num) === 1 && t.parcela_grupo) primeiras.set(t.parcela_grupo, t.data);
  const faltam = grupos.filter((g) => !primeiras.has(g));
  for (let i = 0; i < faltam.length; i += 200) {
    const { data, error } = await supabase.from('transacoes').select('parcela_grupo, data')
      .eq('grupo_id', grupoId).eq('parcela_num', 1).in('parcela_grupo', faltam.slice(i, i + 200));
    if (error) { console.warn('[data-da-compra] parcela 1 não lida:', error.message); break; }
    for (const r of data || []) if (!primeiras.has(r.parcela_grupo)) primeiras.set(r.parcela_grupo, r.data);
  }
  return marcarDataDaCompra(txs, primeiras);
}

module.exports = { voltarMeses, marcarDataDaCompra, comDataDaCompra };
