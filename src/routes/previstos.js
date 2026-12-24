const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { exigirPermissao } = require('../middlewares/permissao');

// =============================================================================
// PREVISTOS — quitar, pular e adiar UMA ocorrência.
//
// Estas rotas existem por causa de um relato de cliente:
//
//   "Tenho um gasto fixo de ~R$ 1.700 com plano de saúde. Se eu antecipo o
//    pagamento, não consigo dar baixa naquele valor previsto do mês. Se
//    registro o pagamento como nova transação, passo a ter valores duplicados."
//
// Faltava a OCORRÊNCIA: a instância datada de um compromisso, que pode ser
// adiantada, atrasada, ter valor diferente, ser pulada ou quitada — sem mexer
// na regra. Migration 165 criou o elo (`transacoes.recorrencia_id` +
// `competencia`, e a tabela `previsao_ajustes`).
//
// ⚠️ A CHAVE É A COMPETÊNCIA, NÃO A DATA. É o que faz "paguei dia 8 a conta
// que vence dia 10" cancelar a previsão de SETEMBRO: a data difere, a
// competência não. Mesma ideia do `competenciaDoPagamento` que resolveu o
// pagamento de fatura do cartão.
// =============================================================================

async function contexto(req) {
  const { data } = await supabase.from('users')
    .select('grupo_ativo').eq('id', req.authUser?.id || '__none__').single();
  return { grupoId: data?.grupo_ativo || null, userId: req.authUser?.id || null };
}

const COMPETENCIA = /^\d{4}-\d{2}$/;
const DIA         = /^\d{4}-\d{2}-\d{2}$/;

// ⚠️ As funcoes que tocam o banco moram em `services/baixaPrevisao.js` — as
// MESMAS que o sync do Open Finance usa pra baixa automatica. Duas copias
// fariam a tela sugerir uma coisa e o sync quitar outra.
const { quitarOcorrencia, lerVezes } = require('../services/quitacao');
const { variasNoMes, venceHoje } = require('../services/frequenciaRecorrencia');

/**
 * Previsões PENDENTES (o cron criou, nunca debitaram) que saem quando a
 * ocorrência é pulada — "pular" promete que a Sora não lança nada.
 * ⚠️ Nunca a cobrança que veio do banco, nem a dividida.
 */
async function apagarPendentes(grupoId, ids) {
  for (const id of ids) {
    await supabase.from('transacoes').delete()
      .eq('id', id).eq('grupo_id', grupoId).eq('pago', false).is('of_tx_id', null).is('pluggy_tx_id', null)
      .then(() => {}, () => {});
  }
}
const pendenteApagavel = (t) => t && t.pago === false && !t.of_tx_id && !t.pluggy_tx_id && !t.dividida_com;

/**
 * GET /api/previstos/ocorrencias/:phone?de=YYYY-MM&ate=YYYY-MM
 *
 * O que a tela precisa saber para NÃO desenhar uma previsão que já foi
 * resolvida: quais ocorrências já têm transação (quitadas) e quais têm ajuste
 * (puladas/adiadas).
 *
 * ⚠️ Devolve só o VÍNCULO, não a transação inteira — a tela já busca as
 * transações pelo caminho normal, e mandá-las de novo aqui seria pagar o mesmo
 * payload duas vezes (foi assim que o `avatar_url` estourou a cota do Supabase).
 */
router.get('/ocorrencias/:phone', auth, async (req, res) => {
  try {
    const { grupoId } = await contexto(req);
    if (!grupoId) return res.json({ quitacoes: [], ajustes: [] });

    const de  = COMPETENCIA.test(req.query.de  || '') ? req.query.de  : null;
    const ate = COMPETENCIA.test(req.query.ate || '') ? req.query.ate : null;

    let q = supabase.from('transacoes')
      // ⚠️ `pago` ENTRA AQUI, e e o que separa "ja paguei" de "a previsao
      // deste mes ja virou lancamento". Em modo `prever`/`nao_lancar` a
      // transacao nasce PENDENTE de proposito — ela E a previsao materializada.
      // Sem este campo o card de Previstos lia toda quitacao como pagamento e
      // exibia "✓ pago" em conta que nem venceu (relato de out/2026, medido:
      // Plano de Saude 2026-10 com pago=false).
      //
      // ⚠️ NAO FILTRAR POR `pago` AQUI. O Extrato Futuro usa esta MESMA lista
      // pra nao desenhar a previsao por cima de um lancamento que ja existe
      // (extrato-futuro.ts: "ja foi paga (vinculo)"). Filtrando, a previsao
      // voltaria a ser projetada sobre a transacao pendente e o saldo contaria
      // a conta DUAS vezes. Quem decide e cada tela.
      // `created_at`: a ordem em que os pagamentos ocupam as vezes de uma conta
      // que cai várias vezes no mês (services/vezesDoMes.js).
      .select('id, recorrencia_id, competencia, data, valor, pago, created_at')
      .eq('grupo_id', grupoId)
      .not('recorrencia_id', 'is', null);
    if (de)  q = q.gte('competencia', de);
    if (ate) q = q.lte('competencia', ate);

    let a = supabase.from('previsao_ajustes')
      .select('recorrencia_id, competencia, status, nova_data, novo_valor')
      .eq('grupo_id', grupoId);
    if (de)  a = a.gte('competencia', de);
    // ⚠️ '-99': o ajuste de UMA vez (semanal, "a cada X dias") tem competência
    // 'YYYY-MM-DD', e '2026-12-06' > '2026-12' na comparação de texto.
    if (ate) a = a.lte('competencia', `${ate}-99`);

    // ⚠️ Em paralelo, e CADA UMA com o seu catch: uma rejeição derruba a outra
    // no Promise.all, e a de ajustes pode falhar de propósito enquanto a
    // migration 165 não tiver rodado (leitura tolerante).
    const [tx, aj] = await Promise.all([
      q.then((r) => r).catch(() => ({ data: [] })),
      a.then((r) => r).catch(() => ({ data: [] })),
    ]);

    const quitacoes = (tx.data || []).map((t) => ({
      recorrenciaId: t.recorrencia_id, competencia: t.competencia,
      transacaoId: t.id, data: t.data, valor: t.valor, pago: t.pago, criadoEm: t.created_at,
    }));
    // ⚠️ "PAGO SEM LANÇAMENTO" (241, conta conectada): pra tela é uma QUITAÇÃO
    // paga, sem transação (`transacaoId: null`, `semLancamento: true`). Assim
    // toda tela que já sabe ler "pago" acerta sem regra nova, e o "Ainda não
    // paguei" sabe que desfazer é apagar o ajuste (DELETE /ajuste).
    //
    // ⚠️ O ajuste de UMA VEZ (competência 'YYYY-MM-DD', semanal / "a cada X
    // dias") vai CRU em `ajustes`, inclusive o 'pago': quem lê vezes é
    // lib/vezes-do-mes.ts, e as telas por mês nunca casam um dia com 'YYYY-MM'.
    const ehDiaAj = (x) => DIA.test(String(x.competencia || ''));
    for (const x of aj.data || []) {
      if (x.status !== 'pago' || ehDiaAj(x)) continue;
      quitacoes.push({
        recorrenciaId: x.recorrencia_id, competencia: x.competencia,
        transacaoId: null, data: x.nova_data, valor: x.novo_valor, pago: true, semLancamento: true,
      });
    }
    const ajustes = (aj.data || []).filter((x) => x.status !== 'pago' || ehDiaAj(x)).map((x) => ({
      recorrenciaId: x.recorrencia_id, competencia: x.competencia,
      status: x.status, novaData: x.nova_data, novoValor: x.novo_valor,
    }));

    // ⚠️ SEM SUGESTÕES DE BAIXA AQUI (23/12/2026, pedido do dono): o "o banco
    // confirmou esta cobrança" era conciliação e custava uma busca nas
    // transações do banco a CADA abertura de Previstos. Em conta conectada o
    // "Paguei" só marca o mês (241). A baixa automática (opt-in, fim do sync)
    // continua usando `sugerirBaixas` em services/baixaPrevisao.js.
    res.json({ quitacoes, ajustes });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ⚠️ GET /cobrancas SAIU (23/12/2026): alimentava o seletor "qual lançamento
// pagou?", que não existe mais. A conferência do "Paguei" em conta MANUAL
// (409 `cobranca_ja_chegou`, quitacao.js) segue usando `buscarCobrancas`.

/**
 * POST /api/previstos/quitar — "paguei esta conta".
 *
 * Cria a transação REAL já amarrada à ocorrência. É o vínculo que impede a
 * duplicata: com ele, o extrato para de gerar a previsão daquela competência.
 * Com `transacao_id` (sugestão do banco) não cria nada: amarra a cobrança que
 * já veio no extrato.
 */
router.post('/quitar', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { grupoId, userId } = await contexto(req);
    if (!grupoId) return res.status(400).json({ erro: 'sem grupo ativo' });

    const { recorrencia_id, competencia, data, valor, carteira_nome, transacao_id, sem_conta, conferir, ocorrencia } = req.body || {};
    if (ocorrencia && (!DIA.test(ocorrencia) || ocorrencia.slice(0, 7) !== competencia)) {
      return res.status(400).json({ erro: 'ocorrencia invalida (YYYY-MM-DD do mesmo mes)' });
    }
    if (!recorrencia_id || !COMPETENCIA.test(competencia || '')) {
      return res.status(400).json({ erro: 'recorrencia_id e competencia (YYYY-MM) sao obrigatorios' });
    }
    if (data && !DIA.test(data)) return res.status(400).json({ erro: 'data invalida' });

    const { data: rec } = await supabase.from('recorrencias')
      .select('*').eq('id', recorrencia_id).eq('grupo_id', grupoId).single();
    if (!rec) return res.status(404).json({ erro: 'conta fixa nao encontrada' });

    // Idempotência, débito do saldo, data futura e reabertura de pendente:
    // tudo em services/quitacao.js (travado em eval:quitacao).
    // `sem_conta`: registra o pagamento sem descontar de conta nenhuma (quem
    // não tem Open Finance e pagou por fora). Ver services/quitacao.js.
    const r = await quitarOcorrencia({ grupoId, userId, rec, competencia, data, valor, carteira_nome, transacao_id, sem_conta: sem_conta === true, conferir: conferir === true, ocorrencia });
    // Conta fixa de aporte (245): a vez paga soma no investimento/meta e sai
    // dos gastos. Tolerante: a baixa já está feita.
    if (r.status < 300 && rec.aporte_destino_id) {
      await require('../services/aporteContaFixa').sincronizarRecorrencia(grupoId, rec.id);
    }
    res.status(r.status).json(r.body);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/**
 * POST /api/previstos/ajuste — pular ou adiar UMA ocorrência.
 *
 * ⚠️ NÃO cria transação. Pular ("este mês não pago") e adiar ("caiu pro dia
 * 20") são desvios da PREVISÃO; gravá-los como transação de valor zero sujaria
 * o extrato, o resumo do mês e os relatórios.
 */
router.post('/ajuste', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { grupoId } = await contexto(req);
    if (!grupoId) return res.status(400).json({ erro: 'sem grupo ativo' });

    const { recorrencia_id, competencia, status, nova_data, novo_valor } = req.body || {};
    // Competência 'YYYY-MM' (o mês) ou 'YYYY-MM-DD' (UMA vez de conta semanal /
    // "a cada X dias" — só pular ou mudar o valor; conferido mais abaixo).
    if (!recorrencia_id || !(COMPETENCIA.test(competencia || '') || DIA.test(competencia || ''))) {
      return res.status(400).json({ erro: 'recorrencia_id e competencia (YYYY-MM) sao obrigatorios' });
    }
    // 'valor' = so muda QUANTO esta previsao custa neste mes; ela continua
    // ABERTA. Pedido de cliente: conta continua que varia (luz, plano de
    // saude, combustivel) nao cabia em pular (some) nem adiar (muda a data).
    if (!['pulado', 'movido', 'valor'].includes(status)) {
      return res.status(400).json({ erro: 'status deve ser pulado, movido ou valor' });
    }
    if (status === 'valor' && !(Number(novo_valor) > 0)) {
      return res.status(400).json({ erro: 'ajustar o valor exige novo_valor maior que zero' });
    }
    if (status === 'movido' && !DIA.test(nova_data || '')) {
      return res.status(400).json({ erro: 'adiar exige nova_data (YYYY-MM-DD)' });
    }

    const { data: rec } = await supabase.from('recorrencias')
      .select('*').eq('id', recorrencia_id).eq('grupo_id', grupoId).single();
    if (!rec) return res.status(404).json({ erro: 'conta fixa nao encontrada' });

    // ── UMA VEZ (competência de DIA) ────────────────────────────────────────
    const porDia = DIA.test(competencia);
    const mes = competencia.slice(0, 7);
    if (porDia) {
      if (!variasNoMes(rec)) return res.status(400).json({ erro: 'Esta conta é por mês: use a competência YYYY-MM.' });
      if (status === 'movido') return res.status(400).json({ erro: 'Adiar uma vez só ainda não existe nesta conta.' });
      if (!venceHoje(rec, competencia)) return res.status(400).json({ erro: 'Esta conta não cai nesse dia.' });
    }
    // Pular: o que já está pago não pode virar "não vai acontecer", e a
    // previsão pendente que o cron já criou sai (a Sora não lança nada).
    let pendentesQueSaem = [];
    if (status === 'pulado') {
      if (variasNoMes(rec)) {
        const lido = await lerVezes(grupoId, rec, mes);
        if (lido.erro) return res.status(500).json({ erro: lido.erro });
        const alvo = porDia ? lido.vezes.filter((v) => v.data === competencia) : lido.vezes;
        if (porDia && alvo.some((v) => v.estado === 'paga')) {
          return res.status(409).json({ erro: 'ja_paga', mensagem: 'Essa vez já está paga. Desfaça o pagamento antes de pular.' });
        }
        const ids = new Set(alvo.filter((v) => v.estado === 'lancada').map((v) => v.transacaoId));
        pendentesQueSaem = lido.transacoes.filter((x) => ids.has(String(x.id)) && pendenteApagavel(x)).map((x) => x.id);
      } else {
        const { data: doMes } = await supabase.from('transacoes')
          .select('id, pago, of_tx_id, pluggy_tx_id, dividida_com')
          .eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).eq('competencia', mes);
        const { data: ajPago } = await supabase.from('previsao_ajustes').select('id')
          .eq('grupo_id', grupoId).eq('recorrencia_id', rec.id).eq('competencia', mes).eq('status', 'pago').limit(1);
        if ((doMes || []).some((x) => x.pago) || (ajPago || []).length) {
          return res.status(409).json({ erro: 'ja_paga', mensagem: 'Esta conta já está paga neste mês. Desfaça o pagamento antes de pular.' });
        }
        pendentesQueSaem = (doMes || []).filter(pendenteApagavel).map((x) => x.id);
      }
    }

    const { error } = await supabase.from('previsao_ajustes').upsert({
      grupo_id: grupoId,
      recorrencia_id,
      competencia,
      status,
      nova_data:  status === 'movido' ? nova_data : null,
      novo_valor: novo_valor != null ? Number(novo_valor) : null,
    }, { onConflict: 'recorrencia_id,competencia' });
    if (error) {
      // ⚠️ O CHECK `previsao_ajustes_status_check` recusa `valor` enquanto a
      // migration 181 nao rodar. Sem esta mensagem a tela fecharia dizendo que
      // salvou e o numero voltaria sozinho — o defeito das migrations 121/147.
      const faltaMigration = status === 'valor' && /check constraint/i.test(error.message || '');
      return res.status(faltaMigration ? 409 : 500).json({
        erro: faltaMigration
          ? 'Ajustar o valor da previsao ainda nao esta liberado nesta conta (migration 181 pendente).'
          : error.message,
      });
    }
    // Só depois de o pulo estar gravado: se a gravação falhasse, nada sumia.
    if (pendentesQueSaem.length) await apagarPendentes(grupoId, pendentesQueSaem);

    res.json({ ok: true, ...(pendentesQueSaem.length ? { previsoesRemovidas: pendentesQueSaem.length } : {}) });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/**
 * DELETE /api/previstos/ajuste — desfaz o pular/adiar.
 */
router.delete('/ajuste', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { grupoId } = await contexto(req);
    const { recorrencia_id, competencia } = req.body || {};
    if (!grupoId || !recorrencia_id || !(COMPETENCIA.test(competencia || '') || DIA.test(competencia || ''))) {
      return res.status(400).json({ erro: 'parametros invalidos' });
    }
    await supabase.from('previsao_ajustes').delete()
      .eq('grupo_id', grupoId).eq('recorrencia_id', recorrencia_id).eq('competencia', competencia);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/**
 * POST /api/previstos/desfazer-quitacao — "não era essa".
 *
 * ⚠️ NÃO apaga a transação: o dinheiro pode ter saído de verdade. Só CORTA o
 * vínculo, e a previsão daquela competência volta a aparecer. Quem quiser
 * apagar a transação faz isso pela aba Transações, conscientemente.
 */
router.post('/desfazer-quitacao', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { grupoId } = await contexto(req);
    const { transacao_id } = req.body || {};
    if (!grupoId || !transacao_id) return res.status(400).json({ erro: 'transacao_id obrigatorio' });
    const { error } = await supabase.from('transacoes')
      .update({ recorrencia_id: null, competencia: null })
      .eq('id', transacao_id).eq('grupo_id', grupoId);
    if (error) return res.status(500).json({ erro: error.message });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/**
 * GET/POST /api/previstos/config — a chave GLOBAL da baixa automatica.
 *
 * ⚠️ NASCE DESLIGADA. Ligada, a Sora amarra sozinha a cobranca do banco a
 * previsao; desligada (padrao), ela apenas SUGERE e a pessoa confirma.
 *
 * ⚠️ Mesmo ligada, ambiguidade e conta de valor variavel continuam pedindo
 * confirmacao — ver as travas em services/casarPrevisao.js. A chave governa
 * so o caso sem sombra de duvida.
 */
router.get('/config/:phone', auth, async (req, res) => {
  try {
    const { data } = await supabase.from('users')
      .select('baixa_automatica').eq('id', req.authUser?.id || '__none__').single();
    res.json({ baixa_automatica: data?.baixa_automatica === true });
  } catch { res.json({ baixa_automatica: false }); }
});

router.post('/config', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const ligado = req.body?.baixa_automatica === true;
    const { error } = await supabase.from('users')
      .update({ baixa_automatica: ligado }).eq('id', req.authUser?.id || '__none__');
    if (error) return res.status(500).json({ erro: error.message });
    res.json({ ok: true, baixa_automatica: ligado });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;
