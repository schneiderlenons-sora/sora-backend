// =============================================================================
// DESPENSA COM QUANTIDADE (migration 227) — regras + gravação.
//
// O item tem três jeitos de estar: tem · acabando · acabou. Sem contagem
// (`quantidade` nula) quem decide é a pessoa, como sempre foi. COM contagem o
// status é CONSEQUÊNCIA da quantidade: 0 = acabou; até o mínimo = acabando.
// Acabando/acabou entra na lista de compras pedindo o que falta pro `ideal`;
// comprar soma de volta (e desmarcar a compra tira exatamente o que somou).
//
// Usado pelas rotas do Grow E pelo WhatsApp: a regra mora só aqui. O porte pra
// tela (lib/despensa.ts) é conferido por eval.
// =============================================================================
const UNIDADES = {
  un:  { passo: 1,   rotulo: 'un' },
  pct: { passo: 1,   rotulo: 'pacote' },
  cx:  { passo: 1,   rotulo: 'caixa' },
  kg:  { passo: 0.5, rotulo: 'kg' },
  g:   { passo: 100, rotulo: 'g' },
  L:   { passo: 0.5, rotulo: 'L' },
  ml:  { passo: 100, rotulo: 'ml' },
};
const MAXIMO = 99999;
const STATUS = ['tem', 'acabando', 'acabou'];

const arred = (v) => Math.round(v * 1000) / 1000;
const unidadeDe = (u) => (UNIDADES[u] ? u : 'un');
const passoDe = (u) => UNIDADES[unidadeDe(u)].passo;
const contado = (item) => !!item && item.quantidade !== null && item.quantidade !== undefined;

/** Número digitado ("1,5") → 1.5; vazio → null; inválido, negativo ou absurdo → NaN. */
function lerNumero(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const s = String(v).trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  const n = arred(Number(s));
  return n <= MAXIMO ? n : NaN;
}

function statusDe(quantidade, minimo) {
  const q = Number(quantidade) || 0;
  if (q <= 0) return 'acabou';
  return q <= (Number(minimo) || 0) ? 'acabando' : 'tem';
}

/** Sem escolha da pessoa: avisa no último passo, se havia mais de um. */
function minimoPadrao(quantidade, unidade) {
  const passo = passoDe(unidade);
  return Number(quantidade) > passo ? passo : 0;
}

/** Quanto pedir na lista: o que falta pro ideal, ou o bastante pra sair do aviso. */
function quantoComprar(item) {
  const q = Number(item.quantidade) || 0, min = Number(item.minimo) || 0;
  const ideal = Number(item.ideal) || 0, passo = passoDe(item.unidade);
  return arred(ideal > min && ideal > q ? ideal - q : Math.max(passo, min + passo - q));
}

const fmtNumero = (n) => String(arred(Number(n))).replace('.', ',');
/** "2 un", "1,5 kg", "3 pacotes". */
function fmtQtd(q, unidade) {
  const u = unidadeDe(unidade), n = Number(q) || 0;
  const r = UNIDADES[u].rotulo;
  return `${fmtNumero(n)} ${(u === 'pct' || u === 'cx') && n > 1 ? `${r}s` : r}`;
}

/** O " (2 un)" ao lado do item na lista de compras. Um só, sem unidade, não diz nada. */
function qtdDaLista(i) {
  const q = String((i && i.quantidade) || '').trim();
  if (!q || (q === '1' && !i.unidade)) return '';
  const n = UNIDADES[i.unidade] ? lerNumero(q) : null;
  return ` (${n ? fmtQtd(n, i.unidade) : q})`;
}

/**
 * Monta as colunas a gravar a partir do que a tela mandou.
 * `atual` = linha do banco (na edição) ou null (criação).
 */
function montarCampos(body, atual = null) {
  const b = body || {}, patch = {};
  if ('nome' in b || !atual) {
    const nome = String(b.nome || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!nome) return { erro: 'Digite o nome do item.' };
    patch.nome = nome;
  }
  if ('categoria' in b) patch.categoria = b.categoria ? String(b.categoria).slice(0, 60) : null;
  if ('status' in b && b.status && !STATUS.includes(b.status)) return { erro: 'status invalido' };

  const numeros = {};
  for (const [k, rotulo] of [['quantidade', 'quantidade'], ['minimo', 'quantidade de aviso'], ['ideal', 'quantidade ideal']]) {
    if (!(k in b)) continue;
    const n = lerNumero(b[k]);
    if (Number.isNaN(n)) return { erro: `Confira a ${rotulo}: use um número, como 2 ou 1,5.` };
    numeros[k] = n;
  }
  const mexeuContagem = Object.keys(numeros).length > 0 || 'unidade' in b;
  const qAntes = contado(atual) ? Number(atual.quantidade) : null;
  const q = 'quantidade' in numeros ? numeros.quantidade : qAntes;

  if (q === null) {
    // Não é contado (ou deixou de ser): o status volta a ser escolha da pessoa.
    if (b.status) patch.status = b.status;
    else if (!atual) patch.status = 'tem';
    if (qAntes !== null) Object.assign(patch, { quantidade: null, minimo: null, ideal: null, unidade: null });
    return { patch };
  }

  if (b.status && !('quantidade' in numeros)) {
    // Botão de status num item contado (tela antiga aberta, "acabou o café").
    if (b.status === 'acabou') return { patch: { ...patch, quantidade: 0, status: 'acabou' } };
    if (b.status === 'acabando') return { patch: { ...patch, status: q > 0 ? 'acabando' : 'acabou' } };
    return { patch: { ...patch, status: statusDe(q, atual && atual.minimo) } };
  }
  if (atual && !mexeuContagem) return { patch };

  const unidade = 'unidade' in b ? unidadeDe(b.unidade) : unidadeDe(atual && atual.unidade);
  const comecou = qAntes === null; // começou a contar agora
  const minimo = numeros.minimo ?? (comecou || 'minimo' in numeros
    ? ('minimo' in numeros ? 0 : minimoPadrao(q, unidade)) : Number(atual.minimo) || 0);
  let ideal = 'ideal' in numeros ? numeros.ideal : (comecou ? null : (atual.ideal ?? null));
  if (!('ideal' in numeros) && comecou && q > minimo) ideal = q;
  if (ideal !== null && Number(ideal) <= minimo) {
    if ('ideal' in numeros && numeros.ideal > 0) return { erro: 'A quantidade ideal precisa ser maior que a de aviso.' };
    ideal = null;
  }
  return { patch: { ...patch, quantidade: q, minimo, ideal, unidade, status: statusDe(q, minimo) } };
}

// ── Gravação ─────────────────────────────────────────────────────────────────
// `supabase` entra por parâmetro pra o eval rodar com um banco falso.

// As colunas da 227 existem? O "sim" fica guardado; o "não" é conferido de novo
// a cada vez (a migration é rodada à mão e a tela tem de abrir sozinha depois).
let temColunas = false;
async function contagemLiberada(supabase) {
  if (temColunas) return true;
  const [a, b] = await Promise.all([
    supabase.from('despensa_itens').select('quantidade, minimo, ideal').limit(1),
    supabase.from('itens_lista_compras').select('reposto').limit(1),
  ]);
  temColunas = !a.error && !b.error;
  return temColunas;
}

async function getOrCreateLista(supabase, grupoId) {
  const { data: existing } = await supabase.from('listas_compras')
    .select('id').eq('grupo_id', grupoId).eq('ativa', true).limit(1);
  if (existing && existing.length) return existing[0].id;
  const { data: novo, error } = await supabase.from('listas_compras')
    .insert({ grupo_id: grupoId }).select('id').single();
  if (error) throw error;
  return novo.id;
}

/**
 * Deixa a lista de compras igual à despensa: faltando → UM item pendente (com a
 * quantidade certa, se contado); abastecido → sai da lista.
 */
async function sincronizarLista(supabase, grupoId, item) {
  const listaId = await getOrCreateLista(supabase, grupoId);
  const { data, error } = await supabase.from('itens_lista_compras')
    .select('id, nome, quantidade, unidade, categoria').eq('lista_id', listaId).eq('despensa_item_id', item.id)
    .eq('comprado', false).order('created_at', { ascending: true });
  if (error) throw error;
  const [primeiro, ...sobras] = data || [];

  if (item.status === 'tem') {
    for (const p of data || []) await supabase.from('itens_lista_compras').delete().eq('id', p.id);
    return;
  }
  // Dois toques ao mesmo tempo (duas pessoas) podem ter criado dois pendentes.
  for (const p of sobras) await supabase.from('itens_lista_compras').delete().eq('id', p.id);

  const certo = { nome: item.nome, categoria: item.categoria || null };
  if (contado(item)) {
    certo.quantidade = fmtNumero(quantoComprar(item));
    certo.unidade = unidadeDe(item.unidade);
  }
  if (!primeiro) {
    const { error: e2 } = await supabase.from('itens_lista_compras').insert({
      quantidade: item.quantidade_ideal || '1', unidade: item.unidade || null, ...certo,
      lista_id: listaId, user_id: item.user_id || null, despensa_item_id: item.id,
    });
    if (e2) throw e2;
  } else if (Object.keys(certo).some((k) => (primeiro[k] ?? null) !== certo[k])) {
    await supabase.from('itens_lista_compras').update(certo).eq('id', primeiro.id);
  }
}

/**
 * Soma/tira da quantidade. ⚠️ Grava só se ninguém mexeu no meio (compara a
 * quantidade lida): na casa duas pessoas dão baixa ao mesmo tempo, e "ler 5,
 * gravar 4" nas duas perderia uma. `escopo` filtra grupo/usuário.
 */
async function ajustar(supabase, { id, delta, escopo = (q) => q }) {
  const d = arred(Number(delta));
  if (!Number.isFinite(d) || d === 0 || Math.abs(d) > MAXIMO) return { erro: 'Quantidade inválida.', http: 400 };
  for (let i = 0; i < 6; i++) {
    const { data: lidos, error } = await escopo(supabase.from('despensa_itens').select('*').eq('id', id));
    if (error) throw error;
    const atual = lidos && lidos[0];
    if (!atual) return { erro: 'Item não encontrado.', http: 404 };
    if (!contado(atual)) return { erro: 'sem_contagem', http: 409, item: atual };
    const antes = Number(atual.quantidade);
    const depois = Math.min(MAXIMO, Math.max(0, arred(antes + d)));
    const { data: gravados, error: e2 } = await escopo(supabase.from('despensa_itens')
      .update({ quantidade: depois, status: statusDe(depois, atual.minimo), updated_at: new Date().toISOString() })
      .eq('id', id).eq('quantidade', atual.quantidade)).select('*');
    if (e2) throw e2;
    if (gravados && gravados.length) return { item: gravados[0], mudou: arred(depois - antes) };
  }
  return { erro: 'Outra pessoa está mexendo neste item. Tente de novo.', http: 409 };
}

/**
 * Marca/desmarca um item da lista como comprado, repondo a despensa.
 * ⚠️ A troca é condicional ("só se ainda não estava"): toque duplo ou duas
 * pessoas marcando juntas não somam duas vezes.
 */
async function marcarComprado(supabase, { id, listaId, grupoId, comprado }) {
  const liberado = await contagemLiberada(supabase);
  const { data: virou, error } = await supabase.from('itens_lista_compras')
    .update({ comprado }).eq('id', id).eq('lista_id', listaId).eq('comprado', !comprado).select('*');
  if (error) throw error;
  const linha = virou && virou[0];
  if (!linha || !linha.despensa_item_id) return linha || null;

  const { data: itens } = await supabase.from('despensa_itens').select('*').eq('id', linha.despensa_item_id);
  const item = itens && itens[0];
  if (!item) return linha;

  if (!liberado || !contado(item)) {
    if (comprado) {
      await supabase.from('despensa_itens')
        .update({ status: 'tem', updated_at: new Date().toISOString() }).eq('id', item.id);
    }
    return linha;
  }

  if (comprado) {
    // ⚠️ A quantidade da lista só vale se for número puro na MESMA unidade:
    // ingrediente de receita entra como "500g" ou "2 xíc.".
    const n = unidadeDe(linha.unidade) === unidadeDe(item.unidade) ? lerNumero(linha.quantidade) : null;
    const soma = n && linha.unidade ? n : quantoComprar(item);
    const r = await ajustar(supabase, { id: item.id, delta: soma });
    if (r.item) {
      await supabase.from('itens_lista_compras').update({ reposto: r.mudou }).eq('id', linha.id);
      await sincronizarLista(supabase, grupoId, r.item);
    }
    return { ...linha, reposto: r.mudou ?? null };
  }
  if (Number(linha.reposto) > 0) {
    const r = await ajustar(supabase, { id: item.id, delta: -Number(linha.reposto) });
    await supabase.from('itens_lista_compras').update({ reposto: null }).eq('id', linha.id);
    // Se ainda assim está abastecido, a pessoa quer o item na lista: não tira.
    if (r.item && r.item.status !== 'tem') await sincronizarLista(supabase, grupoId, r.item);
  }
  return { ...linha, reposto: null };
}

module.exports = {
  UNIDADES, MAXIMO, STATUS, arred, lerNumero, statusDe, minimoPadrao, quantoComprar, contado, passoDe, unidadeDe,
  fmtNumero, fmtQtd, qtdDaLista, montarCampos, contagemLiberada, getOrCreateLista, sincronizarLista, ajustar, marcarComprado,
  _zerarCache: () => { temColunas = false; },
};
