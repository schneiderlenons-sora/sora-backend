// =============================================================================
// O VALOR DE CADA FATURA, MÊS A MÊS — o gráfico "Faturas" da aba Cartões.
//
// Relato (dez/2026): "o gráfico das faturas não corresponde ao valor". O painel
// REFAZIA a conta somando as compras baixadas: faltavam as parcelas que só o
// banco conhece e as do mês seguinte, e a fatura fechada saía diferente da que o
// banco publicou (Nubank, PicPay e Mercado Pago descontam o que foi pago antes
// de fechar). Medido: 2 em cada 3 barras de cartão conectado.
//
// Aqui não há conta nova: é o `valorExibido` (faturaVista.js), o mesmo número do
// card e do detalhe da fatura. Só evita ler as transações quando o banco já
// publicou a fatura.
// =============================================================================
const supabase = require('../db/supabase');
const { statusFatura } = require('./faturaRollover');
const { valorExibido, cent } = require('./faturaVista');
const { faturasDoCartao } = require('./faturasBanco');
const { lerPrevistas } = require('./parcelasPrevistas');
const { competenciaAtual, competenciaVizinha } = require('./cicloFatura');
const { mapEmOrdem, memoPorRequisicao } = require('./emParalelo');

const MAX_FATURAS = 8;

/** `de`..`ate` em faturas a partir da atual (0), limitado a MAX_FATURAS. */
function faixaDeOffsets(de, ate) {
  const fim = Math.min(13, Math.max(-60, Number.isFinite(ate) ? Math.trunc(ate) : 1));
  const ini = Math.min(fim, Math.max(fim - MAX_FATURAS + 1, Number.isFinite(de) ? Math.trunc(de) : fim - 6));
  return Array.from({ length: fim - ini + 1 }, (_, i) => ini + i);
}

/** A fatura já fechada que o banco publicou: o total dele, sem consultar mais nada. */
function publicadaPassada(faturas, competencia, offset) {
  if (offset >= 0) return null;
  const f = (faturas || []).find((x) => x && x.competencia === competencia);
  return f && f.total != null ? { fatura: cent(f.total), do_banco: true } : null;
}

async function historicoDeFaturas(grupoId, { de, ate } = {}) {
  const offsets = faixaDeOffsets(de, ate);
  const { data: cartoes, error } = await supabase.from('wallets').select('*')
    .eq('grupo_id', grupoId).eq('tipo', 'Crédito').order('created_at', { ascending: true });
  if (error) throw error;

  const deps = {
    faturasBanco: memoPorRequisicao(faturasDoCartao),
    parcelasPrevistas: memoPorRequisicao(lerPrevistas),
  };
  const porCartao = await mapEmOrdem(cartoes || [], 4, async (c) => {
    const atual = competenciaAtual(c);
    // `null` = nunca foi do banco: não há o que perguntar (ver valorExibido).
    const temDoBanco = !!c.of_conta_id || c.of_solto_em !== null;
    const publicadas = temDoBanco ? await deps.faturasBanco(c.id) : [];
    return mapEmOrdem(offsets, 3, async (offset) => {
      const competencia = offset === 0 ? atual : competenciaVizinha(c, atual, offset);
      const base = { cartao_id: c.id, competencia };
      const pronta = publicadaPassada(publicadas, competencia, offset);
      if (pronta) return { ...base, ...pronta, restante: null };
      const st = await statusFatura(grupoId, c, competencia);
      const v = await valorExibido(c, competencia, st, deps);
      return { ...base, fatura: v.fatura, restante: v.restante, do_banco: !!v.doBanco };
    });
  });
  return porCartao.flat();
}

module.exports = { historicoDeFaturas, faixaDeOffsets, publicadaPassada };
