// =============================================================================
// CONTA FIXA DE APORTE (migration 245) — pedido do Fabricio, 24/12/2026.
//
// "Os aportes em contas fixas" contavam como despesa e o valor não ia pro
// investimento. Uma conta fixa agora pode ter um DESTINO (investimento ou meta).
// Quando a vez do mês está PAGA:
//   · o lançamento é marcado como transferência (fora dos gastos do resumo);
//   · o valor soma no destino, com um aporte que guarda o `transacao_id`.
//
// ⚠️ A FONTE DA VERDADE É O APORTE COM `transacao_id`. Um lançamento é "aporte
// de conta fixa" se e só se existe um aporte (ou meta_aporte) apontando pra ele.
// Isso resolve três coisas de uma vez:
//   · soma em dobro: índice único em `transacao_id` (dois caminhos sincronizando
//     a mesma linha ao mesmo tempo → o segundo insert falha e não soma);
//   · desfazer: excluir o lançamento, "ainda não paguei", desvincular da conta
//     fixa ou mudar o valor → `sincronizarTransacao` acerta o destino;
//   · saldo: ver `ehAporteFixo` abaixo.
//
// ⚠️ SALDO. O PUT de transação e a quitação tratam linha com `transferencia`
// como "tem débito próprio" e NÃO mexem no saldo dela (alterarTransacao.especial
// e quitacao.mexeNoSaldo). Este lançamento debitou a conta como um gasto comum —
// então, se ele só fosse marcado, o "Ainda não paguei" não devolveria o
// dinheiro à conta. Por isso:
//   · a marca só entra DEPOIS de pago (linha pendente fica sem marca);
//   · quem calcula saldo recebe `aporte_fixo: true` (virtual, de
//     `ehAporteFixo`) e trata a linha como comum.
//
// ⚠️ O QUE NÃO ENTRA: investimento do Open Finance (o sync reescreve a posição),
// investimento com ticker (o `atualizar-precos` recalcula cotação × quantidade e
// apagaria o dinheiro — ver aporteInvestimento.js), conta fixa de receita e
// conta fixa em cartão de crédito (transferência no cartão muda a fatura).
//
// ⚠️ MUDAR O DESTINO OU DESLIGAR O APORTE NÃO MEXE NO PASSADO: o que já foi
// somado fica (é história); só as próximas vezes seguem a configuração nova.
//
// eval: npm run eval:aporte-conta-fixa
// =============================================================================
const supabase = require('../db/supabase');
const { aplicarAporte, recusaSeDoBanco } = require('./aporteInvestimento');

const cent = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ehCartao = (w) => /cr[eé]dito/i.test(String((w && w.tipo) || ''));
const TIPOS = ['investimento', 'meta'];

// ── REGRAS PURAS ────────────────────────────────────────────────────────────

/** A conta fixa tem destino de aporte válido? */
function destinoDa(rec) {
  if (!rec || !TIPOS.includes(rec.aporte_destino_tipo) || !rec.aporte_destino_id) return null;
  return { tipo: rec.aporte_destino_tipo, id: rec.aporte_destino_id };
}

/**
 * O que ESTE lançamento deveria ter somado no destino.
 *
 * @returns {{ destino: {tipo,id}, valor: number } | { ausente: string }}
 *   `ausente` diz por quê — e decide se um aporte que já existe sai ou fica.
 */
function desejado({ tx, rec, carteira }) {
  if (!tx) return { ausente: 'tx_sumiu' };
  if (!tx.recorrencia_id) return { ausente: 'desvinculado' };
  if (tx.pago !== true) return { ausente: 'nao_pago' };
  if (tx.tipo !== 'Gasto') return { ausente: 'nao_e_gasto' };
  if (ehCartao(carteira)) return { ausente: 'cartao' };
  const destino = destinoDa(rec);
  if (!destino || !rec || rec.id !== tx.recorrencia_id) return { ausente: 'conta_sem_aporte' };
  const valor = cent(tx.valor);
  if (!(valor > 0)) return { ausente: 'sem_valor' };
  return { destino, valor };
}

// Ausências que DESFAZEM o que já foi somado: o dinheiro não saiu (ou o
// lançamento não é mais desta conta fixa). As outras (a conta fixa perdeu o
// destino, trocou de destino…) deixam o passado como está.
const DESFAZ = new Set(['tx_sumiu', 'desvinculado', 'nao_pago', 'nao_e_gasto', 'cartao', 'sem_valor']);

/**
 * O que fazer, dado o que existe e o que deveria existir.
 *
 * @param {object} p
 * @param {object} p.alvo        resultado de `desejado`
 * @param {object|null} p.existente  { tipo, id, destino_id, valor } — o aporte já ligado à linha
 * @returns {{ acao: 'nada'|'criar'|'remover'|'refazer', marca: boolean|null }}
 *   `marca`: o que a flag `transferencia` da linha deve ser depois (null = não mexe).
 */
function plano({ alvo, existente }) {
  if (alvo.ausente) {
    if (existente && DESFAZ.has(alvo.ausente)) return { acao: 'remover', marca: alvo.ausente === 'tx_sumiu' ? null : false };
    // Linha que já tem aporte e continua paga/vinculada: fica marcada.
    return { acao: 'nada', marca: existente ? true : null };
  }
  if (!existente) return { acao: 'criar', marca: true };
  // Destino trocado na conta fixa: o que já foi somado é história.
  if (existente.tipo !== alvo.destino.tipo || existente.destino_id !== alvo.destino.id) {
    return { acao: 'nada', marca: true };
  }
  // Valor editado no lançamento: desfaz e soma de novo (mesmo destino).
  if (cent(existente.valor) !== alvo.valor) return { acao: 'refazer', marca: true };
  return { acao: 'nada', marca: true };
}

/** Patch do investimento ao DESFAZER um aporte (inverso de aplicarAporte, sem cotas). */
function desfazerNoInvestimento(inv, valor) {
  const v = cent(valor);
  return {
    valor_aportado: Math.max(0, cent((Number(inv?.valor_aportado) || 0) - v)),
    valor_atual:    Math.max(0, cent((Number(inv?.valor_atual) || 0) - v)),
  };
}

/** Novo estado da meta depois de somar `delta` (negativo = desfazer). */
function metaDepois(meta, delta) {
  const atual = Math.max(0, cent((Number(meta?.valor_atual) || 0) + delta));
  const objetivo = Number(meta?.valor_objetivo) || 0;
  return { valor_atual: atual, status: objetivo > 0 && atual >= objetivo ? 'concluido' : 'ativo' };
}

/**
 * O destino aceita aporte automático? Devolve a frase pra tela, ou null.
 * Mesma regra no painel (lista de opções) e no servidor (validação).
 */
function recusaDoDestino(tipo, alvo) {
  if (!alvo) return tipo === 'meta' ? 'Meta não encontrada.' : 'Investimento não encontrado.';
  if (tipo === 'investimento') {
    if (recusaSeDoBanco(alvo)) return 'Este investimento vem do seu banco pelo Open Finance: a posição é atualizada sozinha.';
    if (alvo.ticker) return 'Investimento com código na bolsa precisa da quantidade de cotas: aporte pelo botão Aportar.';
  }
  return null;
}

// ── BANCO ───────────────────────────────────────────────────────────────────

/**
 * Valida o destino pedido na criação/edição da conta fixa.
 *
 * @param {object} body  `aporte_destino_tipo` / `aporte_destino_id` do pedido
 *   (ausentes = não mexe; vazios/null = tira o aporte)
 * @param {object} ctx   { tipo, carteira } finais da conta fixa
 * @returns {{ campos: object|null } | { erro: string }}
 */
async function validarDestinoDoPedido(grupoId, body, { tipo, carteira }) {
  const t = body ? body.aporte_destino_tipo : undefined;
  const id = body ? body.aporte_destino_id : undefined;
  if (t === undefined && id === undefined) return { campos: null };
  if (!t || !id) return { campos: { aporte_destino_tipo: null, aporte_destino_id: null } };
  if (!TIPOS.includes(t)) return { erro: 'Destino do aporte inválido.' };
  if (tipo && tipo !== 'Gasto') return { erro: 'Só uma conta fixa de saída pode ser um aporte.' };
  const { data: w } = await supabase.from('wallets').select('tipo')
    .eq('grupo_id', grupoId).ilike('nome', carteira || 'Dinheiro').maybeSingle();
  if (ehCartao(w)) return { erro: 'Aporte sai de uma conta, não do cartão de crédito. Escolha a conta de onde o dinheiro sai.' };
  const tabela = t === 'meta' ? 'metas' : 'investimentos';
  const cols = t === 'meta' ? 'id' : 'id, ticker, of_id, origem';
  const { data: alvo, error } = await supabase.from(tabela).select(cols)
    .eq('id', id).eq('grupo_id', grupoId).maybeSingle();
  if (error) return { erro: `Não consegui conferir o destino: ${error.message}` };
  const recusa = recusaDoDestino(t, alvo);
  if (recusa) return { erro: recusa };
  return { campos: { aporte_destino_tipo: t, aporte_destino_id: id } };
}

/** O aporte já ligado a esta transação, se houver. `null` + `erro` se a 245 não rodou. */
async function aporteDaTransacao(txId) {
  const [a, m] = await Promise.all([
    supabase.from('aportes').select('id, investimento_id, valor').eq('transacao_id', txId).limit(1),
    supabase.from('meta_aportes').select('id, meta_id, valor').eq('transacao_id', txId).limit(1),
  ]);
  if (a.error || m.error) return { erro: (a.error || m.error).message };
  if (a.data && a.data[0]) return { existente: { tipo: 'investimento', id: a.data[0].id, destino_id: a.data[0].investimento_id, valor: a.data[0].valor } };
  if (m.data && m.data[0]) return { existente: { tipo: 'meta', id: m.data[0].id, destino_id: m.data[0].meta_id, valor: m.data[0].valor } };
  return { existente: null };
}

/**
 * A linha é aporte de conta fixa? (pra quem calcula saldo — ver o topo)
 * Só consulta quando pode ser: linha marcada como transferência.
 */
async function ehAporteFixo(tx) {
  if (!tx || !tx.id || tx.transferencia !== true) return false;
  try {
    const r = await aporteDaTransacao(tx.id);
    return !!(r && r.existente);
  } catch { return false; }
}

async function creditar(grupoId, tx, rec, alvo) {
  const desc = `Conta fixa: ${rec.descricao || 'aporte'}`;
  const dia = String(tx.data || new Date().toISOString()).slice(0, 10);
  if (alvo.destino.tipo === 'investimento') {
    const { data: inv, error } = await supabase.from('investimentos')
      .select('id, nome, ticker, valor_aportado, valor_atual, quantidade, of_id, origem')
      .eq('id', alvo.destino.id).eq('grupo_id', grupoId).maybeSingle();
    if (error) throw new Error(`ler investimento: ${error.message}`);
    const recusa = recusaDoDestino('investimento', inv);
    if (recusa) return { pulou: recusa };
    const calc = aplicarAporte(inv, { valor: alvo.valor });
    if (!calc.ok) return { pulou: calc.erro };
    // Insert ANTES de somar: o índice único é a trava contra soma em dobro.
    const { data: ap, error: eIns } = await supabase.from('aportes').insert({
      grupo_id: grupoId, investimento_id: inv.id, valor: alvo.valor,
      descricao: desc, data: tx.data || new Date().toISOString(), transacao_id: tx.id,
    }).select('id').single();
    if (eIns) return { pulou: `aporte não gravado: ${eIns.message}` };
    const { error: eUp } = await supabase.from('investimentos')
      .update({ ...calc.patch, ultima_atualizacao: new Date().toISOString() })
      .eq('id', inv.id).eq('grupo_id', grupoId);
    if (eUp) {
      await supabase.from('aportes').delete().eq('id', ap.id);
      throw new Error(`atualizar investimento: ${eUp.message}`);
    }
    return { ok: true };
  }
  const { data: meta, error } = await supabase.from('metas')
    .select('id, valor_atual, valor_objetivo').eq('id', alvo.destino.id).eq('grupo_id', grupoId).maybeSingle();
  if (error) throw new Error(`ler meta: ${error.message}`);
  if (!meta) return { pulou: 'Meta não encontrada.' };
  const { data: ma, error: eIns } = await supabase.from('meta_aportes').insert({
    meta_id: meta.id, user_id: tx.criado_por || rec.criado_por || null, valor: alvo.valor,
    tipo: 'aporte', observacao: desc, data: dia, transacao_id: tx.id,
  }).select('id').single();
  if (eIns) return { pulou: `aporte da meta não gravado: ${eIns.message}` };
  const { error: eUp } = await supabase.from('metas')
    .update({ ...metaDepois(meta, alvo.valor), updated_at: new Date().toISOString() })
    .eq('id', meta.id).eq('grupo_id', grupoId);
  if (eUp) {
    await supabase.from('meta_aportes').delete().eq('id', ma.id);
    throw new Error(`atualizar meta: ${eUp.message}`);
  }
  return { ok: true };
}

async function estornar(grupoId, existente) {
  // Apaga o aporte PRIMEIRO e só desconta se ele de fato saiu: dois caminhos
  // desfazendo ao mesmo tempo não descontam duas vezes.
  if (existente.tipo === 'investimento') {
    const { data: apagados, error } = await supabase.from('aportes').delete()
      .eq('id', existente.id).eq('grupo_id', grupoId).select('id');
    if (error) throw new Error(`apagar aporte: ${error.message}`);
    if (!apagados || !apagados.length) return { pulou: 'já desfeito' };
    const { data: inv } = await supabase.from('investimentos')
      .select('id, valor_aportado, valor_atual').eq('id', existente.destino_id).eq('grupo_id', grupoId).maybeSingle();
    if (inv) {
      await supabase.from('investimentos')
        .update({ ...desfazerNoInvestimento(inv, existente.valor), ultima_atualizacao: new Date().toISOString() })
        .eq('id', inv.id).eq('grupo_id', grupoId);
    }
    return { ok: true };
  }
  const { data: meta } = await supabase.from('metas')
    .select('id, valor_atual, valor_objetivo').eq('id', existente.destino_id).eq('grupo_id', grupoId).maybeSingle();
  const { data: apagados, error } = await supabase.from('meta_aportes').delete()
    .eq('id', existente.id).select('id');
  if (error) throw new Error(`apagar aporte da meta: ${error.message}`);
  if (!apagados || !apagados.length) return { pulou: 'já desfeito' };
  if (meta) {
    await supabase.from('metas')
      .update({ ...metaDepois(meta, -cent(existente.valor)), updated_at: new Date().toISOString() })
      .eq('id', meta.id).eq('grupo_id', grupoId);
  }
  return { ok: true };
}

/**
 * Deixa UM lançamento coerente com a conta fixa dele. Idempotente: chamar duas
 * vezes não muda nada. Nunca lança erro pra quem chama (loga).
 */
async function sincronizarTransacao(grupoId, txId) {
  try {
    if (!grupoId || !txId) return { acao: 'nada' };
    const lido = await aporteDaTransacao(txId);
    if (lido.erro) return { acao: 'nada', motivo: 'migration_245' };
    const { existente } = lido;

    const { data: tx } = await supabase.from('transacoes')
      .select('id, grupo_id, tipo, valor, pago, recorrencia_id, data, transferencia, criado_por, carteira_nome')
      .eq('id', txId).eq('grupo_id', grupoId).maybeSingle();

    let rec = null;
    let carteira = null;
    if (tx && tx.recorrencia_id) {
      const { data: r, error: eR } = await supabase.from('recorrencias')
        .select('id, descricao, criado_por, aporte_destino_tipo, aporte_destino_id')
        .eq('id', tx.recorrencia_id).eq('grupo_id', grupoId).maybeSingle();
      if (eR) return { acao: 'nada', motivo: 'migration_245' };
      rec = r;
      if (destinoDa(rec) || existente) {
        const { data: w } = await supabase.from('wallets').select('tipo')
          .eq('grupo_id', grupoId).ilike('nome', tx.carteira_nome || '').maybeSingle();
        carteira = w || null;
      }
    }
    // Sem aporte existente e sem destino: nada a fazer (o caso de 99% das linhas).
    if (!existente && !destinoDa(rec)) return { acao: 'nada' };

    const alvo = desejado({ tx, rec, carteira });
    const p = plano({ alvo, existente });

    if (p.acao === 'remover' || p.acao === 'refazer') await estornar(grupoId, existente);
    let resultado = null;
    if (p.acao === 'criar' || p.acao === 'refazer') resultado = await creditar(grupoId, tx, rec, alvo);
    if (resultado && resultado.pulou) {
      // Desfez pra refazer e não conseguiu somar de novo: a linha volta a ser
      // um gasto comum (marca sem aporte confundiria o cálculo de saldo).
      if (p.acao === 'refazer' && tx && tx.transferencia === true) {
        await supabase.from('transacoes').update({ transferencia: false }).eq('id', tx.id).eq('grupo_id', grupoId);
      }
      console.warn(`[aporteContaFixa] ${txId} não somou: ${resultado.pulou}`);
      return { acao: 'nada', motivo: resultado.pulou };
    }

    if (tx && p.marca !== null && (tx.transferencia === true) !== p.marca) {
      await supabase.from('transacoes').update({ transferencia: p.marca }).eq('id', tx.id).eq('grupo_id', grupoId);
    }
    return { acao: p.acao };
  } catch (e) {
    console.error('[aporteContaFixa] sincronizar falhou:', txId, e.message);
    return { acao: 'nada', erro: e.message };
  }
}

/** Os lançamentos recentes de uma conta fixa (o caminho do cron, do "Paguei" e do zap). */
async function sincronizarRecorrencia(grupoId, recId, dias = 62) {
  if (!grupoId || !recId) return 0;
  const desde = new Date(Date.now() - dias * 86400000).toISOString();
  const { data: txs } = await supabase.from('transacoes').select('id')
    .eq('grupo_id', grupoId).eq('recorrencia_id', recId).gte('data', desde).limit(200);
  let n = 0;
  for (const t of txs || []) {
    const r = await sincronizarTransacao(grupoId, t.id);
    if (r.acao !== 'nada') n++;
  }
  return n;
}

/**
 * Rede de segurança (cron de hora em hora): pega o que nenhum caminho
 * sincronizou na hora — cobrança do banco que assumiu a previsão, confirmação
 * pelo WhatsApp, exclusão pelo WhatsApp.
 */
async function conferirTudo() {
  const { data: recs, error } = await supabase.from('recorrencias')
    .select('id, grupo_id').not('aporte_destino_id', 'is', null);
  if (error) return { erro: error.message };   // 245 não rodou: nada a conferir
  let mexidos = 0;
  for (const r of recs || []) mexidos += await sincronizarRecorrencia(r.grupo_id, r.id);
  // Aportes cujo lançamento foi apagado, desvinculado ou desmarcado como pago.
  const desde = new Date(Date.now() - 90 * 86400000).toISOString();
  const [a, m] = await Promise.all([
    supabase.from('aportes').select('grupo_id, transacao_id').not('transacao_id', 'is', null).gte('created_at', desde).limit(1000),
    supabase.from('meta_aportes').select('transacao_id, metas(grupo_id)').not('transacao_id', 'is', null).gte('created_at', desde).limit(1000),
  ]);
  const pares = [
    ...((a.data || []).map((x) => [x.grupo_id, x.transacao_id])),
    ...((m.data || []).map((x) => [x.metas && x.metas.grupo_id, x.transacao_id])),
  ].filter(([g, t]) => g && t);
  for (const [g, t] of pares) {
    const r = await sincronizarTransacao(g, t);
    if (r.acao !== 'nada') mexidos++;
  }
  return { mexidos };
}

module.exports = {
  // puras (eval)
  destinoDa, desejado, plano, desfazerNoInvestimento, metaDepois, recusaDoDestino,
  // banco
  validarDestinoDoPedido, aporteDaTransacao, ehAporteFixo, sincronizarTransacao, sincronizarRecorrencia, conferirTudo,
};
