// =============================================================================
// /api/divisoes — compra do cartão (migration 206) ou gasto de conta (211)
// dividido com outra pessoa.
// Regras em services/divisaoCompra.js (eval:divisao-compra).
//
//   PUT    /transacao/:id   dividir / mudar / tirar a divisão de uma compra
//   GET    /pessoas         nomes já usados (sugestão do "com quem?")
//   GET    /acertos         o que cada pessoa já acertou de uma fatura (ou de um gasto)
//   GET    /recebimentos    entradas recentes de uma conta (pra ligar ao Pix dela)
//   POST   /acertos         registrar que a pessoa pagou a parte dela
//   DELETE /acertos/:id     desfazer esse registro (e o pagamento inteiro, se
//                           ele quitou vários itens de uma vez)
//   GET    /lista           tudo o que foi dividido, por pessoa ("quem te deve")
//   POST   /pagamento       um pagamento só que quita vários itens da lista
//   GET    /recorrencias    a divisão de cada conta fixa (migration 212)
//   PUT    /recorrencia/:id dividir / mudar / tirar a divisão de uma conta fixa
//
// ⚠️ A divisão da conta fixa mora AQUI, não em routes/recorrencias.js: aquela
// rota tem várias camadas de tolerância a migration e é caminho de todo dia —
// mexer nela por isto não valia o risco.
//
// ⚠️ Sem a 206 nada quebra: leitura devolve `liberado: false` e escrita
// responde 503 com texto pra cliente (o detalhe técnico fica no log).
// =============================================================================
const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { exigirPermissao } = require('../middlewares/permissao');
const { moverSaldo } = require('../services/saldoCarteira');
const { registrarPagamento } = require('../services/divisaoPagamento');
const L = require('../services/divisoesLista');
const D = require('../services/divisaoCompra');
const F = require('../services/divisaoFixa');

const SEM_MIGRACAO = {
  erro: 'Dividir compras ainda está sendo liberado. Tente de novo mais tarde.',
  codigo: 'sem_migracao',
};
const semMigracao = (res, onde, error) => {
  console.warn(`[divisoes] ${onde}: falta a migration 206 —`, error?.message || error);
  return res.status(503).json(SEM_MIGRACAO);
};

const grupoDe = (req) => req.grupoId || req.authUser?.grupoAtivo || null;
const ehCompetencia = (s) => /^\d{4}-\d{2}$/.test(String(s || ''));

async function carteiraPorNome(grupoId, nome) {
  const { data } = await supabase.from('wallets').select('id, nome, tipo, saldo, of_conta_id').eq('grupo_id', grupoId);
  return (data || []).find((w) => D.chavePessoa(w.nome) === D.chavePessoa(nome)) || null;
}

// ── PUT /transacao/:id { divisao, aplicar_parcelas } ─────────────────────────
router.put('/transacao/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = req.grupoId;
    const v = D.validarDivisao(req.body?.divisao);
    if (!v.ok) return res.status(400).json({ erro: v.erro });

    const { data: tx, error } = await supabase.from('transacoes')
      .select('*').eq('id', req.params.id).eq('grupo_id', grupoId).maybeSingle();
    if (error) return res.status(500).json({ erro: 'Não consegui ler o lançamento agora.' });
    if (!tx) return res.status(404).json({ erro: 'Lançamento não encontrado.' });

    // Dividir: conforme motivoNaoDivide. Tirar: vale sempre — menos num gasto
    // de conta com pagamento já registrado (o acerto ficaria solto, apontando
    // pra um gasto que não está mais dividido). Sem a 211 não há acerto de gasto.
    if (v.divisao) {
      const motivo = D.motivoNaoDivide(tx, await carteiraPorNome(grupoId, tx.carteira_nome));
      if (motivo) return res.status(400).json({ erro: motivo });
    } else if (tx.dividida_com) {
      const { data: acs } = await supabase.from('divisoes_acertos').select('id').eq('gasto_id', tx.id).eq('grupo_id', grupoId).limit(1);
      if (acs && acs.length) {
        return res.status(409).json({ erro: `Já tem pagamento de ${tx.dividida_com} registrado neste gasto. Desfaça o pagamento antes de tirar a divisão.` });
      }
    }
    const r = await D.aplicarDivisao({
      grupoId, tx, divisao: v.divisao, aplicarParcelas: req.body?.aplicar_parcelas === true,
    });
    if (!r.ok) {
      if (r.codigo === 'sem_migracao') return semMigracao(res, 'PUT transacao', 'coluna dividida_com');
      return res.status(r.status || 400).json({ erro: r.erro });
    }
    res.json({ ok: true, atualizadas: r.atualizadas, linhas: r.linhas, divisao: v.divisao });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── GET /recorrencias → a divisão de cada conta fixa do grupo (212) ─────────
router.get('/recorrencias', auth, async (req, res) => {
  try {
    const g = grupoDe(req);
    if (!g) return res.json({ recorrencias: [], liberado: true });
    const { data, error } = await supabase.from('recorrencias')
      .select('id, dividida_com, divisao_modo, divisao_valor, divisao_desde')
      .eq('grupo_id', g).not('dividida_com', 'is', null);
    if (error) {
      if (F.faltaMigracao212(error)) return res.json({ recorrencias: [], liberado: false });
      return res.status(500).json({ erro: 'Não consegui ler as contas fixas agora.' });
    }
    res.json({ recorrencias: data || [], liberado: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── PUT /recorrencia/:id { divisao } ────────────────────────────────────────
// Vale a partir do mês atual; os lançamentos deste mês em diante que ainda não
// passaram pela regra são divididos na hora (o JOB 1W pega os que vierem).
router.put('/recorrencia/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = req.grupoId;
    const { data: rec, error } = await supabase.from('recorrencias')
      .select('id, grupo_id, tipo, dividida_com, divisao_modo, divisao_valor, divisao_desde')
      .eq('id', req.params.id).eq('grupo_id', grupoId).maybeSingle();
    if (error) {
      if (F.faltaMigracao212(error)) return semMigracao(res, 'PUT recorrencia', error);
      return res.status(500).json({ erro: 'Não consegui ler a conta fixa agora.' });
    }
    if (!rec) return res.status(404).json({ erro: 'Conta fixa não encontrada.' });
    const p = F.patchDaRecorrencia(rec, req.body?.divisao, F.competenciaSP());
    if (!p.ok) return res.status(400).json({ erro: p.erro });
    if (p.patch) {
      const { error: eu } = await supabase.from('recorrencias').update(p.patch).eq('id', rec.id).eq('grupo_id', grupoId);
      if (eu) {
        if (F.faltaMigracao212(eu)) return semMigracao(res, 'PUT recorrencia', eu);
        return res.status(500).json({ erro: 'Não consegui salvar a divisão agora. Tente de novo.' });
      }
    }
    // Melhor esforço: se falhar, o JOB 1W divide no próximo ciclo.
    const r = p.patch && p.patch.dividida_com ? await F.aplicarDivisoesFixas({ grupoId, recorrenciaId: rec.id }) : { divididas: 0 };
    res.json({ ok: true, mudou: !!p.patch, divididas: r.divididas || 0 });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── GET /pessoas → nomes já usados, mais recentes primeiro ──────────────────
router.get('/pessoas', auth, async (req, res) => {
  try {
    const g = grupoDe(req);
    if (!g) return res.json({ pessoas: [], liberado: true });
    const { data, error } = await supabase.from('transacoes')
      .select('dividida_com').eq('grupo_id', g).not('dividida_com', 'is', null)
      .order('data', { ascending: false }).limit(300);
    if (error) {
      if (D.faltaMigracao(error)) return res.json({ pessoas: [], liberado: false });
      return res.status(500).json({ erro: 'Não consegui ler os nomes agora.' });
    }
    const vistos = new Set();
    const pessoas = [];
    for (const r of data || []) {
      const nome = D.normalizarPessoa(r.dividida_com);
      const k = D.chavePessoa(nome);
      if (!nome || vistos.has(k)) continue;
      vistos.add(k);
      pessoas.push(nome);
      if (pessoas.length >= 20) break;
    }
    res.json({ pessoas, liberado: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/** Marca os acertos cujo dinheiro quitou mais itens (desfazer um desfaz todos). */
async function comJunto(grupoId, acertos) {
  const ids = [...new Set((acertos || []).map((a) => a.transacao_id).filter(Boolean))];
  if (!ids.length) return acertos || [];
  const { data } = await supabase.from('divisoes_acertos').select('transacao_id, valor').eq('grupo_id', grupoId).in('transacao_id', ids);
  const m = new Map();
  for (const a of data || []) { const x = m.get(a.transacao_id) || { itens: 0, total: 0 }; x.itens += 1; x.total = Math.round((x.total + Number(a.valor)) * 100) / 100; m.set(a.transacao_id, x); }
  return acertos.map((a) => (m.get(a.transacao_id)?.itens > 1 ? { ...a, junto: m.get(a.transacao_id) } : a));
}

// ── GET /acertos?cartao_id=&competencia=  ou  ?gasto_id= ────────────────────
router.get('/acertos', auth, async (req, res) => {
  try {
    const g = grupoDe(req);
    const { cartao_id, competencia, gasto_id } = req.query;
    if (g && gasto_id) {
      const { data, error } = await supabase.from('divisoes_acertos')
        .select('id, pessoa, pessoa_chave, valor, forma, wallet_id, transacao_id, created_at')
        .eq('grupo_id', g).eq('gasto_id', gasto_id)
        .order('created_at', { ascending: true });
      if (error) {
        if (D.faltaMigracao(error) || D.faltaMigracao211(error)) return res.json({ acertos: [], liberado: false });
        return res.status(500).json({ erro: 'Não consegui ler os acertos agora.' });
      }
      return res.json({ acertos: await comJunto(g, data), liberado: true });
    }
    if (!g || !cartao_id || !ehCompetencia(competencia)) return res.json({ acertos: [], liberado: true });
    const { data, error } = await supabase.from('divisoes_acertos')
      .select('id, pessoa, pessoa_chave, valor, forma, wallet_id, transacao_id, created_at')
      .eq('grupo_id', g).eq('cartao_id', cartao_id).eq('competencia', competencia)
      .order('created_at', { ascending: true });
    if (error) {
      if (D.faltaMigracao(error)) return res.json({ acertos: [], liberado: false });
      return res.status(500).json({ erro: 'Não consegui ler os acertos agora.' });
    }
    res.json({ acertos: await comJunto(g, data), liberado: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── GET /recebimentos?wallet_id=&esperado= ──────────────────────────────────
// Entradas dos últimos 45 dias na conta, pra pessoa apontar "foi este Pix".
router.get('/recebimentos', auth, async (req, res) => {
  try {
    const g = grupoDe(req);
    const { wallet_id } = req.query;
    if (!g || !wallet_id) return res.status(400).json({ erro: 'Escolha a conta.' });
    const { data: conta } = await supabase.from('wallets')
      .select('id, nome, tipo, of_conta_id').eq('id', wallet_id).eq('grupo_id', g).maybeSingle();
    if (!conta || conta.tipo === 'Crédito') return res.status(400).json({ erro: 'Escolha uma conta (não um cartão).' });

    const d = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
    const cols = 'id, tipo, valor, data, observacao, transferencia';
    let { data: txs, error } = await supabase.from('transacoes')
      .select(`${cols}, ignorar_em`).eq('grupo_id', g).ilike('carteira_nome', conta.nome)
      .eq('tipo', 'Recebimento').gte('data', d).order('data', { ascending: false }).limit(100);
    if (error) {
      ({ data: txs, error } = await supabase.from('transacoes')
        .select(cols).eq('grupo_id', g).ilike('carteira_nome', conta.nome)
        .eq('tipo', 'Recebimento').gte('data', d).order('data', { ascending: false }).limit(100));
    }
    if (error) return res.status(500).json({ erro: 'Não consegui ler as entradas desta conta agora.' });

    // Entrada já ligada a outro acerto não aparece de novo (o mesmo dinheiro
    // não paga duas partes). Sem a 206, ninguém foi ligado ainda.
    let jaUsados = new Set();
    const ids = (txs || []).map((t) => t.id);
    if (ids.length) {
      const { data: us } = await supabase.from('divisoes_acertos').select('transacao_id').in('transacao_id', ids);
      jaUsados = new Set((us || []).map((u) => u.transacao_id));
    }
    const recebimentos = D.candidatosDeRecebimento(txs, { esperado: req.query.esperado, jaUsados }).slice(0, 20);
    res.json({ recebimentos, conta: { id: conta.id, nome: conta.nome, banco: !!conta.of_conta_id } });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── GET /lista → { liberado, pessoas } (services/divisoesLista.js) ──────────
router.get('/lista', auth, async (req, res) => {
  try {
    res.json(await L.carregar({ grupoId: grupoDe(req), userId: req.authUser?.id }));
  } catch (err) {
    console.error('[divisoes] GET lista:', err?.message || err);
    res.status(500).json({ erro: 'Não consegui ler os lançamentos divididos agora. Tente de novo.' });
  }
});

// ── POST /pagamento { pessoa, itens: [chave], esperado, valor, forma, … } ───
// "A esposa fez UM Pix e quitou as 5 contas." A tela manda QUAIS itens e quanto
// ela viu que faltava; quanto falta de verdade é recalculado aqui, e a conta de
// repartir também é daqui. ⚠️ Se mudou no meio (outro membro registrou), 409:
// registrar em cima do número velho contaria o mesmo dinheiro duas vezes.
const registrando = new Set();
router.post('/pagamento', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  const b = req.body || {};
  const trava = `${req.grupoId}|${D.chavePessoa(b.pessoa)}`;
  if (registrando.has(trava)) return res.status(409).json({ erro: 'Ainda estou registrando o pagamento anterior. Aguarde um instante.' });
  registrando.add(trava);
  try {
    const grupoId = req.grupoId;
    const valor = Math.round((Number(b.valor) || 0) * 100) / 100;
    if (!(valor > 0)) return res.status(400).json({ erro: 'Informe o valor que a pessoa pagou.' });
    if (!['conta', 'vincular', 'registro'].includes(b.forma)) return res.status(400).json({ erro: 'Forma de pagamento inválida.' });
    if (b.forma === 'conta' && !b.wallet_id) return res.status(400).json({ erro: 'Escolha a conta em que o dinheiro entrou.' });
    if (b.forma === 'vincular' && !b.transacao_id) return res.status(400).json({ erro: 'Escolha o lançamento do dinheiro que chegou.' });
    const pedidos = new Set((Array.isArray(b.itens) ? b.itens : []).map(String));
    if (!pedidos.size) return res.status(400).json({ erro: 'Escolha o que foi pago.' });

    const { liberado, pessoas } = await L.carregar({ grupoId, userId: req.userId });
    if (!liberado) return semMigracao(res, 'POST pagamento', 'divisoes_acertos');
    const p = pessoas.find((x) => x.chave === D.chavePessoa(b.pessoa));
    const itens = (p ? p.itens : []).filter((i) => pedidos.has(i.chave) && i.falta > 0.004);
    const falta = Math.round(itens.reduce((s, i) => s + i.falta, 0) * 100) / 100;
    if (!itens.length || itens.length !== pedidos.size || Math.abs(falta - Number(b.esperado)) > 0.009) {
      return res.status(409).json({ erro: 'Estes lançamentos mudaram desde que você abriu. Confira de novo.', codigo: 'mudou' });
    }
    const partes = L.distribuirPagamento(itens, valor);
    const um = partes.length === 1 ? partes[0].item : null;
    const r = await registrarPagamento({
      grupoId, userId: req.userId, valor, forma: b.forma, walletId: b.wallet_id || null, transacaoId: b.transacao_id || null,
      observacao: um
        ? (um.tipo === 'gasto' ? D.descricaoDoReembolsoGasto(p.nome, { observacao: um.descricao }) : D.descricaoDoReembolso(p.nome, um.conta))
        : `Parte de ${p.nome} · ${partes.length} lançamentos divididos`,
      linhas: partes.map(({ item, valor: v }) => ({
        grupo_id: grupoId,
        // As duas colunas sempre presentes: num insert de várias linhas o
        // PostgREST usa as mesmas colunas pra todas.
        gasto_id: item.gasto_id || null, cartao_id: item.cartao_id || null, competencia: item.competencia || null,
        pessoa: p.nome, pessoa_chave: p.chave, valor: v, criado_por: req.userId || null,
      })),
    });
    res.status(r.status).json(r.corpo);
  } catch (err) {
    console.error('[divisoes] POST pagamento:', err?.message || err);
    res.status(500).json({ erro: 'Não consegui registrar agora. Tente de novo.' });
  } finally { registrando.delete(trava); }
});

// ── POST /acertos ───────────────────────────────────────────────────────────
router.post('/acertos', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = req.grupoId;
    const v = D.validarAcerto(req.body);
    if (!v.ok) return res.status(400).json({ erro: v.erro });
    const a = v.acerto;

    // O acerto é de uma FATURA (cartão) ou de um GASTO de conta (211).
    let cartao = null, gasto = null;
    if (a.gasto_id) {
      const { data: g2 } = await supabase.from('transacoes')
        .select('id, tipo, observacao, categoria, carteira_nome, dividida_com')
        .eq('id', a.gasto_id).eq('grupo_id', grupoId).maybeSingle();
      if (!g2 || g2.tipo !== 'Gasto' || !g2.dividida_com) return res.status(400).json({ erro: 'Este gasto não está dividido.' });
      const carteiraDoGasto = await carteiraPorNome(grupoId, g2.carteira_nome);
      // Compra de cartão se acerta pela fatura, não aqui.
      if (carteiraDoGasto && carteiraDoGasto.tipo === 'Crédito') return res.status(400).json({ erro: 'Compra do cartão se acerta no detalhe da fatura.' });
      gasto = g2;
    } else {
      const { data: c2 } = await supabase.from('wallets')
        .select('id, nome, tipo').eq('id', a.cartao_id).eq('grupo_id', grupoId).maybeSingle();
      if (!c2 || c2.tipo !== 'Crédito') return res.status(400).json({ erro: 'Cartão não encontrado.' });
      cartao = c2;
    }

    // ⚠️ A tabela tem de existir ANTES de mexer em dinheiro: lançar a entrada e
    // só então descobrir que o acerto não grava deixaria saldo mexido à toa.
    // Acerto de gasto precisa também da coluna da 211.
    const sonda = await supabase.from('divisoes_acertos').select(gasto ? 'id, gasto_id' : 'id').limit(1);
    if (sonda.error) {
      if (D.faltaMigracao(sonda.error) || D.faltaMigracao211(sonda.error)) return semMigracao(res, 'POST acertos', sonda.error);
      return res.status(500).json({ erro: 'Não consegui registrar agora. Tente de novo.' });
    }

    const r = await registrarPagamento({
      grupoId, userId: req.userId, valor: a.valor, forma: a.forma, walletId: a.wallet_id, transacaoId: a.transacao_id,
      observacao: gasto ? D.descricaoDoReembolsoGasto(a.pessoa, gasto) : D.descricaoDoReembolso(a.pessoa, cartao.nome),
      linhas: [{
        grupo_id: grupoId,
        ...(gasto ? { gasto_id: gasto.id } : { cartao_id: a.cartao_id, competencia: a.competencia }),
        pessoa: a.pessoa, pessoa_chave: a.pessoa_chave, valor: a.valor, criado_por: req.userId || null,
      }],
    });
    res.status(r.status).json(r.corpo);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── DELETE /acertos/:id ─────────────────────────────────────────────────────
router.delete('/acertos/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = req.grupoId;
    const { data: ac, error } = await supabase.from('divisoes_acertos')
      .select('*').eq('id', req.params.id).eq('grupo_id', grupoId).maybeSingle();
    if (error) {
      if (D.faltaMigracao(error)) return semMigracao(res, 'DELETE acertos', error);
      return res.status(500).json({ erro: 'Não consegui ler o acerto agora.' });
    }
    if (!ac) return res.status(404).json({ erro: 'Acerto não encontrado.' });

    // 'fatura': só a MARCAÇÃO sai (a parte volta a constar como a receber). O
    // pagamento da fatura é outra coisa e se desfaz na lista de pagamentos dela
    // — apagar daqui deixaria a fatura com pagamento sem lançamento.
    const aviso = ac.forma === 'fatura'
      ? 'O pagamento da fatura continua registrado. Se ele foi um engano, desfaça na lista de pagamentos da fatura.'
      : undefined;

    if (ac.forma === 'conta' && ac.transacao_id) {
      // Apaga a entrada que a Sora lançou e devolve o saldo da conta. O acerto
      // sai junto (ON DELETE CASCADE).
      const { data: tx } = await supabase.from('transacoes')
        .select('id, valor, carteira_nome, pago').eq('id', ac.transacao_id).eq('grupo_id', grupoId).maybeSingle();
      if (tx) {
        const conta = await carteiraPorNome(grupoId, tx.carteira_nome);
        const { error: ed } = await supabase.from('transacoes').delete().eq('id', tx.id).eq('grupo_id', grupoId);
        if (ed) return res.status(500).json({ erro: 'Não consegui desfazer agora. Tente de novo.' });
        if (conta && tx.pago) await moverSaldo(conta, -Number(tx.valor || 0));
      }
    }
    if (ac.forma === 'vincular' && ac.transacao_id) {
      // A entrada volta a ser o que era: uma receita comum. ⚠️ Um Pix pode ter
      // quitado VÁRIOS itens: saem todos, senão sobraria parte "paga" por um
      // dinheiro que voltou a contar como receita.
      const { error: eu } = await supabase.from('transacoes').update({ transferencia: false })
        .eq('id', ac.transacao_id).eq('grupo_id', grupoId);
      if (eu) return res.status(500).json({ erro: 'Não consegui desfazer agora. Tente de novo.' });
      await supabase.from('divisoes_acertos').delete().eq('transacao_id', ac.transacao_id).eq('grupo_id', grupoId);
    }
    // Só registro, feito pela lista: as linhas nasceram juntas (mesmo created_at).
    if (ac.forma === 'registro' && req.query.lote === '1' && ac.created_at) {
      await supabase.from('divisoes_acertos').delete()
        .eq('grupo_id', grupoId).eq('forma', 'registro').eq('pessoa_chave', ac.pessoa_chave).eq('created_at', ac.created_at);
    }
    await supabase.from('divisoes_acertos').delete().eq('id', ac.id).eq('grupo_id', grupoId);
    res.json({ ok: true, aviso });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;
