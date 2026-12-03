const supabase = require('../db/supabase');
const { enviarTexto } = require('../services/mensageiro');
// Dinheiro na moeda do GRUPO (Fase 3 do plano da moeda base) — nunca "R$" cravado.
const { formatadorDoGrupo } = require('../services/moeda');
const { buscarLimitesDoMes, gravarLimite, nomesDoLimite, limpaCat } = require('../services/limites');
const { ehTransferencia } = require('../services/resumoTransacoes');

// Linha "Nome: gasto de limite (pct%)" com bolinha de status por consumo.
function linhaLimite(nome, gasto, limite, fmt, extra = '') {
  const pct = limite > 0 ? Math.round((gasto / limite) * 100) : 0;
  const dot = pct >= 100 ? '🔴' : pct >= 80 ? '🟠' : '🟢';
  return `${dot} *${nome}:* ${fmt(gasto)} de ${fmt(limite)} (${pct}%)${extra}`;
}

module.exports = async function handleLimites(data, ctx) {
  const { phone, grupoId, user } = ctx;
  const mesRef = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
  const fmt = await formatadorDoGrupo(grupoId);

  if (data.acao === 'set_limite') {
    const cat = data.categoria.charAt(0).toUpperCase() + data.categoria.slice(1).toLowerCase();
    // Definir pelo zap também reativa um limite que estava pausado.
    const r = await gravarLimite({ grupoId, categoria: cat, valor: data.valor, ativo: true, ref: mesRef });
    if (r.error) {
      console.error('[limites] set_limite:', r.error.message);
      await enviarTexto(phone, 'Não consegui salvar esse limite agora. Tente de novo em instantes.');
      return;
    }
    await enviarTexto(phone, `🔔 Limite de *${r.data.categoria}* definido: ${fmt(parseFloat(data.valor))}/mês.`);
    return;
  }

  if (data.acao === 'set_meta') {
    await supabase.from('users').update({ meta_mensal: data.valor }).eq('phone', phone);
    await enviarTexto(phone, `🎯 Meta mensal de gastos: *${fmt(parseFloat(data.valor))}*.`);
    return;
  }

  if (data.acao === 'meus_limites') {
    // Janela do mês (fim = 1º dia do mês seguinte → evita dia inválido em fev/30)
    const [ay, am] = mesRef.split('-').map(Number);
    const prox = new Date(ay, am, 1);
    const fimMes = `${prox.getFullYear()}-${String(prox.getMonth() + 1).padStart(2, '0')}-01`;

    // Gastos do mês do grupo — base pra calcular quanto já foi gasto de cada limite
    // Mesma soma da aba Limites e do alerta (sem transferência/pagamento de fatura).
    const q = (campos) => supabase.from('transacoes').select(campos)
      .eq('grupo_id', grupoId).eq('tipo', 'Gasto')
      .gte('data', `${mesRef}-01`).lt('data', fimMes);
    let rg = await q('valor, categoria, transferencia, ignorar_em');
    if (rg.error) rg = await q('valor, categoria, transferencia');
    const gastos = (rg.data || []).filter((g) => !ehTransferencia(g));
    const gastoTotal = gastos.reduce((s, g) => s + (g.valor || 0), 0);

    // Limite GERAL (users.meta_mensal do grupo) — antes era ignorado aqui
    let metaGeral = 0, metaAtiva = true;
    try {
      const { data: u } = await supabase.from('users')
        .select('meta_mensal, meta_mensal_ativo')
        .eq('grupo_ativo', grupoId).limit(1).maybeSingle();
      metaGeral = u?.meta_mensal || 0;
      metaAtiva = u?.meta_mensal_ativo ?? true;
    } catch { /* tolerante */ }

    // Limites POR CATEGORIA do mês
    const { data: limitesRows, error: erroLimites } = await buscarLimitesDoMes(grupoId, mesRef);
    if (erroLimites) console.warn('[limites] meus_limites:', erroLimites.message);
    const limitesCat = (limitesRows || []).filter(l => l.ativo !== false);

    const temGeral = metaGeral > 0;
    if (!temGeral && !limitesCat.length) {
      await enviarTexto(phone,
        'Você ainda não tem limites definidos. 🙂\n' +
        'Crie um *limite geral* no painel, ou mande *"limite mercado 500"* pra um limite por categoria.');
      return;
    }

    // Categorias do grupo (subcategoria conta pro limite da categoria-pai)
    const { data: cats } = await supabase.from('categorias')
      .select('id, nome, parent_id').eq('grupo_id', grupoId);

    const linhas = [];
    if (temGeral) {
      linhas.push(linhaLimite('Geral (todos os gastos)', gastoTotal, metaGeral, fmt, metaAtiva ? '' : ' _(pausado)_'));
    }
    for (const lim of limitesCat) {
      const nomes = new Set(nomesDoLimite(lim.categoria, cats));
      const gastoCat = gastos
        .filter(g => nomes.has(limpaCat(g.categoria)))
        .reduce((s, g) => s + (g.valor || 0), 0);
      linhas.push(linhaLimite(lim.categoria, gastoCat, lim.limite_mensal, fmt));
    }

    await enviarTexto(phone,
      `📊 *Seus limites do mês:*\n\n${linhas.join('\n')}\n\n_O 1º valor é quanto você já gastou de cada limite._`);
    return;
  }
};
