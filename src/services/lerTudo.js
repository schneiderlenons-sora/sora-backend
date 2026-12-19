// =============================================================================
// LER TODAS AS LINHAS de uma consulta, além do teto de 1.000 do Supabase.
//
// ⚠️ O PostgREST devolve no MÁXIMO 1.000 linhas por pedido e NÃO avisa que
//    cortou. O resumo do ano lia assim, e em 19/12/2026 30 dos 291 grupos
//    tinham mais de 1.000 lançamentos no ano: o gráfico anual deles saía
//    incompleto, sem erro nenhum.
// ⚠️ `montar` devolve uma query NOVA a cada chamada (o builder não é
//    reutilizável) e a ordem por `id` é o que garante página sem repetir linha.
// =============================================================================
const PAGINA = 1000;
const TETO = 30000;

async function lerTudo(montar) {
  const out = [];
  for (let de = 0; de < TETO; de += PAGINA) {
    const { data, error } = await montar().order('id').range(de, de + PAGINA - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < PAGINA) break;
  }
  return out;
}

module.exports = { lerTudo };
