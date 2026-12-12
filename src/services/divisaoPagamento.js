// =============================================================================
// "Fulano pagou a parte dele": a parte que MEXE em dinheiro, num lugar só.
// Usada pelo acerto de um item (POST /api/divisoes/acertos) e pelo pagamento
// que quita vários de uma vez (POST /api/divisoes/pagamento).
//
// `linhas` = os acertos a gravar (um por item), sem wallet/transação. A soma
// delas é o `valor` do pagamento: UMA entrada de dinheiro, N acertos apontando
// pra ela.
//
//   conta    → lança a entrada (Reembolso, fora das receitas) e sobe o saldo;
//   vincular → o Pix já chegou: só deixa de contar como receita;
//   registro → pagou de outro jeito: só anota.
//
// ⚠️ Se os acertos não gravarem, o dinheiro volta ao que era: entrada apagada e
// saldo devolvido ao valor LIDO ANTES (conta), ou a entrada volta a ser receita
// (vincular). Os N acertos vão num insert só: ou entram todos, ou nenhum.
// =============================================================================

const FALHOU = { status: 500, corpo: { erro: 'Não consegui registrar agora. Tente de novo.' } };

async function registrarPagamento(
  { grupoId, userId, linhas, valor, forma, walletId, transacaoId, observacao },
  { supabase = require('../db/supabase'), creditarConta = require('./contaDebito').creditarConta, gravarSaldo = require('./saldoCarteira').gravarSaldo } = {},
) {
  const comuns = { forma, wallet_id: walletId || null, transacao_id: forma === 'vincular' ? transacaoId : null };
  const gravar = async (extra = {}) => supabase.from('divisoes_acertos').insert(linhas.map((l) => ({ ...l, ...comuns, ...extra }))).select();

  if (forma === 'conta') {
    const { data: conta } = await supabase.from('wallets')
      .select('id, nome, tipo, saldo, of_conta_id').eq('id', walletId).eq('grupo_id', grupoId).maybeSingle();
    if (!conta || conta.tipo === 'Crédito') return { status: 400, corpo: { erro: 'Escolha uma conta (não um cartão).' } };
    // ⚠️ Conta do banco: o Pix chega sozinho pelo extrato. Lançar aqui faria a
    // mesma entrada aparecer duas vezes — o caminho é apontar a que chegou.
    if (conta.of_conta_id) {
      return { status: 409, corpo: {
        erro: 'Esta conta vem do seu banco: o dinheiro dela aparece sozinho no extrato. Escolha o Pix que chegou.',
        codigo: 'conta_do_banco',
      } };
    }
    const saldoAntes = Number(conta.saldo) || 0;
    // Entrada FORA das receitas (transferencia): é o dinheiro da compra
    // voltando, não renda. Mesma função do resgate de investimento.
    const cr = await creditarConta({ grupoId, walletId: conta.id, valor, categoria: 'Reembolso', observacao, userId });
    const txId = cr?.tx?.id || null;
    const { data, error } = await gravar({ transacao_id: txId });
    if (error) {
      // Desfaz a entrada: sem o acerto ela seria dinheiro sem explicação.
      if (txId) {
        await supabase.from('transacoes').delete().eq('id', txId).eq('grupo_id', grupoId);
        // O saldo volta ao que era ANTES da entrada (lido antes de creditar).
        await gravarSaldo(conta, saldoAntes);
      }
      return FALHOU;
    }
    return { status: 200, corpo: { ok: true, acerto: data[0], acertos: data.length, transacao_id: txId } };
  }

  if (forma === 'vincular') {
    const { data: tx } = await supabase.from('transacoes')
      .select('id, tipo, transferencia, carteira_nome').eq('id', transacaoId).eq('grupo_id', grupoId).maybeSingle();
    if (!tx || tx.tipo !== 'Recebimento') return { status: 400, corpo: { erro: 'Escolha uma entrada de dinheiro.' } };
    if (tx.transferencia === true) return { status: 409, corpo: { erro: 'Esta entrada já não conta como receita. Escolha "De outro jeito" pra só registrar o acerto.' } };
    const { data: usado } = await supabase.from('divisoes_acertos').select('id').eq('transacao_id', tx.id).limit(1);
    if (usado && usado.length) return { status: 409, corpo: { erro: 'Esta entrada já foi usada em outro acerto.' } };
    // A entrada sai das receitas (é o dinheiro da compra voltando). O saldo não
    // muda: o dinheiro já estava lá.
    const { error: eu } = await supabase.from('transacoes').update({ transferencia: true }).eq('id', tx.id).eq('grupo_id', grupoId);
    if (eu) return { status: 500, corpo: { erro: 'Não consegui marcar a entrada agora. Tente de novo.' } };
    const { data, error } = await gravar();
    if (error) {
      await supabase.from('transacoes').update({ transferencia: false }).eq('id', tx.id).eq('grupo_id', grupoId);
      return FALHOU;
    }
    return { status: 200, corpo: { ok: true, acerto: data[0], acertos: data.length } };
  }

  // 'registro': pagou de outro jeito (dinheiro em mão etc.). Só anota.
  const { data, error } = await gravar();
  if (error) return FALHOU;
  return { status: 200, corpo: { ok: true, acerto: data[0], acertos: data.length } };
}

module.exports = { registrarPagamento };
