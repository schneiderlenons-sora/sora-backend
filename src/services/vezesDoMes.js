// =============================================================================
// AS VEZES DE UMA CONTA FIXA NO MÊS — semanal e "a cada X dias" (dez/2026).
//
// Pedido do dono: barbeiro de R$ 40 quinzenal entra como R$ 80 no mês, e
// marcar a 1ª vez como paga tem de deixar "R$ 40 de 80 pagos" — não o mês
// inteiro. Até aqui o estado de uma conta fixa era UM por mês (a chave
// `recorrencia_id + competencia`), e numa conta que cai várias vezes no mês:
//   · o 1º lançamento automático marcava o MÊS como pago (a 2ª vez sumia do
//     total e a linha ganhava o selo "pago");
//   · não havia como marcar só uma das vezes, nem pular só uma.
//
// COMO CADA VEZ É RESOLVIDA (sem coluna nova, sem mudar formato de nada):
//   1. AJUSTE DO DIA: `previsao_ajustes.competencia = 'YYYY-MM-DD'` (o campo é
//      texto livre) — 'pulado' (pular só esta vez), 'pago' (conta conectada:
//      paga sem lançamento), 'valor' (outro valor, segue aberta). As rotinas
//      por MÊS comparam a competência com 'YYYY-MM' e nunca casam com estas.
//   2. TRANSAÇÕES ligadas à conta naquela competência (mês) ocupam as vezes
//      AINDA ABERTAS da mais antiga para a mais nova, na ordem em que foram
//      criadas. "Paguei" sempre quita a vez mais antiga em aberto, então isso
//      bate com o que a pessoa fez; e o cron, que lança no próprio dia, cai
//      sempre na vez daquele dia.
//
// ⚠️ ISTO É REGRA DE DINHEIRO (decide o que o cron lança). O painel tem porte
// fiel em `lib/vezes-do-mes.ts`, com eval comparando os dois.
// =============================================================================
const { venceHoje, ultimoDiaDoMes } = require('./frequenciaRecorrencia');

const pad = (n) => String(n).padStart(2, '0');
const ehDia = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

/** Datas ('YYYY-MM-DD') em que a conta cai no mês 'YYYY-MM' — pela regra do cron. */
function datasDoMes(rec, ym) {
  const [ano, mes] = String(ym || '').slice(0, 7).split('-').map(Number);
  if (!ano || !mes) return [];
  const out = [];
  const ultimo = ultimoDiaDoMes(ano, mes);
  for (let d = 1; d <= ultimo; d += 1) {
    const dia = `${ano}-${pad(mes)}-${pad(d)}`;
    if (venceHoje(rec, dia)) out.push(dia);
  }
  return out;
}

/** Ordem de criação, estável: created_at e depois id; sem os dois, a de entrada. */
function ordemDeCriacao(txs) {
  return (txs || []).map((t, i) => ({ t, i })).sort((a, b) => {
    const ca = String(a.t.created_at || ''), cb = String(b.t.created_at || '');
    if (ca !== cb) return ca < cb ? -1 : 1;
    const ia = String(a.t.id || ''), ib = String(b.t.id || '');
    if (ia !== ib) return ia < ib ? -1 : 1;
    return a.i - b.i;
  }).map((x) => x.t);
}

/**
 * Estado de cada vez da conta no mês.
 *
 * @param rec  recorrência (frequência, âncora…)
 * @param ym   'YYYY-MM'
 * @param {{ transacoes?: Array<{ id?, pago?, valor?, created_at? }>,
 *           ajustes?: Array<{ competencia, status, novo_valor? }> }} dados
 *   transacoes: as DESTA conta NESTA competência (o chamador filtra);
 *   ajustes: desta conta, de qualquer competência (só os de dia do mês valem).
 * @returns {Array<{ data, estado: 'aberta'|'paga'|'lancada'|'pulada',
 *                   valor: number|null, transacaoId: string|null, semLancamento: boolean }>}
 *   `valor` null = o da regra. 'lancada' = há transação pendente (ainda sai).
 */
function estadoDasVezes(rec, ym, dados = {}) {
  const comp = String(ym || '').slice(0, 7);
  const vezes = datasDoMes(rec, comp).map((data) => ({
    data, estado: 'aberta', valor: null, transacaoId: null, semLancamento: false,
  }));
  const porDia = new Map(vezes.map((v) => [v.data, v]));

  // "Pular este mês" numa conta que cai várias vezes: vale pra todas as vezes
  // que não tiverem pagamento (aplicado depois das transações, abaixo).
  let mesPulado = false;
  for (const a of dados.ajustes || []) {
    const dia = String(a && a.competencia || '');
    if (dia === comp && a.status === 'pulado') { mesPulado = true; continue; }
    if (!ehDia(dia) || dia.slice(0, 7) !== comp) continue;
    const v = porDia.get(dia);
    if (!v) continue;
    if (a.status === 'pulado') { v.estado = 'pulada'; v.valor = null; }
    else if (a.status === 'pago') {
      v.estado = 'paga'; v.semLancamento = true;
      v.valor = Number(a.novo_valor) > 0 ? Number(a.novo_valor) : null;
    } else if (a.status === 'valor' && Number(a.novo_valor) > 0 && v.estado === 'aberta') {
      v.valor = Number(a.novo_valor);
    }
  }

  for (const t of ordemDeCriacao(dados.transacoes)) {
    const v = vezes.find((x) => x.estado === 'aberta');
    if (!v) break;                       // pagou mais vezes do que a conta cai: sobra
    // `pago` ausente conta como pago (payload antigo / leitura só de vínculo).
    v.estado = t.pago === false ? 'lancada' : 'paga';
    v.transacaoId = t.id ? String(t.id) : null;
    if (t.valor != null && Number.isFinite(Number(t.valor))) v.valor = Number(t.valor);
  }
  if (mesPulado) for (const v of vezes) if (v.estado === 'aberta') { v.estado = 'pulada'; v.valor = null; }
  return vezes;
}

/**
 * Resumo pra tela e pros totais: quanto o mês pesa, quanto já foi, o que falta.
 * Pulada não pesa. 'lancada' ainda vai sair do bolso (está em aberto).
 */
function resumoDasVezes(vezes, valorDaRegra) {
  const regra = Number(valorDaRegra) || 0;
  const valorDe = (v) => (v.valor != null ? v.valor : regra);
  let total = 0, pago = 0, aberto = 0, nPagas = 0, nContam = 0;
  let proxima = null;
  for (const v of vezes || []) {
    if (v.estado === 'pulada') continue;
    nContam += 1;
    total += valorDe(v);
    if (v.estado === 'paga') { pago += valorDe(v); nPagas += 1; }
    else {
      aberto += valorDe(v);
      if (!proxima) proxima = v.data;     // aberta ou lançada pendente: a próxima a quitar
    }
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  return { total: r2(total), pago: r2(pago), aberto: r2(aberto), nPagas, nContam, nVezes: (vezes || []).length, proxima };
}

module.exports = { datasDoMes, estadoDasVezes, resumoDasVezes, ehDia };
