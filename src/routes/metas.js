const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { exigirPermissao } = require('../middlewares/permissao');
const { debitarConta, creditarConta } = require('../services/contaDebito');

const norm = p => p?.replace(/\D/g, '');

async function getUser(req) {
  const { data } = await supabase.from('users')
    .select('id, grupo_ativo').eq('id', req.authUser?.id || '__none__').maybeSingle();
  return data;
}

// GET /api/metas/:phone — lista todas as metas + aportes dos últimos 12 meses pra gráfico
router.get('/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const { data: metas, error } = await supabase.from('metas')
      .select('*').eq('grupo_id', user.grupo_ativo)
      .neq('status', 'arquivado')
      .order('created_at', { ascending: false });
    if (error) throw error;

    // Aportes dos últimos 12 meses (trajetória do chart) e investimentos
    // atrelados (migration 147).
    //
    // ⚠️ AS DUAS VÃO JUNTAS, DE PROPÓSITO. Elas dependem de `ids`, mas NÃO uma
    // da outra — em série pagavam DUAS travessias até o Supabase, e o Render
    // (Oregon) está longe do banco (Ohio), então cada ida custa dezenas de ms
    // que não dependem do tamanho da query. Em paralelo é uma travessia só.
    const ids = (metas || []).map(m => m.id);
    let aportesPorMeta = {};
    let invPorMeta = {};

    if (ids.length) {
      const doze = new Date();
      doze.setMonth(doze.getMonth() - 12);

      // ⚠️ CADA UMA COM O SEU catch. Com `Promise.all`, uma rejeição derruba a
      // outra — e a de investimentos PODE falhar de propósito (ver abaixo).
      const [ap, invs] = await Promise.all([
        supabase.from('meta_aportes')
          .select('meta_id, valor, tipo, data')
          .in('meta_id', ids)
          .gte('data', doze.toISOString().slice(0, 10))
          .order('data', { ascending: true })
          .then(r => r.data || [])
          .catch(() => []),
        // ⚠️ LEITURA TOLERANTE: enquanto a 147 não roda, a coluna não existe e
        // o select falha INTEIRO — sem isto a aba Metas voltaria vazia pra todo
        // mundo. É a armadilha registrada no CLAUDE.md.
        supabase.from('investimentos')
          .select('id, nome, tipo, valor_atual, meta_id, is_reserva_emergencia')
          .in('meta_id', ids)
          .then(r => (r.error ? [] : (r.data || [])))
          .catch(() => []),
      ]);

      ap.forEach(a => {
        if (!aportesPorMeta[a.meta_id]) aportesPorMeta[a.meta_id] = [];
        aportesPorMeta[a.meta_id].push(a);
      });
      invs.forEach((i) => {
        if (!invPorMeta[i.meta_id]) invPorMeta[i.meta_id] = [];
        invPorMeta[i.meta_id].push(i);
      });
    }

    // ⚠️ O TOTAL É CALCULADO AQUI, NUNCA GRAVADO EM `metas.valor_atual`.
    // Aquela coluna é alimentada por aporte/resgate; escrever a soma dos
    // investimentos nela deixaria o número inflado PARA SEMPRE no instante em
    // que alguém desvinculasse o investimento.
    const result = (metas || []).map((m) => {
      const investimentos = invPorMeta[m.id] || [];
      const valorInvestido = investimentos.reduce((s, i) => s + (Number(i.valor_atual) || 0), 0);
      return {
        ...m,
        aportes: aportesPorMeta[m.id] || [],
        investimentos,
        valor_investido: Math.round(valorInvestido * 100) / 100,
        // O que a barra de progresso deve usar: guardado + investido.
        valor_total: Math.round(((Number(m.valor_atual) || 0) + valorInvestido) * 100) / 100,
      };
    });
    res.json(result);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Itens do orçamento (migration 235): com itens, o valor da meta É a soma deles
// — recalculado AQUI, nunca confiado na tela. Ver services/itensMeta.js.
const { limparItens, semColunaItens } = require('../services/itensMeta');
const AINDA_LIBERANDO = 'Os itens do orçamento ainda estão sendo liberados. Tente de novo em alguns minutos.';

// POST /api/metas — cria
router.post('/', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { titulo, descricao, valor_atual, data_alvo, imagem_url, cor, icone } = req.body;
    let { valor_objetivo } = req.body;
    let itens;
    if ('itens' in req.body) {
      const li = limparItens(req.body.itens);
      if (li.erro) return res.status(400).json({ erro: li.erro });
      itens = li.itens;
      if (li.total > 0) valor_objetivo = li.total;
    }
    if (!titulo?.trim()) return res.status(400).json({ erro: 'Título obrigatório.' });
    if (!valor_objetivo || valor_objetivo <= 0) return res.status(400).json({ erro: 'Valor objetivo inválido.' });

    const { data, error } = await supabase.from('metas').insert({
      grupo_id:        req.grupoId,
      criado_por:      req.userId,
      titulo:          titulo.trim(),
      descricao:       descricao || null,
      valor_objetivo:  parseFloat(valor_objetivo),
      valor_atual:     parseFloat(valor_atual || 0),
      data_alvo:       data_alvo || null,
      imagem_url:      imagem_url || null,
      cor:             cor || '#61D17B',
      icone:           icone || '🎯',
      // Só manda a coluna quando há itens: sem a 235, criar meta sem itens
      // continua funcionando como sempre.
      ...(itens && itens.length ? { itens } : {}),
    }).select().single();
    if (error && semColunaItens(error)) return res.status(400).json({ erro: AINDA_LIBERANDO });
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// PUT /api/metas/:id — edita
router.put('/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const allowed = ['titulo','descricao','valor_objetivo','valor_atual','data_alvo','imagem_url','cor','icone','status'];
    const patch = {};
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
    if ('itens' in req.body) {
      const li = limparItens(req.body.itens);
      if (li.erro) return res.status(400).json({ erro: li.erro });
      patch.itens = li.itens;
      if (li.total > 0) patch.valor_objetivo = li.total;
    }
    if ('valor_objetivo' in patch && !(Number(patch.valor_objetivo) > 0)) {
      return res.status(400).json({ erro: 'Valor objetivo inválido.' });
    }
    patch.updated_at = new Date().toISOString();

    let { data, error } = await supabase.from('metas')
      .update(patch).eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single();
    // Sem a 235: lista vazia é o mesmo que "sem itens", então grava o resto;
    // com itens de verdade, avisa em vez de salvar pela metade.
    if (error && semColunaItens(error)) {
      if (patch.itens && patch.itens.length) return res.status(400).json({ erro: AINDA_LIBERANDO });
      delete patch.itens;
      ({ data, error } = await supabase.from('metas')
        .update(patch).eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single());
    }
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// DELETE /api/metas/:id
router.delete('/:id', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { error } = await supabase.from('metas').delete().eq('id', req.params.id).eq('grupo_id', req.grupoId);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/metas/:id/aporte — registra aporte e atualiza valor_atual
router.post('/:id/aporte', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { valor, observacao, data } = req.body;
    const v = parseFloat(valor);
    if (!v || v <= 0) return res.status(400).json({ erro: 'Valor inválido.' });

    // Só meta do próprio grupo (antes bastava saber o id).
    const { data: meta } = await supabase.from('metas')
      .select('titulo, valor_atual, valor_objetivo')
      .eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (!meta) return res.status(404).json({ erro: 'Meta não encontrada.' });

    const novoValor = parseFloat(meta.valor_atual || 0) + v;
    const novoStatus = novoValor >= parseFloat(meta.valor_objetivo) ? 'concluido' : 'ativo';

    await supabase.from('meta_aportes').insert({
      meta_id:    req.params.id,
      user_id:    req.userId,
      valor:      v,
      tipo:       'aporte',
      observacao: observacao || null,
      data:       data || new Date().toISOString().slice(0, 10),
    });

    const { data: atualizada } = await supabase.from('metas')
      .update({ valor_atual: novoValor, status: novoStatus, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single();

    // Opcional: desconta de uma conta e registra a saída nas transações.
    let debito = null;
    if (req.body.wallet_id) {
      try {
        debito = await debitarConta({
          grupoId: req.grupoId, walletId: req.body.wallet_id, valor: v,
          categoria: 'Metas', observacao: `Aporte: ${meta.titulo || 'meta'}`,
          userId: req.userId, data,
          movimentacao: true, // guardar na meta não é gasto; o resgate já é transferência
        });
      } catch (e) { debito = { erro: e.message }; }
    }
    res.json({ ...atualizada, debito });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/metas/:id/resgate — registra resgate e diminui valor_atual.
//
// Opcional (`wallet_id`): o dinheiro VOLTA pra uma conta — soma no saldo e
// registra a entrada nas transações. Pedido de cliente (nov/2026): "resgatei
// 500 da meta e o valor não ia pra lugar nenhum". É o espelho do aporte, que
// já descontava de uma conta, e usa a MESMA função do resgate de investimento
// (`creditarConta`): a entrada sai marcada como transferência, porque resgatar
// da própria meta não é renda nova — sem a marca, o mês mostraria uma
// "receita" que é só o dinheiro da pessoa mudando de lugar.
//
// ⚠️ Ou acontece tudo, ou nada: a conta é conferida ANTES de mexer na meta, e
// se a devolução falhar depois, o resgate é desfeito. Meta reduzida sem o
// dinheiro chegar na conta seria dinheiro sumindo da tela.
router.post('/:id/resgate', auth, exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { valor, observacao, data, wallet_id } = req.body;
    const v = Math.round(parseFloat(valor) * 100) / 100;
    if (!Number.isFinite(v) || v <= 0) return res.status(400).json({ erro: 'Valor inválido.' });

    // Só meta do próprio grupo (antes bastava saber o id).
    const { data: meta, error: eMeta } = await supabase.from('metas')
      .select('titulo, valor_atual, valor_objetivo, status')
      .eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    if (eMeta) return res.status(500).json({ erro: `Não consegui ler a meta: ${eMeta.message}` });
    if (!meta) return res.status(404).json({ erro: 'Meta não encontrada.' });
    const atual = parseFloat(meta.valor_atual) || 0;
    if (v - atual > 0.001) return res.status(400).json({ erro: 'Valor maior que o disponível.' });

    let conta = null;
    if (wallet_id) {
      const { data: w, error: eW } = await supabase.from('wallets')
        .select('id, nome, tipo').eq('id', wallet_id).eq('grupo_id', req.grupoId).maybeSingle();
      if (eW) return res.status(500).json({ erro: `Não consegui ler a conta: ${eW.message}` });
      if (!w) return res.status(404).json({ erro: 'Conta não encontrada.' });
      if (w.tipo === 'Crédito') {
        return res.status(400).json({ erro: 'O resgate volta pra uma conta, não pra um cartão de crédito.' });
      }
      conta = w;
    }

    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const { data: mov, error: eMov } = await supabase.from('meta_aportes').insert({
      meta_id:    req.params.id,
      user_id:    req.userId,
      valor:      v,
      tipo:       'resgate',
      observacao: observacao || null,
      data:       data || hoje,
    }).select('id').single();
    if (eMov) return res.status(500).json({ erro: `Não consegui registrar o resgate: ${eMov.message}` });

    const novoValor = Math.round((atual - v) * 100) / 100;
    const novoStatus = novoValor >= parseFloat(meta.valor_objetivo) ? 'concluido' : 'ativo';
    const { data: atualizada, error: eUp } = await supabase.from('metas')
      .update({ valor_atual: novoValor, status: novoStatus, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single();
    if (eUp) {
      await supabase.from('meta_aportes').delete().eq('id', mov.id);
      return res.status(500).json({ erro: `Não consegui atualizar a meta: ${eUp.message}` });
    }

    let credito = null;
    if (conta) {
      try {
        credito = await creditarConta({
          grupoId: req.grupoId, walletId: conta.id, valor: v,
          categoria: 'Metas', observacao: `Resgate: ${meta.titulo || 'meta'}`,
          userId: req.userId, data,
        });
      } catch (e) {
        await supabase.from('metas')
          .update({ valor_atual: meta.valor_atual, status: meta.status, updated_at: new Date().toISOString() })
          .eq('id', req.params.id).eq('grupo_id', req.grupoId);
        await supabase.from('meta_aportes').delete().eq('id', mov.id);
        return res.status(500).json({ erro: `Não consegui devolver o valor pra ${conta.nome}, então o resgate não foi feito. Tente de novo.` });
      }
    }
    res.json({ ...atualizada, credito });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;
