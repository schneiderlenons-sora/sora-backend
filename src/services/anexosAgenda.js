// =============================================================================
// ARQUIVOS ANEXADOS AO COMPROMISSO (migration 219, eval:anexos-agenda).
//
// O arquivo some 90 dias depois do compromisso (da última data, se repete ou
// dura mais de um dia). Guardado no Drive, fica: "guardado" = existe item do
// Drive apontando pro mesmo arquivo, sem cópia e sem coluna própria.
//
// ⚠️ A LIMPEZA APAGA ARQUIVO DE CLIENTE. Travas:
//   1. só caminho `{pessoa}/agenda-…`: Drive e Saúde não usam esse nome;
//   2. nunca arquivo que o Drive aponta;
//   3. leitura que falha NÃO apaga nada (nem a do compromisso, nem a do Drive);
//   4. a linha só sai do banco depois que o storage confirmou.
// =============================================================================
const crypto = require('crypto');
const espaco = require('./espacoDrive');
const { hojeSP, somarDias } = require('./pesoRegistro');

const DIAS = 90;
const MAX = 5;

const diaSP = (ts) => hojeSP(new Date(ts));
const dataDe = (v) => String(v || '').slice(0, 10);

/** Dia em que o arquivo sai. Anexou num compromisso antigo: conta do dia do anexo. */
function excluiEm(comp, criadoEm) {
  const fim = [dataDe(comp.data), dataDe(comp.data_fim), diaSP(criadoEm)].sort().pop();
  return somarDias(fim, DIAS);
}

const caminhoDaAgenda = (userId, path) => espaco.caminhoDaPessoa(userId, path) && String(path).startsWith(`${userId}/agenda-`);

/** O que fazer com um anexo na limpeza. Pura. `comp` null = compromisso apagado. */
function destinoDoAnexo(a, comp, noDrive, agora = new Date()) {
  const idade = agora.getTime() - Date.parse(a.created_at);
  if (!a.pronto) return idade > 24 * 3600 * 1000 ? (noDrive ? 'so_linha' : 'apagar') : 'manter';
  if (!comp) return noDrive ? 'so_linha' : 'apagar';
  return !noDrive && hojeSP(agora) >= excluiEm(comp, a.created_at) ? 'apagar' : 'manter';
}

async function lerTudo(montar) {
  const l = [];
  for (let de = 0; ; de += 1000) {
    const { data, error } = await montar().order('id').range(de, de + 999);
    if (error) throw error;
    l.push(...(data || []));
    if (!data || data.length < 1000) return l;
  }
}
async function porPartes(ids, ler) {
  const l = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await ler(ids.slice(i, i + 100));
    if (error) throw error;
    l.push(...(data || []));
  }
  return l;
}
const pathsNoDrive = async (supabase, paths) => new Set((await porPartes(paths, (p) => supabase.from('dados_itens').select('arquivo_url').in('arquivo_url', p))).map((x) => x.arquivo_url));

/** Limpeza diária (todo mundo) ou de uma pessoa, depois de ela apagar algo. */
async function limparAnexos(supabase, { userId = null, agora = new Date() } = {}) {
  const anexos = await lerTudo(() => {
    const q = supabase.from('compromisso_anexos').select('id, compromisso_id, user_id, path, pronto, created_at');
    return userId ? q.eq('user_id', userId) : q;
  });
  if (!anexos.length) return { arquivos: 0 };
  const ids = [...new Set(anexos.map((a) => a.compromisso_id).filter(Boolean))];
  const comps = new Map((await porPartes(ids, (p) => supabase.from('compromissos').select('id, data, data_fim').in('id', p))).map((c) => [c.id, c]));
  const noDrive = await pathsNoDrive(supabase, anexos.map((a) => a.path));
  let arquivos = 0;
  for (const a of anexos) {
    // Tem compromisso_id mas ele não veio: apagado neste instante. Fica pra próxima.
    if (a.compromisso_id && !comps.has(a.compromisso_id)) continue;
    const d = destinoDoAnexo(a, comps.get(a.compromisso_id) || null, noDrive.has(a.path), agora);
    if (d === 'manter') continue;
    if (d === 'apagar') {
      if (!caminhoDaAgenda(a.user_id, a.path)) continue;
      const { error } = await supabase.storage.from(espaco.BUCKET).remove([a.path]);
      if (error) { console.warn('[anexos] storage:', error.message); continue; }
      arquivos++;
    }
    await supabase.from('compromisso_anexos').delete().eq('id', a.id);
  }
  return { arquivos };
}

// ── Rotas (routes/grow.js) ─────────────────────────────────────────────────
class ErroAnexo extends Error { constructor(m, st = 400) { super(m); this.status = st; } }
const ok = ({ data, error }) => { if (error) throw error; return data; };

async function compDaPessoa(supabase, userId, id) {
  const c = ok(await supabase.from('compromissos').select('*').eq('id', id).eq('user_id', userId).maybeSingle());
  if (!c) throw new ErroAnexo('Compromisso não encontrado.', 404);
  return c;
}
async function anexoDaPessoa(supabase, userId, id) {
  const a = ok(await supabase.from('compromisso_anexos').select('*').eq('id', id).eq('user_id', userId).maybeSingle());
  if (!a) throw new ErroAnexo('Arquivo não encontrado.', 404);
  return a;
}

async function listar(supabase, userId, compId) {
  const comp = await compDaPessoa(supabase, userId, compId);
  const l = ok(await supabase.from('compromisso_anexos').select('*').eq('compromisso_id', compId).eq('user_id', userId).eq('pronto', true).order('created_at'));
  const noDrive = await pathsNoDrive(supabase, l.map((a) => a.path));
  return Promise.all(l.map(async (a) => {
    // PDF e imagem abrem; o resto baixa com o nome certo. 1h de validade.
    const abre = /\.(pdf|png|jpe?g|webp|gif)$/i.test(a.nome);
    const { data } = await supabase.storage.from(espaco.BUCKET).createSignedUrl(a.path, 3600, abre ? undefined : { download: a.nome });
    return { id: a.id, nome: a.nome, tamanho: a.tamanho, no_drive: noDrive.has(a.path), exclui_em: excluiEm(comp, a.created_at), url: data?.signedUrl || null };
  }));
}

/** 1º passo: reserva a linha e devolve onde subir. Upload abandonado a limpeza recolhe. */
async function prepararUpload(supabase, userId, compId, { filename, tamanho }) {
  await compDaPessoa(supabase, userId, compId);
  const tem = ok(await supabase.from('compromisso_anexos').select('id').eq('compromisso_id', compId).eq('pronto', true));
  if (tem.length >= MAX) throw new ErroAnexo(`Cada compromisso aceita até ${MAX} arquivos.`);
  const uso = await espaco.usoDoDrive(supabase, userId);
  const dec = espaco.decidirUpload(uso ? uso.bytes : null, tamanho);
  if (!dec.ok) throw new ErroAnexo(dec.erro, dec.motivo === 'cheio' ? 413 : 400);
  const nome = String(filename || 'arquivo').replace(/[\u0000-\u001f/\\]+/g, ' ').trim().slice(-120) || 'arquivo';
  const seguro = nome.normalize('NFD').replace(/[^\w.-]+/g, '_').slice(-60);
  const path = `${userId}/agenda-${crypto.randomUUID()}-${seguro}`;
  const a = ok(await supabase.from('compromisso_anexos').insert({ compromisso_id: compId, user_id: userId, path, nome }).select('id').single());
  const up = ok(await supabase.storage.from(espaco.BUCKET).createSignedUploadUrl(path));
  return { id: a.id, path, token: up.token };
}

/** 2º passo: o arquivo subiu mesmo? Só então aparece no compromisso. */
async function confirmarUpload(supabase, userId, id) {
  const a = await anexoDaPessoa(supabase, userId, id);
  if (!a.compromisso_id) throw new ErroAnexo('Compromisso não encontrado.', 404);
  const nomeArq = a.path.slice(String(userId).length + 1);
  const arqs = ok(await supabase.storage.from(espaco.BUCKET).list(String(userId), { search: nomeArq, limit: 5 }));
  const arq = (arqs || []).find((x) => x.name === nomeArq);
  if (!arq) throw new ErroAnexo('O arquivo não chegou. Tente anexar de novo.');
  const tem = ok(await supabase.from('compromisso_anexos').select('id').eq('compromisso_id', a.compromisso_id).eq('pronto', true));
  if (tem.filter((x) => x.id !== id).length >= MAX) throw new ErroAnexo(`Cada compromisso aceita até ${MAX} arquivos.`);
  ok(await supabase.from('compromisso_anexos').update({ pronto: true, tamanho: arq.metadata?.size ?? null }).eq('id', id));
  return listar(supabase, userId, a.compromisso_id);
}

/** Guarda no Drive: o item aponta pro MESMO arquivo, e a limpeza passa a poupá-lo. */
async function guardarNoDrive(supabase, userId, id) {
  const a = await anexoDaPessoa(supabase, userId, id);
  if (!a.pronto) throw new ErroAnexo('Arquivo não encontrado.', 404);
  if (!(await pathsNoDrive(supabase, [a.path])).has(a.path)) {
    const { acharOuCriarQuadro, acharOuCriarSecao } = require('./drive');
    const quadro = await acharOuCriarQuadro(userId, 'Agenda', '#10b981', '📅');
    const secao = await acharOuCriarSecao(userId, quadro, 'Arquivos', '📄');
    ok(await supabase.from('dados_itens').insert({ user_id: userId, secao_id: secao.id, tipo: 'arquivo', titulo: null, arquivo_url: a.path, arquivo_nome: a.nome }));
  }
  return listar(supabase, userId, a.compromisso_id);
}

/** Tira do compromisso. Se está no Drive, o arquivo continua lá. */
async function remover(supabase, userId, id) {
  const a = await anexoDaPessoa(supabase, userId, id);
  if (!(await pathsNoDrive(supabase, [a.path])).has(a.path) && caminhoDaAgenda(userId, a.path)) ok(await supabase.storage.from(espaco.BUCKET).remove([a.path]));
  ok(await supabase.from('compromisso_anexos').delete().eq('id', id).eq('user_id', userId));
  return a.compromisso_id ? listar(supabase, userId, a.compromisso_id) : [];
}

/** { compromisso_id: quantos } pra marcar na Agenda. Sem a 219, vazio. */
async function contarPorCompromisso(supabase, userId) {
  const { data, error } = await supabase.from('compromisso_anexos').select('compromisso_id').eq('user_id', userId).eq('pronto', true).limit(1000);
  const n = {};
  if (!error) for (const a of data || []) if (a.compromisso_id) n[a.compromisso_id] = (n[a.compromisso_id] || 0) + 1;
  return n;
}

/** Descrição numa linha só: parâmetro de template da Meta não aceita quebra de linha. */
function resumoDescricao(d, max = 200) {
  const t = String(d || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

module.exports = { DIAS, MAX, ErroAnexo, excluiEm, destinoDoAnexo, limparAnexos, listar, prepararUpload, confirmarUpload, guardarNoDrive, remover, contarPorCompromisso, resumoDescricao, lerTudo, porPartes, pathsNoDrive };
