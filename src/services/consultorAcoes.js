// ─────────────────────────────────────────────────────────────────────────────
// Consultor com IA: mudanças na conta COM CONFIRMAÇÃO E DESFAZER (migration 237).
// Eval: evals/consultorAcoes.eval.js
//
// O CONTRATO:
//   1. A IA só PROPÕE (ferramentas `propor_*`). A proposta é validada aqui,
//      gravada em `consultor_acoes` com o que será executado (`params`) e o
//      texto que a pessoa vê (`resumo`). Nada muda na conta.
//   2. A pessoa toca em "Confirmar" (painel) ou responde "sim" (WhatsApp).
//      O SERVIDOR executa o que está gravado — nunca o que a IA disser depois.
//   3. Executar chama as MESMAS rotas do painel (chamadaInterna.pedirInterno,
//      lista fechada), então saldo de conta, fatura, alerta de limite e
//      categoria seguem as regras de sempre. Nenhuma regra de dinheiro nasce aqui.
//   4. `desfazer` guarda a volta; vale por PRAZO_DESFAZER_H.
//
// O que fica de fora (a IA explica e manda pro painel):
//   · conta ligada ao banco (Open Finance): lançamento chega sozinho, e valor,
//     data e conta vêm do banco — só categoria e descrição podem mudar;
//   · compra parcelada e lançamento de conta fixa: apagar/editar mexe em mais
//     de uma linha, então é no painel.
// ─────────────────────────────────────────────────────────────────────────────
const { categorizar } = require('./categorizar');

const db = () => require('../db/supabase');
const interna = () => require('./chamadaInterna');

const PRAZO_CONFIRMAR_MIN = 30;
const PRAZO_DESFAZER_H = 24;
const PRAZO_REPETIR_H = 3;   // mesma mudança cancelada/desfeita: não volta sozinha por 3 h
const VALOR_MAX = 10_000_000;

// ── Regras puras (eval) ──────────────────────────────────────────────────────
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const r2 = (v) => Math.round(Number(v) * 100) / 100;
const dataBR = (iso) => { const [a, m, d] = String(iso).slice(0, 10).split('-'); return `${d}/${m}/${a}`; };
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const dataValida = (s) => ISO.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`)) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;
const ligadaAoBanco = (w) => !!w?.of_conta_id;

/** Acha a conta pelo nome: igual primeiro, depois um único "contém". */
function acharConta(contas, nome) {
  const alvo = norm(nome);
  if (!alvo) return { erro: 'sem_nome' };
  const ativas = (contas || []).filter((c) => !c.arquivada);
  const igual = ativas.find((c) => norm(c.nome) === alvo);
  if (igual) return { conta: igual };
  const parecidas = ativas.filter((c) => norm(c.nome).includes(alvo) || alvo.includes(norm(c.nome)));
  if (parecidas.length === 1) return { conta: parecidas[0] };
  return { erro: parecidas.length ? 'ambigua' : 'nao_achei', opcoes: (parecidas.length ? parecidas : ativas).map((c) => c.nome) };
}

/** Valida e normaliza um lançamento novo. */
function limparLancamento(a, { hoje }) {
  const valor = r2(a?.valor);
  if (!(valor > 0) || valor > VALOR_MAX) return { erro: 'O valor precisa ser maior que zero.' };
  const descricao = String(a?.descricao || '').trim().slice(0, 120);
  if (!descricao) return { erro: 'Falta a descrição do lançamento.' };
  if (!['despesa', 'receita'].includes(a?.tipo)) return { erro: 'O tipo precisa ser despesa ou receita.' };
  const data = a?.data ? String(a.data).slice(0, 10) : hoje;
  if (!dataValida(data)) return { erro: 'A data precisa estar no formato AAAA-MM-DD.' };
  return { valor, descricao, tipo: a.tipo, data };
}

/**
 * O que muda numa edição. Devolve { patch, antes, mudancas } — só os campos
 * que de fato mudam — ou { erro }. `contaNova` já resolvida (ou null).
 */
function diffEdicao(tx, a, { contaAtual, contaNova } = {}) {
  const patch = {}; const antes = {}; const mudancas = [];
  const set = (campo, rotulo, de, para) => {
    if (para === undefined || para === null || para === '') return;
    if (String(de ?? '') === String(para)) return;
    patch[campo] = para; antes[campo] = de ?? null; mudancas.push({ campo, rotulo, de, para });
  };
  if (a.valor !== undefined) {
    const v = r2(a.valor);
    if (!(v > 0) || v > VALOR_MAX) return { erro: 'O valor precisa ser maior que zero.' };
    // Conta em outra moeda: o valor digitado é o da conta; editar ele mexeria no
    // câmbio congelado. Fica pro painel.
    if (tx.moeda && tx.valor_moeda != null) return { erro: 'Esse lançamento está em outra moeda: mude o valor pelo painel.' };
    if (r2(tx.valor) !== v) set('valor', 'valor', r2(tx.valor), v);
  }
  if (a.descricao !== undefined) set('observacao', 'descrição', tx.observacao, String(a.descricao).trim().slice(0, 120));
  if (a.categoria !== undefined) set('categoria', 'categoria', tx.categoria, String(a.categoria).trim());
  if (a.data !== undefined) {
    const d = String(a.data).slice(0, 10);
    if (!dataValida(d)) return { erro: 'A data precisa estar no formato AAAA-MM-DD.' };
    set('data', 'data', String(tx.data || '').slice(0, 10), d);
  }
  if (contaNova) set('carteira_nome', 'conta', tx.carteira_nome, contaNova.nome);
  if (!mudancas.length) return { erro: 'Nada muda: os valores pedidos já são os do lançamento.' };
  // Banco (Open Finance): valor, data e conta vêm do banco.
  const presos = mudancas.filter((m) => ['valor', 'data', 'carteira_nome'].includes(m.campo));
  if ((ligadaAoBanco(contaAtual) || ligadaAoBanco(contaNova)) && presos.length) {
    return { erro: 'Esse lançamento é de uma conta ligada ao banco: valor, data e conta vêm do banco. Dá pra mudar só a categoria e a descrição.' };
  }
  // Transferência entre contas: são duas linhas soltas (saída e entrada, sem id
  // que ligue). Mudar valor/data/conta de uma deixaria a outra desencontrada.
  if (tx.transferencia && presos.length) {
    return { erro: 'É uma transferência entre suas contas: valor, data e conta mudam pelo painel, nas duas pontas. Dá pra mudar só a descrição.' };
  }
  return { patch, antes, mudancas };
}

/** Pode apagar/editar pelo Consultor? Devolve null ou o motivo. */
function bloqueio(tx, { apagar = false, contaAtual } = {}) {
  if (!tx) return 'Não encontrei esse lançamento.';
  if (Number(tx.parcela_total) > 1 || tx.parcela_grupo) {
    return 'É uma parcela de compra parcelada: mexer nela muda as outras parcelas. Faça isso pelo painel, em Transações.';
  }
  if (apagar && ligadaAoBanco(contaAtual)) {
    return 'Esse lançamento veio do banco (Open Finance): se eu apagar, ele volta na próxima sincronização. Dá pra mudar a categoria ou a descrição.';
  }
  if (apagar && tx.transferencia) {
    return 'É uma transferência entre suas contas: apagar só esta ponta deixaria a outra sozinha. Apague pelo painel, em Transações.';
  }
  if (apagar && tx.recorrencia_id) {
    return 'Esse lançamento é de uma conta fixa: apague pelo painel, que pergunta se é só este mês ou todos.';
  }
  return null;
}

// ── As ferramentas que a IA enxerga ──────────────────────────────────────────
const AVISO = 'Não grava nada: vira uma proposta que a pessoa confirma num botão. Depois de propor, diga em uma frase o que vai mudar e peça para ela confirmar.';
const FERRAMENTAS_ESCRITA = [
  {
    name: 'propor_lancamento',
    description: `Propõe LANÇAR um gasto ou uma receita novos. ${AVISO}`,
    inputSchema: {
      type: 'object',
      properties: {
        tipo: { type: 'string', enum: ['despesa', 'receita'] },
        valor: { type: 'number', description: 'Valor positivo, na moeda da conta.' },
        descricao: { type: 'string', description: 'Ex.: "Mercado", "Uber", "Salário".' },
        categoria: { type: 'string', description: 'Nome exato de uma categoria da pessoa (ferramenta `categorias`). Se não tiver certeza, deixe vazio.' },
        conta: { type: 'string', description: 'Nome da conta ou cartão (ferramenta `contas_e_cartoes`). Vazio = a conta padrão da pessoa.' },
        data: { type: 'string', description: 'AAAA-MM-DD. Vazio = hoje.' },
      },
      required: ['tipo', 'valor', 'descricao'],
      additionalProperties: false,
    },
  },
  {
    name: 'propor_edicao_lancamento',
    description: `Propõe EDITAR um lançamento existente (o \`id\` vem de \`listar_transacoes\`). Mande só os campos que mudam. ${AVISO}`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        valor: { type: 'number' },
        descricao: { type: 'string' },
        categoria: { type: 'string', description: 'Nome exato de uma categoria da pessoa.' },
        data: { type: 'string', description: 'AAAA-MM-DD.' },
        conta: { type: 'string', description: 'Nome da conta ou cartão para onde o lançamento vai.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'propor_exclusao_lancamento',
    description: `Propõe APAGAR um lançamento (o \`id\` vem de \`listar_transacoes\`). Use só quando a pessoa pedir para apagar/excluir. ${AVISO}`,
    inputSchema: {
      type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false,
    },
  },
  {
    name: 'propor_meta',
    description: `Propõe CRIAR uma meta de economia. ${AVISO}`,
    inputSchema: {
      type: 'object',
      properties: {
        titulo: { type: 'string', description: 'Ex.: "Viagem", "Reserva de emergência".' },
        valor_objetivo: { type: 'number' },
        data_alvo: { type: 'string', description: 'AAAA-MM-DD, opcional.' },
      },
      required: ['titulo', 'valor_objetivo'],
      additionalProperties: false,
    },
  },
];

// A mensagem ATUAL pede esse tipo de mudança? (Medido: deixar a IA dizer "a
// pessoa pediu de novo" não serve — ela marcava isso sozinha.)
const VERBO = {
  lancar: /\b(lan[cç]\w*|registr\w*|anot\w*|adicion\w*|inclu\w*|coloc\w*|bot\w*|gastei|paguei|recebi|ganhei)\b/i,
  editar_lancamento: /\b(mud\w*|troc\w*|edit\w*|alter\w*|corrig\w*|ajust\w*|renome\w*|pass\w*|mov\w*|coloc\w*|bot\w*)\b/i,
  apagar_lancamento: /\b(apag\w*|exclu\w*|remov\w*|delet\w*|tir\w*|elimin\w*|some\b|sumi\w*)\b/i,
  criar_meta: /\b(meta|objetivo|cri\w*)\b/i,
};
function pedeDeNovo(tipo, mensagem) {
  return !!VERBO[tipo] && VERBO[tipo].test(String(mensagem || ''));
}

/**
 * A mesma mudança (mesmo resumo — o id não serve: apagar e desfazer recria o
 * lançamento com outro id) já foi proposta há pouco? O prompt sozinho não
 * segurou: a IA repropunha a exclusão que a pessoa tinha acabado de desfazer.
 * → 'pendente' (já está na tela) | 'cancelada' | 'desfeita' | null
 */
function repeticao(anteriores, agoraMs) {
  const a = (anteriores || [])[0];
  if (!a) return null;
  if (a.estado === 'pendente' && new Date(a.expira_em).getTime() > agoraMs) return 'pendente';
  if (a.estado === 'cancelada' && a.erro === 'expirou') return null;
  return a.estado === 'cancelada' || a.estado === 'desfeita' ? a.estado : null;
}

// ── Leituras de apoio ────────────────────────────────────────────────────────
async function contasDoGrupo(grupoId) {
  const { data, error } = await db().from('wallets').select('*').eq('grupo_id', grupoId);
  if (error) throw error;
  return data || [];
}
async function lancamento(grupoId, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const { data, error } = await db().from('transacoes').select('*').eq('id', id).eq('grupo_id', grupoId).maybeSingle();
  if (error) throw error;
  return data;
}
async function nomesDeCategorias(ctx) {
  const { status, json } = await ctx.get('/api/categorias/eu');
  if (status !== 200 || !Array.isArray(json)) return [];
  return json.filter((c) => !c.arquivada).map((c) => c.nome);
}

/** `ctxA` = { userId, grupoId, phone, carteiraPadraoId, canal, hoje, fmt, get } */
async function montarProposta(nome, a, ctxA) {
  const { grupoId, fmt, hoje } = ctxA;
  if (nome === 'propor_lancamento') {
    const l = limparLancamento(a, { hoje });
    if (l.erro) return { erro: l.erro };
    const contas = await contasDoGrupo(grupoId);
    let conta;
    if (a.conta) {
      const r = acharConta(contas, a.conta);
      if (r.erro) return { erro: `Não achei a conta "${a.conta}". Contas da pessoa: ${(r.opcoes || []).join(', ')}. Pergunte qual é.` };
      conta = r.conta;
    } else {
      conta = contas.find((c) => c.id === ctxA.carteiraPadraoId && !c.arquivada);
      if (!conta) return { erro: `A pessoa não tem conta padrão. Pergunte em qual conta lançar: ${contas.filter((c) => !c.arquivada).map((c) => c.nome).join(', ')}.` };
    }
    if (ligadaAoBanco(conta)) {
      return { erro: `A conta "${conta.nome}" é ligada ao banco: os lançamentos dela chegam sozinhos. Lançar à mão duplicaria. Sugira outra conta (ex.: Dinheiro).` };
    }
    const cats = await nomesDeCategorias(ctxA);
    let categoria = a.categoria && cats.find((c) => norm(c) === norm(a.categoria));
    if (!categoria) {
      const auto = categorizar({ descricao: l.descricao, ehGasto: l.tipo === 'despesa' });
      categoria = cats.find((c) => norm(c) === norm(auto)) || auto || 'Outros';
    }
    const params = {
      metodo: 'POST', caminho: '/api/transacoes',
      corpo: {
        phone: ctxA.phone || undefined,
        tipo: l.tipo === 'receita' ? 'Recebimento' : 'Gasto',
        valor: l.valor, observacao: l.descricao, categoria, carteira_nome: conta.nome, data: l.data, pago: true,
      },
    };
    const quando = l.data === hoje ? `hoje (${dataBR(l.data)})` : dataBR(l.data);
    const resumo = `Lançar ${l.tipo === 'receita' ? 'receita' : 'gasto'} de ${fmt(l.valor)} · ${l.descricao} · ${categoria} · ${conta.nome} · ${quando}`;
    return { tipo: 'lancar', params, resumo };
  }

  if (nome === 'propor_edicao_lancamento' || nome === 'propor_exclusao_lancamento') {
    const apagar = nome === 'propor_exclusao_lancamento';
    const tx = await lancamento(grupoId, a.id);
    const contas = await contasDoGrupo(grupoId);
    const contaAtual = tx ? contas.find((c) => norm(c.nome) === norm(tx.carteira_nome)) : null;
    const b = bloqueio(tx, { apagar, contaAtual });
    if (b) return { erro: b };
    const rotulo = `"${tx.observacao || tx.categoria || 'lançamento'}" de ${dataBR(tx.data)} (${fmt(tx.valor)})`;
    if (apagar) {
      // Para desfazer: recria com os mesmos campos (na moeda da conta, se for outra).
      const valorNativo = tx.moeda && tx.valor_moeda != null ? Number(tx.valor_moeda) : Number(tx.valor);
      const recriar = {
        phone: ctxA.phone || undefined, tipo: tx.tipo, valor: valorNativo, observacao: tx.observacao,
        categoria: tx.categoria, carteira_nome: tx.carteira_nome, data: String(tx.data).slice(0, 10), pago: tx.pago !== false,
      };
      return {
        tipo: 'apagar_lancamento',
        params: { metodo: 'DELETE', caminho: `/api/transacoes/${tx.id}`, recriar },
        resumo: `Apagar ${rotulo} · ${tx.carteira_nome || 'sem conta'}`,
      };
    }
    let contaNova = null;
    if (a.conta) {
      const r = acharConta(contas, a.conta);
      if (r.erro) return { erro: `Não achei a conta "${a.conta}". Contas da pessoa: ${(r.opcoes || []).join(', ')}.` };
      contaNova = r.conta;
    }
    let args = a;
    if (a.categoria !== undefined) {
      const cats = await nomesDeCategorias(ctxA);
      const cat = cats.find((c) => norm(c) === norm(a.categoria));
      if (!cat) return { erro: `A categoria "${a.categoria}" não existe na conta. Use a ferramenta \`categorias\` e escolha uma delas.` };
      args = { ...a, categoria: cat };
    }
    const d = diffEdicao(tx, args, { contaAtual, contaNova });
    if (d.erro) return { erro: d.erro };
    const fmtCampo = (m, v) => (m.campo === 'valor' ? fmt(v) : m.campo === 'data' ? dataBR(v) : (v || 'vazio'));
    const mudou = d.mudancas.map((m) => `${m.rotulo}: ${fmtCampo(m, m.de)} → ${fmtCampo(m, m.para)}`).join('; ');
    return {
      tipo: 'editar_lancamento',
      params: { metodo: 'PUT', caminho: `/api/transacoes/${tx.id}`, corpo: d.patch, antes: d.antes },
      resumo: `Editar ${rotulo} · ${mudou}`,
    };
  }

  if (nome === 'propor_meta') {
    const titulo = String(a?.titulo || '').trim().slice(0, 60);
    const valor = r2(a?.valor_objetivo);
    if (!titulo) return { erro: 'Falta o nome da meta.' };
    if (!(valor > 0) || valor > VALOR_MAX) return { erro: 'O valor da meta precisa ser maior que zero.' };
    const alvo = a?.data_alvo ? String(a.data_alvo).slice(0, 10) : null;
    if (alvo && (!dataValida(alvo) || alvo < hoje)) return { erro: 'A data da meta precisa ser futura, no formato AAAA-MM-DD.' };
    return {
      tipo: 'criar_meta',
      params: { metodo: 'POST', caminho: '/api/metas', corpo: { titulo, valor_objetivo: valor, data_alvo: alvo } },
      resumo: `Criar a meta "${titulo}" de ${fmt(valor)}${alvo ? ` até ${dataBR(alvo)}` : ''}`,
    };
  }
  return { erro: `Ação desconhecida: ${nome}.` };
}

/** A IA chamou `propor_*`: valida, grava a proposta e devolve o texto pro modelo. */
async function propor(nome, args, ctxA) {
  const p = await montarProposta(nome, args || {}, ctxA);
  if (p.erro) return { erro: true, texto: JSON.stringify({ proposta_criada: false, motivo: p.erro }) };
  const { data: anteriores } = await db().from('consultor_acoes').select('estado, erro, expira_em')
    .eq('user_id', ctxA.userId).eq('tipo', p.tipo).eq('resumo', p.resumo)
    .gt('created_at', new Date(Date.now() - PRAZO_REPETIR_H * 3600_000).toISOString())
    .order('created_at', { ascending: false }).limit(1);
  const rep = repeticao(anteriores, Date.now());
  if (rep === 'pendente') {
    return { erro: true, texto: JSON.stringify({ proposta_criada: false, motivo: 'Essa mesma proposta já está na tela da pessoa, esperando a confirmação. Não proponha de novo e não fale dela.' }) };
  }
  if (rep && !pedeDeNovo(p.tipo, ctxA.pergunta)) {
    return { erro: true, texto: JSON.stringify({ proposta_criada: false, motivo: `A pessoa ${rep === 'desfeita' ? 'desfez' : 'cancelou'} essa mudança há pouco e a mensagem atual não pede isso. Não proponha e não fale dessa mudança: responda só ao que ela pediu agora.` }) };
  }
  const { data, error } = await db().from('consultor_acoes').insert({
    user_id: ctxA.userId, grupo_id: ctxA.grupoId, tipo: p.tipo, params: p.params, resumo: p.resumo,
    canal: ctxA.canal || 'painel',
    expira_em: new Date(Date.now() + PRAZO_CONFIRMAR_MIN * 60_000).toISOString(),
  }).select('id').single();
  if (error) {
    console.error('[consultor] gravar proposta:', error.message);
    return { erro: true, texto: JSON.stringify({ proposta_criada: false, motivo: 'Não consegui preparar essa mudança agora.' }) };
  }
  ctxA.propostas.push(data.id);
  return {
    texto: JSON.stringify({
      proposta_criada: true, resumo: p.resumo,
      importante: 'AINDA NÃO FOI FEITO. A pessoa confirma tocando em Confirmar (no WhatsApp, respondendo "sim"). Não diga que já foi feito.',
    }),
  };
}

// ── Confirmar, cancelar, desfazer ────────────────────────────────────────────
const TEXTO = {
  lancar: 'Lançamento feito',
  editar_lancamento: 'Lançamento atualizado',
  apagar_lancamento: 'Lançamento apagado',
  criar_meta: 'Meta criada',
};

async function lerAcao(id, userId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const { data, error } = await db().from('consultor_acoes').select('*').eq('id', id).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return data;
}

/** Executa uma proposta pendente. Devolve { ok, texto, acao }. */
async function confirmar(id, userId) {
  const acao = await lerAcao(id, userId);
  if (!acao) return { ok: false, texto: 'Não encontrei essa proposta.' };
  if (acao.estado !== 'pendente') return { ok: false, texto: acao.estado === 'feita' ? 'Isso já foi feito.' : 'Essa proposta não está mais aberta.', acao };
  if (new Date(acao.expira_em) < new Date()) {
    await db().from('consultor_acoes').update({ estado: 'cancelada', erro: 'expirou' }).eq('id', id).eq('estado', 'pendente');
    return { ok: false, texto: 'Essa proposta expirou. Peça de novo que eu preparo outra.' };
  }
  // Trava: só um "confirmar" executa, mesmo com dois toques seguidos.
  const { data: travada } = await db().from('consultor_acoes').update({ estado: 'executando' })
    .eq('id', id).eq('estado', 'pendente').select('id');
  if (!travada?.length) return { ok: false, texto: 'Essa proposta já está sendo feita.' };

  const p = acao.params || {};
  try {
    // Edição: se o lançamento mudou desde a proposta, não sobrescreve.
    if (acao.tipo === 'editar_lancamento') {
      const tx = await lancamento(acao.grupo_id, p.caminho.split('/').pop());
      if (!tx) throw aviso('O lançamento não existe mais.');
      for (const [k, v] of Object.entries(p.antes || {})) {
        const atual = k === 'data' ? String(tx.data || '').slice(0, 10) : k === 'valor' ? r2(tx.valor) : tx[k];
        if (String(atual ?? '') !== String(v ?? '')) throw aviso('O lançamento mudou desde a proposta. Peça de novo.');
      }
    }
    const r = await interna().pedirInterno(userId, p.metodo, p.caminho, p.corpo);
    if (r.status < 200 || r.status >= 300) throw erroDaRota(r);
    let desfazer = null;
    if (acao.tipo === 'lancar' && r.json?.id) desfazer = { metodo: 'DELETE', caminho: `/api/transacoes/${r.json.id}` };
    if (acao.tipo === 'criar_meta' && r.json?.id) desfazer = { metodo: 'DELETE', caminho: `/api/metas/${r.json.id}` };
    if (acao.tipo === 'editar_lancamento') desfazer = { metodo: 'PUT', caminho: p.caminho, corpo: p.antes };
    if (acao.tipo === 'apagar_lancamento') desfazer = { metodo: 'POST', caminho: '/api/transacoes', corpo: p.recriar };
    await db().from('consultor_acoes').update({ estado: 'feita', desfazer, executada_em: new Date().toISOString() }).eq('id', id);
    return { ok: true, texto: `${TEXTO[acao.tipo] || 'Feito'}.`, acao: { ...acao, estado: 'feita', desfazer } };
  } catch (e) {
    console.error('[consultor] confirmar:', e.message);
    await db().from('consultor_acoes').update({ estado: 'erro', erro: String(e.message).slice(0, 300) }).eq('id', id);
    return { ok: false, texto: e.paraPessoa ? `Não fiz: ${e.message}` : 'Não consegui fazer agora, e nada mudou. Tente de novo em instantes.' };
  }
}

async function cancelar(id, userId) {
  const { data } = await db().from('consultor_acoes').update({ estado: 'cancelada' })
    .eq('id', id).eq('user_id', userId).eq('estado', 'pendente').select('id');
  return { ok: !!data?.length, texto: data?.length ? 'Cancelado. Nada foi mudado.' : 'Essa proposta não está mais aberta.' };
}

async function desfazer(id, userId) {
  const acao = await lerAcao(id, userId);
  if (!acao || acao.estado !== 'feita' || !acao.desfazer) return { ok: false, texto: 'Não há o que desfazer aqui.' };
  if (Date.now() - new Date(acao.executada_em).getTime() > PRAZO_DESFAZER_H * 3600_000) {
    return { ok: false, texto: 'Já passou de 24 horas: desfaça pelo painel.' };
  }
  const { data: travada } = await db().from('consultor_acoes').update({ estado: 'executando' })
    .eq('id', id).eq('estado', 'feita').select('id');
  if (!travada?.length) return { ok: false, texto: 'Isso já está sendo desfeito.' };
  const d = acao.desfazer;
  try {
    const r = await interna().pedirInterno(userId, d.metodo, d.caminho, d.corpo);
    if ((r.status < 200 || r.status >= 300) && r.status !== 404) throw erroDaRota(r);
    await db().from('consultor_acoes').update({ estado: 'desfeita', desfeita_em: new Date().toISOString() }).eq('id', id);
    return { ok: true, texto: 'Desfeito. Voltou a ser como era.' };
  } catch (e) {
    console.error('[consultor] desfazer:', e.message);
    await db().from('consultor_acoes').update({ estado: 'feita' }).eq('id', id);
    return { ok: false, texto: e.paraPessoa ? `Não consegui desfazer: ${e.message}` : 'Não consegui desfazer agora. Tente de novo em instantes.' };
  }
}

// Erro com motivo que a pessoa entende (o resto é técnico e fica só no log).
const aviso = (texto) => Object.assign(new Error(texto), { paraPessoa: true });
const erroDaRota = (r) => (r.status < 500 && r.json?.erro ? aviso(r.json.erro) : new Error(`HTTP ${r.status} ${r.json?.erro || ''}`));

/** Estado das ações pra tela (sem `params`). */
async function resumoDasAcoes(ids, userId) {
  if (!ids?.length) return [];
  const { data, error } = await db().from('consultor_acoes')
    .select('id, tipo, resumo, estado, erro, expira_em, executada_em').in('id', ids).eq('user_id', userId);
  if (error) throw error;
  const agora = Date.now();
  return (data || []).map((a) => ({
    id: a.id, tipo: a.tipo, resumo: a.resumo,
    // O erro gravado é técnico (fica no banco/log); a tela mostra texto próprio.
    estado: (a.estado === 'pendente' && new Date(a.expira_em).getTime() < agora) || (a.estado === 'cancelada' && a.erro === 'expirou')
      ? 'expirada' : a.estado,
    pode_desfazer: a.estado === 'feita' && agora - new Date(a.executada_em).getTime() < PRAZO_DESFAZER_H * 3600_000,
  }));
}

/** Propostas abertas (não vencidas) da pessoa, da mais antiga pra mais nova (WhatsApp: "sim"/"não"). */
async function propostasAbertas(userId) {
  const { data, error } = await db().from('consultor_acoes').select('id, resumo, expira_em')
    .eq('user_id', userId).eq('estado', 'pendente').gt('expira_em', new Date().toISOString())
    .order('created_at', { ascending: true }).limit(5);
  if (error) return [];
  return data || [];
}

module.exports = {
  FERRAMENTAS_ESCRITA, PRAZO_CONFIRMAR_MIN, PRAZO_DESFAZER_H,
  acharConta, limparLancamento, diffEdicao, bloqueio, dataBR, norm,
  montarProposta, propor, repeticao, pedeDeNovo, confirmar, cancelar, desfazer, resumoDasAcoes, propostasAbertas,
};
