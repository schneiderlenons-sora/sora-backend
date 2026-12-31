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
// Quadro livre (migration 256).
const FORMATOS = ['deitado', 'em_pe'];
const MOLDURAS = ['simples', 'polaroid', 'fita'];
const MODOS = ['quadro', 'mosaico'];
// 257: tamanho do quadro e frases soltas.
const TAMANHO_MAX = { deitado: 3, em_pe: 2 };
const FONTES = ['simples', 'manuscrita', 'elegante', 'impacto', 'cursiva'];
const FUNDOS = ['nenhum', 'papel', 'escuro'];
const MAX_TEXTOS = 60;
const MAX_TEXTO = 80;
const MAX_FOTOS = 300;               // teto de bom senso; o espaço é o do Drive
const MAX_FRASE = 90;
const MAX_PALAVRA = 30;
const CARENCIA_MS = 24 * 60 * 60 * 1000;
const LINK_S = 12 * 60 * 60;         // validade do link assinado
const REUSO_MIN_MS = 3 * 60 * 60 * 1000; // reaproveita enquanto faltar mais que isto

class ErroMapa extends Error { constructor(m, st = 400) { super(m); this.status = st; } }
const ok = ({ data, error }) => { if (error) throw error; return data; };
const faltaTabela = (e) => /mapa_sonhos/.test(String(e && e.message)) && /(does not exist|schema cache|find the table)/i.test(String(e && e.message));
// Coluna da 256 que ainda não existe: o mosaico segue sem ela.
const semColuna256 = (e) => /(quadro|moldura|recorte|modo|formato|tamanho|textos)/.test(String(e && e.message)) && /(does not exist|schema cache|find the)/i.test(String(e && e.message));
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

// ── Quadro livre (256) ──────────────────────────────────────────────────────
const num = (v) => (v === null || v === '' || typeof v === 'boolean' ? NaN : Number(v));
const entre = (v, a, b) => Math.min(b, Math.max(a, v));
const arred = (v, c) => Math.round(v * 10 ** c) / 10 ** c;

/**
 * Lugar da foto no quadro, em proporção do quadro. Pura.
 * O centro fica dentro do quadro; a foto pode passar da borda (como num quadro de verdade).
 * @returns {{x,y,l,r,z} | null}
 */
function limparPosicao(p, { lMin = 0.05, lMax = 1 } = {}) {
  if (!p || typeof p !== 'object') return null;
  const x = num(p.x), y = num(p.y), l = num(p.l), r = num(p.r ?? 0), z = num(p.z ?? 0);
  if (![x, y, l, r, z].every(Number.isFinite)) return null;
  const ang = ((((r + 180) % 360) + 360) % 360) - 180; // -180 a 180
  return { x: arred(entre(x, 0, 1), 4), y: arred(entre(y, 0, 1), 4), l: arred(entre(l, lMin, lMax), 4), r: arred(ang, 1), z: Math.round(entre(z, -1e6, 1e6)) };
}
/** Frase: l = tamanho da letra sobre a largura do quadro. */
const limparPosicaoTexto = (p) => limparPosicao(p, { lMin: 0.012, lMax: 0.4 });

/**
 * Corte da foto (257): { x, y, w, h } em fração da foto. Também aceita o zoom
 * antigo (256): { z, x, y }. Foto inteira / 1× vira null. Pura.
 */
function limparRecorte(c) {
  if (c == null) return null;
  if (typeof c !== 'object') return undefined;
  if ('w' in c || 'h' in c) {
    const w = num(c.w), h = num(c.h), x = num(c.x ?? 0), y = num(c.y ?? 0);
    if (![w, h, x, y].every(Number.isFinite)) return undefined;
    const W = arred(entre(w, 0.05, 1), 4), H = arred(entre(h, 0.05, 1), 4);
    const r = { x: arred(entre(x, 0, 1 - W), 4), y: arred(entre(y, 0, 1 - H), 4), w: W, h: H };
    return r.w === 1 && r.h === 1 ? null : r;
  }
  const z = num(c.z ?? 1), x = num(c.x ?? 0.5), y = num(c.y ?? 0.5);
  if (![z, x, y].every(Number.isFinite)) return undefined;
  const r = { z: arred(entre(z, 1, 4), 3), x: arred(entre(x, 0, 1), 4), y: arred(entre(y, 0, 1), 4) };
  return r.z === 1 && r.x === 0.5 && r.y === 0.5 ? null : r;
}

/**
 * O que veio para salvar no quadro. Pura.
 * body = { formato, itens: [{ id, pos?, moldura?, recorte?, fora? }] }
 * @returns {{ formato, itens } | { erro }}
 */
function limparQuadro(body = {}) {
  const formato = body.formato;
  if (!FORMATOS.includes(formato)) return { erro: 'Formato do quadro inválido.' };
  const lista = Array.isArray(body.itens) ? body.itens : null;
  if (!lista || !lista.length) return { erro: 'Nada para salvar.' };
  if (lista.length > MAX_FOTOS) return { erro: 'Fotos demais de uma vez.' };
  const porId = new Map();
  for (const it of lista) {
    if (!it || typeof it.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(it.id)) return { erro: 'Foto inválida.' };
    const saida = { ...(porId.get(it.id) || { id: it.id }) };
    if ('pos' in it) { const p = limparPosicao(it.pos); if (!p) return { erro: 'Posição inválida.' }; saida.pos = p; }
    if ('moldura' in it) {
      if (it.moldura != null && !MOLDURAS.includes(it.moldura)) return { erro: 'Moldura inválida.' };
      saida.moldura = it.moldura === 'simples' ? null : it.moldura || null;
    }
    if ('recorte' in it) { const c = limparRecorte(it.recorte); if (c === undefined) return { erro: 'Zoom inválido.' }; saida.recorte = c; }
    if ('fora' in it) saida.fora = it.fora === true;
    porId.set(it.id, saida);
  }
  return { formato, itens: [...porId.values()] };
}

/**
 * Aplica a mudança de UM formato no quadro da foto. Pura.
 * Cada formato é um quadro à parte: lugar em quadro[formato]; moldura, corte e
 * "fora deste quadro" em quadro.ajuste[formato]. As colunas moldura/recorte
 * (256/257) ficam como valor antigo, valendo para o formato que ainda não tem o seu.
 * Espelho em lib/mapa-sonhos.ts (aplicarNoQuadro).
 */
function aplicarNoQuadro(q, formato, it) {
  const out = { ...(q && typeof q === 'object' && !Array.isArray(q) ? q : {}) };
  if (it.pos) out[formato] = it.pos;
  if ('moldura' in it || 'recorte' in it || 'fora' in it) {
    const aj = { ...(out.ajuste && typeof out.ajuste === 'object' ? out.ajuste : {}) };
    const a = { ...(aj[formato] && typeof aj[formato] === 'object' ? aj[formato] : {}) };
    if ('moldura' in it) a.moldura = it.moldura ?? null;
    if ('recorte' in it) a.recorte = it.recorte ?? null;
    if ('fora' in it) { if (it.fora) a.fora = true; else delete a.fora; }
    aj[formato] = a;
    out.ajuste = aj;
  }
  return out;
}

/** Tamanho do quadro: { formato: 1 a N }, de meio em meio. Pura. */
function limparTamanho(v) {
  if (v == null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (!FORMATOS.includes(k)) return undefined;
    const n = num(x);
    if (!Number.isFinite(n)) return undefined;
    out[k] = Math.round(entre(n, 1, TAMANHO_MAX[k]) * 2) / 2;
  }
  return out;
}

/** Texto da frase: até 3 linhas e 80 letras. Pura. */
function limparLinhas(v) {
  if (v == null) return null;
  const linhas = String(v).replace(/\r/g, '').split('\n')
    .map((l) => l.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 3);
  const t = linhas.join('\n').slice(0, MAX_TEXTO).trim();
  return t || null;
}

/**
 * As frases soltas do quadro (a lista inteira, que substitui a salva). Pura.
 * @returns {{ textos } | { erro }}
 */
function limparTextos(lista) {
  if (!Array.isArray(lista)) return { erro: 'Frases inválidas.' };
  if (lista.length > MAX_TEXTOS) return { erro: `O quadro aceita até ${MAX_TEXTOS} frases.` };
  const vistos = new Set();
  const textos = [];
  for (const t of lista) {
    if (!t || typeof t.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(t.id) || vistos.has(t.id)) return { erro: 'Frase inválida.' };
    vistos.add(t.id);
    const texto = limparLinhas(t.texto);
    if (!texto) continue; // frase vazia some
    const quadro = {};
    if (t.quadro && typeof t.quadro === 'object') {
      for (const f of FORMATOS) if (t.quadro[f]) { const p = limparPosicaoTexto(t.quadro[f]); if (!p) return { erro: 'Posição inválida.' }; quadro[f] = p; }
    }
    textos.push({
      id: t.id, texto,
      fonte: FONTES.includes(t.fonte) ? t.fonte : 'simples',
      cor: typeof t.cor === 'string' && /^#[0-9a-f]{6}$/i.test(t.cor) ? t.cor.toLowerCase() : '#1f2937',
      fundo: FUNDOS.includes(t.fundo) ? t.fundo : 'nenhum',
      quadro,
    });
  }
  return { textos };
}

/** Modo (quadro/mosaico), formato (deitado/em pé) e tamanho do quadro. Pura. */
function limparAjustes(body = {}) {
  const campos = {};
  if ('tamanho' in body) { const t = limparTamanho(body.tamanho); if (t === undefined) return { erro: 'Tamanho do quadro inválido.' }; campos.tamanho = t; }
  if ('modo' in body) { if (body.modo != null && !MODOS.includes(body.modo)) return { erro: 'Modo inválido.' }; campos.modo = body.modo || null; }
  if ('formato' in body) { if (body.formato != null && !FORMATOS.includes(body.formato)) return { erro: 'Formato inválido.' }; campos.formato = body.formato || null; }
  if (!Object.keys(campos).length) return { erro: 'Nada para salvar.' };
  return { campos };
}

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
const COLS_256 = `${COLS}, quadro, moldura, recorte`;

/** Consulta com as colunas da 256; sem elas (migration não rodada), repete sem. */
async function comColunas256(fazer) {
  const r = await fazer(true);
  if (r.error && semColuna256(r.error)) return fazer(false);
  return r;
}

/** Palavra, modo, formato, tamanho e frases. Sem a 257 (ou a 256), lê o que existe. */
async function configDoMapa(db, u) {
  for (const cols of ['palavra, modo, formato, tamanho, textos', 'palavra, modo, formato', 'palavra']) {
    const r = await db.from('mapa_sonhos').select(cols).eq('user_id', u).maybeSingle();
    if (!r.error) return r.data;
    if (!semColuna256(r.error)) throw r.error;
  }
  return null;
}

/** A foto como o painel recebe. */
function paraPainel(f, link, metas) {
  return {
    id: f.id, largura: f.largura, altura: f.altura, cor: f.cor, frase: f.frase, area: f.area, created_at: f.created_at,
    url: link(f.path), url_mini: link(f.path_mini),
    meta: metas.get(f.meta_vida_id || f.meta_id) || null,
    quadro: f.quadro && typeof f.quadro === 'object' ? f.quadro : null,
    moldura: f.moldura || null,
    recorte: f.recorte && typeof f.recorte === 'object' ? f.recorte : null,
  };
}

/** Menor ordem das fotos da pessoa, menos 1: a foto vai para o começo. */
async function primeiraOrdem(db, u) {
  const l = ok(await db.from('mapa_sonhos_fotos').select('ordem').eq('user_id', u).limit(MAX_FOTOS + 50));
  return (l || []).reduce((m, x) => Math.min(m, Number(x.ordem) || 0), 0) - 1;
}

async function fotoDaPessoa(db, u, id) {
  const f = ok(await comColunas256((novas) => db.from('mapa_sonhos_fotos').select(novas ? COLS_256 : COLS).eq('id', id).eq('user_id', u).maybeSingle()));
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
    comColunas256((novas) => db.from('mapa_sonhos_fotos').select(novas ? COLS_256 : COLS).eq('user_id', u).eq('pronto', true)
      .order('ordem').order('created_at', { ascending: false }).limit(MAX_FOTOS)).then(ok),
    configDoMapa(db, u),
  ]);
  const lista = fotos || [];
  const [link, metas] = await Promise.all([
    assinar(db, lista.flatMap((f) => [f.path, f.path_mini])),
    metasLigadas(db, u, grupoId, lista, progressoVida),
  ]);
  return {
    palavra: (cfg && cfg.palavra) || null,
    modo: (cfg && cfg.modo) || null,
    formato: (cfg && cfg.formato) || null,
    tamanho: (cfg && cfg.tamanho && typeof cfg.tamanho === 'object') ? cfg.tamanho : null,
    textos: (cfg && Array.isArray(cfg.textos)) ? cfg.textos : [],
    fotos: lista.map((f) => paraPainel(f, link, metas)),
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
  return paraPainel(f, link, metas);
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

async function gravarConfig(db, u, campos) {
  const linha = { ...campos, updated_at: new Date().toISOString() };
  const tem = ok(await db.from('mapa_sonhos').select('user_id').eq('user_id', u).maybeSingle());
  if (tem) ok(await db.from('mapa_sonhos').update(linha).eq('user_id', u));
  else ok(await db.from('mapa_sonhos').insert({ user_id: u, ...linha }));
}

async function salvarPalavra(db, u, palavra) {
  const p = limparPalavra(palavra);
  await gravarConfig(db, u, { palavra: p });
  return { palavra: p };
}

async function salvarAjustes(db, u, body) {
  const l = limparAjustes(body);
  if (l.erro) throw new ErroMapa(l.erro);
  await gravarConfig(db, u, l.campos);
  return l.campos;
}

/** Grava a lista inteira de frases soltas. */
async function salvarTextos(db, u, body = {}) {
  const l = limparTextos(body.textos);
  if (l.erro) throw new ErroMapa(l.erro);
  await gravarConfig(db, u, { textos: l.textos });
  return { textos: l.textos };
}

/**
 * Salva o quadro: lugar (no formato dado), moldura e zoom de várias fotos.
 * A posição do OUTRO formato é mantida (o quadro deitado e o em pé são arranjos separados).
 */
async function salvarQuadro(db, u, body) {
  const l = limparQuadro(body);
  if (l.erro) throw new ErroMapa(l.erro);
  const ids = l.itens.map((i) => i.id);
  const atuais = ok(await db.from('mapa_sonhos_fotos').select('id, quadro').eq('user_id', u).in('id', ids));
  const porId = new Map((atuais || []).map((f) => [f.id, f]));
  if (porId.size !== ids.length) throw new ErroMapa('Foto não encontrada.', 404);
  const agora = new Date().toISOString();
  const tarefas = l.itens.map((it) => () => {
    const campos = { updated_at: agora, quadro: aplicarNoQuadro(porId.get(it.id).quadro, l.formato, it) };
    return db.from('mapa_sonhos_fotos').update(campos).eq('id', it.id).eq('user_id', u).then(ok);
  });
  for (let i = 0; i < tarefas.length; i += 10) await Promise.all(tarefas.slice(i, i + 10).map((t) => t()));
  return { ok: true, salvas: tarefas.length };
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
  AREAS, FORMATOS, MOLDURAS, MODOS, FONTES, FUNDOS, MAX_TEXTOS, MAX_FRASE, MAX_PALAVRA, ErroMapa, faltaTabela, semColuna256, caminhoDoMapa,
  limparEdicao, limparMedidas, progressoDinheiro, limparPalavra, limparPosicao, limparPosicaoTexto, limparRecorte, limparQuadro, aplicarNoQuadro, limparAjustes, limparTamanho, limparTextos,
  listar, preparar, confirmar, editar, remover, salvarPalavra, salvarAjustes, salvarQuadro, salvarTextos, opcoes, apagarTudo,
};
