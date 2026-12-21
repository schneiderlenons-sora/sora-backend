// =============================================================================
// /api/vale-a-pena — a aba "Vale a pena?" do painel (simulação de compra).
//
// ⚠️ NADA DE REGRA AQUI. A leitura da conta é o `lerFoto` do Oráculo (a mesma
// do WhatsApp) e a conta é services/valeAPena (pura, com eval). Esta rota só
// junta as duas, escolhe o cartão e lê as metas.
//
// Não usa IA e não gasta crédito do Consultor: é conta, não conversa.
// Plano: todos os pagos (o grátis fica de fora — decisão do dono, 21/12/2026).
// =============================================================================
const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { exigirPlano } = require('../middlewares/plano');
const { lerFoto } = require('../handlers/oraculo');
const va = require('../services/valeAPena');

const PLANOS = ['basico', 'kit', 'premium', 'platinum'];

// ⚠️ Cache curto da foto. A tela pede o contexto ao abrir e a análise logo
// depois (às vezes duas ou três, simulando de novo). `lerFoto` apura a fatura
// de cada cartão; refazer tudo a cada clique é ida e volta ao banco à toa.
// 90 s: curto o bastante para um lançamento novo aparecer na simulação seguinte.
const CACHE_MS = 90 * 1000;
const cache = new Map();

async function fotoDe(grupoId) {
  const c = cache.get(grupoId);
  if (c && Date.now() - c.t < CACHE_MS) return c.foto;
  const foto = await lerFoto(grupoId);
  cache.set(grupoId, { t: Date.now(), foto });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return foto;
}

const centavos = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const livreDo = (c) => Math.max(0, c.limite - c.faturaAberta - c.parcelasFuturas);
const hojeYM = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);

/** O cartão com mais limite livre: é o que a pessoa usaria. */
function melhorCartao(cartoes) {
  return (cartoes || []).filter((c) => c.limite > 0).sort((a, b) => livreDo(b) - livreDo(a))[0] || null;
}

router.get('/contexto', auth, exigirPlano(...PLANOS), async (req, res) => {
  const grupoId = req.authUser.grupoAtivo;
  if (!grupoId) return res.status(404).json({ erro: 'Conta sem grupo.' });
  try {
    const foto = await fotoDe(grupoId);
    res.json({
      rendaConhecida: va.rendaConhecida(foto.renda, foto.saida),
      cartoes: (foto.cartoes || []).filter((c) => c.limite > 0)
        .map((c) => ({ id: c.id, nome: c.nome, limite: c.limite, livre: livreDo(c) }))
        .sort((a, b) => b.livre - a.livre),
    });
  } catch (e) {
    console.error('[vale-a-pena] contexto:', e.message);
    res.status(500).json({ erro: 'Não consegui ler suas contas agora.' });
  }
});

router.post('/analisar', auth, exigirPlano(...PLANOS), async (req, res) => {
  const grupoId = req.authUser.grupoAtivo;
  if (!grupoId) return res.status(404).json({ erro: 'Conta sem grupo.' });
  const b = req.body || {};
  const forma = ['vista', 'parcelado', 'decidir'].includes(b.forma) ? b.forma : null;
  if (!forma) return res.status(400).json({ erro: 'Diga como pensa em pagar.' });

  try {
    const foto = await fotoDe(grupoId);

    // Renda que a Sora não conhece: vale a que a pessoa disse NESTA simulação.
    // Não é gravada — cadastrar renda é outra tela, com outra conversa.
    let renda = foto.renda;
    const conhecida = va.rendaConhecida(foto.renda, foto.saida);
    const informada = centavos(b.rendaInformada);
    if (!conhecida && informada > 0) renda = { valor: informada, fonte: 'informada', estavel: true, variacao: null };

    const semCartao = b.cartaoId === 'nenhum';
    const cartao = semCartao ? null
      : (foto.cartoes || []).find((c) => c.id === b.cartaoId) || melhorCartao(foto.cartoes);

    const { data: metas, error: eMetas } = await supabase.from('metas')
      .select('id, titulo, icone, valor_objetivo, valor_atual, data_alvo, status')
      .eq('grupo_id', grupoId).neq('status', 'arquivado');
    if (eMetas) console.error('[vale-a-pena] metas:', eMetas.message);   // sem metas a análise segue

    const r = va.analisar(
      {
        preco: centavos(b.preco),
        forma,
        parcelas: b.parcelas,
        juros: ['nao', 'sim', 'nao_sei'].includes(b.juros) ? b.juros : 'nao_sei',
        parcelaInformada: centavos(b.parcelaInformada),
      },
      { renda, saida: foto.saida, caixa: foto.caixa, cartao, faturasEmDia: foto.faturasEmDia },
      {
        hojeYM: hojeYM(),
        noCartao: !semCartao,
        gastos: foto.gastosCortaveis || [],
        metas: (metas || []).filter((m) => m.status !== 'concluida').map((m) => ({
          id: m.id, titulo: m.titulo, icone: m.icone, data_alvo: m.data_alvo,
          valor_objetivo: centavos(m.valor_objetivo), valor_atual: centavos(m.valor_atual),
        })),
      },
    );
    if (!r.ok) return res.status(400).json({ erro: r.erro });

    res.json({
      ...r,
      hojeYM: hojeYM(),
      fontes: {
        renda: renda.fonte,
        rendaVariacao: renda.variacao,
        saida: foto.saida.fonte,
        cartao: cartao ? cartao.nome : null,
      },
    });
  } catch (e) {
    console.error('[vale-a-pena] analisar:', e.message);
    res.status(500).json({ erro: 'Não consegui analisar agora. Tente de novo em instantes.' });
  }
});

// ── Decidir amanhã ──────────────────────────────────────────────────────────
// Vira um compromisso de amanhã às 10h na Agenda, com lembrete NA HORA: quem
// manda o WhatsApp é o JOB 1J, o mesmo dos compromissos (nada de envio novo).
// ⚠️ Só com o WhatsApp DESTA pessoa cadastrado: sem ele o job cairia no
// telefone do dono do grupo, e o lembrete de compra iria pra outra pessoa.
const TITULO_VEREDITO = { pode: 'Pode comprar', cuidado: 'Cabe, mas aperta', nao: 'Eu não compraria agora' };

router.post('/lembrar', auth, exigirPlano(...PLANOS), async (req, res) => {
  const grupoId = req.authUser.grupoAtivo;
  if (!grupoId) return res.status(404).json({ erro: 'Conta sem grupo.' });
  if (!req.authUser.phone) {
    return res.status(409).json({ erro: 'Cadastre seu WhatsApp em Configurações para receber o lembrete.' });
  }
  const b = req.body || {};
  const item = String(b.item || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'aquela compra';
  const preco = centavos(b.preco);
  const parcelas = Math.round(Number(b.parcelas)) || 1;
  const parcela = centavos(b.parcela);
  if (!(preco > 0)) return res.status(400).json({ erro: 'Diga quanto custa.' });

  try {
    const { formatadorDoGrupo } = require('../services/moeda');
    const fmt = await formatadorDoGrupo(grupoId);
    const reais = (c) => fmt(c / 100);
    const como = parcelas > 1 && parcela > 0
      ? `${parcelas}x de ${reais(parcela)} (${reais(preco)})`
      : `${reais(preco)} à vista`;
    const disse = TITULO_VEREDITO[b.veredito];
    const titulo = `🔮 Decidir: ${item}`;
    const descricao = (disse ? `O Oráculo disse "${disse}" para ${como}. ` : `Compra de ${como}. `)
      + 'Refaça a conta em forsora.com/vale-a-pena antes de fechar.';

    const [Y, M, D] = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).split('-').map(Number);
    const amanha = new Date(Date.UTC(Y, M - 1, D + 1)).toISOString().slice(0, 10);

    // Clicou duas vezes? Devolve o mesmo, sem criar outro.
    const { data: ja, error: eJa } = await supabase.from('compromissos').select('id, data, hora')
      .eq('grupo_id', grupoId).eq('user_id', req.authUser.id).eq('data', amanha).eq('titulo', titulo).limit(1);
    if (eJa) console.error('[vale-a-pena] lembrar (busca):', eJa.message);
    if (ja && ja.length) return res.json({ ok: true, id: ja[0].id, data: amanha, hora: '10:00', repetido: true });

    const { data: novo, error } = await supabase.from('compromissos').insert({
      grupo_id: grupoId, user_id: req.authUser.id, titulo, descricao,
      data: amanha, hora: '10:00', categoria: 'financas', cor: '#a855f7',
      lembrete_ativo: true, lembrete_antecedencia: 0,
    }).select('id').single();
    if (error) {
      console.error('[vale-a-pena] lembrar:', error.message);
      return res.status(500).json({ erro: 'Não consegui marcar o lembrete agora.' });
    }
    res.json({ ok: true, id: novo.id, data: amanha, hora: '10:00' });
  } catch (e) {
    console.error('[vale-a-pena] lembrar:', e.message);
    res.status(500).json({ erro: 'Não consegui marcar o lembrete agora.' });
  }
});

module.exports = router;
