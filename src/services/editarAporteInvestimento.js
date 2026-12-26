// =============================================================================
// Editar e excluir um APORTE ou RESGATE lançado à mão (regra pura, com eval).
//
// Relato (Cesar, 25/12/2026): "Na parte dos aportes, não é possível editar ou
// apagar os mesmos. Caso lance errado ou queira alterar, não tem o que fazer."
//
// Um aporte mexe em TRÊS lugares: a linha em `aportes`, a posição do
// investimento (aportado, valor atual, cotas) e, se a pessoa escolheu uma
// conta, um lançamento em Transações que desconta o saldo. Desfazer só a linha
// deixaria os outros dois mentindo.
//
// ⚠️ O VÍNCULO COM O LANÇAMENTO DA CONTA É `conta_tx_id` (migration 248), NUNCA
//    `transacao_id`. `transacao_id` é da conta fixa de aporte (245): o
//    `conferirTudo` de hora em hora DESFAZ todo aporte cujo `transacao_id`
//    aponta pra lançamento sem conta fixa. Usar a mesma coluna aqui apagaria o
//    aporte manual uma hora depois.
// ⚠️ COTAS: só se desfaz a quantidade que a linha GUARDOU (`quantidade`, 248).
//    Aporte antigo não guardou; a quantidade fica e a tela avisa pra conferir.
//    Ler "Aporte: 2 cotas" da descrição foi descartado: a pessoa pode ter
//    digitado isso sem somar cota nenhuma.
// ⚠️ RESGATE: o abatimento é proporcional (resgateInvestimento.js), então o
//    inverso precisa de quanto saiu do aportado (`custo`, 248). Resgate antigo
//    não tem: não se exclui (a tela explica).
// =============================================================================
const { aplicarAporte, recusaSeDoBanco } = require('./aporteInvestimento');

const cent   = (n) => Math.round((Number(n) || 0) * 100) / 100;
const oitavo = (n) => Math.round((Number(n) || 0) * 1e8) / 1e8;
const temNumero = (x) => x !== null && x !== undefined && x !== '' && Number.isFinite(Number(x));

const MOTIVOS = {
  conta_fixa:     'Este aporte veio de uma conta fixa. Para desfazer, marque a vez como não paga em Contas fixas ou apague o lançamento em Transações.',
  banco:          'Este investimento vem do seu banco pelo Open Finance: a posição é atualizada sozinha. Dá para excluir a linha, mas não editar.',
  resgate_antigo: 'Este resgate foi lançado antes de a Sora guardar o que ele tirou do investimento, então não dá para desfazer sozinho. Ajuste o investimento em Editar.',
  resgate_editar: 'Resgate não se edita: exclua e lance de novo com o valor certo.',
  do_banco:       'Movimentação informada pelo banco: não se altera por aqui.',
  orfa:           'O investimento deste resgate foi excluído: apagar a linha não muda mais nada.',
};

/**
 * O que a pessoa pode fazer com esta linha.
 * @param mov  linha de `aportes` ({ tipo, transacao_id, custo, ... })
 * @param inv  investimento ligado (ou null)
 */
function oQuePode(mov, inv) {
  const tipo = mov?.tipo || 'aporte';
  if (tipo !== 'aporte' && tipo !== 'resgate') return { editar: false, excluir: false, motivo: MOTIVOS.do_banco };
  if (mov?.transacao_id) return { editar: false, excluir: false, motivo: MOTIVOS.conta_fixa };
  const doBanco = !!(inv && recusaSeDoBanco(inv));
  if (tipo === 'resgate') {
    // Investimento já excluído (Cesar, 26/12/2026: apagou e cadastrou de novo):
    // não há posição a desfazer, então o custo não faz falta. Sem isto a linha
    // ficava presa na lista pra sempre. `inv` nulo é "sumiu" mesmo: falha de
    // leitura lança erro em lerMovimento.
    if (!inv) return { editar: false, excluir: true, motivo: MOTIVOS.orfa };
    // Do banco, a posição nem se mexe: excluir a linha é seguro mesmo sem custo.
    if (!doBanco && !temNumero(mov?.custo)) return { editar: false, excluir: false, motivo: MOTIVOS.resgate_antigo };
    return { editar: false, excluir: true, motivo: doBanco ? MOTIVOS.banco : MOTIVOS.resgate_editar };
  }
  if (doBanco) return { editar: false, excluir: true, motivo: MOTIVOS.banco };
  return { editar: true, excluir: true, motivo: null };
}

/** A posição do investimento muda? Não quando ele sumiu ou é do banco. */
const mexeNaPosicao = (inv) => !!(inv && inv.id && !recusaSeDoBanco(inv));

/** Cotas que ESTA linha somou (aporte) ou tirou (resgate); null = não guardou. */
function cotasDaLinha(mov) {
  if (!temNumero(mov?.quantidade)) return null;
  const q = Number(mov.quantidade);
  return q > 0 ? q : null;
}

/**
 * Patch do investimento ao EXCLUIR um aporte (inverso de aplicarAporte).
 * @returns {{ patch, avisoCotas: boolean }}
 */
function desfazerAporte(inv, mov) {
  const v = cent(mov?.valor);
  const patch = {
    valor_aportado: Math.max(0, cent((Number(inv?.valor_aportado) || 0) - v)),
    valor_atual:    Math.max(0, cent((Number(inv?.valor_atual) || 0) - v)),
  };
  const q = cotasDaLinha(mov);
  let avisoCotas = false;
  if (q !== null && temNumero(inv?.quantidade)) {
    const nova = Math.max(0, oitavo(Number(inv.quantidade) - q));
    patch.quantidade = nova;
    if (nova > 0) patch.preco_unitario = oitavo(patch.valor_aportado / nova);
  } else if (q === null && inv?.ticker && Number(inv?.quantidade) > 0) {
    // Ativo com código: a cotação × quantidade refaz o valor atual. Se a
    // compra somou cotas e a linha não guardou quantas, alguém precisa conferir.
    avisoCotas = true;
  }
  return { patch, avisoCotas };
}

/**
 * Patch do investimento ao EXCLUIR um resgate (inverso de aplicarResgate).
 * @returns {{ ok: true, patch } | { ok: false, erro }}
 */
function desfazerResgate(inv, mov) {
  if (!temNumero(mov?.custo)) return { ok: false, erro: MOTIVOS.resgate_antigo };
  const patch = { valor_atual: cent((Number(inv?.valor_atual) || 0) + cent(mov.valor)) };
  // Só volta o que existia: gravar número num campo que era null inventaria dado.
  if (temNumero(inv?.valor_aportado) || Number(mov.custo) > 0) {
    patch.valor_aportado = cent((Number(inv?.valor_aportado) || 0) + Number(mov.custo));
  }
  const q = cotasDaLinha(mov);
  if (q !== null) patch.quantidade = oitavo((Number(inv?.quantidade) || 0) + q);
  return { ok: true, patch };
}

/**
 * Patch do investimento ao EDITAR um aporte: desfaz o antigo e aplica o novo.
 * @param novo { valor, quantidade? } — quantidade só quando a antiga é conhecida
 * @returns {{ ok: true, patch, aportado, quantidade } | { ok: false, erro }}
 */
function editarAporte(inv, antigo, novo) {
  const d = desfazerAporte(inv, antigo);
  const meio = { ...inv, ...d.patch };
  // Cotas antigas desconhecidas: não se mexe em cota nenhuma (somar as novas
  // por cima das que já estão lá contaria a mesma compra duas vezes).
  const qtd = cotasDaLinha(antigo) === null ? undefined : novo?.quantidade;
  const a = aplicarAporte(meio, { valor: novo?.valor, quantidade: qtd });
  if (!a.ok) return a;
  const patch = { ...d.patch, ...a.patch };
  // Tirou todas as cotas desta compra e não pôs outras: o PM sai do que sobrou.
  if (patch.quantidade !== undefined && a.patch.quantidade === undefined && patch.quantidade > 0) {
    patch.preco_unitario = oitavo(patch.valor_aportado / patch.quantidade);
  }
  return { ok: true, patch, aportado: a.aportado, quantidade: a.patch.quantidade !== undefined ? Number(qtd) : null };
}

/**
 * Quanto o saldo da conta anda ao trocar o valor do lançamento ligado.
 * Gasto: valor maior desconta mais (delta negativo no saldo).
 * @returns {number} delta a somar no saldo (0 = não mexe)
 */
function deltaNoSaldo(tx, valorNovo) {
  if (!tx || tx.pago !== true || tx.fora_do_saldo === true) return 0;
  const dif = cent(cent(valorNovo) - cent(tx.valor));
  if (!dif) return 0;
  return tx.tipo === 'Gasto' ? -dif : dif;
}

/** Quanto volta ao saldo ao APAGAR o lançamento ligado (mesma regra do DELETE de transação). */
function estornoNoSaldo(tx) {
  if (!tx || tx.pago !== true || tx.fora_do_saldo === true) return 0;
  const v = Number(tx.valor_moeda ?? tx.valor) || 0;
  return tx.tipo === 'Gasto' ? v : -v;
}

module.exports = {
  MOTIVOS, oQuePode, mexeNaPosicao, cotasDaLinha,
  desfazerAporte, desfazerResgate, editarAporte, deltaNoSaldo, estornoNoSaldo,
};
