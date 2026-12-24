// =============================================================================
// "PAGUEI" — dar baixa numa ocorrência de conta fixa (Previstos → Extrato).
//
// ⚠️ A BAIXA NÃO DEBITAVA O SALDO. A rota gravava a transação como paga direto
// na tabela, sem o ajuste de saldo que o `POST /api/transacoes` faz. E o
// "Ainda não paguei" usa o `PUT`, que DEVOLVE o valor ao saldo — então a
// sequência "Paguei" → "Ainda não paguei" criava dinheiro que nunca existiu.
// O Extrato ainda tratava a linha paga como "já no saldo" e deixava de
// descontá-la: a projeção ficava alta pelo valor de cada baixa.
// Caso real: plano de saúde de R$ 1.700 numa conta manual (set/2026).
//
// ⚠️ E UMA OCORRÊNCIA PENDENTE NUNCA MAIS VOLTAVA A SER PAGA. Depois do "Ainda
// não paguei" a linha volta como prevista e mostra o botão "Paguei" — mas a
// rota achava a transação (pendente), respondia "já quitada" e não fazia nada.
//
// ⚠️ E ACEITAVA "PAGO" COM DATA NO FUTURO (06/11 marcado como pago em setembro).
// Pagamento que ainda não aconteceu não pode tirar dinheiro do saldo hoje —
// é a mesma regra do lançamento pelo painel.
//
// A aritmética de saldo é a do `PUT /api/transacoes/:id` (efeito = pago ?
// ±valor : 0), pra que "Paguei" e "Ainda não paguei" sejam exatamente inversos.
// =============================================================================
const supabase = require('../db/supabase');
const { ehPagamentoFatura } = require('./categorizar');
const { hojeSP } = require('./cicloFatura');
const { moedaBaseDoGrupo, normalizarMoeda } = require('./moeda');
const { buscarCobrancas } = require('./baixaPrevisao');
const { nomeConectado } = require('./contaConectada');
const { variasNoMes } = require('./frequenciaRecorrencia');
const { estadoDasVezes, resumoDasVezes, ehDia } = require('./vezesDoMes');

// Mesma comparação do `ilike('nome', …)` do PUT (sem curinga): só caixa. Casar
// por acento aqui e não lá faria a baixa debitar uma conta que o "Ainda não
// paguei" não acha pra devolver.
const mesmoNome = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

/** A linha mexe no saldo? Mesmo `especial` do PUT (transferência e fatura não). */
function mexeNoSaldo(t) {
  // Aporte de conta fixa (245): marcado só pra sair dos gastos; mexe no saldo.
  return !((t.transferencia === true && t.aporte_fixo !== true) || ehPagamentoFatura(t.categoria) || t.categoria === 'Transferências');
}

/**
 * A carteira que esta baixa debita — ou null quando não debita.
 *
 * ⚠️ OPEN FINANCE NUNCA: o saldo dessas contas é o do banco (regra de ouro).
 * ⚠️ MOEDA ESTRANGEIRA FICA DE FORA, conscientemente: o PUT devolve em reais e
 *    o saldo dessas contas é na moeda delas. Debitar aqui e devolver lá em
 *    unidades diferentes criaria a divergência que isto existe pra eliminar.
 *    Medido: 3 carteiras manuais estrangeiras, 2 contas fixas ativas nelas,
 *    nenhuma baixa pelo painel.
 */
function carteiraQueDebita(wallets, nome, base = 'BRL') {
  if (!nome) return null;
  const w = (wallets || []).find((x) => mesmoNome(x.nome, nome));
  if (!w || w.of_conta_id) return null;
  // ⚠️ "Estrangeira" é relativo à moeda BASE do grupo (migration 168): num grupo
  //    em dólar a conta em dólar debita, e a em real fica de fora.
  const b = normalizarMoeda(base);
  if (String(w.moeda || b).toUpperCase() !== b) return null;
  return w;
}

async function debitar(wallets, t, base) {
  if (!mexeNoSaldo(t)) return false;
  const w = carteiraQueDebita(wallets, t.carteira_nome, base);
  if (!w) return false;
  // Relê o saldo na hora: a lista de carteiras pode ter vindo antes de outra
  // escrita, e somar em cima de um número velho apagaria essa escrita.
  const { data: atual } = await supabase.from('wallets').select('id, saldo').eq('id', w.id).maybeSingle();
  if (!atual) return false;
  const mult = t.tipo === 'Gasto' ? -1 : 1;
  const { error } = await supabase.from('wallets')
    .update({ saldo: (Number(atual.saldo) || 0) + mult * (Number(t.valor) || 0) }).eq('id', w.id);
  return !error;
}

// Um ajuste (pular/adiar) daquela competência perde o sentido depois de
// quitada; deixá-lo lá faria a previsão reaparecer deslocada se a transação
// fosse apagada.
async function limparAjuste(recorrenciaId, competencia) {
  await supabase.from('previsao_ajustes')
    .delete().eq('recorrencia_id', recorrenciaId).eq('competencia', competencia)
    .then(() => {}, () => {});
}

/** Quantos dias ANTES do vencimento um pagamento ainda é "adiantado". */
const ADIANTADO_MAX_DIAS = 20;

/**
 * O lançamento é de um mês ANTERIOR ao desta ocorrência?
 *
 * Relato (Vander, 16/10/2026): "nem paguei estas contas e já apareceram como
 * pagas". A cobrança da Funerária de 16/09 (a de SETEMBRO) estava amarrada como
 * pagamento de OUTUBRO — 29 dias antes do vencimento de 15/10. O seletor
 * "Qual lançamento pagou isto?" mostra os meses vizinhos (de propósito: pagar
 * atrasado ou adiantado acontece), e o servidor aceitava qualquer data.
 *
 * ⚠️ SÓ O LADO "CEDO DEMAIS" É RECUSADO. Pagamento ATRASADO (data depois do
 * vencimento) continua valendo pra qualquer distância — é o "pagamento de
 * outubro quita a previsão de setembro" que a tela de pendências existe pra
 * fazer. E adiantado até 20 dias antes do vencimento também vale.
 * ⚠️ Só conta mensal (a de toda a base hoje, `frequencia` vazia = mensal):
 * semanal e anual têm outro ritmo e ficam como antes.
 */
function pagamentoDeOutroMes(rec, competencia, dataTx) {
  if (!rec || !/^\d{4}-\d{2}$/.test(String(competencia || '')) || !dataTx) return false;
  if (rec.frequencia && rec.frequencia !== 'mensal') return false;
  const dia = Number(rec.dia_vencimento);
  if (!(dia >= 1 && dia <= 31)) return false;
  const [a, m] = competencia.split('-').map(Number);
  const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
  const venc = Date.UTC(a, m - 1, Math.min(dia, ultimo));
  const d = String(dataTx).slice(0, 10);
  const tx = Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  if (!Number.isFinite(tx)) return false;
  // ⚠️ E num MÊS ANTERIOR ao da ocorrência. Medido na base: "Previdência" que
  // vence dia 30, paga em 02/10 pra outubro — 28 dias antes, mas no MESMO mês,
  // e é legítimo. O que se recusa é a cobrança do mês passado.
  if (d.slice(0, 7) >= competencia) return false;
  return (venc - tx) / 86400000 > ADIANTADO_MAX_DIAS;
}

/**
 * "O banco confirmou esta cobrança" → AMARRA a transação do extrato à
 * ocorrência. Mesma operação da baixa automática (`baixaPrevisao.js`).
 *
 * ⚠️ NÃO CRIA LINHA E NÃO MEXE EM SALDO. A cobrança do banco já é o pagamento
 * e já está no saldo (é do banco). O botão "Dar baixa" da sugestão chamava o
 * caminho de criar — gerava a duplicata que este fluxo existe pra eliminar, e
 * com o débito novo ainda tiraria o valor de uma conta manual por um pagamento
 * que saiu de outra.
 */
async function vincularTransacao(p) {
  const { grupoId, rec, competencia, transacao_id } = p;
  const { data: tx } = await supabase.from('transacoes')
    .select('id, recorrencia_id, competencia, data').eq('id', transacao_id).eq('grupo_id', grupoId).maybeSingle();
  if (!tx) return { status: 404, body: { erro: 'transacao nao encontrada' } };
  if (pagamentoDeOutroMes(rec, competencia, tx.data)) {
    // ⚠️ `erro` é o que a tela MOSTRA (lib/api.ts lê `erro` primeiro) — frase
    // pro cliente; o código fica em `codigo` pra quem precisar tratar.
    return { status: 409, body: {
      erro: 'Este lançamento é de mais de 20 dias antes do vencimento — parece ser o pagamento do mês anterior. Escolha o lançamento deste mês.',
      codigo: 'pagamento_de_outro_mes',
    } };
  }
  if (tx.recorrencia_id === rec.id && tx.competencia === competencia) {
    return { status: 200, body: { ok: true, id: tx.id, jaQuitada: true } };
  }
  if (tx.recorrencia_id) return { status: 409, body: { erro: 'transacao_ja_vinculada' } };

  // A ocorrência já foi resolvida por outra linha (outro toque, a baixa
  // automática): amarrar mais uma faria as duas contarem como o mesmo pagamento.
  //
  // ⚠️ MENOS A PREVISÃO PENDENTE lançada pela própria Sora (modo "prever" ou o
  // "Ainda não paguei"): ela não é pagamento, é a espera por este. Tratá-la como
  // "já quitada" respondia ok sem amarrar nada, e a conta seguia em aberto com a
  // cobrança solta ao lado. Agora ela sai depois que a cobrança assume o lugar.
  const { data: outras, error: errOutras } = await supabase.from('transacoes')
    .select('*').eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).eq('competencia', competencia);
  if (errOutras) return { status: 500, body: { erro: errOutras.message } };
  const soPrevisao = (t) => t.pago === false && !t.of_tx_id && !t.pluggy_tx_id && !t.dividida_com;
  const resolvida = (outras || []).find((t) => !soPrevisao(t));
  if (resolvida) return { status: 200, body: { ok: true, id: resolvida.id, jaQuitada: true } };

  // `is('recorrencia_id', null)` é a trava de corrida, igual à da baixa automática.
  const { data: amarradas, error } = await supabase.from('transacoes')
    .update({ recorrencia_id: rec.id, competencia })
    .eq('id', tx.id).eq('grupo_id', grupoId).is('recorrencia_id', null)
    .select('id');
  if (error) return { status: 500, body: { erro: error.message } };
  if (!amarradas || !amarradas.length) return { status: 409, body: { erro: 'transacao_ja_vinculada' } };
  // Só DEPOIS de amarrar. Os filtros são a trava: pendente e sem vínculo com o
  // banco nunca debitou saldo, então apagar não devolve nada a conta nenhuma.
  for (const p0 of outras || []) {
    const { error: errDel } = await supabase.from('transacoes').delete()
      .eq('id', p0.id).eq('grupo_id', grupoId).eq('pago', false).is('of_tx_id', null);
    if (errDel) console.warn('[quitacao] previsão pendente não saiu:', errDel.message);
  }
  await limparAjuste(rec.id, competencia);
  return { status: 200, body: { ok: true, id: tx.id, vinculada: true } };
}

/**
 * CONTA CONECTADA AO OPEN FINANCE (migration 241, pedido do dono 23/12/2026):
 * "marcar como paga" só marca o MÊS como pago. Não cria transação e não mexe em
 * saldo — quem registra o gasto é o banco. Criar a linha era a duplicata que o
 * card "Já chegou do banco" vivia juntando (Claude R$ 110 × R$ 113,85).
 *
 * ⚠️ Ordem: grava o ajuste ANTES de apagar a previsão pendente. Se a gravação
 * falhar (sem a 241), nada some e a resposta diz o que houve.
 */
async function pagoSemLancamento({ grupoId, rec, competencia, data, valor }) {
  const { data: linhas, error: e0 } = await supabase.from('transacoes')
    .select('id, pago, of_tx_id, pluggy_tx_id, dividida_com')
    .eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).eq('competencia', competencia);
  if (e0) return { status: 500, body: { erro: e0.message } };
  // Já resolvida por uma linha de verdade (cobrança amarrada, baixa antiga).
  const resolvida = (linhas || []).find((t) => t.pago || t.of_tx_id || t.pluggy_tx_id);
  if (resolvida) return { status: 200, body: { ok: true, id: resolvida.id, jaQuitada: true } };

  const { error } = await supabase.from('previsao_ajustes').upsert({
    grupo_id: grupoId, recorrencia_id: rec.id, competencia,
    status: 'pago', nova_data: data, novo_valor: valor,
  }, { onConflict: 'recorrencia_id,competencia' });
  if (error) {
    const faltaMigration = /check constraint|status_check/i.test(error.message || '');
    return { status: faltaMigration ? 409 : 500, body: faltaMigration
      ? { erro: 'Esta atualização ainda está sendo liberada. Tente de novo em instantes.', codigo: 'migration_241' }
      : { erro: error.message } };
  }
  // A previsão pendente que o cron criou antes: nunca debitou saldo (pendente e
  // sem vínculo com o banco), então apagar não devolve nada a conta nenhuma.
  for (const t of linhas || []) {
    if (t.pago || t.of_tx_id || t.pluggy_tx_id || t.dividida_com) continue;
    const { error: errDel } = await supabase.from('transacoes').delete()
      .eq('id', t.id).eq('grupo_id', grupoId).eq('pago', false).is('of_tx_id', null);
    if (errDel) console.warn('[quitacao] previsão pendente não saiu:', errDel.message);
  }
  return { status: 200, body: { ok: true, semLancamento: true } };
}

/**
 * Lê o que resolve as VEZES desta conta no mês (ver services/vezesDoMes.js):
 * as transações dela na competência e os ajustes por DIA daquele mês.
 */
async function lerVezes(grupoId, rec, competencia) {
  const [tx, aj] = await Promise.all([
    supabase.from('transacoes')
      .select('id, pago, valor, created_at, tipo, categoria, transferencia, carteira_nome, of_tx_id, pluggy_tx_id, dividida_com')
      .eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).eq('competencia', competencia),
    supabase.from('previsao_ajustes').select('competencia, status, novo_valor')
      .eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).like('competencia', `${competencia}%`),
  ]);
  if (tx.error) return { erro: tx.error.message };
  const transacoes = tx.data || [];
  const ajustes = aj.error ? [] : (aj.data || []);
  return { transacoes, ajustes, vezes: estadoDasVezes(rec, competencia, { transacoes, ajustes }) };
}

/**
 * "Paguei" numa conta que cai VÁRIAS vezes no mês (semanal, "a cada X dias").
 *
 * Quita UMA vez: a pedida em `p.ocorrencia` ('YYYY-MM-DD') ou, sem ela, a mais
 * antiga em aberto. Idempotente pela VEZ: dois toques mirando a mesma data
 * resolvem uma vez só (o 2º encontra a vez paga).
 */
async function quitarVez(p, ctx) {
  const { grupoId, userId, rec, competencia } = p;
  const { wallets, dataFinal, base } = ctx;
  const lido = await lerVezes(grupoId, rec, competencia);
  if (lido.erro) return { status: 500, body: { erro: lido.erro } };
  const proxima = resumoDasVezes(lido.vezes, rec.valor).proxima;
  let alvoDia = ehDia(p.ocorrencia) ? String(p.ocorrencia) : proxima;
  let vez = lido.vezes.find((v) => v.data === alvoDia);
  // ⚠️ PAGAMENTO OCUPA A VEZ MAIS ANTIGA EM ABERTO (é a regra de vezesDoMes).
  // Pedir uma vez POSTERIOR a outra ainda aberta quita a mais antiga — e a
  // resposta diz qual (`ocorrencia`). Sem isto a checagem de corrida, que
  // confere se a vez pedida ficou com a linha nova, apagaria o pagamento.
  if (vez && proxima && vez.estado !== 'paga' && vez.estado !== 'pulada' && alvoDia > proxima) {
    alvoDia = proxima;
    vez = lido.vezes.find((v) => v.data === alvoDia);
  }
  if (!alvoDia || !vez) {
    // Sem vez aberta: tudo pago (ou pulado) neste mês. Idempotente.
    if (!ehDia(p.ocorrencia)) return { status: 200, body: { ok: true, jaQuitada: true } };
    return { status: 400, body: { erro: 'ocorrencia_invalida', mensagem: 'Esta conta não cai nesse dia.' } };
  }
  if (vez.estado === 'paga') return { status: 200, body: { ok: true, id: vez.transacaoId, jaQuitada: true, ocorrencia: vez.data } };

  // Vez PULADA: desfazer o pulo primeiro (a tela oferece). Pagar direto aqui
  // cairia na vez mais antiga em aberto, que não é a que a pessoa pediu.
  if (vez.estado === 'pulada') {
    return { status: 409, body: { erro: 'vez_pulada', mensagem: 'Essa vez está pulada. Desfaça o pulo antes de marcar como paga.' } };
  }
  const valorFinal = Number(p.valor) > 0 ? Number(p.valor) : (vez.valor != null ? vez.valor : Number(rec.valor));

  // ── Conta conectada: só marca ESTA vez (ajuste do dia), sem transação ──────
  if (p.sem_conta !== true && nomeConectado(wallets, p.carteira_nome || rec.carteira || null)) {
    const { error } = await supabase.from('previsao_ajustes').upsert({
      grupo_id: grupoId, recorrencia_id: rec.id, competencia: vez.data,
      status: 'pago', nova_data: dataFinal, novo_valor: valorFinal,
    }, { onConflict: 'recorrencia_id,competencia' });
    if (error) return { status: 500, body: { erro: error.message } };
    // A previsão pendente que ocupava esta vez nunca debitou: sai.
    const pend = vez.estado === 'lancada' && lido.transacoes.find((x) => String(x.id) === vez.transacaoId);
    if (pend && !pend.of_tx_id && !pend.pluggy_tx_id && !pend.dividida_com) {
      await supabase.from('transacoes').delete().eq('id', pend.id).eq('grupo_id', grupoId).eq('pago', false).is('of_tx_id', null)
        .then(() => {}, () => {});
    }
    return { status: 200, body: { ok: true, semLancamento: true, ocorrencia: vez.data } };
  }

  const semConta = p.sem_conta === true;
  const escolhida = !semConta && p.carteira_nome && !mesmoNome(p.carteira_nome, rec.carteira || '') ? p.carteira_nome : null;
  if (escolhida && !(wallets || []).some((w) => mesmoNome(w.nome, escolhida))) {
    return { status: 400, body: { erro: 'conta_inexistente', mensagem: 'Essa conta não existe mais. Escolha outra.' } };
  }

  // ── A vez tem previsão PENDENTE: ela vira paga (trava no `.eq('pago', false)`).
  if (vez.estado === 'lancada' && vez.transacaoId) {
    const patch = { pago: true, data: dataFinal, valor: valorFinal };
    if (semConta) patch.carteira_nome = null;
    else if (escolhida) patch.carteira_nome = escolhida;
    const { data: viradas, error } = await supabase.from('transacoes').update(patch)
      .eq('id', vez.transacaoId).eq('pago', false)
      .select('id, tipo, valor, categoria, transferencia, carteira_nome');
    if (error) return { status: 500, body: { erro: error.message } };
    if (!viradas || !viradas.length) return { status: 200, body: { ok: true, id: vez.transacaoId, jaQuitada: true, ocorrencia: vez.data } };
    await debitar(wallets, viradas[0], base);
    return { status: 200, body: { ok: true, id: vez.transacaoId, reaberta: true, ocorrencia: vez.data } };
  }

  const linha = {
    grupo_id: grupoId, criado_por: userId, tipo: rec.tipo, valor: valorFinal,
    categoria: rec.categoria || null, observacao: rec.descricao || 'Conta fixa',
    carteira_nome: semConta ? null : (p.carteira_nome || rec.carteira || null),
    data: dataFinal, pago: true, recorrencia_id: rec.id, competencia,
  };
  const { data: nova, error } = await supabase.from('transacoes').insert(linha).select('id').single();
  if (error) return { status: 500, body: { erro: error.message } };

  // ⚠️ CORRIDA DE DOIS TOQUES: se, refeita a conta, a vez pedida não ficou com
  // ESTA linha (outro toque chegou antes), ela se desfaz sem debitar.
  const depois = await lerVezes(grupoId, rec, competencia);
  const minha = !depois.erro && depois.vezes.find((v) => v.data === vez.data);
  if (minha && minha.transacaoId !== String(nova.id)) {
    await supabase.from('transacoes').delete().eq('id', nova.id);
    return { status: 200, body: { ok: true, id: minha.transacaoId, jaQuitada: true, ocorrencia: vez.data } };
  }
  await debitar(wallets, linha, base);
  return { status: 200, body: { ok: true, id: nova.id, ocorrencia: vez.data } };
}

/**
 * Dá baixa numa ocorrência. Devolve `{ status, body }` pra rota responder.
 * @param {{ grupoId, userId, rec, competencia, data?, valor?, carteira_nome?, transacao_id?, hoje?, conferir? }} p
 *   `conferir`: antes de criar, pergunta se a cobrança já não chegou do banco (409).
 */
async function quitarOcorrencia(p) {
  if (p.transacao_id) return vincularTransacao(p);
  const hoje = p.hoje || hojeSP();
  if (p.data && String(p.data).slice(0, 10) > hoje) {
    return { status: 400, body: { erro: 'data_futura', mensagem: 'A data do pagamento não pode ser no futuro.' } };
  }
  const { grupoId, userId, rec, competencia } = p;
  const dataFinal = p.data || hoje;
  const valorFinal = Number(p.valor) > 0 ? Number(p.valor) : Number(rec.valor);

  const { data: wallets } = await supabase.from('wallets').select('*').eq('grupo_id', grupoId);

  // ── VÁRIAS VEZES NO MÊS (semanal, "a cada X dias"): quita UMA vez ─────────
  // ⚠️ A chave por mês daqui pra baixo faria o 1º "Paguei" valer pelo mês
  // inteiro e o 2º responder "já quitada".
  if (variasNoMes(rec)) {
    return quitarVez(p, { wallets, dataFinal, base: await moedaBaseDoGrupo(grupoId) });
  }

  // ── CONTA CONECTADA: só marca o mês (ver `pagoSemLancamento`) ─────────────
  // A conta é a que a pessoa escolheu no "marcar como paga" ou, sem escolha, a
  // da própria conta fixa. "Sem conta" e conta manual seguem criando a linha.
  if (p.sem_conta !== true && nomeConectado(wallets, p.carteira_nome || rec.carteira || null)) {
    return pagoSemLancamento({ grupoId, rec, competencia, data: dataFinal, valor: valorFinal });
  }

  // ── A COBRANÇA JÁ CHEGOU? ────────────────────────────────────────────────
  // ⚠️ SÓ COM `conferir`: a tela que sabe perguntar manda a marca. Sem ela (app
  // aberto antes do deploy, "não foi nenhuma destas") a baixa é a de sempre.
  if (p.conferir === true && (wallets || []).some((w) => w.of_conta_id)) {
    const { data: jaTem } = await supabase.from('transacoes').select('id, pago, of_tx_id')
      .eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).eq('competencia', competencia);
    // Já paga: não há o que perguntar, a idempotência logo abaixo responde.
    if (!(jaTem || []).some((t) => t.pago || t.of_tx_id)) {
      const candidatas = await buscarCobrancas(grupoId, rec, competencia, valorFinal);
      if (candidatas.length) {
        return { status: 409, body: {
          codigo: 'cobranca_ja_chegou',
          erro: 'O banco já trouxe uma cobrança que parece ser desta conta. Confira antes de marcar, para não contar duas vezes.',
          candidatas,
        } };
      }
    }
  }
  const base = await moedaBaseDoGrupo(grupoId);

  // ── DE ONDE SAIU O DINHEIRO (pedido do dono, nov/2026) ───────────────────
  //
  // Quem não tem Open Finance não conseguia dizer "paguei" sem que a Sora
  // descontasse da conta cadastrada na conta fixa — e às vezes o dinheiro
  // saiu de outro lugar (dinheiro vivo, conta que não está na Sora) ou a
  // pessoa só controla o saldo pelo extrato do banco.
  //
  //   · `sem_conta: true` → o pagamento é REGISTRADO (conta como despesa do
  //     mês, sai da previsão, o cron não lança de novo) mas NÃO mexe em saldo
  //     nenhum: `carteira_nome` fica nulo.
  //   · `carteira_nome` diferente da conta fixa → a pessoa escolheu outra
  //     conta. ⚠️ Ela TEM de existir no grupo: gravar um nome que não é
  //     carteira de ninguém cria a conta-fantasma (o lançamento some de todo
  //     filtro por conta). A conta da PRÓPRIA conta fixa segue sem conferência,
  //     exatamente como antes.
  const semConta = p.sem_conta === true;
  const escolhida = !semConta && p.carteira_nome && !mesmoNome(p.carteira_nome, rec.carteira || '')
    ? p.carteira_nome : null;
  if (escolhida && !(wallets || []).some((w) => mesmoNome(w.nome, escolhida))) {
    return { status: 400, body: { erro: 'conta_inexistente', mensagem: 'Essa conta não existe mais. Escolha outra.' } };
  }
  const carteiraFinal = semConta ? null : (p.carteira_nome || rec.carteira || null);

  // ⚠️ IDEMPOTENTE. Dois toques no botão (ou o retry de uma rede ruim) não
  // podem gerar dois pagamentos nem dois débitos.
  const { data: existentes } = await supabase.from('transacoes')
    .select('id, pago, tipo, valor, categoria, transferencia, carteira_nome, created_at')
    .eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).eq('competencia', competencia)
    .order('created_at', { ascending: true }).order('id', { ascending: true })
    .limit(1);

  if (existentes && existentes.length) {
    const t = existentes[0];
    if (t.pago) return { status: 200, body: { ok: true, id: t.id, jaQuitada: true } };

    // Pendente (ex.: "Ainda não paguei") → volta a ser paga. `.eq('pago', false)`
    // no update é a trava: só UM toque consegue virar a linha, e só ele debita.
    // Sem valor na chamada vale o da PRÓPRIA linha, não o da conta fixa: o
    // pendente de uma conta variável pode ter sido confirmado com outro valor.
    const valorReaberta = Number(p.valor) > 0 ? Number(p.valor) : Number(t.valor);
    // Sem conta (ou outra conta escolhida) vale também pra linha REABERTA: o
    // débito logo abaixo lê a conta da própria linha.
    const patch = { pago: true, data: dataFinal, valor: valorReaberta };
    if (semConta) patch.carteira_nome = null;
    else if (escolhida) patch.carteira_nome = escolhida;
    const { data: viradas, error } = await supabase.from('transacoes')
      .update(patch)
      .eq('id', t.id).eq('pago', false)
      .select('id, tipo, valor, categoria, transferencia, carteira_nome');
    if (error) return { status: 500, body: { erro: error.message } };
    if (!viradas || !viradas.length) return { status: 200, body: { ok: true, id: t.id, jaQuitada: true } };
    await debitar(wallets, viradas[0], base);
    await limparAjuste(rec.id, competencia);
    return { status: 200, body: { ok: true, id: t.id, reaberta: true } };
  }

  const linha = {
    grupo_id:       grupoId,
    criado_por:     userId,
    tipo:           rec.tipo,
    valor:          valorFinal,
    categoria:      rec.categoria || null,
    observacao:     rec.descricao || 'Conta fixa',
    carteira_nome:  carteiraFinal,
    // hojeSP(), nunca toISOString(): o segundo é UTC, e depois das 21h no Brasil
    // devolve o dia SEGUINTE — a quitação cairia na competência errada.
    data:           dataFinal,
    pago:           true,
    recorrencia_id: rec.id,
    competencia,
  };
  const { data: nova, error } = await supabase.from('transacoes').insert(linha).select('id').single();
  // ⚠️ LER O `error`: insert sem conferir responde 200 com null e a tela fecha
  // achando que salvou (bug das migrations 121 e 147).
  if (error) return { status: 500, body: { erro: error.message } };

  // ⚠️ CORRIDA DE DOIS TOQUES. A consulta acima não é atômica e não há índice
  // único na tabela: dois toques simultâneos passariam os dois e debitariam em
  // dobro. Quem não for a PRIMEIRA linha da ocorrência se desfaz, sem debitar.
  const { data: todas } = await supabase.from('transacoes')
    .select('id').eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).eq('competencia', competencia)
    .order('created_at', { ascending: true }).order('id', { ascending: true });
  if (todas && todas.length > 1 && todas[0].id !== nova.id) {
    await supabase.from('transacoes').delete().eq('id', nova.id);
    return { status: 200, body: { ok: true, id: todas[0].id, jaQuitada: true } };
  }

  await debitar(wallets, linha, base);
  await limparAjuste(rec.id, competencia);
  return { status: 200, body: { ok: true, id: nova.id } };
}

module.exports = { quitarOcorrencia, carteiraQueDebita, mexeNoSaldo, pagamentoDeOutroMes, ADIANTADO_MAX_DIAS, pagoSemLancamento, lerVezes };
