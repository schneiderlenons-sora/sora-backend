const supabase = require('../db/supabase');
// Conta em moeda estrangeira (migrations 144/160): o valor confirmado está na
// moeda da CONTA, e o saldo dela também.
const {
  normalizarMoeda: normalizarMoedaRec,
  taxasParaBase: taxasParaBaseRec,
  moedaBaseDoGrupo: moedaBaseRec,
  camposTransacao: camposTransacaoRec,
  formatar: fmtMoedaRec,
} = require('../services/moeda');
const { enviarTexto } = require('../services/mensageiro');
// Conta do Open Finance nunca tem saldo ajustado à mão (regra de ouro).
const { moverSaldo } = require('../services/saldoCarteira');

const norm = (s) => (s || '').toString().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const semPrefixo = (obs) => (obs || '').replace(/^\[previsto\]\s*/i, '').trim();

// Insert tolerante a coluna criado_por ausente (pré-migration 052): tenta com
// o dono; se a coluna ainda não existe, refaz sem ela (não quebra a criação).
async function inserirComDono(tabela, base, donoId) {
  const { error } = await supabase.from(tabela).insert({ ...base, criado_por: donoId || null });
  if (error) await supabase.from(tabela).insert(base);
}

const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/**
 * Lista as contas/receitas fixas do mês — "quais meus gastos fixos desse mês?".
 *
 * Separa em JÁ PASSOU × AINDA VEM pelo dia de hoje: é o que a pergunta quer
 * saber de verdade (quanto ainda vai sair do bolso este mês).
 *
 * ⚠️ Data por `hojeSP()`, nunca `new Date().toISOString()` — este é UTC, e
 * depois das 21h no Brasil o dia já virou; a conta do dia seguinte apareceria
 * como "já passou". Mesma regra do resto do sistema.
 */
// ⚠️ RECEITA FIXA É GRAVADA COMO 'Recebimento' — o mesmo `tipo` das transações.
// O interpretador, a IA e a Central falam em `filtro: 'Receita'`, e este handler
// consultava `tipo = 'Receita'`, que NÃO EXISTE na base (medido: 0 linhas; 129
// receitas fixas ativas em 59 grupos são 'Recebimento'). "Quais minhas receitas
// fixas?" respondia "nenhuma" pra todo mundo, e a listagem geral mostrava as
// receitas com ícone de gasto e fora do "entra R$ X". O contrato externo
// ('Receita') fica; a tradução é aqui. 'Receita' segue aceito na leitura.
const TIPO_NO_BANCO = { Gasto: 'Gasto', Receita: 'Recebimento' };
const ehReceitaFixa = (tipo) => tipo === 'Recebimento' || tipo === 'Receita';

async function listarRecorrencias(data, ctx) {
  const { phone, grupoId } = ctx;
  const filtro = data.filtro === 'Gasto' || data.filtro === 'Receita' ? data.filtro : null;
  const tipoBanco = filtro ? TIPO_NO_BANCO[filtro] : null;

  const cols = 'tipo, categoria, valor, dia_vencimento, descricao';
  let q = supabase.from('recorrencias').select(`${cols}, valor_variavel`)
    .eq('grupo_id', grupoId).eq('ativa', true);
  if (tipoBanco) q = q.eq('tipo', tipoBanco);
  let { data: rows, error } = await q.order('dia_vencimento', { ascending: true });
  // Migration 066 (valor_variavel) pendente → refaz sem ela em vez de quebrar.
  if (error) {
    let q2 = supabase.from('recorrencias').select(cols)
      .eq('grupo_id', grupoId).eq('ativa', true);
    if (tipoBanco) q2 = q2.eq('tipo', tipoBanco);
    ({ data: rows } = await q2.order('dia_vencimento', { ascending: true }));
  }
  const lista = rows || [];

  if (!lista.length) {
    const nada = filtro === 'Gasto' ? 'nenhum gasto fixo cadastrado'
      : filtro === 'Receita' ? 'nenhuma receita fixa cadastrada'
      : 'nenhuma recorrência cadastrada';
    await enviarTexto(phone,
      `🔁 Você não tem ${nada}.\n\nPra criar, é só mandar: *todo mês 1000 aluguel dia 5* 📌`);
    return;
  }

  const { hojeSP } = require('../services/cicloFatura');
  const hoje = parseInt(hojeSP().slice(8, 10), 10);

  const linha = (r) => {
    const dia = r.dia_vencimento ? `dia ${String(r.dia_vencimento).padStart(2, '0')}` : 'sem dia';
    // Conta de valor variável não tem valor fixo — exibir um número seria mentir.
    const valor = r.valor_variavel ? '_valor varia_' : brl(r.valor);
    const icone = ehReceitaFixa(r.tipo) ? '💰' : '💸';
    return `${icone} *${valor}* · ${String(r.descricao || r.categoria || 'Sem descrição').slice(0, 34)} — ${dia}`;
  };

  const passou = lista.filter((r) => r.dia_vencimento && r.dia_vencimento < hoje);
  const vem    = lista.filter((r) => !r.dia_vencimento || r.dia_vencimento >= hoje);

  // Só soma valor FIXO — variável entra como contagem, não como número inventado.
  const somar = (tipo) => lista
    .filter((r) => (tipo === 'Receita' ? ehReceitaFixa(r.tipo) : r.tipo === tipo) && !r.valor_variavel)
    .reduce((s, r) => s + (Number(r.valor) || 0), 0);
  const variaveis = lista.filter((r) => r.valor_variavel).length;

  const titulo = filtro === 'Gasto' ? '💸 *Seus gastos fixos do mês*'
    : filtro === 'Receita' ? '💰 *Suas receitas fixas do mês*'
    : '🔁 *Suas recorrências do mês*';
  const partes = [titulo];

  if (vem.length)    partes.push(`\n*Ainda vem (do dia ${hoje} em diante)*\n${vem.map(linha).join('\n')}`);
  if (passou.length) partes.push(`\n*Já passou neste mês*\n${passou.map(linha).join('\n')}`);

  const totGasto = somar('Gasto');
  const totRec   = somar('Receita');
  const resumo = [];
  if (totGasto > 0 && filtro !== 'Receita') resumo.push(`sai ${brl(totGasto)}`);
  if (totRec   > 0 && filtro !== 'Gasto')   resumo.push(`entra ${brl(totRec)}`);
  if (resumo.length) {
    partes.push(`\n📊 Todo mês ${resumo.join(' e ')}`
      + (variaveis ? `, mais ${variaveis} conta${variaveis > 1 ? 's' : ''} de valor variável.` : '.'));
  }
  // Sobra líquida só faz sentido quando os DOIS lados aparecem.
  if (!filtro && totGasto > 0 && totRec > 0) {
    const sobra = totRec - totGasto;
    partes.push(sobra >= 0
      ? `Sobram ${brl(sobra)} depois das fixas.`
      : `⚠️ As fixas passam das receitas em ${brl(Math.abs(sobra))}.`);
  }

  await enviarTexto(phone, partes.join('\n'));
}

module.exports = async function handleRecorrencias(data, ctx) {
  const { phone, grupoId, user } = ctx;
  // Dinheiro na moeda do GRUPO (Fase 3).
  const baseDoGrupo = await moedaBaseRec(grupoId);
  const fmtGrupo = (v) => fmtMoedaRec(v, baseDoGrupo);

  if (data.acao === 'listar_recorrencias') return listarRecorrencias(data, ctx);

  // ── CONFIRMAR PREVISTO (conta variável) ────────────────────────────────
  // "confirmar luz 243" → acha o lançamento PREVISTO/pendente da conta variável,
  // grava o valor real, marca como pago e debita/credita a carteira.
  if (data.acao === 'confirmar_previsto') {
    const termo = (data.termo || '').trim();
    const valor = parseFloat(data.valor);

    const { data: previstos } = await supabase.from('transacoes')
      .select('id, id_curto, tipo, valor, observacao, carteira_nome, recorrencia_id, competencia, of_tx_id')
      .eq('grupo_id', grupoId).eq('pago', false)
      .ilike('observacao', '[Previsto]%')
      .order('data', { ascending: false });
    const lista = previstos || [];

    if (!lista.length) {
      await enviarTexto(phone, '🔎 Você não tem contas *previstas* em aberto pra confirmar agora.');
      return;
    }

    const listar = () => lista.map((t) => `• ${semPrefixo(t.observacao)} — \`${t.id_curto}\``).join('\n');

    // Match por ID (6 alfanum) ou por descrição.
    let alvo = null;
    if (/^[a-z0-9]{6}$/i.test(termo)) {
      alvo = lista.find((t) => (t.id_curto || '').toLowerCase() === termo.toLowerCase());
    }
    if (!alvo) {
      const tn = norm(termo);
      const cands = lista.filter((t) => {
        const d = norm(semPrefixo(t.observacao));
        return d && (d.includes(tn) || tn.includes(d));
      });
      if (cands.length === 1) alvo = cands[0];
      else if (cands.length > 1) {
        await enviarTexto(phone,
          `Achei mais de uma conta prevista com *"${termo}"*. Confirma pelo ID:\n` +
          cands.map((t) => `• ${semPrefixo(t.observacao)} — \`${t.id_curto}\``).join('\n') +
          `\n\nEx.: *confirmar ${cands[0].id_curto} ${isNaN(valor) ? '243' : valor.toFixed(2).replace('.', ',')}*`);
        return;
      }
    }

    if (!alvo) {
      await enviarTexto(phone,
        `🔎 Não achei a conta prevista *"${termo}"* em aberto.\n\nSuas previstas em aberto:\n${listar()}\n\n` +
        `Responda: *confirmar <nome> <valor>*`);
      return;
    }
    if (isNaN(valor) || valor <= 0) {
      await enviarTexto(phone, `❌ Qual o valor? Ex.: *confirmar ${semPrefixo(alvo.observacao)} 243*`);
      return;
    }

    const descLimpa = semPrefixo(alvo.observacao);

    // ── Moeda da conta ──────────────────────────────────────────────────────
    //
    // ⚠️ O VALOR CONFIRMADO É NOVO, e está na moeda DA CONTA — é o número que
    // a pessoa acabou de digitar ("confirmar luz 243"). Não dá pra reaproveitar
    // o `valor_moeda` que o cron projetou: aquele é o valor ANTIGO, e usá-lo
    // gravaria a previsão no lugar da conta real que chegou.
    //
    // ⚠️ E as duas grandezas continuam separadas: `transacoes.valor` em BRL,
    // `wallets.saldo` no nativo. Numa conta em coroa, mexer no saldo com o BRL
    // erra ~45%.
    const { data: wallet } = await supabase.from('wallets')
      .select('id, saldo, moeda, of_conta_id').eq('grupo_id', grupoId).ilike('nome', alvo.carteira_nome || 'Dinheiro').maybeSingle();

    // ── CONTA CONECTADA (pedido do dono, 23/12/2026) ────────────────────────
    // O banco traz a cobrança: virar esta previsão em gasto pago deixava em
    // dobro. Só marca o mês como pago (migration 241) e tira a previsão, que
    // nunca mexeu em saldo. Previsão solta (sem conta fixa) só sai.
    if (wallet?.of_conta_id && !alvo.of_tx_id) {
      const descConf = semPrefixo(alvo.observacao);
      const hojeConf = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      if (alvo.recorrencia_id && alvo.competencia) {
        const { pagoSemLancamento } = require('../services/quitacao');
        const r = await pagoSemLancamento({ grupoId, rec: { id: alvo.recorrencia_id }, competencia: alvo.competencia, data: hojeConf, valor });
        if (r.status !== 200) {
          await enviarTexto(phone, `❌ Não consegui confirmar *${descConf}* agora. Tenta de novo em instantes.`);
          return;
        }
      } else {
        const { error: eDel } = await supabase.from('transacoes').delete()
          .eq('id', alvo.id).eq('grupo_id', grupoId).eq('pago', false).is('of_tx_id', null);
        if (eDel) {
          await enviarTexto(phone, `❌ Não consegui confirmar *${descConf}* agora. Tenta de novo em instantes.`);
          return;
        }
      }
      const { MENSAGEM_CONTA_CONECTADA } = require('../services/contaConectada');
      await enviarTexto(phone,
        `✅ Marquei *${descConf}* como ${alvo.tipo === 'Gasto' ? 'paga' : 'recebida'}.\n\n🏦 ${MENSAGEM_CONTA_CONECTADA(`*${alvo.carteira_nome}*`)} Não anotei outro, pra não ficar em dobro.`);
      return;
    }
    // ⚠️ Sem conta encontrada, a moeda é a BASE do grupo (migration 168).
    const baseConf   = await moedaBaseRec(grupoId);
    const moedaConf  = wallet ? normalizarMoedaRec(wallet.moeda) : baseConf;
    const tabelaConf = await taxasParaBaseRec([moedaConf], baseConf);
    const camposConf = camposTransacaoRec(valor, moedaConf, tabelaConf, baseConf);

    const patchTx = { valor: camposConf.valor, pago: true, observacao: descLimpa };
    if (camposConf.moeda) {
      patchTx.moeda = camposConf.moeda;
      patchTx.valor_moeda = camposConf.valor_moeda;
      patchTx.taxa_brl = camposConf.taxa_brl;
    }
    let { error: eConf } = await supabase.from('transacoes').update(patchTx).eq('id', alvo.id);
    // Sem a migration 144 as colunas não existem: confirma do mesmo jeito.
    if (eConf) {
      await supabase.from('transacoes')
        .update({ valor: camposConf.valor, pago: true, observacao: descLimpa }).eq('id', alvo.id);
    }

    const ehGasto = alvo.tipo === 'Gasto';
    const mult = ehGasto ? -1 : 1;
    if (wallet) {
      const passoConf = camposConf.valor_moeda ?? camposConf.valor;
      await moverSaldo(wallet, passoConf * mult);
    }
    // Conta fixa de aporte (245): pago agora → soma no investimento/meta.
    if (alvo.recorrencia_id) await require('../services/aporteContaFixa').sincronizarTransacao(grupoId, alvo.id);

    const linhaConta = wallet
      ? ` · ${ehGasto ? 'debitado de' : 'creditado em'} *${alvo.carteira_nome}*`
      : '';
    await enviarTexto(phone,
      `✅ *Confirmado!* ${ehGasto ? '🔴' : '🟢'} ${descLimpa} — ${camposConf.moeda
        ? `${fmtMoedaRec(camposConf.valor_moeda, camposConf.moeda)} (≈ ${fmtMoedaRec(camposConf.valor, baseConf)})`
        : fmtGrupo(valor)}${linhaConta}.`);
    return;
  }

  if (data.acao === 'set_recorrente') {
    const valorNum = parseFloat(data.valor);
    const temValor = !isNaN(valorNum) && valorNum > 0;
    const diaOk = Number.isInteger(data.dia) && data.dia >= 1 && data.dia <= 31;

    // Sem dia (ou valor) válido NÃO salva — senão vira "todo dia null" / "R$ NaN".
    // Pede o que falta, como já faz o fluxo de lembrete.
    if (!diaOk || !temValor) {
      const desc = data.descricao || 'a recorrência';
      const exVal = temValor ? valorNum.toFixed(2).replace('.', ',') : '72,80';
      const exDesc = data.descricao || 'Netflix';
      await enviarTexto(phone,
        `🔁 Quase! Pra agendar *${desc}* todo mês eu preciso ${!temValor ? 'do *valor* e ' : ''}do *dia* em que cai.\n\n` +
        `Manda assim, por exemplo:\n*todo mês ${exVal} ${exDesc} dia 10*`);
      return;
    }

    await inserirComDono('recorrencias', {
      grupo_id: grupoId, tipo: data.tipo || 'Gasto',
      valor: valorNum, dia_vencimento: data.dia,
      descricao: data.descricao, carteira: data.carteira || 'Dinheiro', ativa: true
    }, user?.id);
    const ondeTxt = data.carteira ? ` no *${data.carteira}*` : '';
    await enviarTexto(phone, `📌 *Agendado!* ${fmtGrupo(valorNum)} — ${data.descricao} todo dia *${data.dia}*${ondeTxt}.`);
    return;
  }

  if (data.acao === 'cancelar_recorrencia') {
    const { data: rec } = await supabase.from('recorrencias')
      .select('id, descricao').eq('grupo_id', grupoId)
      .ilike('descricao', `%${data.descricao}%`).eq('ativa', true).single();
    if (!rec) {
      await enviarTexto(phone, `❌ Recorrência *"${data.descricao}"* não encontrada.`);
      return;
    }
    await supabase.from('recorrencias').update({ ativa: false }).eq('id', rec.id);
    await enviarTexto(phone, `✅ Recorrência *"${rec.descricao}"* cancelada.`);
    return;
  }

  if (data.acao === 'criar_lembrete') {
    const valorNum = parseFloat(data.valor);
    const temValor = !isNaN(valorNum) && valorNum > 0;
    const diaOk = Number.isInteger(data.dia) && data.dia >= 1 && data.dia <= 31;
    // Sem dia válido = provável interpretação errada. Em vez de salvar lixo
    // (R$ NaN / 31/12), orienta o usuário.
    if (!diaOk) {
      await enviarTexto(phone,
        '🔔 Pra eu criar um lembrete de conta, me diz o dia. Ex.: *lembrete pagar internet dia 10*.\n\n' +
        'Se você quis anotar na lista de compras, manda *comprar pão e café* 🛒');
      return;
    }
    const mes = Number.isInteger(data.mes) ? data.mes : new Date().getMonth();
    const dataVenc = new Date(new Date().getFullYear(), mes, data.dia);
    if (dataVenc < new Date()) dataVenc.setFullYear(dataVenc.getFullYear() + 1);
    await inserirComDono('lembretes', {
      grupo_id: grupoId, descricao: data.descricao, valor: temValor ? valorNum : null,
      tipo: data.tipo, data_vencimento: dataVenc.toISOString()
    }, user?.id);
    await enviarTexto(phone, `🔔 Lembrete criado: ${data.tipo === 'pagar' ? '💸' : '💰'} *${data.descricao}*${temValor ? ` - ${fmtGrupo(valorNum)}` : ''} em ${dataVenc.toLocaleDateString('pt-BR')}`);
  }
};