const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { exigirPermissao } = require('../middlewares/permissao');
const { debitarConta } = require('../services/contaDebito');
const { proximoVencimento, ultimoPagamentoPorDivida, hojeSP, emAtraso, statusDeAtraso, statusPorParcelas } = require('../services/vencimentoDivida');

const { sugestoesBaixa, ehDebitoDeEmprestimo } = require('../services/baixaDivida');
// Categoria da dívida (migration 198): em que categoria o pagamento é lançado.
const { categoriaDoPagamento, resolverCategoriaDivida, faltaColunaCategoria } = require('../services/categoriaDivida');
const { diaSP } = require('../services/consultaParcela');
// Parcelamento manual: o saldo conta o VALOR pago, não só quantas parcelas
// (relato da Tatiane, dez/2026). Nunca vale pra dívida do Open Finance.
const { anexarAjuste, ajustePorDivida, usaValorPago, saldoDaDivida, proximaParcela, saldoInformado, saldoDepoisDoPagamento } = require('../services/saldoDivida');
// Planilha de parcelas importada do PDF do banco (migration 224).
const {
  validarParcelas, estadoNaParcela, patchDoEstado, diaDoVencimento, estadoDoCronograma,
  anexarCronograma, faltaMigrationCronograma,
} = require('../services/cronogramaDivida');

/**
 * Saldo devedor que a PESSOA informa numa dívida manual (ver saldoDivida.js).
 * `valor`: undefined = não veio no pedido; null = apagar; número > 0 = gravar.
 */
function lerSaldoInformado(body) {
  if (!body || !('saldo_devedor' in body)) return { ok: true, valor: undefined };
  const v = body.saldo_devedor;
  if (v === null || v === '') return { ok: true, valor: null };
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n >= 1e10) return { ok: false };
  return { ok: true, valor: Math.round(n * 100) / 100 };
}

const norm = p => p?.replace(/\D/g, '');

async function getUser(req) {
  const { data } = await supabase.from('users')
    .select('id, grupo_ativo, lembretes_dividas').eq('id', req.authUser?.id || '__none__').maybeSingle();
  return data;
}

// ─────────────────────────────────────────────────────────────────
// GET /api/dividas/:phone — lista dívidas + resumo
// ─────────────────────────────────────────────────────────────────
router.get('/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const { data: dividas, error } = await supabase.from('dividas')
      .select('*')
      .eq('grupo_id', user.grupo_ativo)
      .order('created_at', { ascending: false });
    if (error) throw error;

    // Data do último pagamento por dívida — é o que impede o painel de avisar
    // de uma parcela que o usuário ACABOU de pagar (ver vencimentoDivida.js).
    // Vai junto na resposta pro card do painel usar a mesma regra.
    const ultimoPg = await ultimoPagamentoPorDivida((dividas || []).map(d => d.id));
    for (const d of dividas || []) d.ultimo_pagamento = ultimoPg[d.id] || null;
    // Quanto foi pago a mais/a menos que a parcela (só parcelamento manual;
    // as outras ficam com 0). Falhar aqui não derruba a lista.
    try { await anexarAjuste(dividas || [], { supabase }); } catch (e) { console.warn('[dividas] ajuste:', e.message); }
    // Planilha do banco: o valor certo de cada parcela dos próximos meses.
    try { await anexarCronograma(dividas || [], { supabase }); } catch (e) { console.warn('[dividas] planilha:', e.message); }

    // Resumo agregado
    const ativas = (dividas || []).filter(d => d.status === 'ativa' || d.status === 'em_atraso');
    // Saldo do BANCO primeiro (migration 155): é o valor de quitação hoje. A
    // conta local só entra quando ele não existe — dívida manual —, porque
    // ela soma juros futuros e depende de `parcelas_pagas`, que vem furada
    // do emissor.
    // (services/saldoDivida.js — sem ajuste é exatamente a conta de antes.)
    const total_devido = ativas.reduce((s, d) => s + saldoDaDivida(d), 0);

    const total_quitado = (dividas || []).filter(d => d.status === 'quitada').length;

    // Próximo vencimento — a dívida que vence primeiro, JÁ descontando as
    // parcelas pagas neste ciclo (regra única em services/vencimentoDivida.js).
    const hojeStr = hojeSP();
    let proxima = null;
    ativas.forEach(d => {
      const v = proximoVencimento(d, hojeStr);
      if (!v) return;
      if (!proxima || v.dias < proxima.dias) {
        proxima = { divida_id: d.id, titulo: d.titulo, valor: proximaParcela(d), data: v.data, dias: v.dias };
      }
    });

    // Parcelas do mês (a última de um parcelamento pago a mais é o que sobrou)
    const parcelas_mes_valor = ativas.reduce((s, d) => s + proximaParcela(d), 0);

    res.json({
      dividas: dividas || [],
      resumo: {
        total_devido,
        total_ativas: ativas.length,
        total_quitadas: total_quitado,
        parcelas_mes_valor,
        parcelas_mes_count: ativas.filter(d => d.dia_vencimento).length,
        proxima_parcela: proxima,
        lembretes_dividas: user.lembretes_dividas !== false,
      },
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// GET /api/dividas/conciliacao/:phone — débitos do extrato que parecem
// parcelas (régua em services/baixaDivida.js) + os débitos recentes com cara
// de empréstimo, pra ligar à mão no "Pagar parcela".
// Só LÊ. Quem grava é o POST /:id/pagar com `transacao_id`.
// ─────────────────────────────────────────────────────────────────
router.get('/conciliacao/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const g = user.grupo_ativo;
    const hoje = hojeSP();
    const d0 = new Date(`${hoje}T12:00:00Z`);
    d0.setUTCDate(d0.getUTCDate() - 60);
    const desde = d0.toISOString().slice(0, 10);

    const [{ data: todas, error: eD }, { data: wallets }, { data: txs, error: eT }] = await Promise.all([
      supabase.from('dividas').select('*').eq('grupo_id', g),
      supabase.from('wallets').select('nome, tipo').eq('grupo_id', g),
      supabase.from('transacoes')
        .select('id, data, valor, tipo, categoria, observacao, carteira_nome, pago, transferencia')
        .eq('grupo_id', g).eq('tipo', 'Gasto').gte('data', desde)
        .order('data', { ascending: false }).limit(1000),
    ]);
    if (eD || eT) return res.status(500).json({ erro: (eD || eT).message });

    const dividas = todas || [];
    const ultimo = await ultimoPagamentoPorDivida(dividas.map((d) => d.id));
    for (const d of dividas) d.ultimo_pagamento = ultimo[d.id] || null;

    // Débitos já usados num pagamento de dívida (migration 190). Tolerante:
    // sem a coluna, a lista fica vazia e a régua segue funcionando.
    const ligadas = new Set();
    const ligadoA = {};      // transacao_id → títulos (pra tela)
    const ligadoIds = {};    // transacao_id → ids (títulos se repetem)
    try {
      const { data: pgs, error } = await supabase.from('divida_pagamentos')
        .select('divida_id, transacao_id').in('divida_id', dividas.map((d) => d.id))
        .not('transacao_id', 'is', null);
      if (!error) {
        const titulo = Object.fromEntries(dividas.map((d) => [d.id, d.titulo]));
        for (const p of pgs || []) {
          ligadas.add(p.transacao_id);
          (ligadoA[p.transacao_id] = ligadoA[p.transacao_id] || []).push(titulo[p.divida_id]);
          (ligadoIds[p.transacao_id] = ligadoIds[p.transacao_id] || []).push(p.divida_id);
        }
      }
    } catch { /* 190 pendente */ }

    const carteirasCredito = new Set((wallets || [])
      .filter((w) => /cr[eé]dito/i.test(w.tipo || '')).map((w) => String(w.nome || '').toLowerCase()));

    const sugestoes = sugestoesBaixa({ dividas, transacoes: txs || [], carteirasCredito, ligadas, hoje });

    const debitos = (txs || [])
      .filter((t) => ehDebitoDeEmprestimo(t) && t.pago !== false
        && !carteirasCredito.has(String(t.carteira_nome || '').toLowerCase()))
      .slice(0, 40)
      .map((t) => ({
        id: t.id, data: diaSP(t.data), valor: Number(t.valor), descricao: t.observacao || null,
        conta: t.carteira_nome || null, ligado_a: ligadoA[t.id] || [], ligado_ids: ligadoIds[t.id] || [],
      }));

    res.json({ sugestoes, debitos });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// GET /api/dividas/debitos/:phone?q=texto&valor=200&divida=<id> — QUALQUER
// débito de conta dos últimos 120 dias, pra ligar à mão no "Pagar parcela".
//
// Relato (Tatiane, dez/2026): pagou o parcelamento com um Pix que veio do
// Itaú pelo Open Finance ("Óculos grau", categoria Vestuário). A lista do
// /conciliacao só traz débitos com CARA de empréstimo (baixaDivida.js) — com
// razão, é ela que alimenta as sugestões —, então o Pix nunca aparecia e não
// havia como ligar. Esta busca é separada de propósito: só roda quando a
// pessoa abre "Procurar outro lançamento" (não pesa no carregar da página) e
// não mexe na régua das sugestões nem nos empréstimos do Open Finance.
// Só LÊ. Quem grava é o POST /:id/pagar com `transacao_id`, que reconfere.
// ─────────────────────────────────────────────────────────────────
router.get('/debitos/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const g = user.grupo_ativo;
    const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const q = semAcento(String(req.query.q || '').trim().slice(0, 60));
    const alvo = parseFloat(req.query.valor) || 0;
    const d0 = new Date(`${hojeSP()}T12:00:00Z`);
    d0.setUTCDate(d0.getUTCDate() - 120);
    const desde = d0.toISOString().slice(0, 10);

    let consulta = supabase.from('transacoes')
      .select('id, data, valor, tipo, categoria, observacao, carteira_nome, pago, transferencia')
      .eq('grupo_id', g).eq('tipo', 'Gasto').gte('data', desde)
      .order('data', { ascending: false }).limit(600);
    try { consulta = await require('../services/arquivadas').filtrar(consulta, {}); } catch { /* 131 pendente */ }
    const [{ data: txs, error: eT }, { data: wallets }] = await Promise.all([
      consulta,
      supabase.from('wallets').select('nome, tipo').eq('grupo_id', g),
    ]);
    if (eT) return res.status(500).json({ erro: eT.message });

    const carteirasCredito = new Set((wallets || [])
      .filter((w) => /cr[eé]dito/i.test(w.tipo || '')).map((w) => String(w.nome || '').toLowerCase()));
    const { ehTransferencia } = require('../services/resumoTransacoes');

    // Débitos já usados nesta dívida somem (o /pagar recusaria com 409).
    let usadosNaDivida = new Set();
    if (req.query.divida) {
      try {
        const { data: pgs, error } = await supabase.from('divida_pagamentos')
          .select('transacao_id').eq('divida_id', String(req.query.divida)).not('transacao_id', 'is', null);
        if (!error) usadosNaDivida = new Set((pgs || []).map((p) => p.transacao_id));
      } catch { /* 190 pendente */ }
    }

    let lista = (txs || []).filter((t) => t.pago !== false && !ehTransferencia(t)
      && !carteirasCredito.has(String(t.carteira_nome || '').toLowerCase())
      && !usadosNaDivida.has(t.id));
    if (q) {
      lista = lista.filter((t) => semAcento(`${t.observacao || ''} ${t.categoria || ''} ${t.carteira_nome || ''}`).includes(q)
        || String(t.valor).replace('.', ',').startsWith(q.replace('.', ',')));
    } else if (alvo > 0) {
      // Sem texto: os de valor mais perto do que ela digitou primeiro.
      lista = lista.slice().sort((a, b) => Math.abs(Number(a.valor) - alvo) - Math.abs(Number(b.valor) - alvo));
    }
    res.json({
      debitos: lista.slice(0, q ? 20 : 8).map((t) => ({
        id: t.id, data: diaSP(t.data), valor: Number(t.valor), descricao: t.observacao || null,
        conta: t.carteira_nome || null, ligado_a: [], ligado_ids: [],
      })),
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// POST /api/dividas — cria nova dívida
// ─────────────────────────────────────────────────────────────────
/**
 * Campos exclusivos do CONSÓRCIO (migration 125), só os que vieram no body.
 *
 * O que faz o consórcio ser diferente de um financiamento: existe uma CARTA DE
 * CRÉDITO (dinheiro a receber, não só a pagar) e uma CONTEMPLAÇÃO que divide a
 * vida da cota em antes e depois. Nenhum outro tipo de dívida tem isso.
 *
 * ⚠️ A taxa de administração NÃO tem campo próprio: `taxa_juros` já guarda uma
 * taxa em % e ter duas colunas pro mesmo número daria divergência. O que muda
 * é o RÓTULO na tela.
 */
function camposConsorcio(body = {}) {
  const num = (v) => (v === '' || v == null ? null : parseFloat(v));
  const txt = (v) => (String(v ?? '').trim() || null);
  const out = {};
  if (body.consorcio_credito      !== undefined) out.consorcio_credito      = num(body.consorcio_credito);
  if (body.consorcio_lance        !== undefined) out.consorcio_lance        = num(body.consorcio_lance);
  if (body.consorcio_grupo        !== undefined) out.consorcio_grupo        = txt(body.consorcio_grupo);
  if (body.consorcio_cota         !== undefined) out.consorcio_cota         = txt(body.consorcio_cota);
  if (body.consorcio_contemplado  !== undefined) out.consorcio_contemplado  = !!body.consorcio_contemplado;
  if (body.consorcio_contemplado_em !== undefined) out.consorcio_contemplado_em = body.consorcio_contemplado_em || null;
  return out;
}

/** A coluna do consórcio ainda não existe? (migration 125 pendente) */
const faltaMigrationConsorcio = (erro) => /consorcio_/i.test(erro?.message || '');

router.post('/', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const {
      titulo, credor, tipo, valor_total, valor_parcela,
      parcelas_total, parcelas_pagas, taxa_juros, indexador,
      dia_vencimento, data_inicio, observacao, imagem_url,
    } = req.body;

    // Campos só do CONSÓRCIO (migration 125). Ficam num objeto à parte porque
    // são removidos em bloco se a migration ainda não rodou — a dívida é criada
    // sem eles em vez de falhar (mesma tolerância do `imagem_url`).
    const extrasConsorcio = camposConsorcio(req.body);

    if (!titulo?.trim()) return res.status(400).json({ erro: 'Título obrigatório.' });
    if (!valor_total || valor_total <= 0) return res.status(400).json({ erro: 'Valor total inválido.' });
    const saldoInf = lerSaldoInformado(req.body);
    if (!saldoInf.ok) return res.status(400).json({ erro: 'Saldo devedor inválido.' });

    // Categoria (migration 198): só nome que existe na lista de despesas do
    // grupo, gravado com a grafia oficial. Vazia = "Dívidas", como antes.
    let categoria = null;
    if ('categoria' in req.body) {
      const c = await resolverCategoriaDivida(supabase, req.grupoId, req.body.categoria);
      if (!c.ok) return res.status(c.status).json({ erro: c.erro, motivo: c.motivo });
      categoria = c.categoria;
    }

    // Auto-calcula valor da parcela se não vier mas tem parcelas_total
    let vp = valor_parcela;
    if (!vp && parcelas_total > 0) vp = parseFloat(valor_total) / parseInt(parcelas_total, 10);

    const payload = {
      grupo_id:       req.grupoId,
      criado_por:     req.userId,
      titulo:         titulo.trim(),
      credor:         credor?.trim() || null,
      tipo:           tipo || 'emprestimo',
      valor_total:    parseFloat(valor_total),
      valor_parcela:  vp ? parseFloat(vp) : null,
      parcelas_total: parcelas_total ? parseInt(parcelas_total, 10) : null,
      parcelas_pagas: parcelas_pagas ? parseInt(parcelas_pagas, 10) : 0,
      taxa_juros:     taxa_juros ? parseFloat(taxa_juros) : null,
      indexador:      indexador || null,
      dia_vencimento: dia_vencimento ? parseInt(dia_vencimento, 10) : null,
      data_inicio:    data_inicio || null,
      observacao:     observacao?.trim() || null,
      status:         (parcelas_total && parseInt(parcelas_pagas || 0, 10) >= parseInt(parcelas_total, 10)) ? 'quitada' : 'ativa',
    };
    if (imagem_url) payload.imagem_url = imagem_url;
    if (categoria) payload.categoria = categoria;
    if (saldoInf.valor != null) payload.saldo_devedor = saldoInf.valor;
    Object.assign(payload, extrasConsorcio);

    // `imagem_url` é coluna nova (migration 088). Se ainda não rodou, remove e
    // tenta de novo (a dívida cria sem foto até migrar).
    let r = await supabase.from('dividas').insert(payload).select().single();
    // ⚠️ A categoria (198) vem ANTES da foto: o erro de coluna faltando cita
    // "column", e a tolerância da foto (abaixo) casaria com ele e jogaria a
    // FOTO fora à toa. Sem a 198 a dívida nasce sem categoria ("Dívidas").
    if (r.error && 'categoria' in payload && faltaColunaCategoria(r.error)) {
      console.warn('[dividas] coluna categoria ausente (migration 198 pendente)');
      delete payload.categoria;
      r = await supabase.from('dividas').insert(payload).select().single();
    }
    if (r.error && 'imagem_url' in payload && /imagem_url|column/i.test(r.error.message || '')) {
      delete payload.imagem_url;
      r = await supabase.from('dividas').insert(payload).select().single();
    }
    // Idem pros campos do consórcio (migration 125): sem eles a dívida ainda é
    // criada — perder a carta inteira por causa de um campo extra seria pior.
    if (r.error && faltaMigrationConsorcio(r.error)) {
      for (const k of Object.keys(extrasConsorcio)) delete payload[k];
      r = await supabase.from('dividas').insert(payload).select().single();
    }
    // Fallback: CHECK ainda sem 'parcelamento' (migration 097 não rodou) → 'outro'.
    if (r.error && /dividas_tipo_check/i.test(r.error.message || '')) {
      r = await supabase.from('dividas').insert({ ...payload, tipo: 'outro' }).select().single();
    }
    if (r.error) throw r.error;
    res.json(r.data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// PUT /api/dividas/:id — edita
// ─────────────────────────────────────────────────────────────────
router.put('/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    // `nos_previstos` (migration 115): mostra/soma a parcela no card "Previstos
    // do mês". Tolerante — sem a 115 o update com essa chave falha e o handler
    // devolve o erro; por isso ela só chega aqui quando o painel manda.
    const allowed = ['titulo','credor','tipo','valor_total','valor_parcela','parcelas_total','parcelas_pagas',
                     'taxa_juros','indexador','dia_vencimento','data_inicio','status','observacao','lembretes_ativos','imagem_url',
                     'nos_previstos'];
    const patch = {};
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];

    // ── De qual CONTA sai a parcela (migration 182) ─────────────────────────
    //
    // Relato: no Extrato a parcela aparecia como "Sem conta", e não havia onde
    // escolher — o filtro por conta ficava furado. Espelha a conta de pagamento
    // da FATURA (migration 170), inclusive nas travas.
    //
    // ⚠️ Só aponta pra conta de DÉBITO do MESMO grupo: sem a checagem, um id
    // qualquer ligaria a dívida à conta de outra família. `null` desfaz.
    if ('conta_pagamento_id' in req.body) {
      const alvo = req.body.conta_pagamento_id;
      if (alvo === null || alvo === '') {
        patch.conta_pagamento_id = null;
      } else {
        const { data: conta, error: erroConta } = await supabase.from('wallets')
          .select('id, tipo').eq('id', alvo).eq('grupo_id', req.grupoId).maybeSingle();
        // ⚠️ Falha de LEITURA não vira "conta inválida": recusar por causa de um
        // soluço de rede diria à pessoa que a conta dela não serve.
        if (erroConta) return res.status(500).json({ erro: `Não consegui conferir a conta: ${erroConta.message}` });
        if (!conta || conta.tipo === 'Crédito') {
          return res.status(400).json({
            erro: 'Escolha uma conta bancária deste grupo para pagar a parcela.',
            motivo: 'conta_invalida',
          });
        }
        patch.conta_pagamento_id = conta.id;
      }
    }
    // Categoria (migration 198). `in`, não truthy: mandar vazio/null é como se
    // VOLTA ao padrão "Dívidas".
    if ('categoria' in req.body) {
      const c = await resolverCategoriaDivida(supabase, req.grupoId, req.body.categoria);
      if (!c.ok) return res.status(c.status).json({ erro: c.erro, motivo: c.motivo });
      patch.categoria = c.categoria;
    }
    // Campos do consórcio (migration 125) — ver `camposConsorcio`.
    const extrasConsorcio = camposConsorcio(req.body);
    Object.assign(patch, extrasConsorcio);

    // Saldo devedor informado pela pessoa (saldoDivida.js). ⚠️ Só em dívida
    // MANUAL: na do Open Finance o saldo é do banco e o sync o reescreve.
    const saldoInf = lerSaldoInformado(req.body);
    if (!saldoInf.ok) return res.status(400).json({ erro: 'Saldo devedor inválido.' });
    if (saldoInf.valor !== undefined) {
      const { data: atual, error: eAtual } = await supabase.from('dividas')
        .select('of_id').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
      if (eAtual) return res.status(500).json({ erro: eAtual.message });
      if (!atual) return res.status(404).json({ erro: 'Dívida não encontrada.' });
      if (!atual.of_id) patch.saldo_devedor = saldoInf.valor;
    }
    patch.updated_at = new Date().toISOString();

    // ── DÍVIDA COM PLANILHA DO BANCO (migration 224) ──────────────────────
    // Corrigir as parcelas pagas reposiciona valor, saldo e data pela planilha.
    // ⚠️ Só quando a contagem MUDOU: o formulário manda `parcelas_pagas` em
    // toda edição, e reposicionar sempre desfaria um valor corrigido à mão.
    // Trocar o dia de vencimento solta a data da planilha até o próximo
    // pagamento (senão a edição não teria efeito nenhum na tela).
    if ('parcelas_pagas' in patch || 'dia_vencimento' in patch) {
      const { data: antes } = await supabase.from('dividas')
        .select('id, of_id, parcelas_pagas, dia_vencimento, cronograma_em')
        .eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
      if (antes && antes.cronograma_em && !antes.of_id) {
        const novas = Number(patch.parcelas_pagas ?? antes.parcelas_pagas) || 0;
        if (novas !== (Number(antes.parcelas_pagas) || 0)) {
          Object.assign(patch, patchDoEstado(await estadoDoCronograma(antes, novas, { supabase })));
        } else if ('dia_vencimento' in patch && Number(patch.dia_vencimento) !== Number(antes.dia_vencimento)) {
          patch.proximo_vencimento = null;
        }
      }
    }

    const upd = () => supabase.from('dividas').update(patch).eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single();
    let r = await upd();
    // ⚠️ Antes da foto, pelo mesmo motivo do POST (o erro cita "column").
    if (r.error && 'categoria' in patch && faltaColunaCategoria(r.error)) {
      console.warn('[dividas] coluna categoria ausente (migration 198 pendente)');
      delete patch.categoria;
      r = await upd();
    }
    if (r.error && 'imagem_url' in patch && /imagem_url|column/i.test(r.error.message || '')) {
      delete patch.imagem_url; // migration 088 pendente
      r = await upd();
    }
    if (r.error && faltaMigrationConsorcio(r.error)) {
      // Migration 125 pendente: salva o resto em vez de perder a edição toda.
      for (const k of Object.keys(extrasConsorcio)) delete patch[k];
      r = Object.keys(patch).length > 1 ? await upd() : r;
    }
    if (r.error) throw r.error;

    let final = r.data;

    // ── EDITAR AS PARCELAS PAGAS REABRE (ou QUITA) A DÍVIDA ───────────────
    //
    // Relato (set/2026): "quitei uma parcela sem querer e reabri ela
    // diminuindo uma parcela. Mas ainda assim ela ficou como Quitada".
    // Medido na conta dele: IPVA com `status='quitada'` e parcelas 2/3.
    //
    // ⚠️ O POST SEMPRE RECALCULOU o status pelas parcelas; o PUT NUNCA. E o
    // `statusDeAtraso` logo abaixo não cobre isto de propósito — ele só anda
    // entre 'ativa' e 'em_atraso' e devolve 'quitada' intacta. Ou seja, não
    // existia caminho nenhum que reabrisse uma dívida quitada por engano.
    //
    // ⚠️ SÓ COM `parcelas_total` > 0. Dívida sem parcelas é quitada pelo botão
    // "quitar tudo" (rota abaixo), e recalcular às cegas desquitaria TODAS
    // elas em QUALQUER edição — até numa troca de título.
    // ⚠️ E só quando a edição MEXEU nas parcelas: editar o título de uma
    // dívida quitada não pode reabrir nada.
    // ⚠️ Respeita `status` explícito no corpo e pula dívida do Open Finance,
    // pelos mesmos motivos do bloco de atraso. Roda ANTES dele: reaberta, a
    // parcela vencida ainda precisa poder virar "em atraso".
    if (final && !final.of_id && !('status' in req.body)
        && ('parcelas_pagas' in req.body || 'parcelas_total' in req.body)) {
      // Regra no serviço (`eval:vencimento-divida` §7), ao lado do
      // `statusDeAtraso` — é a mesma família de pergunta.
      const alvo = statusPorParcelas(final);
      if (alvo) {
        const deveQuitar  = alvo === 'quitada';
        const estaQuitada = final.status === 'quitada';
        if (deveQuitar !== estaQuitada) {
          // Ao reabrir, a data de quitação sai junto: deixá-la faria o card
          // dizer "Quitada em <data>" numa dívida que está em aberto.
          const patch2 = deveQuitar
            ? { status: 'quitada', data_quitacao: hojeSP() }
            : { status: 'ativa',   data_quitacao: null };
          try {
            const r2 = await supabase.from('dividas').update(patch2)
              .eq('id', final.id).eq('grupo_id', req.grupoId).select().single();
            if (!r2.error && r2.data) final = r2.data;
          } catch (e) { console.warn('[dividas/put] reabrir:', e.message); }
        }
      }
    }

    // ── EDITAR RECALCULA O "EM ATRASO" ────────────────────────────────────
    // Relato: "mudei o vencimento do dia 15 pro 20 e o card continua EM
    // ATRASO". O status era gravado pelo cron e nada o revia. Mesma regra
    // única do cron (`statusDeAtraso`). ⚠️ Não mexe quando o próprio pedido
    // manda `status` (decisão explícita de quem chamou) nem em dívida do Open
    // Finance (o status vem do banco). Falhar aqui não desfaz a edição.
    if (final && !final.of_id && !('status' in req.body)) {
      try {
        const mapa = await ultimoPagamentoPorDivida([final.id]);
        const novo = statusDeAtraso({ ...final, ultimo_pagamento: mapa[final.id] || null });
        if (novo && novo !== final.status) {
          const r2 = await supabase.from('dividas').update({ status: novo })
            .eq('id', final.id).eq('grupo_id', req.grupoId).select().single();
          if (!r2.error && r2.data) final = r2.data;
        }
      } catch (e) { console.warn('[dividas/put] status:', e.message); }
    }
    res.json(final);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// DELETE /api/dividas/:id
// ─────────────────────────────────────────────────────────────────
router.delete('/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { error } = await supabase.from('dividas').delete().eq('id', req.params.id).eq('grupo_id', req.grupoId);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// POST /api/dividas/:id/pagar — registra pagamento de parcela
// ─────────────────────────────────────────────────────────────────
router.post('/:id/pagar', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { valor, tipo, data_pagamento, observacao, numero_parcela } = req.body;
    const v = parseFloat(valor);
    if (!v || v <= 0) return res.status(400).json({ erro: 'Valor inválido.' });

    // ⚠️ Escopado ao GRUPO: sem isto, qualquer id de dívida de outra conta
    // aceitava pagamento.
    const { data: divida } = await supabase.from('dividas')
      .select('*').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (!divida) return res.status(404).json({ erro: 'Dívida não encontrada.' });

    // ── PAGO COM UM DÉBITO QUE JÁ ESTÁ NO EXTRATO (migration 190) ──────────
    // Relato (Robert): o débito do empréstimo vinha do banco e a parcela
    // seguia "não paga". Ligar o débito registra a parcela SEM debitar a
    // conta: o dinheiro já saiu, é aquele lançamento. Por isso o `wallet_id`
    // é ignorado quando há `transacao_id` — debitar seria tirar duas vezes.
    let transacao = null;
    if (req.body.transacao_id) {
      const { data: t } = await supabase.from('transacoes')
        .select('id, tipo, valor, data, observacao, carteira_nome')
        .eq('id', req.body.transacao_id).eq('grupo_id', req.grupoId).maybeSingle();
      if (!t || t.tipo !== 'Gasto') return res.status(404).json({ erro: 'Não achei esse lançamento.' });
      // O mesmo débito na MESMA dívida duas vezes é engano (em outra dívida
      // pode: um débito único às vezes paga vários empréstimos).
      const { data: dup, error: eDup } = await supabase.from('divida_pagamentos')
        .select('id').eq('divida_id', divida.id).eq('transacao_id', t.id).limit(1);
      if (!eDup && dup && dup.length) {
        return res.status(409).json({ erro: 'Esse débito já foi usado pra pagar esta dívida.' });
      }
      transacao = t;
    }

    const linha = {
      divida_id:      req.params.id,
      user_id:        req.userId,
      numero_parcela: numero_parcela || (divida.parcelas_pagas + 1),
      valor:          v,
      tipo:           tipo || 'parcela',
      data_pagamento: data_pagamento || new Date().toISOString().slice(0, 10),
      observacao:     observacao || null,
    };
    // ⚠️ O erro do insert passou a ser LIDO. Antes a rota seguia em frente,
    // contava a parcela como paga e respondia 200 com o pagamento não gravado.
    let { error: eIns } = await supabase.from('divida_pagamentos')
      .insert(transacao ? { ...linha, transacao_id: transacao.id } : linha);
    let semVinculo = false;
    if (eIns && transacao && /transacao_id/i.test(eIns.message || '')) {
      // Migration 190 pendente: registra sem o vínculo (a parcela fica paga do
      // mesmo jeito; só não dá pra travar o débito já usado).
      ({ error: eIns } = await supabase.from('divida_pagamentos').insert(linha));
      semVinculo = true;
    }
    if (eIns) return res.status(500).json({ erro: eIns.message });

    // ⚠️ DÍVIDA DO OPEN FINANCE: a contagem e o status são do BANCO — o sync
    // os reescreve a cada passada. Somar uma parcela aqui faria o "53/120"
    // pular pra 54 e voltar sozinho. O pagamento registrado acima basta: é ele
    // (`ultimo_pagamento`) que diz ao card que a parcela do mês foi paga.
    const doBanco = !!divida.of_id;

    // Atualiza contadores
    const novasPagas = (divida.parcelas_pagas || 0) + (tipo === 'antecipacao' ? 1 : (tipo === 'juros_atraso' ? 0 : 1));
    const totalParcelas = divida.parcelas_total || 0;

    // ⚠️ 'em_atraso' ERA UMA FLAG DE MÃO ÚNICA. O cron a escrevia (jobs/index.js)
    // e NADA nunca a apagava: aqui o status simplesmente se preservava
    // (`: divida.status`), então uma dívida marcada em atraso continuava
    // "EM ATRASO" pra sempre depois de paga — até ser quitada por inteiro.
    // O card, logo abaixo do badge, já dizia "Parcela paga · próxima em Nd",
    // porque a LINHA usa `proximoVencimento` e o BADGE lia a coluna crua. Duas
    // regras pro mesmo fato, se contradizendo no mesmo cartão.
    //
    // Agora o badge passa a sair da MESMA fonte canônica que a linha:
    // `quitadaNoCiclo` = o pagamento cobriu a parcela do ciclo corrente.
    let novoStatus = divida.status;
    // Parcelamento manual pago a mais: quando o que foi pago cobre o total, a
    // dívida está quitada mesmo antes de a CONTAGEM fechar (ex.: 2× de 193,50
    // e a pessoa pagou 387 de uma vez). Só fora do Open Finance.
    let quitouPeloValor = false;
    if (!doBanco && usaValorPago(divida) && novasPagas < totalParcelas) {
      try {
        const alvo = { ...divida, parcelas_pagas: novasPagas };
        const aj = (await ajustePorDivida([alvo], { supabase }))[divida.id] || 0;
        quitouPeloValor = !!aj && saldoDaDivida(alvo, aj) <= 0.009;
      } catch (e) { console.warn('[dividas/pagar] saldo:', e.message); }
    }
    if ((totalParcelas > 0 && novasPagas >= totalParcelas) || quitouPeloValor) {
      novoStatus = 'quitada';
    } else if (divida.status === 'em_atraso') {
      try {
        // Relê o último pagamento em vez de confiar no que veio no corpo: o
        // helper já exclui `juros_atraso` (pagar juros não anda parcela, logo
        // não pode tirar ninguém do atraso) e pega o MAIOR, não o mais recente
        // inserido — registrar um pagamento antigo não pode "despiorar" nada.
        const mapa = await ultimoPagamentoPorDivida([req.params.id]);
        const alvo = { ...divida, parcelas_pagas: novasPagas, ultimo_pagamento: mapa[req.params.id] };
        if (!emAtraso(alvo)) novoStatus = 'ativa';
      } catch (e) {
        // Falhar aqui não pode derrubar o registro do pagamento — no pior caso
        // o badge continua como estava.
        console.warn('[dividas/pagar] status:', e.message);
      }
    }
    const dataQuitacao = novoStatus === 'quitada' ? new Date().toISOString().slice(0, 10) : null;

    // Saldo devedor informado pela pessoa: cai na proporção das parcelas que
    // faltam (saldoDivida.js). null = não mexe.
    const novoSaldo = doBanco ? null : saldoDepoisDoPagamento(divida, novasPagas);
    // Com a planilha do banco, quem diz o saldo, o valor e a data da próxima é
    // ela (vem DEPOIS no update, então vence a proporção acima). Juros de
    // atraso não andam parcela: nada muda.
    const daPlanilha = novasPagas > (divida.parcelas_pagas || 0)
      ? patchDoEstado(await estadoDoCronograma(divida, novasPagas, { supabase })) : {};

    const atualizada = doBanco
      ? divida
      : (await supabase.from('dividas').update({
          parcelas_pagas: novasPagas,
          status:         novoStatus,
          data_quitacao:  dataQuitacao,
          ...(novoSaldo != null ? { saldo_devedor: novoSaldo } : {}),
          ...daPlanilha,
          updated_at:     new Date().toISOString(),
        }).eq('id', req.params.id).select().single()).data;

    // Opcional: desconta de uma conta e registra a saída nas transações.
    // Nunca quando o pagamento já é um débito do extrato (ver acima).
    let debito = null;
    if (req.body.wallet_id && !transacao) {
      try {
        debito = await debitarConta({
          grupoId: req.grupoId, walletId: req.body.wallet_id, valor: v,
          // A categoria da dívida (198); sem ela, "Dívidas" como sempre.
          categoria: categoriaDoPagamento(divida), observacao: `Pagamento: ${divida.titulo}`,
          userId: req.userId, data: data_pagamento,
        });
      } catch (e) { debito = { erro: e.message }; }
    }

    res.json({ divida: atualizada, quitada: !doBanco && novoStatus === 'quitada', debito, semVinculo });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// POST /api/dividas/:id/quitar — quita a dívida inteira de uma vez
// ─────────────────────────────────────────────────────────────────
router.post('/:id/quitar', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { valor, observacao, data_pagamento } = req.body;

    // Só dívida do próprio grupo (antes bastava o id; a de /pagar já era assim).
    const { data: divida } = await supabase.from('dividas')
      .select('*').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (!divida) return res.status(404).json({ erro: 'Dívida não encontrada.' });

    const restantes = Math.max(0, (divida.parcelas_total || 0) - (divida.parcelas_pagas || 0));
    let saldoLocal = restantes * (divida.valor_parcela || 0);
    // Parcelamento manual: o que foi pago a mais/a menos entra (saldoDivida.js).
    if (restantes > 0 && usaValorPago(divida)) {
      try { saldoLocal = saldoDaDivida(divida, (await ajustePorDivida([divida], { supabase }))[divida.id] || 0); } catch { /* conta antiga */ }
    }
    // Saldo informado pela pessoa (dívida manual): é ele o valor de quitação.
    if (saldoInformado(divida)) saldoLocal = Number(divida.saldo_devedor);
    const valorQuitacao = parseFloat(valor) || saldoLocal;

    await supabase.from('divida_pagamentos').insert({
      divida_id:      req.params.id,
      user_id:        req.userId,
      numero_parcela: null,
      valor:          valorQuitacao,
      tipo:           'quitacao',
      data_pagamento: data_pagamento || new Date().toISOString().slice(0, 10),
      observacao:     observacao || 'Quitação antecipada',
    });

    const { data: atualizada } = await supabase.from('dividas').update({
      parcelas_pagas: divida.parcelas_total || divida.parcelas_pagas,
      status:         'quitada',
      data_quitacao:  data_pagamento || new Date().toISOString().slice(0, 10),
      updated_at:     new Date().toISOString(),
    }).eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single();

    // Opcional: desconta de uma conta e registra a saída nas transações.
    let debito = null;
    if (req.body.wallet_id) {
      try {
        debito = await debitarConta({
          grupoId: req.grupoId, walletId: req.body.wallet_id, valor: valorQuitacao,
          categoria: categoriaDoPagamento(divida), observacao: `Quitação: ${divida.titulo}`,
          userId: req.userId, data: data_pagamento,
        });
      } catch (e) { debito = { erro: e.message }; }
    }

    res.json({ divida: atualizada, quitada: true, debito });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// PLANILHA DE PARCELAS do banco (migration 224, services/cronogramaDivida.js)
//   GET    /api/dividas/:id/cronograma — a lista inteira
//   PUT    /api/dividas/:id/cronograma — grava (ou troca) a planilha
//   DELETE /api/dividas/:id/cronograma — tira a planilha; a dívida fica
// O PDF é lido no painel e nunca chega aqui: só número, data, valor e saldo.
// ─────────────────────────────────────────────────────────────────
const SEM_224 = 'A importação de parcelas ainda está sendo liberada. Tente de novo mais tarde.';

router.get('/:id/cronograma', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const { data: divida, error: eDiv } = await supabase.from('dividas')
      .select('id').eq('id', req.params.id).eq('grupo_id', user.grupo_ativo).maybeSingle();
    if (eDiv) throw eDiv;
    if (!divida) return res.status(404).json({ erro: 'Dívida não encontrada.' });
    const { data, error } = await supabase.from('divida_parcelas')
      .select('numero, vencimento, valor, saldo').eq('divida_id', divida.id)
      .order('numero', { ascending: true });
    if (error && faltaMigrationCronograma(error)) return res.json({ parcelas: [] });
    if (error) throw error;
    res.json({ parcelas: data || [] });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.put('/:id/cronograma', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const v = validarParcelas(req.body.parcelas);
    if (!v.ok) return res.status(400).json({ erro: v.erro });
    const total = v.parcelas[v.parcelas.length - 1].numero;
    const pagas = Number(req.body.parcelas_pagas);
    if (!Number.isInteger(pagas) || pagas < 0 || pagas > total) {
      return res.status(400).json({ erro: 'Confira quantas parcelas já foram pagas.' });
    }

    const { data: divida, error: eDiv } = await supabase.from('dividas')
      .select('id, of_id, status, data_inicio, taxa_juros, dia_vencimento')
      .eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (eDiv) throw eDiv;
    if (!divida) return res.status(404).json({ erro: 'Dívida não encontrada.' });
    if (divida.of_id) {
      return res.status(400).json({ erro: 'Esta dívida vem do Open Finance: o banco já atualiza as parcelas sozinho.' });
    }

    // As linhas ANTES da dívida: se algo falhar no meio, ela continua na regra
    // antiga em vez de apontar pra uma planilha que não existe.
    const agora = new Date().toISOString();
    const { error: eUp } = await supabase.from('divida_parcelas')
      .upsert(v.parcelas.map((p) => ({ ...p, divida_id: divida.id, importado_em: agora })), { onConflict: 'divida_id,numero' });
    if (eUp) {
      if (faltaMigrationCronograma(eUp)) return res.status(503).json({ erro: SEM_224, motivo: 'migration_pendente' });
      throw eUp;
    }

    const patch = {
      ...patchDoEstado(estadoNaParcela(v.parcelas, pagas)),
      parcelas_total: total,
      parcelas_pagas: pagas,
      dia_vencimento: diaDoVencimento(v.parcelas) || divida.dia_vencimento,
      cronograma_em: agora,
      updated_at: agora,
    };
    const taxa = Number(req.body.taxa_juros);
    if (divida.taxa_juros == null && taxa > 0 && taxa < 100) patch.taxa_juros = taxa;
    if (pagas >= total) {
      patch.status = 'quitada';
      patch.data_quitacao = hojeSP();
    } else {
      const mapa = await ultimoPagamentoPorDivida([divida.id]);
      const base = divida.status === 'quitada' ? 'ativa' : divida.status;
      patch.status = statusDeAtraso({ ...divida, ...patch, status: base, ultimo_pagamento: mapa[divida.id] || null }) || base;
      patch.data_quitacao = null;
    }
    const { data: atualizada, error: eDv } = await supabase.from('dividas').update(patch)
      .eq('id', divida.id).eq('grupo_id', req.grupoId).select().single();
    if (eDv) {
      if (faltaMigrationCronograma(eDv)) return res.status(503).json({ erro: SEM_224, motivo: 'migration_pendente' });
      throw eDv;
    }
    // Sobras de uma planilha anterior (o banco encurtou o prazo, por exemplo).
    const { error: eLimpa } = await supabase.from('divida_parcelas').delete()
      .eq('divida_id', divida.id).neq('importado_em', agora);
    if (eLimpa) console.warn('[dividas/cronograma] sobras:', eLimpa.message);

    res.json({ divida: atualizada, parcelas: v.parcelas.length });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/:id/cronograma', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { data: divida, error: eDiv } = await supabase.from('dividas')
      .select('id, of_id').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (eDiv) throw eDiv;
    if (!divida) return res.status(404).json({ erro: 'Dívida não encontrada.' });
    const { error } = await supabase.from('divida_parcelas').delete().eq('divida_id', divida.id);
    if (error) throw error;
    // ⚠️ Solta a data da planilha (ela não anda mais sozinha). Valor, saldo e
    // contagem ficam como estão: são o último retrato certo da dívida.
    const { data: atualizada, error: eDv } = await supabase.from('dividas')
      .update({ cronograma_em: null, ...(divida.of_id ? {} : { proximo_vencimento: null }), updated_at: new Date().toISOString() })
      .eq('id', divida.id).eq('grupo_id', req.grupoId).select().single();
    if (eDv) throw eDv;
    res.json({ divida: atualizada });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// PATCH /api/dividas/:id/lembrete — liga/desliga lembrete de UMA dívida
// ─────────────────────────────────────────────────────────────────
router.patch('/:id/lembrete', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { ativo } = req.body;
    const { data, error } = await supabase.from('dividas')
      .update({ lembretes_ativos: !!ativo, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// PATCH /api/dividas/lembretes/:phone — liga/desliga TODOS lembretes do usuário
// ─────────────────────────────────────────────────────────────────
router.patch('/lembretes/:phone', auth, async (req, res) => {
  try {
    const { ativo } = req.body;
    const { data, error } = await supabase.from('users')
      .update({ lembretes_dividas: !!ativo })
      .eq('id', req.authUser?.id || '__none__').select('phone, lembretes_dividas').single();
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────
// GET /api/dividas/:id/pagamentos — histórico de uma dívida
// ─────────────────────────────────────────────────────────────────
router.get('/:id/pagamentos', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('divida_pagamentos')
      .select('*').eq('divida_id', req.params.id)
      .order('data_pagamento', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;
