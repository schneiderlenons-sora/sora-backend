const express  = require('express');
const arquivadas = require('../services/arquivadas');
const router   = express.Router();
const supabase = require('../db/supabase');
// A conta do saldo ao editar uma transação — compartilhada com o WhatsApp.
const { ajustesDeSaldo } = require('../services/alterarTransacao');
const { travarSeMudouData, faltaColunaTravada, semTrava } = require('../services/dataTravada');
const auth     = require('../middlewares/auth');
const { exigirPermissao } = require('../middlewares/permissao');
const { calcularResumo, calcularResumoAnual } = require('../services/resumoTransacoes');
// Uma categoria, uma grafia (relato do Cleiton, dez/2026).
const { categoriaParaGravar, filtrarCategoria } = require('../services/porCategoria');
// Rateio (migration 151): a aritmética e as recusas vivem no serviço, travadas
// em `npm run eval:rateio`. Aqui fica só a persistência.
const { montarRateio, montarDesfazer } = require('../services/rateio');
const { randomUUID } = require('crypto');
const transfConta = require('../services/transferenciaConta');
// Conta em moeda estrangeira (migration 144). `valor` fica SEMPRE na moeda
// BASE do grupo (migration 168); o nativo e a taxa congelada do dia vão em
// colunas próprias.
const {
  normalizarMoeda: normalizarMoedaTx,
  taxasParaBase: taxasParaBaseTx,
  moedaBaseDoGrupo: moedaBaseTx,
  camposTransacao,
  cartaoForaDaBase,
  motivoCartaoForaDaBase,
  originalDoValorNaBase,
  formatadorDoGrupo,
} = require('../services/moeda');

const norm = p => p?.replace(/\D/g, '');
// Normaliza nome de conta pra comparar (lowercase, sem acento).
const normNome = s => (s || '').toString().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

// Primeiro dia do mês seguinte (YYYY-MM-01) — usado como limite exclusivo.
// Evita usar `${mes}-31` que é data inválida em meses de 30/28/29 dias
// (Postgres rejeita e a query falha → fatura aparece vazia).
function proximoMesPrimeiroDia(mes) {
  const [a, m] = mes.split('-').map(Number);
  const d = new Date(a, m, 1); // m (1-based) vira mês 0-based seguinte
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

// Identidade pelo usuário AUTENTICADO (JWT/e-mail), não pelo telefone — assim
// quem tem só e-mail (sem WhatsApp) também acessa. O middleware `auth` já
// resolveu o grupo ativo a partir do user.id do login.
function usuarioReq(req) {
  return req.authUser?.grupoAtivo
    ? { id: req.authUser.id, grupo_ativo: req.authUser.grupoAtivo }
    : null;
}

/**
 * Aplica a categoria a TODAS as transações do mesmo estabelecimento e grava a
 * regra pras próximas (migration 104).
 *
 * O casamento usa o mesmo termo normalizado do serviço de regras, então
 * "FernandoPeixoto", "FERNANDO PEIXOTO" e "PIX FERNANDOPEIXOTO 0512" contam
 * como o mesmo lugar. Devolve `{ termo, atualizadas }` pro painel dizer quantas
 * mudaram — sem isso o usuário não sabe se a ação pegou 1 ou 40 lançamentos.
 */
async function aplicarCategoriaNoEstabelecimento({ grupoId, userId, descricao, categoria, ignorarId } = {}) {
  const { salvarRegra, casaRegra, transacoesDoGrupo, normalizar: normRegra } = require('../services/regrasCategoria');
  const termo = await salvarRegra({ grupoId, descricao, categoria, userId });
  if (!termo) return null;

  // Só as que ainda NÃO estão na categoria certa (evita update à toa) e que de
  // fato casam o termo — o filtro fino é em JS, porque o termo já vem sem ruído
  // e o `ilike` do Postgres não normaliza acento.
  // ⚠️ Paginado: sem isso o PostgREST corta em 1.000 linhas e a regra só
  // alcançava parte do histórico de quem tem mais que isso.
  const candidatas = (await transacoesDoGrupo(grupoId, 'id, observacao, categoria'))
    .filter((t) => t.categoria !== categoria);

  // ⚠️ `casaRegra`, a mesma do motor. A cópia que existia aqui casava só por
  // pedaço contíguo — e o termo desta rota vem de `termoDe`, que tira "da",
  // "de", "para" do MEIO da frase. Resultado: "Valer para todas" num Pix de
  // "MARIZA MARIA DA SILVA SANTOS" não achava nem os outros Pix dela.
  const regra = { termo: normRegra(termo), modo_match: 'contem' };
  const ids = candidatas
    .filter((t) => {
      if (ignorarId && t.id === ignorarId) return false;
      return casaRegra(normRegra(t.observacao), regra);
    })
    .map((t) => t.id);

  let atualizadas = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const lote = ids.slice(i, i + 200);
    const { error } = await supabase.from('transacoes')
      .update({ categoria }).in('id', lote).eq('grupo_id', grupoId);
    if (!error) atualizadas += lote.length;
  }
  return { termo, atualizadas };
}

// GET /api/transacoes/duplicadas/:phone — o que o Detetive Watson encontrou.
//
// Vem ANTES de `/:phone` só por clareza (a rota tem 2 segmentos, então não
// haveria conflito de qualquer forma). Devolve GRUPOS, não pares: a mesma
// compra pode ter entrado 3 vezes, e mostrar 3 pares faria o usuário apagar
// demais. O primeiro de cada grupo é o mais antigo — o que se deve manter.
// `?cartao=<wallet_id>` recorta pela FATURA ATUAL daquele cartão (ciclo real de
// fechamento, não mês-calendário). Sem ele, últimos `dias`.
//
// Devolve DUAS listas: `grupos` (o que o Watson AFIRMA, com prova) e
// `suspeitas` (o que ele PERGUNTA). Misturar as duas é o que faria o agente
// acusar inocente — ver o cabeçalho de services/duplicadas.js.
router.get('/duplicadas/:phone', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado' });
    const { buscarAnalise, explicar } = require('../services/duplicadas');
    const { confirmadas, suspeitas, escopo } = await buscarAnalise(user.grupo_ativo, {
      dias: Math.min(365, parseInt(req.query.dias, 10) || 90),
      cartaoId: req.query.cartao || null,
    });
    const vestir = (g) => ({ motivo: g.motivo, explicacao: explicar(g), transacoes: g.transacoes });
    res.json({
      total: confirmadas.length,
      grupos: confirmadas.map(vestir),
      suspeitas: suspeitas.map(vestir),
      escopo,
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/transacoes/conciliaveis/:phone — previstos manuais pendentes cuja
// cobrança IGUAL já chegou do banco. Alimenta o botão "Conciliar com o banco"
// na lista de transações. A régua é a do automático (paresConciliaveis): prova
// do Watson + par 1-pra-1 sem disputa. Quem junta é o POST /fundir, que
// reconfere a prova — esta rota só SUGERE.
//
// ⚠️ Duas leituras estreitas, de propósito (egress = nº de idas + bytes):
//   1. só os previstos manuais pendentes da janela — quase sempre poucos, e
//      quando é zero a rota sai sem a 2ª ida;
//   2. só cobranças do banco na janela DELES e com o valor DELES.
// ⚠️ Sempre 200 com lista: falha aqui só esconde uma sugestão, e um erro
// derrubaria a aba de transações por causa de um extra.
// Baixa feita à mão ("marcar como paga") × cobrança que chegou DEPOIS com outro
// valor ou outro dia — a prova do Watson (mesmo valor, ≤1 dia) não alcança
// (Claude 110 × 113,85). ⚠️ Só sugestão, uma a uma: sai com `aproximado` e fica
// FORA do "juntar todas", que chama só a `paresConciliaveisDoGrupo`.
async function paresDeBaixaDoGrupo(grupoId, contasDoBanco, jaPares) {
  if (!contasDoBanco.size) return [];
  const { hojeSP } = require('../services/cicloFatura');
  const { paresDeBaixa, ANTES } = require('../services/cobrancaDoPrevisto');
  const somaDias = (ymd, n) => {
    const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const desde = somaDias(hojeSP(), -92);
  const COLS = 'id, grupo_id, valor, tipo, observacao, categoria, carteira_nome, data, pago, of_tx_id, pluggy_tx_id, recorrencia_id, competencia, transferencia, ignorar_em';
  const { data: todas, error } = await supabase.from('transacoes').select(COLS)
    .eq('grupo_id', grupoId).eq('pago', true).is('of_tx_id', null).not('recorrencia_id', 'is', null)
    .gte('data', desde).limit(300);
  // Conta do banco, ou sem conta nenhuma: nos dois a baixa não debitou saldo.
  // Em conta manual ela debitou, e apagar a cópia deixaria o saldo errado.
  const usados = new Set(jaPares.flatMap((p) => [p.previsto.id, p.banco.id]));
  const baixas = error ? [] : (todas || []).filter((t) => !usados.has(t.id)
    && (!t.carteira_nome || contasDoBanco.has(`${grupoId}|${t.carteira_nome}`)));
  if (!baixas.length) return [];

  const valores = baixas.map((b) => Number(b.valor)).filter((v) => v > 0);
  const [{ data: cobs }, { data: recs }] = await Promise.all([
    supabase.from('transacoes').select(COLS)
      .eq('grupo_id', grupoId).not('of_tx_id', 'is', null).is('recorrencia_id', null)
      .gte('data', somaDias(desde, -ANTES - 31))
      .gte('valor', Math.min(...valores) * 0.6 - 1).lte('valor', Math.max(...valores) * 1.4 + 1)
      .order('data', { ascending: false }).limit(1000),
    supabase.from('recorrencias').select('id, descricao, categoria, tipo, valor, dia_vencimento, frequencia, ativa').eq('grupo_id', grupoId),
  ]);
  return paresDeBaixa(baixas, (cobs || []).filter((c) => !usados.has(c.id)), recs || [])
    .map((p) => ({ ...p, aproximado: true }));
}

async function paresConciliaveisDoGrupo(grupoId) {
  const { hojeSP } = require('../services/cicloFatura');
  const somaDias = (ymd, n) => {
    const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const hoje = hojeSP();
  const COLS = 'id, grupo_id, valor, valor_moeda, tipo, observacao, categoria, carteira_nome, data, created_at, of_tx_id, pluggy_tx_id, parcela_total, recorrente, transferencia, pago';

  // Contas do BANCO (of_conta_id): nelas o manual JÁ PAGO também é conciliável
  // (ver fusaoDuplicada.planoFusao — o saldo vem do banco, apagar a cópia não
  // mexe nele). Medido: 39 duplicatas "manual pago × banco" em 11 contas.
  const { data: wBanco } = await supabase.from('wallets').select('nome')
    .eq('grupo_id', grupoId).not('of_conta_id', 'is', null);
  const nomesBanco = (wBanco || []).map((w) => w.nome).filter(Boolean);
  const contasDoBanco = new Set(nomesBanco.map((n) => `${grupoId}|${n}`));
  const VAZIO = { pares: [], contasDoBanco };

  // Previsto no FUTURO não tem cobrança ainda; mais de 120 dias atrás já
  // deixou de ser "previsto" na cabeça de qualquer um.
  const { data: prevs, error: e1 } = await supabase.from('transacoes').select(COLS)
    .eq('grupo_id', grupoId).eq('pago', false).is('of_tx_id', null)
    .not('recorrente', 'is', true)
    .gte('data', somaDias(hoje, -120)).lte('data', `${somaDias(hoje, 1)}T23:59:59`)
    .limit(300);
  if (e1) return VAZIO;
  // Manual JÁ PAGO em conta do banco (o lançado pelo zap/painel que o banco
  // trouxe de novo). 92 dias: o sync relê 90, e reconectar repete tudo isso.
  let pagosBanco = [];
  if (nomesBanco.length) {
    const { data } = await supabase.from('transacoes').select(COLS)
      .eq('grupo_id', grupoId).eq('pago', true).is('of_tx_id', null).is('pluggy_tx_id', null)
      .not('recorrente', 'is', true).in('carteira_nome', nomesBanco)
      .gte('data', somaDias(hoje, -92)).lte('data', `${somaDias(hoje, 1)}T23:59:59`)
      .limit(500);
    pagosBanco = data || [];
  }
  const manuais = [...(prevs || []), ...pagosBanco];
  if (!manuais.length) return VAZIO;

  const datas = manuais.map((p) => String(p.data).slice(0, 10)).sort();
  const valores = [...new Set(manuais.flatMap((p) => [p.valor, p.valor_moeda])
    .filter((v) => Number(v) > 0).map(Number))];
  // ⚠️ `valor_moeda` também: em conta fora da moeda do grupo a prova compara
  // o valor ORIGINAL, e o convertido do banco pode não bater com o do previsto.
  const lista = valores.join(',');
  const { data: cobs, error: e2 } = await supabase.from('transacoes').select(COLS)
    .eq('grupo_id', grupoId).not('of_tx_id', 'is', null)
    .gte('data', somaDias(datas[0], -2)).lte('data', `${somaDias(datas[datas.length - 1], 2)}T23:59:59`)
    .or(`valor.in.(${lista}),valor_moeda.in.(${lista})`)
    .limit(1000);
  if (e2 || !cobs || !cobs.length) return VAZIO;

  const { ehDuplicata } = require('../services/duplicadas');
  const { paresConciliaveis } = require('../services/fusaoDuplicada');
  // ⚠️ QUALQUER prova do Watson, não só 'manual-e-banco'. Cópia e banco com a
  // mesma descrição e o mesmo instante saem como 'mesmo-instante' (a regra vem
  // antes), e era justamente o caso mais certo que ficava de fora. A origem
  // diferente já está garantida: um lado não tem of_tx_id e o outro tem.
  const saoMesma = (p, c) => !p.pluggy_tx_id && !!ehDuplicata(p, c);
  const pares = paresConciliaveis([...manuais, ...cobs], saoMesma, { contasDoBanco });
  return { pares, contasDoBanco };
}

router.get('/conciliaveis/:phone', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.json({ pares: [] });
    const { pares: iguais, contasDoBanco } = await paresConciliaveisDoGrupo(user.grupo_ativo);
    const deBaixa = await paresDeBaixaDoGrupo(user.grupo_ativo, contasDoBanco, iguais)
      .catch((e) => { console.error('[conciliaveis] baixas:', e.message); return []; });
    const pares = [...iguais, ...deBaixa];
    const { cabeNoLote } = require('../services/fusaoDuplicada');
    const enxuto = (t) => ({
      id: t.id, valor: t.valor, tipo: t.tipo, observacao: t.observacao,
      categoria: t.categoria, carteira_nome: t.carteira_nome, data: t.data, pago: t.pago,
    });
    res.json({ pares: pares.map((p) => ({ previsto: enxuto(p.previsto), banco: enxuto(p.banco), lote: !p.aproximado && cabeNoLote(p), ...(p.aproximado ? { aproximado: true } : {}) })) });
  } catch (err) {
    console.error('[conciliaveis] falhou:', err.message);
    res.json({ pares: [] });
  }
});

// POST /api/transacoes/conciliar-todos — junta de uma vez os pares que cabem no
// lote (ver fusaoDuplicada.cabeNoLote). ⚠️ O SERVIDOR RECALCULA OS PARES: a tela
// só diz quais a pessoa dispensou. Trabalha em passadas de 150 e devolve quantos
// restam; a tela repete até zerar (centenas de idas ao banco numa requisição só
// estourariam o tempo no Render free).
router.post('/conciliar-todos', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { planoLote } = require('../services/fusaoDuplicada');
    const lista = Array.isArray(req.body?.dispensados) ? req.body.dispensados.map(String).slice(0, 500) : [];
    const { pares, contasDoBanco } = await paresConciliaveisDoGrupo(req.grupoId);
    const { itens, total } = planoLote(pares, { contasDoBanco, dispensados: new Set(lista) });

    // Rótulo PRIMEIRO: se falhar, a cópia fica e nada se perde.
    const prontos = [];
    for (let i = 0; i < itens.length; i += 5) {
      await Promise.all(itens.slice(i, i + 5).map(async (it) => {
        if (Object.keys(it.patch).length) {
          const { error } = await supabase.from('transacoes').update(it.patch).eq('id', it.manterId).eq('grupo_id', req.grupoId);
          if (error) { console.warn('[conciliar-todos] rotulo:', error.message); return; }
        }
        prontos.push(it.descartarId);
      }));
    }
    // ⚠️ `of_tx_id is null` é a última trava: nem um bug aqui apaga linha do
    // banco (que iria pra of_tx_ignoradas e nunca mais voltaria).
    let juntadas = 0;
    if (prontos.length) {
      const { data, error } = await supabase.from('transacoes').delete()
        .in('id', prontos).eq('grupo_id', req.grupoId).is('of_tx_id', null).select('id');
      if (error) return res.status(500).json({ erro: error.message });
      juntadas = (data || []).length;
    }
    res.json({ ok: true, juntadas, restantes: Math.max(0, total - juntadas) });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/transacoes/transferencias-sugeridas/:phone — saída numa conta e
// entrada noutra, mesmo valor e dia: provável dinheiro do cliente mudando de
// conta, contando como gasto E receita. Régua única em
// services/transferenciaPropria.js (a mesma do diagnóstico do /admin).
// ⚠️ SÓ SUGERE: tem falso positivo medido; quem marca é o cliente (POST abaixo).
// Sempre 200 com lista — falha aqui só esconde uma sugestão.
router.get('/transferencias-sugeridas/:phone', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.json({ pares: [] });
    const grupoId = user.grupo_ativo;
    const { hojeSP } = require('../services/cicloFatura');
    const { paresParaSugerir, MINIMO, JANELA_MEIO_PAR } = require('../services/transferenciaPropria');
    const { ehTransferencia } = require('../services/resumoTransacoes');
    // Lê 1 ano: até 60 dias vale qualquer par; daí pra trás só o MEIO-PAR (ver
    // `paresParaSugerir` — relato do Breno, nov/2026).
    const hoje = hojeSP();
    const d = new Date(`${hoje}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - JANELA_MEIO_PAR - 1);
    // Leitura estreita: só o que pode virar par (R$ 50+). A ponta JÁ marcada
    // entra (o meio-par é o caso real), e a régua pula o par com as duas marcadas.
    const COLS = 'id, grupo_id, tipo, valor, categoria, observacao, carteira_nome, data, transferencia';
    let { data: txs, error } = await supabase.from('transacoes').select(`${COLS}, ignorar_em`)
      .eq('grupo_id', grupoId).gte('data', d.toISOString().slice(0, 10))
      .gte('valor', MINIMO).limit(5000);
    if (error && /ignorar_em/i.test(error.message || '')) {
      ({ data: txs, error } = await supabase.from('transacoes').select(COLS)
        .eq('grupo_id', grupoId).gte('data', d.toISOString().slice(0, 10))
        .gte('valor', MINIMO).limit(5000));
    }
    if (error || !txs || !txs.length) return res.json({ pares: [] });
    const { data: wallets } = await supabase.from('wallets').select('grupo_id, nome, tipo').eq('grupo_id', grupoId);
    const enxuto = (t) => ({ id: t.id, valor: t.valor, tipo: t.tipo, observacao: t.observacao, categoria: t.categoria, carteira_nome: t.carteira_nome, data: t.data });
    const pares = paresParaSugerir(txs, wallets || [], ehTransferencia, { hoje })
      .map(({ saida, entrada }) => ({ saida: enxuto(saida), entrada: enxuto(entrada) }));
    res.json({ pares });
  } catch (err) {
    console.error('[transferencias-sugeridas] falhou:', err.message);
    res.json({ pares: [] });
  }
});

// POST /api/transacoes/marcar-transferencia  { saida_id, entrada_id, desfazer? }
// Marca as DUAS pontas como transferência (saem do gasto e da receita).
// ⚠️ NÃO MEXE EM SALDO: o dinheiro saiu de uma conta e entrou na outra de
// verdade — o que muda é só ele deixar de contar como consumo/ganho.
// ⚠️ O servidor RECONFERE o par pela mesma régua da sugestão; a tela não decide.
// `desfazer: true` volta as duas pontas (é o "Desfazer" do toast).
router.post('/marcar-transferencia', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { saida_id, entrada_id, desfazer } = req.body || {};
    if (!saida_id || !entrada_id || saida_id === entrada_id) {
      return res.status(400).json({ erro: 'Envie as duas transações (saída e entrada).' });
    }
    const { data: linhas } = await supabase.from('transacoes')
      .select('id, grupo_id, tipo, valor, categoria, carteira_nome, data, transferencia')
      .eq('grupo_id', req.grupoId).in('id', [saida_id, entrada_id]);
    if (!linhas || linhas.length !== 2) return res.status(404).json({ erro: 'Transação não encontrada neste grupo.' });
    const saida = linhas.find((t) => t.id === saida_id);
    const entrada = linhas.find((t) => t.id === entrada_id);

    if (!desfazer) {
      const { data: wallets } = await supabase.from('wallets').select('grupo_id, nome, tipo').eq('grupo_id', req.grupoId);
      const { confirmaPar } = require('../services/transferenciaPropria');
      const { ehTransferencia } = require('../services/resumoTransacoes');
      if (!confirmaPar(saida, entrada, wallets || [], ehTransferencia)) {
        return res.status(409).json({ erro: 'Estas duas não batem como uma transferência entre suas contas (valor, dia ou contas).' });
      }
    }
    const { error } = await supabase.from('transacoes')
      .update({ transferencia: !desfazer }).eq('grupo_id', req.grupoId).in('id', [saida_id, entrada_id]);
    if (error) return res.status(500).json({ erro: error.message });
    res.json({ ok: true, transferencia: !desfazer });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── Pagamento de fatura que só aparece na CONTA CORRENTE ────────────────────
// (services/pagamentoFaturaConta.js). A fatura do cartão segue em aberto
// porque o pagamento nunca chegou pelo cartão; a saída da conta, no valor
// exato, está logo ali. A tela SUGERE; o cliente confirma.

/** Faturas FECHADAS em aberto dos cartões do grupo, pelo valor que a tela mostra. */
async function faturasFechadasAbertas(grupoId, wallets) {
  const { statusFatura } = require('../services/faturaRollover');
  const { valorExibido } = require('../services/faturaVista');
  const { competenciaAtual, competenciaVizinha, hojeSP } = require('../services/cicloFatura');
  const hoje = hojeSP();
  const out = [];
  for (const c of (wallets || []).filter((w) => /cr[eé]dito/i.test(w.tipo || '') && w.dia_vencimento)) {
    let atual;
    try { atual = competenciaAtual(c); } catch { continue; }
    for (const passo of [0, -1, -2]) {
      try {
        const comp = passo ? competenciaVizinha(c, atual, passo) : atual;
        const st = await statusFatura(grupoId, c, comp);
        if (!(st.ciclo && st.ciclo.fimExcl <= hoje)) continue;  // só fatura que já FECHOU
        const v = await valorExibido(c, comp, st, {});
        if (!(v.restante > 0.01)) continue;
        // `fim` aqui = ÚLTIMO dia da fatura (`ultimo`): o pagamento conta a
        // partir do dia seguinte. É o fechamento no padrão; com a opção
        // "dia do fechamento vai pra próxima" (migration 200) é a véspera.
        out.push({ cartao_id: c.id, cartao_nome: c.nome, competencia: comp, fatura: v.fatura, restante: v.restante, fim: st.ciclo.ultimo || st.ciclo.fim, venc: st.ciclo.venc });
      } catch { /* cartão com dado ruim não derruba a sugestão */ }
    }
  }
  return out;
}

// GET /api/transacoes/pagamentos-fatura-sugeridos/:phone — sempre 200 com lista.
router.get('/pagamentos-fatura-sugeridos/:phone', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.json({ pares: [] });
    const grupoId = user.grupo_ativo;
    const P = require('../services/pagamentoFaturaConta');
    const { data: wallets } = await supabase.from('wallets')
      .select('id, grupo_id, nome, tipo, saldo, of_conta_id, dia_fechamento, dia_vencimento, fechamento_dia_proxima, of_limite_usado, moeda')
      .eq('grupo_id', grupoId);
    const faturas = await faturasFechadasAbertas(grupoId, wallets);
    if (!faturas.length) return res.json({ pares: [] });

    // Leitura estreita: só saídas com o VALOR de alguma fatura, na janela delas.
    const valores = [...new Set(faturas.flatMap((f) => [f.restante, f.fatura]))];
    const ini = faturas.map((f) => f.fim).sort()[0];
    const fim = P.somaDias(faturas.map((f) => f.venc).sort().slice(-1)[0], P.DIAS_APOS_VENC);
    const { data: txs } = await supabase.from('transacoes')
      .select('id, grupo_id, tipo, valor, categoria, observacao, carteira_nome, data')
      .eq('grupo_id', grupoId).eq('tipo', 'Gasto')
      .gt('data', ini).lte('data', `${fim}T23:59:59`).in('valor', valores).limit(500);
    const saidas = P.saidasDeConta(txs || [], wallets || []);
    if (!saidas.length) return res.json({ pares: [] });

    const { data: vinc } = await supabase.from('pagamentos_fatura')
      .select('transacao_id').eq('grupo_id', grupoId).in('transacao_id', saidas.map((t) => t.id));
    const ja = new Set((vinc || []).map((p) => p.transacao_id).filter(Boolean));
    const pares = P.paresPagamentoFatura(saidas, faturas, ja).map(({ saida, fatura }) => ({
      saida: { id: saida.id, valor: saida.valor, observacao: saida.observacao, carteira_nome: saida.carteira_nome, data: saida.data },
      fatura,
    }));
    res.json({ pares });
  } catch (err) {
    console.error('[pagamentos-fatura-sugeridos] falhou:', err.message);
    res.json({ pares: [] });
  }
});

// POST /api/transacoes/vincular-pagamento-fatura
//   { transacao_id, cartao_id, competencia, desfazer? }
// Registra a saída da conta como PAGAMENTO daquela fatura (pagamentos_fatura,
// com transacao_id) e a marca como transferência — as compras do cartão já
// contaram como gasto; contar a quitação também seria dobro.
// ⚠️ NÃO MEXE EM SALDO: a saída já debitou a conta quando entrou.
// ⚠️ O servidor RECALCULA a fatura e reconfere o par (a tela não decide).
router.post('/vincular-pagamento-fatura', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { transacao_id, cartao_id, competencia, desfazer } = req.body || {};
    if (!transacao_id || !cartao_id || !/^\d{4}-\d{2}$/.test(String(competencia || ''))) {
      return res.status(400).json({ erro: 'Informe a transação, o cartão e a fatura.' });
    }
    const { data: tx } = await supabase.from('transacoes')
      .select('id, grupo_id, tipo, valor, valor_moeda, carteira_nome, data, transferencia')
      .eq('id', transacao_id).eq('grupo_id', req.grupoId).maybeSingle();
    if (!tx) return res.status(404).json({ erro: 'Transação não encontrada neste grupo.' });

    if (desfazer) {
      const { error: e1 } = await supabase.from('pagamentos_fatura').delete()
        .eq('grupo_id', req.grupoId).eq('cartao_id', cartao_id).eq('transacao_id', transacao_id);
      if (e1) return res.status(500).json({ erro: e1.message });
      await supabase.from('transacoes').update({ transferencia: false }).eq('id', transacao_id).eq('grupo_id', req.grupoId);
      return res.json({ ok: true, vinculado: false });
    }

    const { data: wallets } = await supabase.from('wallets')
      .select('id, grupo_id, nome, tipo, saldo, of_conta_id, dia_fechamento, dia_vencimento, fechamento_dia_proxima, of_limite_usado, moeda')
      .eq('grupo_id', req.grupoId);
    const P = require('../services/pagamentoFaturaConta');
    if (!P.saidasDeConta([tx], wallets || []).length) {
      return res.status(409).json({ erro: 'A saída precisa ser de uma conta (não de cartão).' });
    }
    const fatura = (await faturasFechadasAbertas(req.grupoId, (wallets || []).filter((w) => w.id === cartao_id)))
      .find((f) => f.competencia === competencia);
    if (!fatura || !P.saidaPagaFatura(tx, fatura)) {
      return res.status(409).json({ erro: 'Esta saída não bate com o valor ou a data desta fatura.' });
    }
    const { data: ja } = await supabase.from('pagamentos_fatura')
      .select('id').eq('cartao_id', cartao_id).eq('transacao_id', transacao_id).maybeSingle();
    if (!ja) {
      const { error } = await supabase.from('pagamentos_fatura').insert({
        grupo_id: req.grupoId, cartao_id, competencia,
        valor: Math.round(Number(tx.valor_moeda ?? tx.valor) * 100) / 100,
        data: String(tx.data).slice(0, 10), transacao_id,
      });
      if (error) return res.status(500).json({ erro: error.message });
    }
    await supabase.from('transacoes').update({ transferencia: true }).eq('id', transacao_id).eq('grupo_id', req.grupoId);
    res.json({ ok: true, vinculado: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/transacoes/:phone?mes=2026-05&tipo=Gasto&categoria=Mercado&limit=50&offset=0&criado_por_me=true&criado_por_phone=XX
router.get('/:phone', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado' });
    const grupoId = user.grupo_ativo;

    const { mes, tipo, categoria, limit = 50, offset = 0, criado_por_me, ate, bill_id } = req.query;

    // ⚠️ "undefined" E "null" CHEGAM COMO STRING. `new URLSearchParams({ x:
    // undefined })` no cliente NÃO pula a chave — ela vira a string literal
    // "undefined", que é truthy aqui e ia direto pro `.eq()`. O Postgres
    // respondia `invalid input syntax for type uuid: "undefined"` e a rota
    // devolvia ZERO transações.
    //
    // Bug real: a aba Relatórios manda `criado_por` vazio quando o filtro de
    // membro está em "todos", que é o PADRÃO — então a aba "Lançamentos
    // pendentes" ficava vazia pra todo mundo (medido: 141 transações do mês
    // viravam 0). O cliente foi corrigido junto, mas esta trava fica: JS velho
    // em cache no navegador de alguém continua mandando o valor antigo.
    const limpo = (v) => (v === 'undefined' || v === 'null' || v === '' ? undefined : v);
    const criado_por = limpo(req.query.criado_por);
    const criado_por_phone = limpo(req.query.criado_por_phone);
    // Aba "Arquivadas" (migration 131): com ?arquivadas=1 devolve SÓ as que EU
    // escondi. Sem o parâmetro, elas ficam de fora de tudo.
    const verArquivadas = req.query.arquivadas === '1' || req.query.arquivadas === 'true';
    // Busca por descrição em TODOS os meses (a tela só tem o mês aberto).
    const buscaCrua = String(limpo(req.query.busca) || '').trim().slice(0, 60);
    const buscaTexto = buscaCrua ? `%${buscaCrua.replace(/[\\%_]/g, '\\$&')}%` : null;

    // Tenta com JOIN — se a FK não existir no schema, cai para SELECT * sem join
    let query = supabase.from('transacoes')
      .select('*, criador:users!transacoes_criado_por_fkey(id, name, phone, avatar_preset, avatar_cor)', { count: 'exact' })
      .eq('grupo_id', grupoId)
      .order('data', { ascending: false })
      .range(Number(offset), Number(offset) + Number(limit) - 1);

    // Ler TUDO em páginas (exportar CSV): centenas de linhas têm a mesma data, e
    // sem desempate uma delas podia cair entre duas páginas e sumir.
    if (req.query.estavel === '1') query = query.order('id');

    // Fatura do emissor (Open Finance, migration 101): filtro EXCLUSIVO com o
    // mês — a parcela é lançada com a data da COMPRA, então buscá-la por mês
    // não a acharia na fatura em que ela realmente é cobrada.
    if (bill_id)   query = query.eq('of_bill_id', bill_id);
    else if (mes)  query = query.gte("data", `${mes}-01`).lt("data", proximoMesPrimeiroDia(mes));
    if (ate)       query = query.lte('data', ate); // exclui lançamentos futuros (ex.: parcelas)
    if (tipo)      query = query.eq('tipo', tipo);
    if (categoria) query = filtrarCategoria(query, categoria);
    if (buscaTexto) query = query.ilike('observacao', buscaTexto);

    if (criado_por) {
      query = query.eq('criado_por', criado_por); // filtro por membro (user_id) — escopo do grupo
    } else if (criado_por_me === 'true') {
      query = query.eq('criado_por', user.id);
    } else if (criado_por_phone) {
      const { data: outro } = await supabase.from('users')
        .select('id').eq('phone', norm(criado_por_phone)).maybeSingle();
      if (outro?.id) query = query.eq('criado_por', outro.id);
    }

    query = await arquivadas.filtrar(query, {
      userId: user.id, mostrar: verArquivadas ? 'minhas' : 'nenhuma',
    });

    let { data, count, error } = await query;
    if (error) {
      // Fallback: mantém o criador com colunas seguras (sem preset/cor da
      // migration 048) pra o avatar do autor não sumir. Só cai pro '*' puro
      // se nem isso funcionar (FK ausente).
      console.warn('[transacoes] join fallback:', error.message);
      const baseQ2 = async (embed) => {
        let q = supabase.from('transacoes').select(embed, { count: 'exact' })
          .eq('grupo_id', grupoId)
          .order('data', { ascending: false })
          .range(Number(offset), Number(offset) + Number(limit) - 1);
        if (bill_id)   q = q.eq('of_bill_id', bill_id);
        else if (mes)  q = q.gte("data", `${mes}-01`).lt("data", proximoMesPrimeiroDia(mes));
        if (ate)       q = q.lte('data', ate);
        if (tipo)      q = q.eq('tipo', tipo);
        if (categoria) q = filtrarCategoria(q, categoria);
        if (buscaTexto) q = q.ilike('observacao', buscaTexto);
        q = await arquivadas.filtrar(q, { userId: user.id, mostrar: verArquivadas ? 'minhas' : 'nenhuma' });
        if (criado_por) q = q.eq('criado_por', criado_por);
        else if (criado_por_me === 'true') q = q.eq('criado_por', user.id);
        return q;
      };
      let r = await baseQ2('*, criador:users!transacoes_criado_por_fkey(id, name, phone)');
      if (r.error) r = await baseQ2('*');
      data = r.data; count = r.count;
    }
    // Alias wallet_nome → o frontend lê esse campo; no banco a coluna é carteira_nome
    const transacoes = (data || []).map(t => ({ ...t, wallet_nome: t.carteira_nome }));
    res.json({ transacoes, total: count || 0 });
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// POST /api/transacoes — cria transação pelo painel
// Divisão pedida junto com a criação (services/divisaoCompra.js). Nunca derruba
// a criação: a compra já foi gravada quando isto roda.
async function dividirDepoisDeCriar(grupoId, tx, divisao) {
  if (!divisao || !tx) return null;
  try {
    return await require('../services/divisaoCompra').dividirAoCriar({ grupoId, tx, divisaoBruta: divisao });
  } catch (e) {
    console.warn('[transacoes] divisão ao criar falhou:', e.message);
    return { ok: false, erro: 'A compra foi lançada, mas não consegui dividir agora. Divida pelo menu dela.' };
  }
}

router.post('/', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { phone, tipo, valor, observacao, carteira_nome, data, pago, recorrente,
      transferencia } = req.body;
    const categoria = categoriaParaGravar(req.body.categoria);
    // "Nos próximos meses" do Nova transação (chamado de 03/12/2026): quem
    // escolhe a conta na hora de pagar quer "Deixar a pagar" (nao_lancar).
    // Valor fora da lista vira undefined e cai no padrão da carteira.
    const modoFixa = ['lancar', 'nao_lancar'].includes(req.body?.modo_lancamento)
      ? req.body.modo_lancamento : undefined;
    const grupoId = req.grupoId;
    const userId  = req.userId;

    // Guardrail anti-conta-fantasma: casa a conta informada com uma wallet REAL
    // do grupo; se não existir, cai em 'Dinheiro' (nunca grava nome inexistente).
    // ⚠️ `select('*')` e NÃO `select('id, saldo, nome, moeda')`: pedir a coluna
    // `moeda` (migration 144) pelo NOME faria esta query falhar enquanto a
    // migration não roda — e ela é o caminho crítico do lançamento. Mesma lição
    // que já derrubou o Grow inteiro ("Usuário não encontrado") e está no
    // CLAUDE.md. Com `*` a coluna vem se existir e some se não existir.
    const { data: wsGrupo } = await supabase.from('wallets').select('*').eq('grupo_id', grupoId);
    const walletReal = (wsGrupo || []).find(w => normNome(w.nome) === normNome(carteira_nome));
    const contaFinal = walletReal ? walletReal.nome : 'Dinheiro';

    // ── Moeda da conta (144) × moeda base do grupo (168) ────────────────────
    // O valor digitado está na moeda DA CONTA. `camposTransacao` devolve o
    // valor congelado NA BASE do grupo pra `valor` — que é o que todo o resto
    // do sistema soma — e guarda o nativo + a taxa do dia ao lado.
    //
    // ⚠️ Conta na moeda da base devolve `{ valor, moeda:null, valor_moeda:null,
    // taxa_brl:null }`: a linha sai IDÊNTICA à de antes, sem efeito colateral.
    //
    // ⚠️ SEM CONTA ENCONTRADA, A MOEDA É A BASE — não o real. O lançamento cai
    // em 'Dinheiro', que num grupo em dólar é dólar; ler `undefined` como BRL
    // converteria o valor como se fosse real.
    const baseGrupo  = await moedaBaseTx(grupoId);
    const moedaConta = walletReal ? normalizarMoedaTx(walletReal.moeda) : baseGrupo;
    const tabelaTx   = await taxasParaBaseTx([moedaConta], baseGrupo);
    const campoMoeda = camposTransacao(parseFloat(valor), moedaConta, tabelaTx, baseGrupo);

    // Data FUTURA (fuso SP)? Um lançamento que ainda NÃO aconteceu não pode
    // entrar como "pago" nem debitar o saldo hoje.
    const hojeSP   = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const dataStr  = String(data || '').slice(0, 10);
    const ehFuturo = !!dataStr && dataStr > hojeSP;
    const mDia     = dataStr.match(/^\d{4}-\d{2}-(\d{2})/);
    const diaVenc  = mDia ? parseInt(mDia[1], 10) : new Date().getUTCDate();

    // "Recorrente" com data FUTURA = a pessoa está CADASTRANDO uma conta fixa que
    // ainda vai vencer — não existe gasto hoje. Cria SÓ a recorrência: no dia o
    // cron lança, debita e avisa. (Com data de hoje/passado o gasto já aconteceu:
    // lança agora + cria a recorrência, e o cron deduplica o mês.)
    if (recorrente && ehFuturo) {
      const { criarRecorrencia } = require('../services/recorrencias');
      const rec = await criarRecorrencia({
        grupoId, criadoPor: userId, tipo, categoria, valor,
        dia_vencimento: diaVenc, descricao: observacao, carteira: contaFinal,
        valor_variavel: false, modo_lancamento: modoFixa,
      });
      return res.json({ ok: true, somente_recorrencia: true, recorrencia: rec });
    }

    // ── CONTA CONECTADA AO OPEN FINANCE (pedido do dono, 23/12/2026) ─────────
    // O banco traz o lançamento: gravar um à mão aqui é a duplicata que o card
    // "Já chegou do banco" vivia juntando. Recusa o que nasce PAGO (gasto,
    // receita, estorno). O PENDENTE passa: é previsão (Extrato futuro), não
    // mexe em saldo e a absorção automática do sync o junta com a cobrança.
    const { ehConectada, MENSAGEM_CONTA_CONECTADA } = require('../services/contaConectada');
    if (ehConectada(walletReal) && !ehFuturo && pago !== false) {
      return res.status(409).json({
        codigo: 'conta_conectada',
        erro: `${MENSAGEM_CONTA_CONECTADA(walletReal.nome)} Se foi em dinheiro ou em outra conta, escolha uma conta manual.`,
      });
    }

    const idCurto = Math.random().toString(36).substring(2, 8).toUpperCase();

    const linha = {
      id_curto:      idCurto,
      grupo_id:      grupoId,
      criado_por:    userId,
      tipo,
      categoria,
      valor:         campoMoeda.valor,   // SEMPRE na base do grupo (congelado, ver moeda.js)
      observacao:    observacao || '',
      carteira_nome: contaFinal,
      pago:          ehFuturo ? false : (pago !== false),
      // Estorno/crédito na fatura do cartão: fica FORA de receita e de gasto
      // nos relatórios e ABATE a fatura (services/valorFatura.js). É o que
      // permite lançar um reembolso à mão — antes só o sync do Open Finance
      // conseguia produzir uma linha assim.
      transferencia: transferencia === true,
      data:          data || new Date().toISOString(),
    };
    // Campos de moeda só entram quando a conta NÃO está na base — assim a linha
    // fica byte a byte igual à de antes, e o insert não menciona colunas da 144.
    if (campoMoeda.moeda) {
      linha.moeda       = campoMoeda.moeda;
      linha.valor_moeda = campoMoeda.valor_moeda;
      linha.taxa_brl    = campoMoeda.taxa_brl;
    }

    let { data: tx, error } = await supabase.from('transacoes').insert(linha).select().single();
    // Tolerante à migration 144: sem ela, o lançamento em moeda estrangeira
    // ainda acontece (só sem o registro do câmbio) em vez de falhar.
    if (error && /moeda|valor_moeda|taxa_brl/i.test(error.message || '')) {
      const { moeda: _m, valor_moeda: _vm, taxa_brl: _t, ...semMoeda } = linha;
      ({ data: tx, error } = await supabase.from('transacoes').insert(semMoeda).select().single());
    }

    if (error) throw error;

    // Só debita o que está pago (futuro fica pendente até o dia chegar).
    //
    // ⚠️ O SALDO É DEBITADO NO VALOR NATIVO, não no BRL. Uma conta Nomad guarda
    // dólares: gastar US$ 50 tem de tirar 50 do saldo dela, não os R$ 270 que a
    // transação registra. Confundir os dois zeraria a conta do cliente em
    // poucos lançamentos.
    //
    // ⚠️ REGRA DE OURO: carteira de Open Finance não é debitada (nem estornada
    // no DELETE, nem reconciliada no PUT) — o saldo dela é o do banco. Os três
    // têm de pular juntos, senão criar e apagar a mesma linha não volta ao zero.
    if (tx.pago && walletReal && !walletReal.of_conta_id) {
      const mult = tipo === 'Gasto' ? -1 : 1;
      const valorNativo = campoMoeda.valor_moeda ?? campoMoeda.valor;
      await supabase.from('wallets')
        .update({ saldo: (walletReal.saldo || 0) + (valorNativo * mult) }).eq('id', walletReal.id);
    }

    // Limite de gasto: o alerta só existia pra lançamento vindo do zap — quem
    // usa o painel nunca era avisado, e hoje é por lá (e pelo Open Finance) que
    // entra o volume. Em background: aviso é efeito colateral, não pode atrasar
    // a resposta nem derrubar o lançamento se o WhatsApp falhar.
    //
    // ⚠️ SEM A CONDIÇÃO `tx.pago`, e isso é correção de bug (24/09/2026). A SOMA
    // do limite conta todo gasto do mês, pago ou pendente — mas o gatilho só
    // rodava no pago. Quem lança como pendente estourava o teto sem aviso nenhum:
    // a tela dizia 823% e o WhatsApp ficava mudo. Gatilho e soma têm de olhar o
    // MESMO conjunto.
    if (tipo === 'Gasto') {
      require('../services/limites').verificarLimiteEmBackground(grupoId, phone);
    }

    // Toggle "Recorrente" com data de hoje/passado: o gasto já aconteceu (lançado
    // acima) e ainda vira conta fixa pros próximos meses. O cron deduplica o mês
    // atual (mesma categoria+valor+dia), então não duplica o lançamento de hoje.
    if (recorrente) {
      try {
        const { criarRecorrencia } = require('../services/recorrencias');
        const rec = await criarRecorrencia({
          grupoId, criadoPor: userId, tipo, categoria, valor,
          dia_vencimento: diaVenc, descricao: observacao, carteira: contaFinal,
          valor_variavel: false, modo_lancamento: modoFixa,
        });
        // ⚠️ ESTE LANÇAMENTO É O DESTE MÊS DA CONTA FIXA: amarra (migration
        // 165). Sem o vínculo, a ocorrência do mês aparecia "atrasada" em
        // Previstos numa conta que a pessoa acabou de pagar, e o "Paguei" dela
        // criaria um segundo lançamento (chamado de 03/12/2026). Também tira o
        // cron da dependência do dedup por categoria + valor.
        // Só no MÊS CORRENTE: a conta nasce hoje, mês anterior não tem ocorrência.
        const competencia = (dataStr || hojeSP).slice(0, 7);
        if (rec?.id && competencia === hojeSP.slice(0, 7)) {
          const { error: eVinc } = await supabase.from('transacoes')
            .update({ recorrencia_id: rec.id, competencia }).eq('id', tx.id).is('recorrencia_id', null);
          if (eVinc) console.warn('[transacoes] vínculo com a conta fixa falhou:', eVinc.message);
          else Object.assign(tx, { recorrencia_id: rec.id, competencia });
        }
      } catch (e) { console.error('[transacoes] recorrência do modal falhou:', e.message); }
    }

    // Compra DIVIDIDA com outra pessoa (migration 206). A compra já está
    // gravada: se a divisão falhar, a tela avisa e a pessoa divide depois.
    const divisaoResultado = await dividirDepoisDeCriar(grupoId, tx, req.body?.divisao);
    res.json(divisaoResultado ? { ...tx, divisao_resultado: divisaoResultado } : tx);
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// POST /api/transacoes/parcelado — compra parcelada NO CARTÃO DE CRÉDITO.
// Cria N transações (uma por mês), cada uma = valor_parcela. `pagas` = array com
// os números das parcelas já pagas (1..N). O modelo "1 tx por mês" faz o cartão
// mostrar a fatura mês a mês e o limite comprometido (soma das parcelas) sozinho.
router.post('/parcelado', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { categoria, observacao, carteira_nome, valor_parcela, num_parcelas, data, pagas } = req.body;
    const grupoId = req.grupoId, userId = req.userId;

    const n  = parseInt(num_parcelas, 10);
    const vp = parseFloat(valor_parcela);
    if (!Number.isInteger(n) || n < 1 || n > 60) return res.status(400).json({ erro: 'Número de parcelas inválido (1 a 60).' });
    if (!(vp > 0)) return res.status(400).json({ erro: 'Valor da parcela inválido.' });

    // Parcelado é só em CARTÃO DE CRÉDITO.
    const { data: wsGrupo } = await supabase.from('wallets').select('id, nome, tipo, saldo, moeda, of_conta_id').eq('grupo_id', grupoId);
    const card = (wsGrupo || []).find(w => normNome(w.nome) === normNome(carteira_nome) && w.tipo === 'Crédito');
    if (!card) return res.status(400).json({ erro: 'Compra parcelada só pode ser lançada em um cartão de crédito.' });
    // Cartão conectado: as parcelas chegam pelo banco (ver POST /).
    const { ehConectada, MENSAGEM_CONTA_CONECTADA } = require('../services/contaConectada');
    if (ehConectada(card)) {
      return res.status(409).json({ codigo: 'conta_conectada', erro: `${MENSAGEM_CONTA_CONECTADA(card.nome)} As parcelas aparecem sozinhas na fatura.` });
    }

    // Cartão fora da moeda base do grupo (migration 168): o valor digitado está
    // na moeda DO CARTÃO — a parcela guarda o original em `valor_moeda` (é o
    // que a fatura soma) e `valor` convertido, igual ao POST avulso. Cartão na
    // base devolve `moeda` null e a linha sai idêntica à de antes.
    const baseGrupo   = await moedaBaseTx(grupoId);
    const moedaCartao = card.moeda == null ? baseGrupo : normalizarMoedaTx(card.moeda);
    const campoMoeda  = camposTransacao(vp, moedaCartao, await taxasParaBaseTx([moedaCartao], baseGrupo), baseGrupo);
    const valoresDaParcela = campoMoeda.moeda
      ? { valor: campoMoeda.valor, moeda: campoMoeda.moeda, valor_moeda: campoMoeda.valor_moeda, taxa_brl: campoMoeda.taxa_brl }
      : { valor: vp };

    const pagasSet = new Set((Array.isArray(pagas) ? pagas : []).map(Number));
    const grupoParcela = 'P' + Math.random().toString(36).substring(2, 10).toUpperCase();
    // Data da 1ª parcela (meio-dia evita virar o dia por fuso). Parcela i = 1ª + (i-1) meses.
    const base = data ? new Date(`${String(data).slice(0, 10)}T12:00:00`) : new Date();

    const rows = [];
    for (let i = 1; i <= n; i++) {
      const d = new Date(base.getFullYear(), base.getMonth() + (i - 1), base.getDate(), 12, 0, 0);
      rows.push({
        id_curto:      Math.random().toString(36).substring(2, 8).toUpperCase(),
        grupo_id:      grupoId,
        criado_por:    userId,
        tipo:          'Gasto',
        categoria:     categoriaParaGravar(categoria) || '📦 Outros',
        ...valoresDaParcela,
        observacao:    (observacao || '').toString().slice(0, 200),
        carteira_nome: card.nome,
        pago:          pagasSet.has(i),
        data:          d.toISOString(),
        parcela_num:   i,
        parcela_total: n,
        parcela_grupo: grupoParcela,
      });
    }

    const { data: inseridas, error } = await supabase.from('transacoes').insert(rows).select('id');
    if (error) throw error;

    // Simetria com o POST single: parcela PAGA desconta o saldo do cartão (as
    // futuras ficam pago=false e não mexem). O DELETE reverte por parcela paga.
    const pagasCount = rows.filter(r => r.pago).length;
    if (pagasCount > 0) {
      await supabase.from('wallets')
        .update({ saldo: (card.saldo || 0) - (vp * pagasCount) }).eq('id', card.id);
    }

    const divisaoResultado = inseridas?.[0]?.id
      ? await dividirDepoisDeCriar(grupoId, { ...rows[0], id: inseridas[0].id }, req.body?.divisao)
      : null;
    res.json({ ok: true, parcela_grupo: grupoParcela, criadas: inseridas?.length || n, divisao_resultado: divisaoResultado || undefined });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/transacoes/bulk — importação em massa (OFX/CSV/PDF)
//
// `mover_fitids` + `carteira_destino` (opcionais): lançamentos deste arquivo que
// JÁ foram importados noutra conta do grupo vão pra conta escolhida agora — é a
// saída de quem importou a fatura na conta errada (services/importacaoExtrato.js).
// A resposta diz o que aconteceu com cada parte: `inserted`, `duplicados`
// (já existiam e ficaram onde estavam) e `movidas`.
router.post('/bulk', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const transacoes = Array.isArray(req.body?.transacoes) ? req.body.transacoes : null;
    const moverFitids = Array.isArray(req.body?.mover_fitids) ? req.body.mover_fitids : [];
    if (!transacoes || (transacoes.length === 0 && moverFitids.length === 0)) {
      return res.status(400).json({ erro: 'Lista de transações vazia.' });
    }
    if (transacoes.length > 1000 || moverFitids.length > 1000) {
      return res.status(400).json({ erro: 'Limite de 1000 transações por importação.' });
    }

    // Dedup por FITID (id único da transação no OFX): descarta o que já existe
    // no grupo. Rede de segurança contra reimportar o mesmo extrato.
    const fitidsEnviados = transacoes.map(t => t.fitid).filter(Boolean);
    let jaExistem = new Set();
    if (fitidsEnviados.length) {
      const { data: existentes } = await supabase.from('transacoes')
        .select('fitid').eq('grupo_id', req.grupoId).in('fitid', fitidsEnviados);
      jaExistem = new Set((existentes || []).map(e => e.fitid));
    }

    // Guardrail anti-conta-fantasma: casa cada carteira_nome com uma wallet REAL
    // do grupo; se não existir, cai em 'Dinheiro'. Evita gravar conta que não
    // existe (cliente antigo/bug), que sumia com o dinheiro em conta nenhuma.
    const { data: walletsGrupo } = await supabase.from('wallets').select('id, nome, tipo, saldo, of_conta_id').eq('grupo_id', req.grupoId);
    const nomesReais = new Map((walletsGrupo || []).map(w => [normNome(w.nome), w.nome]));
    const reconciliarConta = (cn) => {
      const k = normNome(cn);
      if (!k || k === 'dinheiro') return 'Dinheiro';
      return nomesReais.get(k) || 'Dinheiro';
    };

    const rows = transacoes
      .filter(t => !t.fitid || !jaExistem.has(t.fitid))
      .map(t => ({
        id_curto:      Math.random().toString(36).substring(2, 8).toUpperCase(),
        grupo_id:      req.grupoId,
        criado_por:    req.userId,
        tipo:          t.tipo === 'Recebimento' ? 'Recebimento' : 'Gasto',
        categoria:     t.categoria || '📦 Outros',
        valor:         Math.abs(parseFloat(t.valor) || 0),
        observacao:    (t.observacao || '').toString().slice(0, 200),
        carteira_nome: reconciliarConta(t.carteira_nome),
        pago:          t.pago !== false,
        data:          t.data,
        fitid:         t.fitid || null,
      }));

    const { moverImportadas, efeitoDoLote } = require('../services/importacaoExtrato');
    const { moverSaldo } = require('../services/saldoCarteira');
    const somarNoSaldo = async (linhas) => {
      for (const { carteira, delta } of efeitoDoLote(linhas, walletsGrupo)) {
        await moverSaldo(carteira, delta);
        carteira.saldo = (Number(carteira.saldo) || 0) + delta;   // o lote pode passar aqui duas vezes
      }
    };

    // Já importadas noutra conta → pra conta escolhida agora. Só pra carteira que
    // EXISTE no grupo: o `reconciliarConta` cairia em 'Dinheiro' e moveria tudo
    // pra uma conta que a pessoa nem escolheu.
    let movidas = 0;
    if (moverFitids.length) {
      const destino = nomesReais.get(normNome(req.body?.carteira_destino || transacoes[0]?.carteira_nome));
      if (destino) {
        // As que somaram no saldo levam o valor junto. Sem a 215 a coluna não
        // existe, a leitura falha e nada é ajustado (como sempre foi).
        const { data: somadas } = await supabase.from('transacoes').select('tipo, valor, pago, carteira_nome')
          .eq('grupo_id', req.grupoId).in('fitid', moverFitids).is('of_tx_id', null).is('fora_do_saldo', null).neq('carteira_nome', destino);
        ({ movidas } = await moverImportadas(supabase, { grupoId: req.grupoId, fitids: moverFitids, destino }));
        await somarNoSaldo([
          ...(somadas || []).map((t) => ({ ...t, tipo: t.tipo === 'Gasto' ? 'Recebimento' : 'Gasto' })),
          ...(somadas || []).map((t) => ({ ...t, carteira_nome: destino })),
        ]);
      }
    }

    const duplicados = transacoes.length - rows.length;
    if (rows.length === 0) return res.json({ inserted: 0, duplicados, movidas });

    // Regra do usuário manda sobre o motor de palavras (migration 104): quem já
    // corrigiu "FernandoPeixoto" não vai ver o extrato novo cair em "Outros".
    try {
      const { aplicarRegrasEmLote } = require('../services/regrasCategoria');
      await aplicarRegrasEmLote(req.grupoId, rows);
    } catch { /* migration 104 pendente */ }

    // Padrão: NÃO mexe no saldo (a pessoa informou o saldo de hoje, que já
    // reflete o extrato) e marca a linha, pra excluir também não mexer (215).
    // `somar_saldo`: o saldo cadastrado era o de ANTES do extrato, então
    // saldo + entradas − saídas. Só o que entrou agora: repetido não soma.
    const somar = req.body?.somar_saldo === true;
    let { data, error } = await supabase.from('transacoes')
      .insert(somar ? rows : rows.map((r) => ({ ...r, fora_do_saldo: true }))).select('id');
    if (error && !somar && /fora_do_saldo/i.test(error.message || '')) {
      ({ data, error } = await supabase.from('transacoes').insert(rows).select('id'));
    }
    if (error) throw error;
    if (somar) await somarNoSaldo(rows);

    // Importar extrato costuma ser o que ESTOURA o limite do mês. Uma chamada
    // só depois do lote (a dedup do serviço garante um aviso por limite por mês).
    if (rows.some((r) => r.tipo === 'Gasto' && r.pago)) {
      require('../services/limites').verificarLimiteEmBackground(req.grupoId, null);
    }

    res.json({ inserted: data?.length || 0, duplicados, movidas });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/transacoes/:id/rateio — divide o lançamento em N categorias.
//
// ⚠️ SUBSTITUI a transação: insere as partes e apaga a original. Não existe
// linha-pai, então nenhuma soma do painel precisa saber que rateio existe.
// A regra e as recusas estão em services/rateio.js (eval:rateio).
//
// ⚠️ NÃO MEXE EM SALDO — de propósito. As partes somam exatamente o valor da
// original, então o efeito líquido na carteira é ZERO. Passar pelo POST/DELETE
// normais ajustaria o saldo duas vezes (uma pra cada lado) e o deixaria errado.
//
// ⚠️ ORDEM DE ESCRITA: INSERE primeiro, APAGA depois. O Supabase não dá
// transação aqui, então a ordem é a única proteção que existe:
//   · inserir → apagar: se o apagar falhar, dá pra desfazer as partes e o
//     usuário volta ao estado original;
//   · apagar → inserir: se o inserir falhar, o lançamento SUMIU.
// Entre perder o dinheiro do usuário e contá-lo em dobro por um instante,
// nenhum dos dois é aceitável — mas só o primeiro é irreversível.
// ── CHAVES ÚNICAS: SOLTAR ANTES DE INSERIR, DEVOLVER SE DER ERRADO ─────────
//
// Chamado de 02/12/2026: "dividir um pix enviado… duplicate key value violates
// unique constraint uq_transacoes_of_tx". `of_tx_id` (069) e `pluggy_tx_id`
// (054) têm índice ÚNICO, e a ordem "insere → apaga" deste arquivo punha, por
// um instante, a linha nova E a antiga com a mesma chave. NENHUM lançamento
// vindo do banco podia ser dividido (nem juntado de volta).
//
// ⚠️ A ORDEM DE ESCRITA CONTINUA A MESMA (nunca apagar antes de inserir). A
// chave só sai da linha que vai embora logo antes do insert, e TODA falha
// depois disso devolve a chave antes de responder, porque linha de banco sem
// `of_tx_id` seria reimportada pelo sync (o valor contado em dobro).
// `fitid` não tem índice único, então não precisa passar por aqui.
const CHAVES_UNICAS = ['of_tx_id', 'pluggy_tx_id'];

async function soltarChavesUnicas(linhas, grupoId) {
  const presas = (linhas || [])
    .map((l) => ({ id: l.id, chaves: Object.fromEntries(CHAVES_UNICAS.filter((c) => l[c] != null).map((c) => [c, l[c]])) }))
    .filter((p) => Object.keys(p.chaves).length);
  const soltas = [];
  const devolver = async () => {
    for (const p of soltas) {
      const { error } = await supabase.from('transacoes').update(p.chaves).eq('id', p.id).eq('grupo_id', grupoId);
      if (error) console.error(`[rateio] ⚠️ NÃO devolvi as chaves da tx ${p.id}:`, JSON.stringify(p.chaves), error.message);
    }
  };
  for (const p of presas) {
    const nulos = Object.fromEntries(Object.keys(p.chaves).map((c) => [c, null]));
    const { error } = await supabase.from('transacoes').update(nulos).eq('id', p.id).eq('grupo_id', grupoId);
    if (error) { await devolver(); throw error; }
    soltas.push(p);
  }
  return devolver;
}

// Insere tirando SÓ a coluna de rótulo que o banco disser que não existe.
//
// ⚠️ Antes tirava as DUAS (rateio_grupo e rateio_origem) quando faltava uma.
// Medido em 03/12/2026: a 152 (rateio_origem) não rodou e a 151 (rateio_grupo)
// sim. As partes saíam sem rateio_grupo e o "voltar ao normal" respondia 404
// pra TODA divisão. Tirando só a que falta, o vínculo entre as partes fica.
// Até 2 tentativas extras: o Postgres cita uma coluna por vez.
const ROTULOS_RATEIO = ['rateio_grupo', 'rateio_origem'];
async function inserirRateio(linhas, { unica = false } = {}) {
  let lista = linhas;
  const tirar = new Set();
  for (let tentativa = 0; tentativa <= ROTULOS_RATEIO.length; tentativa++) {
    let q = supabase.from('transacoes').insert(lista).select('id');
    if (unica) q = q.single();
    const r = await q;
    if (!r.error) return r;
    const falta = ROTULOS_RATEIO.find((c) => !tirar.has(c) && new RegExp(c, 'i').test(r.error.message || ''));
    if (!falta) return r;
    tirar.add(falta);
    const semFalta = (l) => Object.fromEntries(Object.entries(l).filter(([k]) => !tirar.has(k)));
    lista = Array.isArray(linhas) ? linhas.map(semFalta) : semFalta(linhas);
  }
  return { data: null, error: { message: 'Não consegui gravar o lançamento.' } };
}

router.post('/:id/rateio', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  let devolverChaves = null;
  try {
    const partes = req.body?.partes;

    const { data: tx, error: eGet } = await supabase.from('transacoes')
      .select('*').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (eGet)  return res.status(500).json({ erro: eGet.message });
    if (!tx)   return res.status(404).json({ erro: 'Lançamento não encontrado.' });

    const grupo = randomUUID();
    const { erro, linhas } = montarRateio(tx, partes, grupo);
    if (erro) return res.status(422).json({ erro });

    // 0) a original solta as chaves únicas que a 1ª parte vai herdar
    devolverChaves = await soltarChavesUnicas([tx], req.grupoId);

    // 1) as partes entram
    // Sem a 151/152 as colunas não existem: `inserirRateio` tira só a que
    // falta, pra a função valer antes das migrations. As duas são só RÓTULO — o
    // que se perde é o vínculo entre as partes (151) ou a categoria original
    // (152; aí o desfazer cai no palpite da maior parte), nunca o dinheiro.
    const { data: criadas, error: eIns } = await inserirRateio(linhas);
    if (eIns) {
      await devolverChaves();
      return res.status(500).json({ erro: eIns.message });
    }
    if (!criadas || !criadas.length) {
      await devolverChaves();
      return res.status(500).json({ erro: 'Não consegui criar as partes.' });
    }

    // 2) a original sai
    const { error: eDel } = await supabase.from('transacoes')
      .delete().eq('id', tx.id).eq('grupo_id', req.grupoId);
    if (eDel) {
      // Desfaz as partes pra não deixar o valor contado em dobro.
      // ⚠️ Partes fora ANTES de devolver as chaves: a 1ª parte as carrega.
      const ids = (criadas || []).map((r) => r.id);
      if (ids.length) await supabase.from('transacoes').delete().in('id', ids);
      await devolverChaves();
      return res.status(500).json({ erro: `Não consegui remover o lançamento original: ${eDel.message}` });
    }

    res.json({ ok: true, grupo, partes: (criadas || []).length });
  } catch (err) {
    if (devolverChaves) await devolverChaves().catch(() => {});
    res.status(500).json({ erro: err.message });
  }
});

// POST /api/transacoes/rateio/:grupo/desfazer — junta as partes de volta.
//
// ⚠️ MESMA ORDEM DE ESCRITA DO RATEIO, e pela mesma razão: INSERE a linha
// unificada primeiro, APAGA as partes depois. Sem transação no Supabase, a
// ordem é a única proteção — apagar antes e falhar ao inserir faria o
// lançamento SUMIR. Contar em dobro por um instante é ruim; perder é pior.
//
// ⚠️ NÃO MEXE EM SALDO. A linha unificada tem a mesma carteira e o mesmo total
// das partes, então o efeito líquido é ZERO. É por isso que `montarDesfazer`
// RECUSA quando as partes divergem em conta/tipo/pago/transferência: aí o
// efeito deixaria de ser zero e o saldo do usuário mudaria sem ele pedir.
router.post('/rateio/:grupo/desfazer', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  let devolverChaves = null;
  try {
    const { data: partes, error: eGet } = await supabase.from('transacoes')
      .select('*').eq('rateio_grupo', req.params.grupo).eq('grupo_id', req.grupoId);

    // Sem a migration 151 não há como agrupar — é o único caso em que o
    // desfazer não existe, e dizer isso é melhor que um 500 sem explicação.
    if (eGet) {
      if (/rateio_grupo/i.test(eGet.message || '')) {
        return res.status(422).json({ erro: 'Este painel ainda não tem o vínculo entre as partes (migration 151 pendente).' });
      }
      return res.status(500).json({ erro: eGet.message });
    }
    if (!partes || !partes.length) {
      return res.status(404).json({ erro: 'Lançamento dividido não encontrado.' });
    }

    const { erro, linha, ids, aviso } = montarDesfazer(partes, await formatadorDoGrupo(req.grupoId));
    if (erro) return res.status(422).json({ erro });

    // 0) as partes soltam as chaves únicas que a linha unificada vai herdar
    devolverChaves = await soltarChavesUnicas(partes.filter((p) => ids.includes(p.id)), req.grupoId);

    // 1) a linha unificada entra
    const { data: criada, error: eIns } = await inserirRateio(linha, { unica: true });
    if (eIns) {
      await devolverChaves();
      return res.status(500).json({ erro: eIns.message });
    }
    if (!criada) { await devolverChaves(); return res.status(500).json({ erro: 'Não consegui recriar o lançamento.' }); }

    // 2) as partes saem
    //
    // ⚠️ Apaga por ID e restrito ao grupo. Apagar por `rateio_grupo` seria mais
    // curto e ERRADO: entre a leitura e agora alguém do grupo compartilhado
    // pode ter dividido de novo, e a lista de ids é a foto do que eu de fato
    // conferi e somei.
    const { error: eDel } = await supabase.from('transacoes')
      .delete().in('id', ids).eq('grupo_id', req.grupoId);
    if (eDel) {
      // Desfaz a linha nova, pra não deixar o valor contado em dobro.
      // ⚠️ Linha nova fora ANTES de devolver as chaves: ela as carrega.
      await supabase.from('transacoes').delete().eq('id', criada.id);
      await devolverChaves();
      return res.status(500).json({ erro: `Não consegui remover as partes: ${eDel.message}` });
    }

    res.json({ ok: true, id: criada.id, partes: ids.length, aviso: aviso || null });
  } catch (err) {
    if (devolverChaves) await devolverChaves().catch(() => {});
    res.status(500).json({ erro: err.message });
  }
});

// PUT /api/transacoes/:id — edita (update PARCIAL: só os campos enviados)
router.put('/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const {
      tipo, categoria, valor, observacao, carteira_nome, data, pago,
      recorrencia_id, competencia,
    } = req.body;
    let patch = {};
    if (tipo !== undefined)          patch.tipo = tipo;
    if (categoria !== undefined)     patch.categoria = categoria;
    if (valor !== undefined)         patch.valor = parseFloat(valor);
    if (observacao !== undefined)    patch.observacao = observacao;
    if (carteira_nome !== undefined) patch.carteira_nome = carteira_nome;
    if (data !== undefined)          patch.data = data;
    if (pago !== undefined)          patch.pago = pago;

    // ── Vínculo com a OCORRÊNCIA (migration 165) ────────────────────────────
    //
    // Permite que UMA chamada corrija a linha E a amarre à conta fixa que ela
    // resolve. Serve às linhas que o cron criou ANTES da Fase B (sem vínculo):
    // ao corrigi-las, elas ganham o vínculo e param de depender do casamento
    // por texto.
    //
    // ⚠️ A RECORRÊNCIA TEM DE SER DO MESMO GRUPO. O resto da rota já se protege
    // por `grupo_id`, mas este campo aponta pra OUTRA tabela — sem a checagem,
    // dava pra amarrar a própria transação a uma conta fixa alheia.
    if (recorrencia_id !== undefined) {
      if (recorrencia_id === null) {
        patch.recorrencia_id = null;
        patch.competencia = null;
      } else {
        const { data: rec } = await supabase.from('recorrencias')
          .select('id').eq('id', recorrencia_id).eq('grupo_id', req.grupoId).maybeSingle();
        if (!rec) return res.status(404).json({ erro: 'conta fixa nao encontrada neste grupo' });
        if (!/^\d{4}-\d{2}$/.test(competencia || '')) {
          return res.status(400).json({ erro: 'competencia (YYYY-MM) obrigatoria ao vincular' });
        }
        patch.recorrencia_id = recorrencia_id;
        patch.competencia = competencia;
      }
    }

    // Estado ANTES (pra reconciliar o saldo da carteira pela diferença).
    const { data: antes } = await supabase.from('transacoes')
      .select('*').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();

    // Data mudada À MÃO numa linha do banco: trava, pra o sync não desfazer
    // (relato do Breno, 14/12/2026 — services/dataTravada.js).
    patch = travarSeMudouData(antes, patch);

    // O formulário só conhece Gasto/Recebimento: sem isto, editar a data de uma
    // transferência a transformava em gasto e perdia a conta de destino.
    if (transfConta.ehTransferenciaDeContas(antes)) patch = transfConta.patchDaTransferencia(antes, patch);

    // ── "Transferência entre minhas contas" (relato do Breno, nov/2026) ──────
    // O banco classifica errado (TED do financiamento como transferência; Pix
    // pra si mesmo como gasto) e a pessoa não tinha como trocar. Só entra no
    // patch quando MUDA — editar outra coisa numa linha marcada (inclusive em
    // cartão) segue exatamente como antes. A regra mora em
    // services/marcaTransferencia.js (eval:marca-transferencia).
    // ⚠️ Não mexe em saldo: só vale pra linha do banco, e conta do Open Finance
    // nunca tem saldo ajustado aqui (o `ajustesDeSaldo` abaixo também pula
    // quando um dos lados é transferência).
    const { transferencia } = req.body;
    if (transferencia !== undefined && antes && transferencia !== (antes.transferencia === true)) {
      const { data: carteiras } = await supabase.from('wallets').select('nome, tipo').eq('grupo_id', req.grupoId);
      const chave = (s) => String(s || '').trim().toLowerCase();
      const carteira = (carteiras || []).find((w) => chave(w.nome) === chave(antes.carteira_nome)) || null;
      const { validarMarcaTransferencia } = require('../services/marcaTransferencia');
      const v = validarMarcaTransferencia({
        antes, carteira, transferencia,
        categoriaFinal: patch.categoria !== undefined ? patch.categoria : antes.categoria,
      });
      if (!v.ok) return res.status(v.status).json({ erro: v.erro });
      patch.transferencia = transferencia;
    }

    // ⚠️ LINHA CONVERTIDA (conta/cartão fora da moeda base, migration 168): a
    // tela edita o `valor` NA BASE, e o original em `valor_moeda` tem de andar
    // junto — é por ele que a fatura do cartão e o saldo da conta andam. Linha
    // na base (`moeda` null) devolve `undefined` e o patch sai como antes.
    if (patch.valor !== undefined) {
      const original = originalDoValorNaBase(patch.valor, antes);
      if (original !== undefined) patch.valor_moeda = original;
    }

    // Só edita transação do próprio grupo (anti-IDOR)
    let { data: tx, error } = await supabase.from('transacoes')
      .update(patch).eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single();
    // Sem a migration 208 a edição sai como antes, só sem a trava.
    if (faltaColunaTravada(error)) {
      ({ data: tx, error } = await supabase.from('transacoes')
        .update(semTrava(patch)).eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single());
    }
    if (error) throw error;

    // Reconcilia o saldo da carteira: efeito = pago ? (Gasto −valor / Receita +valor) : 0.
    // Aplica a DIFERENÇA (depois − antes) — cobre marcar pendente→pago (ex.: confirmar
    // um "previsto" variável), mudar o valor de um pago, ou trocar de conta. Pula
    // transferências e fatura de cartão (têm débito próprio) pra não contar em dobro.
    try {
      // ⚠️ A ARITMÉTICA MORA EM `services/alterarTransacao.js`, não mais aqui.
      // Ela nasceu nesta rota, e o WhatsApp passou a precisar da mesma conta
      // (pedido de cliente: "poder ALTERAR o lançamento, não só excluir").
      // Duas cópias divergentes é exatamente o erro que este projeto já pagou
      // caro — 5 vezes no vencimento de dívida, 7 no valor da fatura.
      // `eval:alterar-transacao` §1 compara o serviço, caso a caso, com a
      // versão que estava escrita aqui: regressão zero.
      if (transfConta.ehTransferenciaDeContas(antes)) await transfConta.aplicarNosSaldos(req.grupoId, antes, tx);
      const { ajustes } = ajustesDeSaldo(antes, tx);
      for (const { nome, delta } of ajustes) {
        const { data: w } = await supabase.from('wallets')
          .select('id, saldo, of_conta_id').eq('grupo_id', req.grupoId).ilike('nome', nome).maybeSingle();
        // ⚠️ REGRA DE OURO: em carteira de Open Finance o saldo é do BANCO.
        //
        // Mexer nele aqui produz um número que ninguém pediu e que o próximo
        // sync desfaz — ou seja, um valor errado que aparece, some sozinho e
        // não deixa rastro pra ninguém entender o que houve. Medido: 131 das
        // 601 carteiras da base (22%) são de OF.
        //
        // A transação continua sendo editada normalmente; o que deixa de
        // acontecer é a Sora discordar do extrato do banco.
        if (w && !w.of_conta_id) {
          await supabase.from('wallets').update({ saldo: (w.saldo || 0) + delta }).eq('id', w.id);
        }
      }
    } catch (e) { console.warn('[transacoes PUT] reconcilia saldo falhou:', e.message); }

    // "Vale pra todas": a correção do usuário vira REGRA do estabelecimento
    // (migration 104) e é aplicada nas transações que já existem. Assim ele
    // corrige "FernandoPeixoto" uma vez, não todo mês. Best-effort: falhar aqui
    // não pode desfazer a edição que já foi salva.
    // "Aplicar nas outras parcelas desta compra": nome e categoria da parcela
    // editada vão pras irmãs (mesmo `parcela_grupo`). Roda ANTES da regra: as
    // irmãs já ficam na categoria certa e a regra não as conta de novo.
    let parcelas = null;
    if (req.body?.aplicar_parcelas && antes && tx) {
      try {
        parcelas = await require('../services/parcelasIrmas')
          .aplicarNasParcelas({ grupoId: req.grupoId, antes, depois: tx });
      } catch (e) { console.warn('[transacoes PUT] parcelas da compra falharam:', e.message); }
    }

    // ⚠️ A REGRA USA A DESCRIÇÃO DE ANTES DA EDIÇÃO. Ela casa as OUTRAS
    // transações da loja, que continuam com o nome do banco; com o nome novo
    // (relato do Bruno: "Mlp*Kabum-Fast Shop" renomeado pra "Boombox 4") a
    // regra nascia como "boombox" e não alcançava linha nenhuma.
    let regra = null;
    if (req.body?.aplicar_todas && categoria !== undefined && tx) {
      try {
        regra = await aplicarCategoriaNoEstabelecimento({
          grupoId: req.grupoId, userId: req.userId,
          descricao: (antes && antes.observacao) || tx.observacao, categoria, ignorarId: tx.id,
        });
      } catch (e) { console.warn('[transacoes PUT] regra de categoria falhou:', e.message); }
    }

    res.json({ ...tx, regra, parcelas });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/transacoes/antecipar-cartao — paga parcelas do cartão debitando
// de uma conta bancária. Pagar fatura é uma transferência (conta → cartão):
// marca as parcelas como pagas (libera limite) e debita o saldo da conta,
// sem criar gasto novo (não duplica nos relatórios).
router.post('/antecipar-cartao', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { ids, conta_nome } = req.body;
    const grupoId = req.grupoId;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ erro: 'Nenhuma parcela informada.' });
    }
    if (!conta_nome) return res.status(400).json({ erro: 'Conta de pagamento não informada.' });

    // Soma só das parcelas em aberto (evita debitar o que já estava pago)
    const { data: parcelas } = await supabase.from('transacoes')
      .select('id, valor, pago, moeda, carteira_nome').eq('grupo_id', grupoId).in('id', ids);
    const emAberto = (parcelas || []).filter(p => p.pago === false);
    if (emAberto.length === 0) return res.json({ ok: true, debitado: 0 });

    // ⚠️ Parcela de cartão em outra moeda que a do grupo (migration 168): sem
    // antecipação manual — ver moeda.cartaoForaDaBase. `moeda` só é preenchida
    // quando a carteira NÃO está na base, então a base só é lida quando há uma
    // assim. Recusa ANTES de marcar qualquer parcela. Grupo em real nunca recusa.
    const foraDaBase = emAberto.find(p => p.moeda);
    if (foraDaBase) {
      const baseGrupo = await moedaBaseTx(grupoId);
      const cartaoDaParcela = { nome: foraDaBase.carteira_nome, moeda: foraDaBase.moeda };
      if (cartaoForaDaBase(cartaoDaParcela, baseGrupo)) {
        return res.status(409).json({ erro: motivoCartaoForaDaBase(cartaoDaParcela, baseGrupo), codigo: 'cartao_outra_moeda' });
      }
    }

    const total = emAberto.reduce((s, p) => s + (p.valor || 0), 0);

    // Marca como pagas
    await supabase.from('transacoes').update({ pago: true })
      .in('id', emAberto.map(p => p.id));

    // Debita o saldo da conta escolhida
    const { data: conta } = await supabase.from('wallets')
      .select('id, saldo').eq('grupo_id', grupoId).ilike('nome', conta_nome).maybeSingle();
    if (conta) {
      await supabase.from('wallets')
        .update({ saldo: (conta.saldo || 0) - total }).eq('id', conta.id);
    }

    res.json({ ok: true, debitado: total, conta: conta_nome });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// DELETE /api/transacoes/:id
// PATCH /:id/arquivar — esconde (ou mostra de novo) uma transação.
//
// ⚠️ NÃO É EXCLUSÃO. A linha continua no banco, com valor e data — o que
// muda é só a VISÃO. Em conta de Open Finance apagar seria pior que inútil:
// o próximo sync traria a transação de volta, porque a dedup é por
// `of_tx_id` e a linha teria sumido.
//
// ⚠️ QUEM ARQUIVA É QUEM VÊ. Guardamos o `user_id` porque a aba
// "Arquivadas" é pessoal: some pros dois, reaparece só pra quem escondeu.
router.patch('/:id/arquivar', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const arquivar = req.body?.arquivar !== false;   // default: arquivar
    const { data: tx } = await supabase.from('transacoes')
      .select('id, arquivada_por').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (!tx) return res.status(404).json({ erro: 'Transação não encontrada.' });

    // ⚠️ Só quem arquivou desarquiva. Sem isto, o parceiro não veria a
    // transação mas poderia trazê-la de volta chutando o id.
    if (!arquivar && tx.arquivada_por && tx.arquivada_por !== req.userId) {
      return res.status(403).json({ erro: 'Quem arquivou foi outra pessoa.' });
    }

    const { error } = await supabase.from('transacoes').update({
      arquivada_por: arquivar ? req.userId : null,
      arquivada_em: arquivar ? new Date().toISOString() : null,
    }).eq('id', req.params.id).eq('grupo_id', req.grupoId);

    if (error) {
      // Coluna ausente = migration 131 pendente. Diz isso em vez de um erro cru.
      if (/arquivada_por|column/i.test(error.message)) {
        return res.status(503).json({ erro: 'Recurso ainda não liberado no banco (migration 131).' });
      }
      return res.status(500).json({ erro: error.message });
    }
    res.json({ ok: true, arquivada: arquivar });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});
router.delete('/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    // Só a transação do próprio grupo (anti-IDOR)
    const { data: tx } = await supabase.from('transacoes')
      .select('*').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (!tx) return res.status(404).json({ erro: 'Transação não encontrada' });

    // Excluir a COMPRA PARCELADA inteira? (?parcelas=todas) — apaga todas as
    // parcelas do mesmo parcela_grupo. Senão, só a parcela/transação clicada.
    const excluirTodas = req.query.parcelas === 'todas' && tx.parcela_grupo;
    let alvos = [tx];
    if (excluirTodas) {
      const { data: grupo } = await supabase.from('transacoes')
        .select('*').eq('grupo_id', req.grupoId).eq('parcela_grupo', tx.parcela_grupo);
      if (grupo?.length) alvos = grupo;
    }

    // Reverte o saldo de cada alvo PAGO (por carteira).
    for (const t of alvos) {
      if (!t.pago || t.fora_do_saldo === true) continue;   // importado que nunca somou (215)
      // Transferência entre contas mexeu em DUAS: desfaz as duas pontas.
      if (transfConta.ehTransferenciaDeContas(t)) { await transfConta.aplicarNosSaldos(req.grupoId, t, null); continue; }
      const mult = t.tipo === 'Gasto' ? 1 : -1;
      const { data: wallet } = await supabase.from('wallets')
        .select('id, saldo, of_conta_id').eq('grupo_id', t.grupo_id).ilike('nome', t.carteira_nome).maybeSingle();
      // ⚠️ REGRA DE OURO (a mesma do PUT): carteira de Open Finance tem o saldo
      // do BANCO. Estornar aqui dava um número que o próximo sync desfazia.
      if (wallet && !wallet.of_conta_id) {
        await supabase.from('wallets')
        // ⚠️ NATIVO: `wallets.saldo` está na moeda da conta e `valor` em BRL.
        //    Estornar o BRL deixaria a conta em coroa errada ao apagar a linha.
        .update({ saldo: (wallet.saldo || 0) + ((t.valor_moeda ?? t.valor) * mult) }).eq('id', wallet.id);
      }
    }

    // ⚠️ Transação vinda do Open Finance: registrar que foi APAGADA (migration
    // 113). O sync deduplica por `of_tx_id` olhando a tabela `transacoes` — sem
    // este registro a linha apagada não é encontrada e o sync seguinte a
    // reimporta como se fosse nova. Ou seja, excluir não adiantava nada: no dia
    // seguinte a transação estava de volta.
    // Tolerante: sem a migration, a exclusão acontece como antes.
    const doOF = alvos.filter((t) => t.of_tx_id).map((t) => ({
      grupo_id: req.grupoId, of_tx_id: t.of_tx_id, motivo: 'excluida pelo usuario',
    }));
    if (doOF.length) {
      try {
        await supabase.from('of_tx_ignoradas').upsert(doOF, { onConflict: 'grupo_id,of_tx_id' });
      } catch { /* migration 113 pendente */ }
    }

    if (excluirTodas) {
      await supabase.from('transacoes').delete().eq('grupo_id', req.grupoId).eq('parcela_grupo', tx.parcela_grupo);
    } else {
      await supabase.from('transacoes').delete().eq('id', req.params.id).eq('grupo_id', req.grupoId);
    }
    res.json({ ok: true, excluidas: alvos.length });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/transacoes/fundir — junta uma previsão manual pendente com a
// cobrança real do banco que o Watson marcou como a MESMA (manual × banco).
//
// Mantém a linha do BANCO (tem of_tx_id; o saldo já está aplicado) e, quando o
// usuário pede ("manter meu nome"), ela herda a descrição/categoria da previsão
// manual. A previsão manual é removida — e, por ser pago=false e sem of_tx_id,
// isso NÃO mexe em saldo nem em of_tx_ignoradas. A regra mora em
// services/fusaoDuplicada.js (puro, com eval); a PROVA de que são a mesma coisa
// é o MESMO ehDuplicata que o painel usou pra mostrar o par — zero tolerância
// nova aqui.
router.post('/fundir', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { manter_id, descartar_id, herdar_rotulo } = req.body || {};
    const ids = [manter_id, descartar_id].filter(Boolean);
    if (ids.length !== 2) return res.status(400).json({ erro: 'Envie as duas transações (manter_id e descartar_id).' });

    const { data: linhas } = await supabase.from('transacoes')
      .select('*').eq('grupo_id', req.grupoId).in('id', ids);
    if (!linhas || linhas.length !== 2) return res.status(404).json({ erro: 'Transação não encontrada neste grupo.' });

    const a = linhas.find((t) => t.id === manter_id);
    const b = linhas.find((t) => t.id === descartar_id);

    const { planoFusao, rotuloHerdado } = require('../services/fusaoDuplicada');
    // ⚠️ "A conta é do banco?" é decidido AQUI, pela carteira, nunca pelo
    // pedido da tela: é o que autoriza fundir um manual JÁ PAGO (em conta do
    // banco o saldo vem do banco; apagar a cópia não mexe nele). Na dúvida
    // (carteira não achada), false — e o manual pago segue recusado.
    const manual = [a, b].find((t) => t && !t.of_tx_id);
    let contaDoBanco = false;
    if (manual && manual.carteira_nome) {
      const { data: w } = await supabase.from('wallets').select('of_conta_id')
        .eq('grupo_id', req.grupoId).eq('nome', manual.carteira_nome).maybeSingle();
      contaDoBanco = !!(w && w.of_conta_id);
    }
    // Baixa de conta fixa SEM conta ("marcar como paga" que não disse de onde
    // saiu): nunca debitou saldo nenhum, então vale a mesma permissão.
    const { ehBaixaManual, baixaCombina } = require('../services/cobrancaDoPrevisto');
    if (manual && !manual.carteira_nome && ehBaixaManual(manual)) contaDoBanco = true;
    const plano = planoFusao(a, b, { contaDoBanco });
    // ⚠️ O cliente diz quem quer manter, mas QUEM FICA é sempre a linha do banco
    // (ver o cabeçalho de fusaoDuplicada.js). Se o pedido inverte isso, recusa —
    // nunca apaga a cobrança real por engano.
    if (!plano.seguro) return res.status(409).json({ erro: `Não dá pra fundir: ${plano.motivo}. Use excluir.` });
    if (plano.manterId !== manter_id) {
      return res.status(409).json({ erro: 'A linha do banco é que deve ser mantida (ela protege contra reimportação). Troque os lados.' });
    }

    // A PROVA: tem de ser a mesma duplicata que o Watson confirma. Sem isso, não
    // funde (o painel só oferece em par confirmado, mas o backend reconfere).
    const { ehDuplicata } = require('../services/duplicadas');
    if (!ehDuplicata(plano.banco, plano.previsto)) {
      // Ou a baixa de uma conta fixa cuja cobrança chegou com outro valor/dia:
      // a MESMA régua que ofereceu o par, refeita aqui.
      let ok = false;
      if (ehBaixaManual(plano.previsto)) {
        const { data: recs } = await supabase.from('recorrencias')
          .select('id, descricao, categoria, tipo, valor, dia_vencimento, frequencia, ativa').eq('grupo_id', req.grupoId);
        ok = !!baixaCombina(plano.previsto, plano.banco, recs || []);
      }
      if (!ok) return res.status(409).json({ erro: 'Estas duas não batem como a mesma cobrança.' });
    }

    // Herda o rótulo do usuário na linha do banco (só quando pedido).
    // ⚠️ O VÍNCULO COM A CONTA FIXA passa SEMPRE, com ou sem o nome: sem ele a
    // conta do mês voltaria a aparecer em aberto depois de juntar.
    {
      const tudo = rotuloHerdado(plano.previsto);
      const patch = herdar_rotulo ? tudo : {};
      if (!herdar_rotulo && !plano.banco.recorrencia_id && tudo.recorrencia_id) {
        patch.recorrencia_id = tudo.recorrencia_id;
        if (tudo.competencia) patch.competencia = tudo.competencia;
      }
      if (Object.keys(patch).length) {
        const { error } = await supabase.from('transacoes').update(patch).eq('id', plano.manterId).eq('grupo_id', req.grupoId);
        if (error) return res.status(500).json({ erro: error.message });
      }
    }

    // Remove a cópia manual (sem of_tx_id → sem of_tx_ignoradas). Sem estorno de
    // saldo nos dois casos que `planoFusao` aceita: pendente nunca debitou, e o
    // pago só é aceito em conta do BANCO, cujo saldo vem do banco.
    const { error: errDel } = await supabase.from('transacoes')
      .delete().eq('id', plano.descartarId).eq('grupo_id', req.grupoId);
    if (errDel) return res.status(500).json({ erro: errDel.message });

    res.json({ ok: true, mantida: plano.manterId, removida: plano.descartarId });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/transacoes/fusoes-auto/:phone — previsões manuais que o sync juntou
// SOZINHO com a cobrança do banco nos últimos 7 dias. Alimenta a lista
// "juntados automaticamente · desfazer" do Watson. Tolerante: sem a coluna
// (migration 184 pendente) devolve vazio.
router.get('/fusoes-auto/:phone', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado' });
    const desde = new Date(Date.now() - 7 * 86400000).toISOString();
    const { data, error } = await supabase.from('transacoes')
      .select('id, observacao, categoria, valor, tipo, data, carteira_nome, absorvido_auto_em')
      .eq('grupo_id', user.grupo_ativo)
      .not('absorvido_auto_em', 'is', null)
      .gte('absorvido_auto_em', desde)
      .order('absorvido_auto_em', { ascending: false })
      .limit(50);
    if (error) return res.json({ fusoes: [] });   // coluna ausente → sem lista
    res.json({ fusoes: data || [] });
  } catch { res.json({ fusoes: [] }); }
});

// POST /api/transacoes/desfazer-fusao — reverte uma absorção automática: a
// linha volta a ser a previsão pendente (solta pago/of_tx_id/marco) e o próximo
// sync reimporta a cobrança do banco como linha separada. NÃO mexe em saldo
// (conta de OF, saldo é do banco) nem em of_tx_ignoradas.
router.post('/desfazer-fusao', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ erro: 'Informe a transação.' });
    const { data: tx } = await supabase.from('transacoes')
      .select('id, absorvido_auto_em').eq('id', id).eq('grupo_id', req.grupoId).maybeSingle();
    if (!tx) return res.status(404).json({ erro: 'Transação não encontrada.' });
    if (!tx.absorvido_auto_em) return res.status(409).json({ erro: 'Esta transação não foi juntada automaticamente.' });

    const { error } = await supabase.from('transacoes')
      .update({ pago: false, of_tx_id: null, of_card: null, absorvido_auto_em: null })
      .eq('id', id).eq('grupo_id', req.grupoId);
    if (error) return res.status(500).json({ erro: error.message });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/transacoes/:phone/resumo?mes=2026-05&criado_por_me=true
router.get('/:phone/resumo', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado' });

    const mes = req.query.mes || new Date().toISOString().slice(0, 7);
    // Fonte única (services/resumoTransacoes) — mesma regra do dashboard.
    const resumo = await calcularResumo({
      grupoId: user.grupo_ativo, mes,
      // criado_por (user_id) filtra por membro; criado_por_me = o próprio user.
      // Escopo é sempre o grupo do user (calcularResumo filtra por grupo_ativo).
      criadoPorId: req.query.criado_por || (req.query.criado_por_me === 'true' ? user.id : undefined),
    });
    res.json(resumo);
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// GET /api/transacoes/:phone/analise?mes=2026-12&criado_por=<id>
// O "o que mudou", a projeção e os últimos meses da aba Relatórios
// (services/analiseMes.js). O quanto continua vindo do /resumo.
router.get('/:phone/analise', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado' });
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const mes = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.mes || '') ? req.query.mes : hoje.slice(0, 7);
    const { analiseDoMes } = require('../services/analiseMes');
    res.json(await analiseDoMes({
      grupoId: user.grupo_ativo, mes, hoje, criadoPorId: req.query.criado_por || undefined,
    }));
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// GET /api/transacoes/:phone/comprometido?mes=2027-01
// O que já sai da conta no mês que vem: faturas que vencem nele, contas fixas,
// parcelas e agendados (services/comprometidoMes.js). Não mexe em total nenhum
// do Relatório. Sem `mes`, é o mês seguinte ao de hoje (São Paulo).
router.get('/:phone/comprometido', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado' });
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const { comprometidoDoMes, mesSeguinte } = require('../services/comprometidoMes');
    const mes = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.mes || '') ? req.query.mes : mesSeguinte(hoje.slice(0, 7));
    if (mes < hoje.slice(0, 7)) return res.status(400).json({ erro: 'Escolha o mês atual ou um mês futuro.' });
    res.json(await comprometidoDoMes({ grupoId: user.grupo_ativo, mes, hoje }));
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// GET /api/transacoes/:phone/anual?ano=2026&criado_por=<id>
//
// Os 12 meses do ano, com a MESMA regra do resumo mensal (fonte única em
// services/resumoTransacoes). Existe porque a aba Fluxo de caixa desenhava os
// 12 meses a partir de uma SENOIDE sobre o valor do mês atual — número
// inventado numa tela de dinheiro.
router.get('/:phone/anual', auth, async (req, res) => {
  try {
    const user = usuarioReq(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado' });

    const ano = parseInt(req.query.ano, 10) || new Date().getFullYear();
    const dados = await calcularResumoAnual({
      grupoId: user.grupo_ativo, ano,
      criadoPorId: req.query.criado_por || (req.query.criado_por_me === 'true' ? user.id : undefined),
    });
    res.json(dados);
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

module.exports = router;
