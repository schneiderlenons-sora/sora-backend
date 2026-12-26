// =============================================================================
// PATRIMÔNIO TOTAL (dez/2026): dinheiro em conta + caixinhas + investimentos.
//
// ⚠️ UMA REGRA SÓ pra tela, pra foto da noite (JOB 4) e pra do sync. Eram duas:
// a da noite somava o saldo dos CARTÕES (que é dívida) e a do sync não — em
// 1.190 dias os dois pontos do mesmo dia davam totais diferentes.
//
// • Em conta = a mesma soma do dashboard: conta da PESSOA (sem "só da empresa"),
//   sem cartão, na moeda base.
// • Caixinha do banco NÃO está no saldo da conta nem nos investimentos
//   (docs da Celcoin), então soma à parte sem contar em dobro.
// • Reserva de emergência JÁ ESTÁ nos investimentos: é uma fatia, não um extra.
// • Fatura e dívida não são descontadas — a tela diz isso.
// =============================================================================
const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
const FUSO = 'America/Sao_Paulo';
const diaSP = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: FUSO });

/** Pura: as partes a partir das linhas já filtradas. */
function montarPartes({ emConta, caixinhas, investimentos }) {
  const inv = investimentos || [];
  const soma = (l, campo) => cent(l.reduce((s, x) => s + (Number(x[campo]) || 0), 0));
  const investido = soma(inv, 'valor_atual');
  const reserva = soma(inv.filter((i) => i.is_reserva_emergencia === true), 'valor_atual');
  const guardado = soma(caixinhas || [], 'saldo');
  return {
    em_conta: cent(emConta), caixinhas: guardado, reserva, investido,
    total: cent(cent(emConta) + guardado + investido),
  };
}

/** Lê o patrimônio de AGORA. Erro de leitura estoura: não vira "R$ 0,00". */
async function lerPatrimonio(grupoId, { supabase = require('../db/supabase') } = {}) {
  const { totalDeSaldosNaBase, moedaBaseDoGrupo } = require('./moeda');
  const { marcarDaEmpresa, doPessoal, separarCaixinhas } = require('./contaDaEmpresa');
  const [inv, ws, cx] = await Promise.all([
    supabase.from('investimentos').select('valor_atual, is_reserva_emergencia').eq('grupo_id', grupoId),
    supabase.from('wallets').select('id, tipo, saldo, moeda, of_conta_id').eq('grupo_id', grupoId),
    supabase.from('of_caixinhas').select('saldo, of_conta_id').eq('grupo_id', grupoId),
  ]);
  if (inv.error) throw inv.error;
  if (ws.error) throw ws.error;
  if (cx.error) throw cx.error;
  const carteiras = await marcarDaEmpresa(ws.data || [], { supabase });
  const contas = doPessoal(carteiras).filter((w) => w.tipo !== 'Crédito');
  return montarPartes({
    emConta: await totalDeSaldosNaBase(contas, await moedaBaseDoGrupo(grupoId)),
    caixinhas: separarCaixinhas(cx.data || [], carteiras).pessoais,
    investimentos: inv.data,
  });
}

/**
 * Grava a foto de hoje (dia de São Paulo). UM PONTO POR DIA: se já existe,
 * atualiza — um ponto por sync faria a linha virar serrote.
 */
async function fotografar(grupoId, { supabase = require('../db/supabase'), soComInvestimento = false, agora = new Date() } = {}) {
  const p = await lerPatrimonio(grupoId, { supabase });
  if (soComInvestimento && !(p.investido > 0)) return null;
  const hoje = diaSP(agora);
  const { data: doDia, error: eLer } = await supabase.from('patrimonio_historico')
    .select('id').eq('grupo_id', grupoId)
    .gte('data', `${hoje}T00:00:00-03:00`).lte('data', `${hoje}T23:59:59.999-03:00`)
    .order('data', { ascending: false }).limit(1).maybeSingle();
  if (eLer) throw eLer;

  const gravar = (linha) => (doDia
    ? supabase.from('patrimonio_historico').update(linha).eq('id', doDia.id)
    : supabase.from('patrimonio_historico').insert({ grupo_id: grupoId, rentabilidade_periodo: 0, ...linha }));
  const base = { patrimonio_total: p.total, investido: p.investido };
  let { error } = await gravar({ ...base, em_conta: p.em_conta, caixinhas: p.caixinhas, reserva: p.reserva });
  // Migration 228 pendente: guarda o ponto sem as partes em vez de perdê-lo.
  if (error && /em_conta|caixinhas|reserva/i.test(error.message || '')) ({ error } = await gravar(base));
  if (error) throw error;
  return p;
}

/**
 * Pura: linhas do banco (qualquer ordem) → um ponto por dia, do mais antigo pro
 * mais novo. No mesmo dia vence o ponto que tem as partes; empate, o mais novo.
 * ⚠️ Sem `em_conta`, `total` é null: a soma antiga pode ter cartão no meio.
 */
function serieDoPatrimonio(linhas) {
  const n = (v) => (v === null || v === undefined ? null : cent(v));
  const dias = new Map();
  const ordem = [...(linhas || [])].sort((a, b) => (new Date(a.data) - new Date(b.data)));
  for (const l of ordem) {
    const dia = diaSP(l.data);
    const antes = dias.get(dia);
    if (antes && antes.em_conta !== null && n(l.em_conta) === null) continue;
    const emConta = n(l.em_conta), cx = n(l.caixinhas), investido = n(l.investido);
    if (emConta === null && investido === null) continue;
    dias.set(dia, {
      data: dia, em_conta: emConta, caixinhas: cx, reserva: n(l.reserva), investido,
      total: emConta === null || investido === null ? null : cent(emConta + (cx || 0) + investido),
      // A HORA da foto: o que foi cadastrado depois dela, no mesmo dia, não está
      // nela (Cesar cadastrou às 22h; a foto é das 20h59). rentabilidadeMedia.js.
      foto_em: l.data ? new Date(l.data).toISOString() : null,
    });
  }
  return [...dias.values()].sort((a, b) => a.data.localeCompare(b.data));
}

/** As fotos guardadas, do mais novo pro mais antigo (o banco entrega 1.000 por vez). */
async function lerHistorico(grupoId, { supabase = require('../db/supabase'), limite = 1000 } = {}) {
  const ler = (campos) => supabase.from('patrimonio_historico').select(campos)
    .eq('grupo_id', grupoId).order('data', { ascending: false }).limit(limite);
  let { data, error } = await ler('data, investido, em_conta, caixinhas, reserva');
  if (error && /em_conta|caixinhas|reserva/i.test(error.message || '')) ({ data, error } = await ler('data, investido'));
  if (error) throw error;
  return serieDoPatrimonio(data);
}

module.exports = { montarPartes, lerPatrimonio, fotografar, serieDoPatrimonio, lerHistorico, diaSP };
