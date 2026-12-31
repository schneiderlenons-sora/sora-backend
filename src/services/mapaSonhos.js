// =============================================================================
// MAPA DOS SONHOS (migration 255, eval:mapa-sonhos) — Grow → Metas de vida.
//
// Fotos das metas da pessoa, num mosaico que o PAINEL monta (lib/mapa-sonhos).
// Aqui: guardar, ligar a uma meta e dizer quanto falta para ela.
//
// ⚠️ ARQUIVOS NO BUCKET DO DRIVE (`dados-arquivos`), CONTANDO NA COTA (decisão
//    do dono): cada foto tem a grande (`path`) e a pequena (`path_mini`), as
//    duas em `{pessoa}/mapa-…`. services/espacoDrive.js lê esta tabela para
//    saber que elas não são órfãs. A limpeza só apaga caminho `mapa-` da pasta
//    da pessoa.
// ⚠️ LINKS ASSINADOS REAPROVEITADOS: o mosaico abre muitas fotos. Um link novo a
//    cada visita faria o navegador baixar tudo de novo (o link entra na chave
//    do cache) e gastaria o egress do Supabase. O mesmo link volta por horas.
// =============================================================================
const crypto = require('crypto');
const espaco = require('./espacoDrive');

const AREAS = ['carreira', 'estudos', 'saude', 'viagens', 'casa', 'familia', 'financas', 'outros'];
const MAX_FOTOS = 300;               // teto de bom senso; o espaço é o do Drive
const MAX_FRASE = 90;
const MAX_PALAVRA = 30;
const CARENCIA_MS = 24 * 60 * 60 * 1000;
const LINK_S = 12 * 60 * 60;         // validade do link assinado
const REUSO_MIN_MS = 3 * 60 * 60 * 1000; // reaproveita enquanto faltar mais que isto

class ErroMapa extends Error { constructor(m, st = 400) { super(m); this.status = st; } }
const ok = ({ data, error }) => { if (error) throw error; return data; };
const faltaTabela = (e) => /mapa_sonhos/.test(String(e && e.message)) && /(does not exist|schema cache|find the table)/i.test(String(e && e.message));
const caminhoDoMapa = (u, p) => espaco.caminhoDaPessoa(u, p) && String(p).startsWith(`${u}/mapa-`);

// ── Regras puras ────────────────────────────────────────────────────────────
const textoLimpo = (v, max) => {
  if (v == null) return null;
  const t = String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
};

/**
 * O que a pessoa pode mudar numa foto. Pura.
 * `meta`: null (desliga) ou { tipo: 'vida' | 'dinheiro', id }.
 * @returns {{ campos: object } | { erro: string }}
 */
function limparEdicao(body = {}) {
  const campos = {};
  if ('frase' in body) campos.frase = textoLimpo(body.frase, MAX_FRASE);
  if ('area' in body) {
    if (body.area != null && body.area !== '' && !AREAS.includes(body.area)) return { erro: 'Área inválida.' };
    campos.area = body.area || null;
  }
  if ('meta' in body) {
    const m = body.meta;
    if (m == null) { campos.meta_vida_id = null; campos.meta_id = null; }
    else if (m && typeof m.id === 'string' && /^[0-9a-f-]{36}$/i.test(m.id) && (m.tipo === 'vida' || m.tipo === 'dinheiro')) {
      campos.meta_vida_id = m.tipo === 'vida' ? m.id : null;
      campos.meta_id = m.tipo === 'dinheiro' ? m.id : null;
    } else return { erro: 'Meta inválida.' };
  }
  return { campos };
}

/** Dimensões e cor que o painel mede antes de subir. Pura. */
function limparMedidas(body = {}) {
  const lado = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 1 && n <= 10000 ? n : null; };
  const largura = lado(body.largura), altura = lado(body.altura);
  if (!largura || !altura) return { erro: 'Não consegui ler o tamanho da foto.' };
  const cor = typeof body.cor === 'string' && /^#[0-9a-f]{6}$/i.test(body.cor) ? body.cor.toLowerCase() : null;
  return { largura, altura, cor };
}

/** Quanto a meta de DINHEIRO andou: guardado + investido sobre o objetivo. Pura. */
function progressoDinheiro(meta, investido = 0) {
  const alvo = Number(meta && meta.valor_objetivo) || 0;
  const total = (Number(meta && meta.valor_atual) || 0) + (Number(investido) || 0);
  const atingida = (meta && meta.status === 'concluido') || (alvo > 0 && total >= alvo);
  const pct = atingida ? 100 : alvo > 0 ? Math.max(0, Math.min(99, Math.floor((total / alvo) * 100))) : 0;
  return { pct, concluida: !!atingida };
}

/** Palavra do ano: até 30 letras, uma linha. Pura. */
const limparPalavra = (v) => textoLimpo(v, MAX_PALAVRA);

// ── Links assinados (reaproveitados) ────────────────────────────────────────
const links = new Map(); // path → { url, ate }
async function assinar(db, paths) {
  const agora = Date.now();
  const faltam = [...new Set(paths.filter((p) => { const l = links.get(p); return !l || l.ate - agora < REUSO_MIN_MS; }))];
  for (let i = 0; i < faltam.length; i += 100) {
    const { data, error } = await db.storage.from(espaco.BUCKET).createSignedUrls(faltam.slice(i, i + 100), LINK_S);
    if (error) { console.warn('[mapa] links:', error.message); continue; }
    for (const d of data || []) if (d.signedUrl) links.set(d.path, { url: d.signedUrl, ate: agora + LINK_S * 1000 });
  }
  if (links.size > 20000) for (const [k, v] of links) if (v.ate - agora < REUSO_MIN_MS) links.delete(k);
  return (p) => (links.get(p) || {}).url || null;
}

// ── Banco ───────────────────────────────────────────────────────────────────
const COLS = 'id, path, path_mini, tamanho, largura, altura, cor, frase, area, meta_vida_id, meta_id, ordem, pronto, created_at';

/** Menor ordem das fotos da pessoa, menos 1: a foto vai para o começo. */
async function primeiraOrdem(db, u) {
  const l = ok(await db.from('mapa_sonhos_fotos').select('ordem').eq('user_id', u).limit(MAX_FOTOS + 50));
  return (l || []).reduce((m, x) => Math.min(m, Number(x.ordem) || 0), 0) - 1;
}

async function fotoDaPessoa(db, u, id) {
  const f = ok(await db.from('mapa_sonhos_fotos').select(COLS).eq('id', id).eq('user_id', u).maybeSingle());
  if (!f) throw new ErroMapa('Foto não encontrada.', 404);
  return f;
}

async function apagarArquivos(db, u, paths) {
  const meus = paths.filter((p) => caminhoDoMapa(u, p));
  if (!meus.length) return true;
  const { error } = await db.storage.from(espaco.BUCKET).remove(meus);
  if (error) { console.warn('[mapa] storage:', error.message); return false; }
  return true;
}

/** Envio que começou e não terminou em 24h: some o arquivo e a linha. */
async function limparPendentes(db, u, agora = Date.now()) {
  const l = ok(await db.from('mapa_sonhos_fotos').select('id, path, path_mini, created_at').eq('user_id', u).eq('pronto', false));
  for (const f of l || []) {
    if (agora - Date.parse(f.created_at) < CARENCIA_MS) continue;
    if (await apagarArquivos(db, u, [f.path, f.path_mini])) await db.from('mapa_sonhos_fotos').delete().eq('id', f.id).eq('user_id', u);
  }
}

/**
 * Progresso das metas ligadas. `progressoVida(rows)` vem da rota (é o mesmo
 * cálculo da aba Metas de vida, que também grava a data de conclusão).
 */
async function metasLigadas(db, u, grupoId, fotos, progressoVida) {
  const out = new Map();
  const idsVida = [...new Set(fotos.map((f) => f.meta_vida_id).filter(Boolean))];
  const idsDin = [...new Set(fotos.map((f) => f.meta_id).filter(Boolean))];
  if (idsVida.length) {
    const rows = ok(await db.from('metas_vida').select('*').eq('user_id', u).in('id', idsVida));
    for (const m of await progressoVida(rows || [])) {
      out.set(m.id, { tipo: 'vida', id: m.id, titulo: m.titulo, icone: m.icone, pct: m.progresso.pct, concluida: !!(m.concluida_em || m.progresso.atingida) });
    }
  }
  if (idsDin.length && grupoId) {
    const [metas, invs] = await Promise.all([
      db.from('metas').select('id, titulo, icone, valor_objetivo, valor_atual, status').eq('grupo_id', grupoId).in('id', idsDin).then(ok),
      db.from('investimentos').select('meta_id, valor_atual').in('meta_id', idsDin).then((r) => (r.error ? [] : r.data || [])),
    ]);
    for (const m of metas || []) {
      const inv = invs.filter((i) => i.meta_id === m.id).reduce((s, i) => s + (Number(i.valor_atual) || 0), 0);
      out.set(m.id, { tipo: 'dinheiro', id: m.id, titulo: m.titulo, icone: m.icone, ...progressoDinheiro(m, inv) });
    }
  }
  return out;
}

async function listar(db, u, grupoId, progressoVida) {
  await limparPendentes(db, u).catch((e) => console.warn('[mapa] limpeza:', e.message));
  const [fotos, cfg] = await Promise.all([
    db.from('mapa_sonhos_fotos').select(COLS).eq('user_id', u).eq('pronto', true)
      .order('ordem').order('created_at', { ascending: false }).limit(MAX_FOTOS).then(ok),
    db.from('mapa_sonhos').select('palavra').eq('user_id', u).maybeSingle().then(ok),
  ]);
  const lista = fotos || [];
  const [link, metas] = await Promise.all([
    assinar(db, lista.flatMap((f) => [f.path, f.path_mini])),
    metasLigadas(db, u, grupoId, lista, progressoVida),
  ]);
  return {
    palavra: (cfg && cfg.palavra) || null,
    fotos: lista.map((f) => ({
      id: f.id, largura: f.largura, altura: f.altura, cor: f.cor, frase: f.frase, area: f.area, created_at: f.created_at,
      url: link(f.path), url_mini: link(f.path_mini),
      meta: metas.get(f.meta_vida_id || f.meta_id) || null,
    })),
  };
}

async function preparar(db, u, body = {}) {
  const med = limparMedidas(body);
  if (med.erro) throw new ErroMapa(med.erro);
  const { count, error } = await db.from('mapa_sonhos_fotos').select('id', { count: 'exact', head: true }).eq('user_id', u);
  if (error) throw error;
  if ((count || 0) >= MAX_FOTOS) throw new ErroMapa(`O mapa aceita até ${MAX_FOTOS} fotos. Apague alguma para pôr outra.`);
  const tamanho = Math.max(0, Number(body.tamanho) || 0) + Math.max(0, Number(body.tamanho_mini) || 0);
  const dec = await espaco.conferirEspaco(db, u, tamanho);
  if (!dec.ok) throw new ErroMapa(dec.erro, dec.motivo === 'cheio' ? 413 : 400);
  const base = `${u}/mapa-${crypto.randomUUID()}`;
  const path = `${base}.webp`, path_mini = `${base}-mini.webp`;
  // Entra no começo do mosaico.
  const ordem = await primeiraOrdem(db, u);
  const f = ok(await db.from('mapa_sonhos_fotos').insert({ user_id: u, path, path_mini, ...med, ordem }).select('id').single());
  const [a, b] = await Promise.all([
    db.storage.from(espaco.BUCKET).createSignedUploadUrl(path).then(ok),
    db.storage.from(espaco.BUCKET).createSignedUploadUrl(path_mini).then(ok),
  ]);
  return { id: f.id, path, token: a.token, path_mini, token_mini: b.token };
}

async function confirmar(db, u, id, grupoId, progressoVida) {
  const f = await fotoDaPessoa(db, u, id);
  const nomes = [f.path, f.path_mini].map((p) => p.slice(String(u).length + 1));
  const achados = await Promise.all(nomes.map(async (n) => {
    const l = ok(await db.storage.from(espaco.BUCKET).list(String(u), { search: n, limit: 5 }));
    return (l || []).find((x) => x.name === n);
  }));
  if (achados.some((x) => !x)) throw new ErroMapa('A foto não chegou. Tente de novo.');
  const tamanho = achados.reduce((s, x) => s + (Number(x.metadata && x.metadata.size) || 0), 0);
  ok(await db.from('mapa_sonhos_fotos').update({ pronto: true, tamanho, updated_at: new Date().toISOString() }).eq('id', id).eq('user_id', u));
  return umaFoto(db, u, id, grupoId, progressoVida);
}

async function umaFoto(db, u, id, grupoId, progressoVida) {
  const f = await fotoDaPessoa(db, u, id);
  const [link, metas] = await Promise.all([assinar(db, [f.path, f.path_mini]), metasLigadas(db, u, grupoId, [f], progressoVida)]);
  return {
    id: f.id, largura: f.largura, altura: f.altura, cor: f.cor, frase: f.frase, area: f.area, created_at: f.created_at,
    url: link(f.path), url_mini: link(f.path_mini), meta: metas.get(f.meta_vida_id || f.meta_id) || null,
  };
}

async function editar(db, u, id, body, grupoId, progressoVida) {
  await fotoDaPessoa(db, u, id);
  const l = limparEdicao(body);
  if (l.erro) throw new ErroMapa(l.erro);
  const campos = l.campos;
  // A meta tem de ser da pessoa (de vida) ou do grupo dela (de dinheiro).
  if (campos.meta_vida_id) {
    const m = ok(await db.from('metas_vida').select('id').eq('id', campos.meta_vida_id).eq('user_id', u).maybeSingle());
    if (!m) throw new ErroMapa('Meta não encontrada.', 404);
  }
  if (campos.meta_id) {
    const m = grupoId && ok(await db.from('metas').select('id').eq('id', campos.meta_id).eq('grupo_id', grupoId).maybeSingle());
    if (!m) throw new ErroMapa('Meta não encontrada.', 404);
  }
  if (body.destacar === true) {
    campos.ordem = await primeiraOrdem(db, u);
  }
  if (Object.keys(campos).length) {
    ok(await db.from('mapa_sonhos_fotos').update({ ...campos, updated_at: new Date().toISOString() }).eq('id', id).eq('user_id', u));
  }
  return umaFoto(db, u, id, grupoId, progressoVida);
}

async function remover(db, u, id) {
  const f = await fotoDaPessoa(db, u, id);
  if (!(await apagarArquivos(db, u, [f.path, f.path_mini]))) throw new ErroMapa('Não consegui apagar agora. Tente de novo.', 503);
  ok(await db.from('mapa_sonhos_fotos').delete().eq('id', id).eq('user_id', u));
  return { ok: true };
}

async function salvarPalavra(db, u, palavra) {
  const p = limparPalavra(palavra);
  const linha = { palavra: p, updated_at: new Date().toISOString() };
  const tem = ok(await db.from('mapa_sonhos').select('user_id').eq('user_id', u).maybeSingle());
  if (tem) ok(await db.from('mapa_sonhos').update(linha).eq('user_id', u));
  else ok(await db.from('mapa_sonhos').insert({ user_id: u, ...linha }));
  return { palavra: p };
}

/** As metas que dá para ligar a uma foto. */
async function opcoes(db, u, grupoId) {
  const [vida, din] = await Promise.all([
    db.from('metas_vida').select('id, titulo, icone, concluida_em').eq('user_id', u).order('ordem').order('created_at')
      .then((r) => (r.error ? [] : r.data || [])),
    grupoId
      ? db.from('metas').select('id, titulo, icone, status').eq('grupo_id', grupoId).neq('status', 'arquivado').order('created_at', { ascending: false })
        .then((r) => (r.error ? [] : r.data || []))
      : [],
  ]);
  return {
    vida: vida.map((m) => ({ id: m.id, titulo: m.titulo, icone: m.icone, concluida: !!m.concluida_em })),
    dinheiro: din.map((m) => ({ id: m.id, titulo: m.titulo, icone: m.icone, concluida: m.status === 'concluido' })),
  };
}

/** "Resetar conta" com o Grow: some tudo, arquivos inclusive. */
async function apagarTudo(db, u) {
  const { data, error } = await db.from('mapa_sonhos_fotos').select('path, path_mini').eq('user_id', u);
  if (error) { if (faltaTabela(error)) return; throw error; }
  const paths = (data || []).flatMap((f) => [f.path, f.path_mini]);
  for (let i = 0; i < paths.length; i += 100) await apagarArquivos(db, u, paths.slice(i, i + 100));
  ok(await db.from('mapa_sonhos_fotos').delete().eq('user_id', u));
  ok(await db.from('mapa_sonhos').delete().eq('user_id', u));
}

module.exports = {
  AREAS, MAX_FRASE, MAX_PALAVRA, ErroMapa, faltaTabela, caminhoDoMapa,
  limparEdicao, limparMedidas, progressoDinheiro, limparPalavra,
  listar, preparar, confirmar, editar, remover, salvarPalavra, opcoes, apagarTudo,
};
