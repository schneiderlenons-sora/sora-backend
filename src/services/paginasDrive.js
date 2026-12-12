// =============================================================================
// PÁGINAS do Drive (migration 222, eval:paginas). Página = lista de blocos, e
// pode ter outras dentro. Privada por user_id, como as notas.
//
// ⚠️ TEXTO NUNCA É CORTADO NEM DESCARTADO CALADO: passou do limite é erro com o
//    motivo, e bloco de tipo desconhecido (tela mais nova) vira texto.
// ⚠️ DOIS APARELHOS: toda gravação de conteúdo diz a `versao` que estava na
//    tela. Se a do banco já andou, devolve 409 com a atual em vez de apagar o
//    que foi escrito no outro.
// =============================================================================
const crypto = require('crypto');

const TIPOS = ['p', 'h1', 'h2', 'todo', 'li', 'ol', 'quote', 'hr'];
const LIMITES = { titulo: 200, bloco: 10000, blocos: 1000, texto: 100000, paginas: 500, niveis: 6 };
const COLS_LISTA = 'id, pai_id, titulo, icone, resumo, itens, feitos, fixada, created_at, updated_at';
const COLS = 'id, pai_id, titulo, icone, blocos, fixada, versao, created_at, updated_at';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ErroPagina extends Error { constructor(m, st = 400, extra) { super(m); this.status = st; this.extra = extra; } }
const chave = (s) => String(s || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Confere e normaliza os blocos. Lança ErroPagina. */
function limparBlocos(v) {
  if (!Array.isArray(v)) throw new ErroPagina('Conteúdo da página inválido.');
  if (v.length > LIMITES.blocos) throw new ErroPagina(`A página passou de ${LIMITES.blocos.toLocaleString('pt-BR')} linhas. Crie outra página dentro dela pra continuar.`);
  const vistos = new Set();
  let total = 0;
  return v.map((b) => {
    const t = b && TIPOS.includes(b.t) ? b.t : 'p';
    const x = t === 'hr' ? '' : String((b && b.x) ?? '');
    if (x.length > LIMITES.bloco) throw new ErroPagina(`Uma das linhas passou de ${LIMITES.bloco.toLocaleString('pt-BR')} caracteres. Divida em duas.`);
    total += x.length;
    if (total > LIMITES.texto) throw new ErroPagina(`A página passou de ${LIMITES.texto.toLocaleString('pt-BR')} caracteres. Crie outra página dentro dela pra continuar.`);
    let id = String((b && b.id) || '').slice(0, 24);
    if (!id || vistos.has(id)) id = crypto.randomUUID().slice(0, 8);
    vistos.add(id);
    return t === 'todo' ? { id, t, x, f: !!b.f } : { id, t, x };
  });
}

/** O que a lista e a busca precisam, derivado do conteúdo. */
function derivados(titulo, blocos) {
  const textos = blocos.map((b) => b.x.trim()).filter(Boolean);
  const todos = blocos.filter((b) => b.t === 'todo' && b.x.trim());
  return {
    resumo: textos.slice(0, 6).join('\n').slice(0, 240),
    busca: chave(`${titulo} ${textos.join(' ')}`),
    itens: todos.length,
    feitos: todos.filter((b) => b.f).length,
  };
}

const limparTitulo = (v) => {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (t.length > LIMITES.titulo) throw new ErroPagina(`O título pode ter até ${LIMITES.titulo} caracteres.`);
  return t;
};
const limparIcone = (v) => { const i = String(v ?? '').trim(); return i && i.length <= 16 && !/[<>\w]/.test(i) ? i : null; };

/** A página pode ir pra dentro de `paiId`? `todas` = [{ id, pai_id }]. Pura. */
function podeEntrar(todas, id, paiId) {
  if (!paiId) return { ok: true };
  const por = new Map(todas.map((p) => [p.id, p]));
  if (!por.has(paiId)) return { ok: false, erro: 'A página de destino não existe mais.', status: 404 };
  let acima = 0;
  const vistos = new Set();
  for (let p = por.get(paiId); p; p = por.get(p.pai_id)) {
    if (p.id === id || vistos.has(p.id)) return { ok: false, erro: 'Uma página não pode ficar dentro dela mesma.' };
    vistos.add(p.id); acima++;
  }
  // Altura do que vai junto (a página e as de dentro dela).
  const altura = (x, v = new Set()) => {
    if (v.has(x)) return 0;
    v.add(x);
    return 1 + Math.max(0, ...todas.filter((p) => p.pai_id === x).map((p) => altura(p.id, v)));
  };
  if (acima + (id ? altura(id) : 1) > LIMITES.niveis) return { ok: false, erro: `Dá pra ter até ${LIMITES.niveis} páginas uma dentro da outra.` };
  return { ok: true };
}

const mesmos = (a, b) => {
  const n = (l) => JSON.stringify((l || []).map((x) => [x.t, x.x, !!x.f]));
  return n(a) === n(b);
};

// ── Banco ──────────────────────────────────────────────────────────────────
const ok = ({ data, error }) => { if (error) throw error; return data; };
const faltaTabela = (e) => /paginas/.test(String(e && e.message)) && /(does not exist|schema cache|find the table)/i.test(String(e && e.message));
const exigeId = (id) => { if (!UUID.test(String(id))) throw new ErroPagina('Página não encontrada.', 404); };

async function arvore(db, u) {
  return ok(await db.from('paginas').select('id, pai_id').eq('user_id', u).limit(1000));
}

async function listar(db, u) {
  const { data, error } = await db.from('paginas').select(COLS_LISTA).eq('user_id', u).order('updated_at', { ascending: false }).limit(1000);
  if (error && faltaTabela(error)) return { liberado: false, itens: [] };
  return { liberado: true, itens: ok({ data, error }) };
}

async function abrir(db, u, id) {
  exigeId(id);
  const p = ok(await db.from('paginas').select(COLS).eq('id', id).eq('user_id', u).maybeSingle());
  if (!p) throw new ErroPagina('Página não encontrada.', 404);
  return p;
}

/** Ids das páginas que têm TODAS as palavras. */
async function buscar(db, u, termo) {
  const palavras = chave(termo).split(' ').filter(Boolean).slice(0, 8);
  if (!palavras.length) return [];
  let q = db.from('paginas').select('id').eq('user_id', u);
  for (const p of palavras) q = q.ilike('busca', `%${p.replace(/[\\%_]/g, '\\$&')}%`);
  return ok(await q.limit(200)).map((x) => x.id);
}

async function criar(db, u, corpo) {
  const b = corpo || {};
  const titulo = limparTitulo(b.titulo), blocos = limparBlocos(b.blocos || []);
  const todas = await arvore(db, u);
  if (todas.length >= LIMITES.paginas) throw new ErroPagina(`Você chegou a ${LIMITES.paginas} páginas. Apague as que não usa mais.`);
  const pai_id = b.pai_id || null;
  const v = podeEntrar(todas, null, pai_id);
  if (!v.ok) throw new ErroPagina(v.erro, v.status);
  return ok(await db.from('paginas').insert({
    user_id: u, grupo_id: b.grupo_id || null, pai_id, titulo, icone: limparIcone(b.icone), blocos, ...derivados(titulo, blocos),
  }).select(COLS).single());
}

async function editar(db, u, id, corpo) {
  exigeId(id);
  const b = corpo || {};
  const patch = {};
  if ('fixada' in b) patch.fixada = b.fixada === true;
  if ('pai_id' in b) {
    const v = podeEntrar(await arvore(db, u), id, b.pai_id || null);
    if (!v.ok) throw new ErroPagina(v.erro, v.status);
    patch.pai_id = b.pai_id || null;
  }
  const conteudo = 'titulo' in b || 'icone' in b || 'blocos' in b;
  if (!conteudo) {
    if (!Object.keys(patch).length) throw new ErroPagina('Nada pra salvar.');
    const p = ok(await db.from('paginas').update(patch).eq('id', id).eq('user_id', u).select(COLS).maybeSingle());
    if (!p) throw new ErroPagina('Página não encontrada.', 404);
    return p;
  }

  const atual = await abrir(db, u, id);
  const titulo = 'titulo' in b ? limparTitulo(b.titulo) : atual.titulo;
  const icone = 'icone' in b ? limparIcone(b.icone) : atual.icone;
  const blocos = 'blocos' in b ? limparBlocos(b.blocos) : atual.blocos;
  const versao = Number(b.versao);
  const conflito = (p) => {
    // A resposta anterior se perdeu no caminho e a tela mandou de novo: já está salvo.
    if (p.titulo === titulo && (p.icone || null) === icone && mesmos(p.blocos, blocos)) return p;
    throw new ErroPagina('Esta página foi mudada em outro aparelho.', 409, { atual: p });
  };
  if (versao !== atual.versao) return conflito(atual);
  Object.assign(patch, { titulo, icone, blocos, ...derivados(titulo, blocos), versao: versao + 1, updated_at: new Date().toISOString() });
  const p = ok(await db.from('paginas').update(patch).eq('id', id).eq('user_id', u).eq('versao', versao).select(COLS).maybeSingle());
  return p || conflito(await abrir(db, u, id));
}

/** Apaga a página e as de dentro (cascata no banco). */
async function apagar(db, u, id) {
  exigeId(id);
  const l = ok(await db.from('paginas').delete().eq('id', id).eq('user_id', u).select('id'));
  if (!l || !l.length) throw new ErroPagina('Página não encontrada.', 404);
  return { ok: true };
}

module.exports = { TIPOS, LIMITES, ErroPagina, chave, limparBlocos, limparIcone, derivados, podeEntrar, faltaTabela, listar, abrir, buscar, criar, editar, apagar };
