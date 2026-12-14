// =============================================================================
// DESPENSA pelo WhatsApp: "usei 2 pastas de dente", "tenho 5 cafés na
// despensa", "quanto arroz tenho?". Leitura em services/despensaComando.js,
// regra em services/despensa.js.
//
// ⚠️ Roda ANTES do interpretador de finanças. Frase sem a palavra "despensa" só
// é atendida se o item existir na despensa; senão devolve false e a mensagem
// segue o caminho de sempre ("peguei um uber" continua sendo gasto).
// =============================================================================
const supabase = require('../db/supabase');
const D = require('../services/despensa');
const C = require('../services/despensaComando');
const { growShareCfg } = require('../services/growShare');

const temPremium = (u) => !!u && (['premium', 'platinum'].includes(u.plano) || u.plano_grow === 'grow_premium'
  || (u.plano_grow === 'trial' && u.grow_trial_fim && new Date(u.grow_trial_fim) > new Date()));
const NAO_DEU = '😕 Não consegui mexer na despensa agora. Tente de novo em instantes.';

/** A linha da resposta: quanto ficou e o que aconteceu com a lista. */
function resumo(item) {
  const q = D.fmtQtd(item.quantidade, item.unidade);
  const comprar = () => D.fmtQtd(D.quantoComprar(item), item.unidade);
  if (item.status === 'acabou') return `🔴 *${item.nome}*: acabou. Coloquei ${comprar()} na lista de compras.`;
  if (item.status === 'acabando') return `🟡 *${item.nome}*: ${q}. Está acabando, coloquei ${comprar()} na lista de compras.`;
  return `✅ *${item.nome}*: ${q}`;
}

module.exports = async function capturaDespensa(mensagem, { phone, user }, deps = {}) {
  if (temPremium(user) && C.ehVerDespensa(mensagem)) {
    await (deps.grow || require('./grow'))('minha despensa', { phone, grupoId: user.grupo_ativo, user, mensagem: 'minha despensa' });
    return true;
  }
  const cmd = C.lerComandoDespensa(mensagem);
  // Sem Premium a frase segue: o Grow responde com o convite do plano.
  if (!cmd || !temPremium(user)) return false;

  const db = deps.supabase || supabase;
  const enviar = deps.enviarTexto || require('../services/whatsapp').enviarTexto;
  const grupoId = user.grupo_ativo;
  const cfg = await (deps.growShareCfg || growShareCfg)(grupoId);
  const escopo = (q) => (cfg.casa ? q.eq('grupo_id', grupoId) : q.eq('user_id', user.id));

  const { data: despensa, error } = await escopo(db.from('despensa_itens').select('*'));
  if (error) {
    if (cmd.fraca) return false;
    await enviar(phone, NAO_DEU);
    return true;
  }

  const achados = cmd.itens.map((pedido) => {
    const itens = C.acharItens(despensa, pedido.nome);
    return { pedido, itens: itens.length || !pedido.curto ? itens : C.acharItens(despensa, pedido.curto) };
  });
  // ⚠️ Sem falar em despensa, TODOS os itens têm de existir lá.
  if (cmd.fraca && achados.some((a) => !a.itens.length)) return false;
  // "usei 50 café": número grande, bem maior que o que há, é dinheiro.
  if (cmd.fraca && achados.some(({ pedido, itens }) => cmd.acao !== 'consultar' && !pedido.unidade && pedido.qtd >= 20
    && !itens.some((i) => D.contado(i) && Number(i.quantidade) >= pedido.qtd))) return false;

  if (!(await D.contagemLiberada(db))) {
    if (cmd.fraca) return false;
    await enviar(phone, '🧺 A contagem da despensa ainda está sendo liberada. Tente de novo mais tarde.');
    return true;
  }

  const linhas = [];
  for (const { pedido, itens } of achados) {
    try { linhas.push(await atender(pedido, itens)); }
    catch (e) { console.error('[despensa/zap]', e.message); linhas.push(NAO_DEU); }
  }
  await enviar(phone, `🧺 *Despensa*\n\n${linhas.join('\n')}`);
  return true;

  async function atender(p, itens) {
    if (itens.length > 1) {
      return `🤔 Tem mais de um item com "${p.nome}": ${itens.slice(0, 5).map((i) => `*${i.nome}*`).join(', ')}. Diga o nome completo.`;
    }
    const item = itens[0];
    if (!item) {
      if (cmd.acao !== 'definir' && cmd.acao !== 'somar') return `❌ Não achei "${p.nome}" na despensa. Para cadastrar: *tenho 5 ${p.nome} na despensa*`;
      const { erro, patch } = D.montarCampos({ nome: p.qtd > 1 && !p.unidade ? C.nomeNoSingular(C.nomeEscrito(mensagem, p.nome)) : C.nomeEscrito(mensagem, p.nome), quantidade: p.qtd ?? 1, unidade: p.unidade || 'un' });
      if (erro) return `⚠️ ${erro}`;
      const { data: novo, error: e } = await db.from('despensa_itens')
        .insert({ ...patch, grupo_id: grupoId, user_id: user.id }).select('*').single();
      if (e) throw e;
      if (novo.status !== 'tem') await D.sincronizarLista(db, grupoId, novo);
      return `${resumo(novo)} (cadastrado agora)`;
    }

    if (cmd.acao === 'consultar') {
      if (D.contado(item)) return Number(item.quantidade) > 0 ? `${item.status === 'tem' ? '✅' : '🟡'} *${item.nome}*: ${D.fmtQtd(item.quantidade, item.unidade)}` : `🔴 *${item.nome}*: acabou`;
      return `${{ tem: '✅', acabando: '🟡', acabou: '🔴' }[item.status] || '•'} *${item.nome}*: ${{ tem: 'tem em casa', acabando: 'está acabando', acabou: 'acabou' }[item.status]}. Para contar: *tenho 5 ${C.nomeNoPlural(item.nome)} na despensa*`;
    }

    const qtd = C.converter(p.qtd ?? 1, p.unidade, D.contado(item) ? item.unidade : p.unidade);
    if (qtd === null) return `🤔 *${item.nome}* está em ${D.UNIDADES[D.unidadeDe(item.unidade)].rotulo}. Diga a quantidade nessa medida.`;

    if (cmd.acao === 'definir' || (cmd.acao === 'somar' && !D.contado(item))) {
      const { erro, patch } = D.montarCampos({ quantidade: qtd, ...(D.contado(item) ? {} : { unidade: p.unidade || 'un' }) }, item);
      if (erro) return `⚠️ ${erro}`;
      const { data: novo, error: e } = await escopo(db.from('despensa_itens')
        .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', item.id)).select('*').single();
      if (e) throw e;
      await D.sincronizarLista(db, grupoId, novo);
      return resumo(novo);
    }
    if (!D.contado(item)) return `🧺 Ainda não conto a quantidade de *${item.nome}*. Diga *tenho 5 ${C.nomeNoPlural(item.nome)} na despensa* e eu começo.`;

    if (cmd.acao === 'usar' && Number(item.quantidade) <= 0) return `🔴 *${item.nome}* já estava zerado. Comprou mais? Diga *tenho 5 ${C.nomeNoPlural(item.nome)} na despensa*`;
    const delta = cmd.acao === 'somar' ? qtd : -(p.tudo ? Number(item.quantidade) : qtd);
    const r = await D.ajustar(db, { id: item.id, delta, escopo });
    if (r.erro) return `😕 ${r.erro}`;
    await D.sincronizarLista(db, grupoId, r.item);
    return resumo(r.item);
  }
};
