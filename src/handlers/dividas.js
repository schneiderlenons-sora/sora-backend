const supabase = require('../db/supabase');
const { enviarTexto } = require('../services/mensageiro');
const { oferecerDesconto } = require('../services/descontoConta');
const { criarPendente } = require('../services/pendentes');
// Categoria da dívida (198). Lida à parte e tolerante: a busca da dívida aqui
// pede colunas fixas, e pôr `categoria` nela quebraria tudo antes da migration.
const { categoriaDoPagamento, lerCategoriaDivida } = require('../services/categoriaDivida');

// Dinheiro na moeda do GRUPO (Fase 3) — o `fmt` nasce dentro do handler.
const { formatadorDoGrupo } = require('../services/moeda');
// Parcelamento manual pago a mais/a menos: o saldo conta o VALOR pago (a mesma
// regra do painel). Dívida do Open Finance fica de fora — ver saldoDivida.js.
const { usaValorPago, ajustePorDivida, saldoDaDivida, proximaParcela, saldoInformado, saldoDepoisDoPagamento } = require('../services/saldoDivida');
// Planilha de parcelas importada do PDF do banco (migration 224).
const { estadoDoCronograma, patchDoEstado } = require('../services/cronogramaDivida');
const ajusteDe = async (d) => {
  if (!usaValorPago(d)) return 0;
  try { return (await ajustePorDivida([d], { supabase }))[d.id] || 0; } catch { return 0; }
};
const cap =s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;

const TIPO_LABEL = {
  emprestimo:      'Empréstimo',
  financiamento:   'Financiamento',
  crediario:       'Crediário',
  parcelamento:    'Parcelamento',
  cartao_rotativo: 'Cartão rotativo',
  cheque_especial: 'Cheque especial',
  consignado:      'Consignado',
  fies:            'FIES',
  outro:           'Outro',
};

// Detecta tipo pelo texto da mensagem (ajuda em "criar divida emprestimo banco x ...")
function detectarTipo(msg) {
  const m = (msg || '').toLowerCase();
  if (m.includes('financiamento'))     return 'financiamento';
  if (m.includes('crediario') || m.includes('crediário')) return 'crediario';
  if (m.includes('consignado'))        return 'consignado';
  if (m.includes('fies'))              return 'fies';
  if (m.includes('rotativo'))          return 'cartao_rotativo';
  if (m.includes('cheque especial'))   return 'cheque_especial';
  if (m.includes('emprestimo') || m.includes('empréstimo')) return 'emprestimo';
  return 'emprestimo';
}

// Busca dívidas ativas por nome parcial (titulo OU credor)
async function encontrarDivida(grupoId, termo) {
  const t = (termo || '').trim();
  if (!t) return [];
  const { data } = await supabase.from('dividas')
    // ⚠️ NÃO `select('*')`. `dividas.imagem_url` guarda a FOTO em base64 direto
    // na coluna (até ~130 KB por linha) — a resposta aqui é só texto no
    // WhatsApp, então baixar a imagem do banco pra Render é puro desperdício
    // de egress, em TODA mensagem que cita uma dívida pelo nome.
    .select('id, titulo, credor, tipo, of_id, saldo_devedor, valor_total, valor_parcela, parcelas_pagas, parcelas_total, status')
    .eq('grupo_id', grupoId)
    .in('status', ['ativa', 'em_atraso'])
    .or(`titulo.ilike.%${t}%,credor.ilike.%${t}%`);
  return data || [];
}

module.exports = async function handleDividas(data, ctx) {
  const { phone, grupoId, user } = ctx;
  const fmt = await formatadorDoGrupo(grupoId);

  // ── CRIAR DÍVIDA ───────────────────────────────────────────────
  if (data.acao === 'criar_divida') {
    const { titulo, credor, valor_total, parcelas_total, dia_vencimento, tipo, taxa_juros } = data;
    if (!titulo || !valor_total) {
      await enviarTexto(phone,
        '❌ Faltou informação. Exemplo:\n' +
        '"criar divida emprestimo nubank 5000 em 10x dia 15"'
      );
      return;
    }
    const vp = parcelas_total ? parseFloat(valor_total) / parseInt(parcelas_total, 10) : null;
    const ehParcelamento = tipo === 'parcelamento';
    // Parcelamento SEM dia de vencimento → usa o dia de hoje (senão não há
    // lembrete). O usuário pode mudar depois. Dívida comum mantém null.
    const diaVenc = dia_vencimento ? parseInt(dia_vencimento, 10)
      : (ehParcelamento ? new Date().getDate() : null);
    const linha = {
      grupo_id:       grupoId,
      criado_por:     user.id,
      titulo:         titulo.trim(),
      credor:         credor?.trim() || null,
      tipo:           tipo || 'emprestimo',
      valor_total:    parseFloat(valor_total),
      valor_parcela:  vp,
      parcelas_total: parcelas_total ? parseInt(parcelas_total, 10) : null,
      parcelas_pagas: 0,
      taxa_juros:     taxa_juros ? parseFloat(taxa_juros) : null,
      dia_vencimento: diaVenc,
      data_inicio:    new Date().toISOString().slice(0, 10),
      status:         'ativa',
    };
    let { data: nova, error } = await supabase.from('dividas').insert(linha).select().single();
    // Fallback: se o CHECK ainda não conhece 'parcelamento' (migration 097 não
    // rodou), cria como 'outro' pra não travar o usuário.
    if (error && /dividas_tipo_check/i.test(error.message || '')) {
      ({ data: nova, error } = await supabase.from('dividas').insert({ ...linha, tipo: 'outro' }).select().single());
    }
    if (error) { await enviarTexto(phone, `❌ Erro ao criar dívida: ${error.message}`); return; }

    const partes = [
      ehParcelamento ? `✅ *Parcelamento cadastrado!*` : `✅ *Dívida cadastrada!*`,
      ``,
      `📌 ${nova.titulo}`,
      `🏷️ ${TIPO_LABEL[nova.tipo] || nova.tipo}`,
      `💵 Total: ${fmt(nova.valor_total)}`,
    ];
    if (nova.parcelas_total) partes.push(`📊 ${nova.parcelas_total}x de ${fmt(nova.valor_parcela)}`);
    if (nova.dia_vencimento) partes.push(`📅 Vencimento: todo dia ${nova.dia_vencimento}`);
    partes.push('', '🔔 Lembretes ativos. Para desligar: *cancelar lembrete ' + nova.titulo + '*');

    // Parcelamento: pergunta se a 1ª parcela já foi paga (pra anotar no painel).
    if (ehParcelamento && nova.parcelas_total) {
      partes.push('', `Você já pagou a *1ª parcela*? Responda *sim* ou *não*.`);
      await enviarTexto(phone, partes.join('\n'));
      try {
        await criarPendente({
          userId: user.id, tipoPergunta: 'parcelamento_primeira',
          contexto: { divida_id: nova.id, titulo: nova.titulo, valor_parcela: nova.valor_parcela, parcelas_total: nova.parcelas_total },
          expiresInMin: 60 * 12,
        });
      } catch { /* noop */ }
      return;
    }

    await enviarTexto(phone, partes.join('\n'));
    return;
  }

  // ── LISTAR DÍVIDAS ─────────────────────────────────────────────
  if (data.acao === 'listar_dividas') {
    // ⚠️ SEM GRUPO NÃO HÁ LISTA. Consultar sem o filtro devolve a base inteira.
    if (!grupoId) {
      await enviarTexto(phone, '✨ Você não tem dívidas ativas. Continue assim!');
      return;
    }
    const { data: dividas } = await supabase.from('dividas')
      // ⚠️ Mesmo motivo de `encontrarDivida`: a lista é só texto, e
      // `imagem_url` chegaria a ~1,5 MB por chamada nos grupos que têm foto
      // cadastrada em várias dívidas.
      .select('id, titulo, credor, tipo, of_id, saldo_devedor, valor_parcela, valor_total, parcelas_total, parcelas_pagas, dia_vencimento, lembretes_ativos')
      // ⚠️ O FILTRO DE GRUPO. Ele sumiu no commit c97c271 (06/09/2026), que só
      // queria trocar o `select('*')` por colunas estreitas e levou o
      // `.eq('grupo_id')` junto: o "minhas dívidas" passou a listar as dívidas
      // de TODOS os clientes (relato: "140 dívidas ativas"). Travado em
      // `eval:dividas-escopo`.
      .eq('grupo_id', grupoId)
      .in('status', ['ativa', 'em_atraso'])
      .order('dia_vencimento', { ascending: true });

    if (!dividas?.length) {
      await enviarTexto(phone, '✨ Você não tem dívidas ativas. Continue assim!');
      return;
    }

    let totalDevido = 0;
    let ajustes = {};
    try { ajustes = await ajustePorDivida(dividas, { supabase }); } catch { /* conta de sempre */ }
    const linhas = dividas.map(d => {
      const restantes = Math.max(0, (d.parcelas_total || 0) - (d.parcelas_pagas || 0));
      // Saldo informado pela pessoa (dívida manual) vale primeiro. ⚠️ Só ele:
      // o saldo do Open Finance aqui segue a conta de sempre (decisão à parte).
      const saldo = saldoInformado(d) ? Number(d.saldo_devedor)
        : ajustes[d.id] && usaValorPago(d)
          ? saldoDaDivida(d, ajustes[d.id])
          : restantes * (d.valor_parcela || 0) || d.valor_total;
      totalDevido += saldo;
      const sino = d.lembretes_ativos ? '🔔' : '🔕';
      const venc = d.dia_vencimento ? ` · dia ${d.dia_vencimento}` : '';
      const prog = d.parcelas_total ? ` · ${d.parcelas_pagas}/${d.parcelas_total}` : '';
      return `${sino} *${d.titulo}* — ${fmt(saldo)}${prog}${venc}`;
    });

    await enviarTexto(phone,
      `📋 *Suas dívidas ativas* (${dividas.length})\n\n` +
      linhas.join('\n') +
      `\n\n💰 *Total devido:* ${fmt(totalDevido)}\n\n` +
      `Para pagar: *pagar divida [nome] [valor]*`
    );
    return;
  }

  // ── PAGAR DÍVIDA ───────────────────────────────────────────────
  if (data.acao === 'pagar_divida') {
    const { termo, valor, tipo } = data;
    const matches = await encontrarDivida(grupoId, termo);

    if (matches.length === 0) {
      await enviarTexto(phone, `❌ Não encontrei dívida com *"${termo}"*. Use *minhas dividas* para listar.`);
      return;
    }
    if (matches.length > 1) {
      const lista = matches.map(d => `• ${d.titulo}${d.credor ? ` (${d.credor})` : ''}`).join('\n');
      await enviarTexto(phone, `🤔 Encontrei mais de uma dívida com *"${termo}"*:\n\n${lista}\n\nSeja mais específico no nome.`);
      return;
    }

    const divida = matches[0];
    // Sem valor: a próxima parcela — num parcelamento pago a mais, o que sobrou.
    const ajusteAntes = await ajusteDe(divida);
    const v = parseFloat(valor) || proximaParcela(divida, ajusteAntes);
    if (!v || v <= 0) {
      await enviarTexto(phone, `❌ Informe o valor. Ex: "pagar divida ${divida.titulo} 250"`);
      return;
    }

    const tipoPg = tipo || 'parcela';
    const novasPagas = (divida.parcelas_pagas || 0) + (tipoPg === 'juros_atraso' ? 0 : 1);
    const total = divida.parcelas_total || 0;
    // Parcelamento manual: pagou o total antes de a contagem fechar → quitada.
    // (O ajuste novo = o de antes + o que este pagamento difere da parcela.)
    const ajusteDepois = usaValorPago(divida) && tipoPg !== 'juros_atraso'
      ? ajusteAntes + (v - (Number(divida.valor_parcela) || 0)) : ajusteAntes;
    const depois = { ...divida, parcelas_pagas: novasPagas };
    const quitouPeloValor = usaValorPago(divida) && novasPagas < total && !!ajusteDepois
      && saldoDaDivida(depois, ajusteDepois) <= 0.009;
    const quitada = (total > 0 && novasPagas >= total) || quitouPeloValor;
    // Saldo informado pela pessoa: cai na proporção das parcelas (saldoDivida.js).
    // Com a planilha do banco importada, quem diz saldo, valor e data é ela.
    const daPlanilha = novasPagas > (divida.parcelas_pagas || 0)
      ? patchDoEstado(await estadoDoCronograma(divida, novasPagas, { supabase, semMarcador: true })) : {};
    const novoSaldo = daPlanilha.saldo_devedor ?? saldoDepoisDoPagamento(divida, novasPagas);

    await supabase.from('divida_pagamentos').insert({
      divida_id:      divida.id,
      user_id:        user.id,
      numero_parcela: tipoPg === 'juros_atraso' ? null : novasPagas,
      valor:          v,
      tipo:           tipoPg,
      data_pagamento: new Date().toISOString().slice(0, 10),
    });

    await supabase.from('dividas').update({
      parcelas_pagas: novasPagas,
      status:         quitada ? 'quitada' : divida.status,
      data_quitacao:  quitada ? new Date().toISOString().slice(0, 10) : null,
      ...(novoSaldo != null ? { saldo_devedor: novoSaldo } : {}),
      ...daPlanilha,
      updated_at:     new Date().toISOString(),
    }).eq('id', divida.id);

    if (quitada) {
      await enviarTexto(phone,
        `🎉 *DÍVIDA QUITADA!* 🎉\n\n` +
        `✅ *${divida.titulo}* foi 100% paga.\n` +
        `Parabéns pela disciplina! 💪`
      );
    } else {
      const restantes = total > 0 ? total - novasPagas : null;
      const saldo = restantes == null ? null
        : novoSaldo != null ? novoSaldo
        : saldoInformado(divida) ? Number(divida.saldo_devedor)
        : (ajusteDepois && usaValorPago(divida)) ? saldoDaDivida(depois, ajusteDepois)
          : restantes * (divida.valor_parcela || 0);
      const partes = [
        `✅ *Pagamento registrado*`,
        ``,
        `📌 ${divida.titulo}`,
        `💵 Valor pago: ${fmt(v)} (${cap(tipoPg.replace('_', ' '))})`,
      ];
      if (total > 0) partes.push(`📊 Progresso: ${novasPagas}/${total}`);
      if (saldo != null) partes.push(`💰 Saldo devedor: ${fmt(saldo)}`);
      await enviarTexto(phone, partes.join('\n'));
    }
    // Pergunta se quer descontar de uma conta (cria a transação de saída)
    const catPg = categoriaDoPagamento({ categoria: await lerCategoriaDivida(supabase, divida.id) });
    await oferecerDesconto({ user, phone, grupoId, valor: v, categoria: catPg, observacao: `Pagamento: ${divida.titulo}` });
    return;
  }

  // ── QUITAR DÍVIDA INTEIRA ──────────────────────────────────────
  if (data.acao === 'quitar_divida') {
    const matches = await encontrarDivida(grupoId, data.termo);
    if (matches.length === 0) {
      await enviarTexto(phone, `❌ Não encontrei dívida com *"${data.termo}"*.`);
      return;
    }
    if (matches.length > 1) {
      const lista = matches.map(d => `• ${d.titulo}`).join('\n');
      await enviarTexto(phone, `🤔 Mais de uma dívida com *"${data.termo}"*:\n${lista}\n\nSeja mais específico.`);
      return;
    }
    const divida = matches[0];
    const restantes = Math.max(0, (divida.parcelas_total || 0) - (divida.parcelas_pagas || 0));
    const ajusteQ = restantes > 0 ? await ajusteDe(divida) : 0;
    const valorQuitacao = parseFloat(data.valor)
      || (saldoInformado(divida) ? Number(divida.saldo_devedor) : null)
      || (ajusteQ ? saldoDaDivida(divida, ajusteQ) : (restantes * (divida.valor_parcela || 0)));

    await supabase.from('divida_pagamentos').insert({
      divida_id:      divida.id,
      user_id:        user.id,
      valor:          valorQuitacao,
      tipo:           'quitacao',
      data_pagamento: new Date().toISOString().slice(0, 10),
      observacao:     'Quitação via WhatsApp',
    });

    await supabase.from('dividas').update({
      parcelas_pagas: divida.parcelas_total || divida.parcelas_pagas,
      status:         'quitada',
      data_quitacao:  new Date().toISOString().slice(0, 10),
      updated_at:     new Date().toISOString(),
    }).eq('id', divida.id);

    await enviarTexto(phone,
      `🎉 *DÍVIDA QUITADA!*\n\n` +
      `✅ ${divida.titulo} — ${fmt(valorQuitacao)}\n` +
      `Você está livre dessa! 🙌`
    );
    const catQt = categoriaDoPagamento({ categoria: await lerCategoriaDivida(supabase, divida.id) });
    await oferecerDesconto({ user, phone, grupoId, valor: valorQuitacao, categoria: catQt, observacao: `Quitação: ${divida.titulo}` });
    return;
  }

  // ── CANCELAR LEMBRETE (uma divida especifica OU todas) ─────────
  if (data.acao === 'cancelar_lembrete_divida') {
    // Sem termo → desliga TODOS lembretes de dividas do usuario
    if (!data.termo || /^(tudo|todos|todas)$/i.test(data.termo.trim())) {
      await supabase.from('users').update({ lembretes_dividas: false }).eq('phone', phone);
      await enviarTexto(phone,
        `🔕 *Lembretes de dívidas desativados.*\n\n` +
        `Você não receberá mais avisos de vencimento.\n` +
        `Para reativar: *ativar lembretes dividas*`
      );
      return;
    }
    const matches = await encontrarDivida(grupoId, data.termo);
    if (matches.length === 0) {
      await enviarTexto(phone, `❌ Não encontrei dívida com *"${data.termo}"*.`);
      return;
    }
    if (matches.length > 1) {
      const lista = matches.map(d => `• ${d.titulo}`).join('\n');
      await enviarTexto(phone, `🤔 Mais de uma dívida:\n${lista}\n\nSeja mais específico.`);
      return;
    }
    await supabase.from('dividas').update({ lembretes_ativos: false }).eq('id', matches[0].id);
    await enviarTexto(phone,
      `🔕 Lembretes desativados para *${matches[0].titulo}*.\n` +
      `Para reativar: *ativar lembrete ${matches[0].titulo}*`
    );
    return;
  }

  // ── REATIVAR LEMBRETE ──────────────────────────────────────────
  if (data.acao === 'ativar_lembrete_divida') {
    if (!data.termo || /^(tudo|todos|todas|dividas)$/i.test(data.termo.trim())) {
      await supabase.from('users').update({ lembretes_dividas: true }).eq('phone', phone);
      await enviarTexto(phone, `🔔 *Lembretes de dívidas reativados.*`);
      return;
    }
    const matches = await encontrarDivida(grupoId, data.termo);
    if (matches.length === 0) {
      await enviarTexto(phone, `❌ Não encontrei dívida com *"${data.termo}"*.`);
      return;
    }
    if (matches.length > 1) {
      const lista = matches.map(d => `• ${d.titulo}`).join('\n');
      await enviarTexto(phone, `🤔 Mais de uma dívida:\n${lista}\n\nSeja mais específico.`);
      return;
    }
    await supabase.from('dividas').update({ lembretes_ativos: true }).eq('id', matches[0].id);
    await enviarTexto(phone, `🔔 Lembretes reativados para *${matches[0].titulo}*.`);
    return;
  }
};

module.exports.detectarTipo = detectarTipo;
