// =============================================================================
// Handler de pendentes — processa respostas a perguntas que a Sora fez antes.
//
// Tipos de pendente:
//   - 'escolher_conta'    → user responde "1", "Nubank" pra indicar a conta
//                           da transação criada sem destino
//   - 'marcar_principal'  → user responde "sim/não" pra marcar a conta como
//                           padrão futura
//   - 'criar_conta'       → user manda "nubank 1000" pra criar 1ª conta
//                           e migrar a transação temp pra ela
//
// Retorna `true` se conseguiu processar (e a mensagem NÃO deve continuar
// pra IA), `false` caso contrário.
// =============================================================================

const supabase = require('../db/supabase');
const { ehPagamentoFatura } = require('../services/categorizar');
const { enviarTexto } = require('../services/mensageiro');
const { criarPendente, removerPendente } = require('../services/pendentes');
// Conta do Open Finance nunca tem saldo ajustado à mão (regra de ouro).
const { moverSaldo, gravarSaldo, avisoContaDoBanco } = require('../services/saldoCarteira');
// Conta em moeda estrangeira (migration 144): mover uma transação de conta
// pode mudar a MOEDA dela — ver `moverCarteira`.
const {
  normalizarMoeda: normalizarMoedaMv,
  taxasParaBase: taxasParaBaseMv,
  moedaBaseDoGrupo: moedaBaseMv,
  camposTransacao: camposTransacaoMv,
  formatar: fmtMoedaMv,
} = require('../services/moeda');

const TIPOS_CONTA = ['Corrente', 'Poupança', 'Vale Alimentação', 'Dinheiro'];
const BANDEIRAS   = ['Visa', 'Mastercard', 'Elo', 'Amex', 'Hipercard'];

// Próximo campo a perguntar pra criar_cartao
function proximoCampoCartao(faltam, atual) {
  const idx = faltam.indexOf(atual);
  return faltam[idx + 1] || null;
}

const PERGUNTAS_CARTAO = {
  limite:         '💰 Qual o *limite total* do cartão?',
  dia_fechamento: '📅 Em qual *dia fecha a fatura*? (1 a 28)',
  dia_vencimento: '📅 E qual *dia vence*? (1 a 28)',
  bandeira:       '💳 Qual a *bandeira*?\n1️⃣ Visa  2️⃣ Mastercard  3️⃣ Elo  4️⃣ Amex  5️⃣ Hipercard\nOu responda *pular* se não quiser informar.',
};

// Move uma transação de uma carteira pra outra, reajustando saldos.
async function moverCarteira(txId, novaCarteiraNome, grupoId) {
  const { data: tx } = await supabase
    .from('transacoes').select('*').eq('id', txId).single();
  if (!tx) return { ok: false, conversao: null };

  // ── A CONTA NOVA PODE TER OUTRA MOEDA ───────────────────────────────────
  //
  // ⚠️ A REGRA DA CASA É "o valor está na moeda DA CONTA". Quando a Sora não
  // sabe de qual conta foi, ela salva em "Dinheiro" (real) e PERGUNTA; se a
  // resposta for uma conta em coroa, o número que a pessoa falou passa a ser
  // coroa — senão a linha fica gravada como R$ 200 onde ela quis dizer
  // 200 kr (~R$ 110), inflando o gasto dela em 82%.
  //
  // O ponto de ENTRADA já convertia (handlers/transacoes.js); o valor é que
  // não era seguido até o fim da máquina de estados — e este é justamente o
  // caminho mais comum de quem tem várias contas.
  //
  // ⚠️ REINTERPRETA, não converte: 200 vira 200 kr, não R$ 200 em coroa. O
  // que a pessoa digitou é um NÚMERO; a conta é que diz de que moeda ele é.
  // Por isso o saldo das duas carteiras anda pelo MESMO nativo.
  const nativo = Number(tx.valor_moeda ?? tx.valor) || 0;

  const { data: walletDestino } = await supabase.from('wallets')
    .select('*').eq('grupo_id', grupoId).ilike('nome', novaCarteiraNome).maybeSingle();
  // ⚠️ `tx.moeda` NULL significa "na base do grupo", não "em real" (migration
  // 168). E conta de destino que não existe está na base também.
  const baseMv    = await moedaBaseMv(grupoId);
  const moedaNova = walletDestino ? normalizarMoedaMv(walletDestino.moeda) : baseMv;
  const tabelaMv  = await taxasParaBaseMv([moedaNova], baseMv);
  const campos    = camposTransacaoMv(nativo, moedaNova, tabelaMv, baseMv);
  // Só vale avisar quando a moeda REALMENTE mudou de lado.
  const moedaAntiga = tx.moeda ? normalizarMoedaMv(tx.moeda) : baseMv;
  const mudouMoeda = moedaAntiga !== moedaNova;

  // Pendente (pago:false) nunca saiu do saldo: trocar de conta não mexe em saldo.
  const mult = tx.pago === false ? 0 : tx.tipo === 'Gasto' ? -1 : 1;

  // Reverte saldo da carteira antiga
  const { data: walletAntiga } = await supabase
    .from('wallets').select('id, saldo, of_conta_id')
    .eq('grupo_id', grupoId).ilike('nome', tx.carteira_nome).single();
  if (walletAntiga) {
    // ⚠️ NATIVO: é por ele que o saldo andou na entrada (o BRL fica só na
    // transação). Estornar o BRL aqui deixaria a conta antiga errada.
    await moverSaldo(walletAntiga, -(nativo * mult));
  }

  // Aplica saldo na nova
  const { data: walletNova } = await supabase
    .from('wallets').select('id, saldo, of_conta_id')
    .eq('grupo_id', grupoId).ilike('nome', novaCarteiraNome).single();
  if (walletNova) {
    await moverSaldo(walletNova, nativo * mult);
  } else {
    // ⚠️ A CARTEIRA DE DESTINO NÃO EXISTE — E ISSO NÃO PODE SER IGNORADO.
    //
    // Antes daqui saía direto pro update do `carteira_nome` logo abaixo: o
    // saldo não era ajustado em lugar nenhum (não há carteira) e a transação
    // passava a apontar pra um nome que não é wallet de ninguém. É a
    // CONTA-FANTASMA do CLAUDE.md: a linha continua no banco, mas não pertence
    // a conta nenhuma — não mexe em saldo, não aparece no extrato da conta e
    // some de qualquer filtro por conta. Pro usuário, "o lançamento não
    // sincronizou" (relato real de 02/09/2026: 2 de 4 transações órfãs).
    //
    // O gêmeo desta função (`handlers/transacoes.js`, fluxo "muda a conta da
    // última transação") já criava a carteira nesse caso. Aqui não criava —
    // eram duas metades da mesma regra, e só uma estava certa.
    const tipo = /crédito|credito/i.test(novaCarteiraNome) ? 'Crédito'
               : /carteira|dinheiro|cash/i.test(novaCarteiraNome) ? 'Dinheiro'
               : 'Corrente';
    const { error: eCria } = await supabase.from('wallets').upsert({
      grupo_id: grupoId,
      nome:     novaCarteiraNome,
      tipo,
      saldo:    nativo * mult,
    }, { onConflict: 'grupo_id,nome' });

    // ⚠️ E O ERRO É LIDO. Se nem criar deu certo, a transação FICA na carteira
    // antiga (que é real): renomeá-la pra um nome órfão seria trocar um dado
    // certo por um quebrado.
    //
    // ⚠️ Mas sair aqui exige DESFAZER o estorno feito lá em cima. O bloco
    // anterior já tirou o valor da carteira antiga, contando que a transação
    // sairia dela — como ela não vai mais sair, o saldo precisa voltar ao que
    // era (`walletAntiga.saldo` é justamente o valor de ANTES do estorno).
    // Sem isso, a falha deixaria o saldo da conta antiga errado, que é um
    // estrago maior do que simplesmente não mover.
    if (eCria) {
      console.error('[moverCarteira] não consegui criar a carteira de destino:', eCria.message);
      if (walletAntiga) await gravarSaldo(walletAntiga, walletAntiga.saldo);
      return { ok: false, conversao: null };
    }
  }

  // ⚠️ Grava os campos de moeda SEMPRE — inclusive como null quando o destino
  // é em real. Sem limpar, uma transação vinda de conta em coroa ficaria
  // marcada NOK dentro de uma conta em real.
  const patch = {
    carteira_nome: novaCarteiraNome,
    valor:         campos.valor,          // SEMPRE na base do grupo
    moeda:         campos.moeda,
    valor_moeda:   campos.valor_moeda,
    taxa_brl:      campos.taxa_brl,
  };
  const { error: eUpd } = await supabase.from('transacoes').update(patch).eq('id', txId);
  // Sem a migration 144 as colunas não existem: move do mesmo jeito, só sem
  // registrar a moeda. Perder o movimento seria pior que perder o rótulo.
  if (eUpd) {
    await supabase.from('transacoes')
      .update({ carteira_nome: novaCarteiraNome, valor: campos.valor }).eq('id', txId);
  }

  // ── O "DINHEIRO" ERA SÓ UM DEPÓSITO TEMPORÁRIO: some depois de esvaziar ──
  //
  // Relato de cliente (set/2026): "não consigo remover a conta dinheiro". Ele
  // apagava e ela voltava. Não era a exclusão — era a RECRIAÇÃO.
  //
  // Quem tem várias contas e nenhuma padrão cai no "Caso 5" do
  // `handlers/transacoes.js`: a Sora grava o lançamento em "Dinheiro" só pra
  // ter onde pousar, PERGUNTA de qual conta foi, e move ao responder. Só que o
  // pouso criava a carteira de verdade (o upsert de lá) e ela ficava na tela
  // pra sempre. Medido na conta dele: 6 contas e `wallet_padrao_id` nulo — ou
  // seja, TODO lançamento sem conta citada a ressuscitava.
  //
  // ⚠️ Não dá pra simplesmente parar de criar a carteira no pouso: a transação
  // ficaria apontando pra um nome que não é wallet de ninguém enquanto a
  // pergunta não é respondida — a CONTA-FANTASMA que o CLAUDE.md documenta, e
  // que fica pra sempre se a pessoa nunca responder. Por isso a limpeza é AQUI,
  // depois de a transação sair em segurança.
  //
  // ⚠️ As três condições são estreitas de propósito. Quem usa "Dinheiro" como
  // conta de verdade tem lançamento nela ou saldo, e nunca é tocado; e se for a
  // ÚNICA conta, apagá-la deixaria a pessoa sem nenhuma.
  if (walletAntiga && /^dinheiro$/i.test(String(tx.carteira_nome || '').trim())) {
    try {
      const { count: restantes } = await supabase.from('transacoes')
        .select('id', { count: 'exact', head: true })
        .eq('grupo_id', grupoId).ilike('carteira_nome', 'Dinheiro');
      const { count: outras } = await supabase.from('wallets')
        .select('id', { count: 'exact', head: true })
        .eq('grupo_id', grupoId).neq('id', walletAntiga.id);
      const { data: atual } = await supabase.from('wallets')
        .select('saldo').eq('id', walletAntiga.id).maybeSingle();

      if ((restantes || 0) === 0 && (outras || 0) > 0 && Math.abs(Number(atual?.saldo) || 0) < 0.01) {
        await supabase.from('wallets').delete().eq('id', walletAntiga.id).eq('grupo_id', grupoId);
      }
    } catch (e) {
      // Falhar aqui não pode desfazer a movimentação, que já deu certo.
      console.warn('[moverCarteira] limpeza do Dinheiro temporário:', e.message);
    }
  }

  return {
    ok: true,
    // Conta do banco: a resposta explica por que o saldo não andou.
    contaDoBanco: !!(walletDestino && walletDestino.of_conta_id),
    // O que a resposta do WhatsApp precisa pra explicar a mudança.
    conversao: mudouMoeda && campos.moeda
      ? { texto: `${fmtMoedaMv(campos.valor_moeda, campos.moeda)} (≈ ${fmtMoedaMv(campos.valor, baseMv)})` }
      : null,
  };
}

/**
 * Tenta resolver uma pendente com base na mensagem do usuário.
 * Retorna true se resolveu (ou consumiu a mensagem), false se a mensagem
 * não tem relação com a pendente (aí o webhook segue normalmente).
 */
async function resolverPendente(pendente, mensagem, ctx) {
  const { phone, grupoId, user } = ctx;
  // Dinheiro na moeda do GRUPO (Fase 3); cartão e conta, na moeda deles.
  const base = await moedaBaseMv(grupoId);
  const fmt = (v) => fmtMoedaMv(v, base);
  const msg = (mensagem || '').trim();
  const lower = msg.toLowerCase();

  // ─── DETETIVE WATSON: escolher e apagar a cópia duplicada ──────
  if (pendente.tipo_pergunta === 'escolher_duplicada'
      || pendente.tipo_pergunta === 'confirmar_exclusao_dup') {
    const { resolverDuplicada } = require('./duplicadas');
    return resolverDuplicada(pendente, msg, phone);
  }

  // ─── ROLAR FATURA (rollover do cartão, migration 096) ──────────
  // ── "Qual dia vence?" do PAGAR DEPOIS (handlers/transacoes.js) ──────────
  // Resposta com dia → lança como conta a pagar; "já paguei" → lança como
  // gasto pago comum; "cancela" → não lança. Outra coisa → segue o fluxo.
  if (pendente.tipo_pergunta === 'vencimento_pagar_depois') {
    const { respostaDoDia } = require('../services/pagarDepois');
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const r = respostaDoDia(msg, hoje);
    if (!r) return false;
    await removerPendente(pendente.id);
    if (r.cancelar) {
      await enviarTexto(phone, '👍 Tudo bem, não anotei essa compra.');
      return true;
    }
    const { data: dados, mensagem: msgOriginal } = pendente.contexto || {};
    if (!dados) {
      await enviarTexto(phone, '⚠️ Não achei mais essa compra. Me manda de novo, por favor.');
      return true;
    }
    const extra = r.jaPago ? { jaPago: true } : { pagarDepois: { vencimento: r.vencimento } };
    await require('./transacoes')({ ...dados, ...extra }, { phone, grupoId, user, mensagem: msgOriginal || '' });
    return true;
  }

  if (pendente.tipo_pergunta === 'rolar_fatura') {
    const { rollover_id, cartao_nome } = pendente.contexto || {};
    // ⚠️ Passar a fatura pra frente é ESCOLHA da pessoa (nov/2026) — não existe
    // mais rolagem automática. A regra é a mesma do painel (`rolarFatura`):
    // valor recalculado agora, só fatura vencida, um toque = um rollover.
    if (/^(s|sim|pode|passa(r)?|rola(r)?|isso|claro|quero|ok|beleza|manda|confirmo|👍)/i.test(lower)) {
      try {
        const { rolarFatura } = require('../services/faturaRollover');
        const { data: row } = await supabase.from('fatura_rollover')
          .select('grupo_id, cartao_id, competencia, user_id').eq('id', rollover_id).maybeSingle();
        const { data: cartao } = row
          ? await supabase.from('wallets')
            .select('id, nome, of_conta_id, dia_fechamento, dia_vencimento, ciclos_anteriores, fechamento_dia_proxima').eq('id', row.cartao_id).maybeSingle()
          : { data: null };
        await removerPendente(pendente.id);
        if (!row || !cartao) {
          await enviarTexto(phone, '⚠️ Não encontrei mais essa fatura. Confira em Cartões, no painel.');
          return true;
        }
        const r = await rolarFatura({ grupoId: row.grupo_id, cartao, competencia: row.competencia, userId: row.user_id });
        const nome = cartao.nome || cartao_nome || 'cartão';
        if (!r.ok) {
          await enviarTexto(phone, r.codigo === 'quitada'
            ? `✅ A fatura do ${nome} já está paga — não há o que passar pra próxima.`
            : `⚠️ Não consegui passar agora: ${r.erro}`);
        } else if (r.jaRolado) {
          await enviarTexto(phone, `✅ Essa fatura do ${nome} já tinha sido passada pra próxima.`);
        } else {
          await enviarTexto(phone,
            `✅ Pronto! Passei ${fmt(r.valor)} pra próxima fatura do ${nome}.\n\n` +
            `_Se o banco cobrou juros, lance como um gasto nesse cartão._`);
        }
      } catch (e) {
        await removerPendente(pendente.id);
        await enviarTexto(phone, `⚠️ Não consegui passar agora: ${e.message}`);
      }
      return true;
    }
    if (/^(n|n[ãa]o|nao|depois|espera|ainda|vou pagar|deixa)/i.test(lower)) {
      await removerPendente(pendente.id);
      await enviarTexto(phone, '👍 Beleza. Ela fica como *atrasada* no painel até você registrar o pagamento.');
      return true;
    }
    return false; // não bate — deixa a mensagem seguir (pode ser outra coisa)
  }

  // ─── PARCELAMENTO: já pagou a 1ª parcela? (migration 097 / sem cartão) ──
  if (pendente.tipo_pergunta === 'parcelamento_primeira') {
    const { divida_id, titulo, valor_parcela, parcelas_total } = pendente.contexto || {};
    if (/^(s|sim|paguei|já|ja|paga|foi|isso|claro|ok)/i.test(lower)) {
      try {
        // Marca a 1ª parcela como paga: registra o pagamento + incrementa contador.
        await supabase.from('divida_pagamentos').insert({
          divida_id, user_id: user?.id, numero_parcela: 1,
          valor: valor_parcela || 0, tipo: 'parcela',
          data_pagamento: new Date().toISOString().slice(0, 10),
        });
        await supabase.from('dividas').update({ parcelas_pagas: 1 }).eq('id', divida_id);
      } catch { /* noop */ }
      await removerPendente(pendente.id);
      await enviarTexto(phone, `✅ Anotei a *1ª parcela* de ${titulo || 'parcelamento'} como paga. Faltam ${Math.max(0, (parcelas_total || 1) - 1)}.`);
      return true;
    }
    if (/^(n|n[ãa]o|nao|ainda n|nada|zero)/i.test(lower)) {
      await removerPendente(pendente.id);
      await enviarTexto(phone, '👍 Beleza, deixei todas as parcelas em aberto. Vou te lembrar no vencimento.');
      return true;
    }
    return false; // não bate — deixa a mensagem seguir
  }

  // ─── ESCOLHER O CARTÃO DE UMA COMPRA PARCELADA ─────────────────
  //
  // A pessoa disse "comprei 50 em roupas em 2x" sem citar cartão, ou citou um
  // nome que não é cartão. A compra INTEIRA fica no contexto, então aqui ela só
  // precisa dizer o cartão — nada de repetir a frase.
  //
  // ⚠️ Não usa `resolverCarteiraReal` de propósito: as opções já são a lista
  // FECHADA de cartões que a Sora mostrou, e o fuzzy dele poderia eleger um
  // cartão fora dela. O que não bate com a lista não é escolha — e a mensagem
  // segue o fluxo normal (pode ser um gasto novo, não a resposta).
  if (pendente.tipo_pergunta === 'escolher_cartao_parcelado') {
    const opcoes = pendente.contexto?.opcoes || [];
    const compra = pendente.contexto?.compra;
    if (!compra || !opcoes.length) { await removerPendente(pendente.id); return false; }

    const semAcento = (s) => String(s || '').toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
    const alvo = semAcento(msg);

    let escolhido = null;
    const n = parseInt(msg, 10);
    if (!isNaN(n) && n >= 1 && n <= opcoes.length) {
      escolhido = opcoes[n - 1];
    } else {
      escolhido = opcoes.find((o) => semAcento(o) === alvo)
        || opcoes.find((o) => semAcento(o).includes(alvo) || alvo.includes(semAcento(o)));
    }
    if (!escolhido) return false;   // não é resposta à pergunta — deixa seguir

    await removerPendente(pendente.id);
    // Reentra no MESMO handler, agora com o cartão preenchido: existe um
    // caminho só pra criar parcelamento, então a regra de valor, data e
    // centavos não é duplicada aqui.
    const handleParcelas = require('./parcelas');
    await handleParcelas({ ...compra, carteira: escolhido }, ctx);
    return true;
  }

  // ─── TIPO 1: ESCOLHER_CONTA ────────────────────────────────────
  if (pendente.tipo_pergunta === 'escolher_conta') {
    const opcoes = pendente.contexto?.opcoes || [];
    let escolhida = null;

    // Tenta interpretar como número (1, 2, 3...)
    const num = parseInt(msg, 10);
    if (!isNaN(num) && num >= 1 && num <= opcoes.length) {
      escolhida = opcoes[num - 1];
    } else {
      // Ou como nome (case-insensitive, match parcial)
      escolhida = opcoes.find((o) =>
        o.nome.toLowerCase() === lower ||
        o.nome.toLowerCase().includes(lower) ||
        lower.includes(o.nome.toLowerCase())
      );
    }

    if (!escolhida) {
      // Mensagem não bate com nenhuma conta — pode ser um novo gasto, deixa seguir
      return false;
    }

    let movida = null;
    const txId = pendente.contexto?.transacao_id;
    if (txId) {
      movida = await moverCarteira(txId, escolhida.nome, grupoId);
    }
    await removerPendente(pendente.id);

    await enviarTexto(phone,
      `✅ Atualizei pra *${escolhida.nome}*!\n` +
      // ⚠️ Dizer o valor novo NÃO é detalhe: ela acabou de ver "Anotei
      // R$ 200,00" e o número mudou. Calado, isso parece erro.
      (movida?.conversao
        ? `💱 Essa conta é em outra moeda, então lancei ${movida.conversao.texto}.\n`
        : '') +
      (movida?.contaDoBanco ? `${avisoContaDoBanco(escolhida.nome)}\n` : '') +
      `\n` +
      `⭐ Quer marcar *${escolhida.nome}* como sua conta principal?\n` +
      `Assim eu uso ela automaticamente quando você não disser o banco.\n\n` +
      `Responde *sim* ou *não*.`
    );

    // Cria pendente seguinte (marcar_principal)
    if (user?.id) {
      await criarPendente({
        userId: user.id,
        tipoPergunta: 'marcar_principal',
        contexto: { wallet_id: escolhida.id, wallet_nome: escolhida.nome },
      });
    }
    return true;
  }

  // ─── PAGAR PARCELA: ESCOLHER CONTA ─────────────────────────────
  if (pendente.tipo_pergunta === 'pagar_parcela_conta') {
    const opcoes = pendente.contexto?.opcoes || [];
    const ids    = pendente.contexto?.ids || [];
    const termo  = pendente.contexto?.termo || 'compra';
    let escolhida = null;

    const num = parseInt(msg, 10);
    if (!isNaN(num) && num >= 1 && num <= opcoes.length) {
      escolhida = opcoes[num - 1];
    } else {
      escolhida = opcoes.find((o) =>
        o.nome.toLowerCase() === lower ||
        o.nome.toLowerCase().includes(lower) ||
        lower.includes(o.nome.toLowerCase())
      );
    }
    if (!escolhida) return false; // não bate com conta — deixa seguir

    // Soma só as ainda em aberto e marca como pagas
    const { data: parcelas } = await supabase.from('transacoes')
      .select('id, valor, pago').eq('grupo_id', grupoId).in('id', ids);
    const emAberto = (parcelas || []).filter(p => p.pago === false);
    const total = emAberto.reduce((s, p) => s + (p.valor || 0), 0);

    if (emAberto.length) {
      await supabase.from('transacoes').update({ pago: true }).in('id', emAberto.map(p => p.id));
      // Debita o saldo da conta escolhida
      const { data: conta } = await supabase.from('wallets')
        .select('id, saldo, of_conta_id').eq('id', escolhida.id).maybeSingle();
      if (conta) await moverSaldo(conta, -total);
    }
    await removerPendente(pendente.id);
    const ehFatura = pendente.contexto?.modo === 'fatura';
    await enviarTexto(phone, ehFatura
      ? `✅ *Fatura paga!*\n💸 ${fmt(total)} debitado de *${escolhida.nome}* · limite do cartão liberado.`
      : `✅ Antecipei *${emAberto.length}* parcela(s) de *"${termo}"*.\n` +
        `💸 ${fmt(total)} debitado de *${escolhida.nome}* · limite do cartão liberado.`
    );
    return true;
  }

  // ─── DESCONTAR_DESTINO: descontar aporte/pagamento de uma conta ─
  if (pendente.tipo_pergunta === 'descontar_destino') {
    const opcoes = pendente.contexto?.opcoes || [];
    const { valor, categoria, observacao } = pendente.contexto || {};

    // Negativa → deixa só o registro
    if (/^(n|n[ãa]o|nao quero|deixa|depois|tanto faz|nem)$/i.test(lower)) {
      await removerPendente(pendente.id);
      await enviarTexto(phone, '👍 Beleza, deixei só o registro — não descontei de nenhuma conta.');
      return true;
    }

    const num = parseInt(msg, 10);

    // "Pago por outra pessoa" (só quando permiteExterno, ex.: fatura): registra
    // sem descontar de conta nenhuma. É a opção nº (opcoes.length + 1) ou texto.
    const permiteExterno = !!pendente.contexto?.permiteExterno;
    const externoNum = opcoes.length + 1;
    const pediuExterno = permiteExterno && (
      (!isNaN(num) && num === externoNum) ||
      /(outra pessoa|outra conta|algu[eé]m|alguem|terceiro|externo|amigo|esposa|marido|namorad|\bpai\b|m[ãa]e|filho|por fora|nao ?fui eu|não ?fui eu)/i.test(lower)
    );
    if (pediuExterno) {
      let tx = null;
      try {
        const { registrarFaturaExterna } = require('../services/contaDebito');
        const r = await registrarFaturaExterna({
          grupoId, valor,
          observacao: `${observacao || 'Fatura'} — paga por outra pessoa`,
          userId: user?.id,
        });
        tx = r?.tx;
      } catch (e) { /* tolerante */ }
      const { cartao_id, competencia } = pendente.contexto || {};
      if (cartao_id && competencia) {
        try {
          await supabase.from('pagamentos_fatura').insert({
            grupo_id: grupoId, user_id: user?.id, cartao_id, competencia,
            valor: Number(valor) || 0, transacao_id: tx?.id || null,
          });
        } catch { /* tolerante à migration 096 */ }
      }
      await removerPendente(pendente.id);
      await enviarTexto(phone,
        `✅ Anotei que *${fmt(Number(valor || 0))}* foi *pago por outra pessoa*. ` +
        `Não descontei de nenhuma conta — só registrei nas suas transações 📊`);
      return true;
    }

    // Escolha por número ou nome
    let escolhida = null;
    if (!isNaN(num) && num >= 1 && num <= opcoes.length) escolhida = opcoes[num - 1];
    else escolhida = opcoes.find((o) =>
      o.nome.toLowerCase() === lower ||
      o.nome.toLowerCase().includes(lower) ||
      lower.includes(o.nome.toLowerCase()));
    if (!escolhida) return false; // não bate com conta — deixa seguir

    let debito = null;
    try {
      const { debitarConta } = require('../services/contaDebito');
      debito = await debitarConta({ grupoId, walletId: escolhida.id, valor, categoria, observacao, userId: user?.id });
    } catch (e) {
      await removerPendente(pendente.id);
      await enviarTexto(phone, `⚠️ Não consegui descontar de *${escolhida.nome}*: ${e.message}`);
      return true;
    }
    // Pagamento de FATURA (contexto com cartao_id): registra pagamentos_fatura
    // pra o painel refletir o "restante" (igual ao pagamento pelo painel).
    const { cartao_id, competencia } = pendente.contexto || {};
    if (cartao_id && competencia) {
      try {
        await supabase.from('pagamentos_fatura').insert({
          grupo_id: grupoId, user_id: user?.id, cartao_id, competencia,
          valor: Number(valor) || 0, transacao_id: debito?.tx?.id || null,
        });
      } catch { /* tolerante à migration 096 */ }
    }
    await removerPendente(pendente.id);
    const ehFatura = ehPagamentoFatura(categoria);
    await enviarTexto(phone,
      (ehFatura
        ? `✅ *Pagamento da fatura registrado!* Debitei *${fmt(Number(valor || 0))}* de *${escolhida.nome}*.`
        : `✅ Descontei *${fmt(Number(valor || 0))}* de *${escolhida.nome}*.`) +
      `\nJá aparece nas suas transações 📊`);
    return true;
  }

  // ─── TIPO 2: MARCAR_PRINCIPAL ──────────────────────────────────
  if (pendente.tipo_pergunta === 'marcar_principal') {
    const positivo = /^(s(im)?|y|yes|claro|marca|pode|positivo|aham|uhum|ok)$/i.test(lower);
    const negativo = /^(n(ao|ão)?|nope|negativo|deixa|tanto faz)$/i.test(lower);

    if (positivo) {
      const walletId = pendente.contexto?.wallet_id;
      const walletNome = pendente.contexto?.wallet_nome;
      if (walletId && user?.id) {
        await supabase.from('users')
          .update({ wallet_padrao_id: walletId })
          .eq('id', user.id);
      }
      await removerPendente(pendente.id);
      await enviarTexto(phone,
        `✅ *${walletNome}* agora é sua conta principal.\n\n` +
        `Da próxima vez é só falar o gasto que eu sei de onde tirar 😉`
      );
      return true;
    }
    if (negativo) {
      await removerPendente(pendente.id);
      await enviarTexto(phone,
        `Beleza. Vou continuar perguntando quando você não disser a conta.\n` +
        `Pode mudar isso quando quiser em forsora.com/contas-bancarias.`
      );
      return true;
    }
    // Resposta não interpretada — deixa pendente expirar e segue normal
    return false;
  }

  // ─── TIPO: TIPO_CONTA (mudar tipo após criar conta corrente default) ─
  if (pendente.tipo_pergunta === 'tipo_conta') {
    let novoTipo = null;
    if (/^poup/i.test(lower))                     novoTipo = 'Poupança';
    else if (/^(va|vale|alelo|sodexo|ticket|refei)/i.test(lower)) novoTipo = 'Vale Alimentação';
    else if (/^(dinheiro|carteira|cash)/i.test(lower)) novoTipo = 'Dinheiro';
    else if (/^corrente/i.test(lower))            novoTipo = 'Corrente';

    if (!novoTipo) return false; // não é resposta — deixa seguir

    const walletId = pendente.contexto?.wallet_id;
    const walletNome = pendente.contexto?.wallet_nome;
    if (walletId) {
      await supabase.from('wallets').update({ tipo: novoTipo }).eq('id', walletId);
    }
    await removerPendente(pendente.id);
    await enviarTexto(phone,
      `✓ Atualizei *${walletNome}* pra *${novoTipo}*.`
    );
    return true;
  }

  // ─── TIPO: CRIAR_CARTAO (wizard sequencial de cartão) ──────────
  if (pendente.tipo_pergunta === 'criar_cartao') {
    const { wallet_id, wallet_nome, faltam, campo_atual } = pendente.contexto || {};
    if (!wallet_id || !campo_atual) return false;

    let valorCampo = null;

    // Parse da resposta conforme o campo
    if (campo_atual === 'limite') {
      const num = parseFloat(msg.replace(/[^\d.,]/g, '').replace(/\./g, '').replace(',', '.'));
      if (isNaN(num) || num <= 0) {
        await enviarTexto(phone, `❌ Não entendi o valor. Tenta de novo (ex: 5000):`);
        return true; // consome a mensagem mas mantém a pendente
      }
      valorCampo = num;
    } else if (campo_atual === 'dia_fechamento' || campo_atual === 'dia_vencimento') {
      const dia = parseInt(msg.replace(/[^\d]/g, ''), 10);
      if (isNaN(dia) || dia < 1 || dia > 28) {
        await enviarTexto(phone, `❌ Dia inválido. Use um número de 1 a 28:`);
        return true;
      }
      valorCampo = dia;
    } else if (campo_atual === 'bandeira') {
      if (/^(pular|pula|skip|n)/i.test(lower)) {
        valorCampo = null; // pular bandeira
      } else {
        const num = parseInt(lower, 10);
        if (!isNaN(num) && num >= 1 && num <= BANDEIRAS.length) {
          valorCampo = BANDEIRAS[num - 1];
        } else {
          const match = BANDEIRAS.find((b) => b.toLowerCase() === lower);
          if (match) valorCampo = match;
          else {
            await enviarTexto(phone, `❌ Bandeira não reconhecida. Responde 1-5 ou nome (visa/mastercard/elo/amex/hipercard), ou *pular*.`);
            return true;
          }
        }
      }
    }

    // Aplica a atualização no banco
    if (valorCampo !== null) {
      await supabase.from('wallets').update({ [campo_atual]: valorCampo }).eq('id', wallet_id);
    }

    // Próximo campo ou fim
    const proximo = proximoCampoCartao(faltam, campo_atual);

    if (proximo) {
      // Atualiza a pendente
      await supabase.from('transacoes_pendentes')
        .update({ contexto: { ...pendente.contexto, campo_atual: proximo } })
        .eq('id', pendente.id);

      await enviarTexto(phone, PERGUNTAS_CARTAO[proximo]);
      return true;
    }

    // Fim do wizard — busca dados completos e confirma
    const { data: cartao } = await supabase.from('wallets')
      .select('nome, limite, dia_fechamento, dia_vencimento, ciclos_anteriores, fechamento_dia_proxima, bandeira, of_conta_id')
      .eq('id', wallet_id).single();

    await removerPendente(pendente.id);

    if (!cartao) {
      await enviarTexto(phone, `✅ Cartão *${wallet_nome}* configurado!`);
      return true;
    }

    const linhas = [`💳 *Cartão configurado!*`, ''];
    linhas.push(`🏦 ${cartao.nome}`);
    if (cartao.bandeira)      linhas.push(`💳 Bandeira: ${cartao.bandeira}`);
    if (cartao.limite)        linhas.push(`💰 Limite: ${fmtMoedaMv(cartao.limite, cartao.moeda || base)}`);
    if (cartao.dia_fechamento && cartao.dia_vencimento) {
      linhas.push(`📅 Fecha dia ${cartao.dia_fechamento} · Vence dia ${cartao.dia_vencimento}`);
    }

    await enviarTexto(phone, linhas.join('\n'));
    return true;
  }

  // ─── TIPO 3: CRIAR_CONTA ───────────────────────────────────────
  if (pendente.tipo_pergunta === 'criar_conta') {
    // Tenta detectar formato "nome valor" (ex: "nubank 1000", "carteira 50")
    const match = msg.match(/^([a-zA-ZÀ-ÿ\s]+?)\s+([\d.,]+)$/);
    if (!match) return false; // não é resposta — segue normal

    const nome = match[1].trim();
    const saldo = parseFloat(match[2].replace(/\./g, '').replace(',', '.')) || 0;

    // Cria a wallet
    const tipoConta = nome.toLowerCase().includes('crédito') ? 'Crédito'
                    : nome.toLowerCase().includes('carteira') ? 'Dinheiro'
                    : 'Corrente';

    const { data: novaWallet } = await supabase.from('wallets').insert({
      grupo_id: grupoId,
      nome,
      tipo: tipoConta,
      saldo,
    }).select().single();

    if (!novaWallet) {
      await enviarTexto(phone, '❌ Não consegui criar a conta. Tenta de novo ou usa o painel.');
      return true;
    }

    // Move a transação temporária pra essa conta
    const txId = pendente.contexto?.transacao_id;
    if (txId) {
      await moverCarteira(txId, nome, grupoId);
    }

    // Marca como padrão (é a primeira conta)
    if (user?.id) {
      await supabase.from('users')
        .update({ wallet_padrao_id: novaWallet.id })
        .eq('id', user.id);
    }

    await removerPendente(pendente.id);
    await enviarTexto(phone,
      `✅ Conta *${nome}* criada com saldo ${fmt(saldo)}!\n` +
      `✓ Movi a transação anterior pra essa conta\n` +
      `⭐ Definida como sua conta principal\n\n` +
      `Pode mandar seus próximos gastos normalmente — eu já sei de onde tirar 😉`
    );
    return true;
  }

  return false;
}

// `moverCarteira` exportada só pro eval da moeda base (evals/moedaBase.eval.js).
module.exports = { resolverPendente, moverCarteira };
