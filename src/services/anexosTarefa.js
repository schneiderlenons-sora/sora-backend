// =============================================================================
// ARQUIVOS DA TAREFA E DA SUBTAREFA (migration 223, eval:subtarefas).
//
// Mesma ideia dos anexos do compromisso (services/anexosAgenda.js), com outro
// prazo: o arquivo fica enquanto a tarefa estiver ABERTA e sai 90 dias depois
// de concluída. O da subtarefa de um compromisso sai 90 dias depois dele.
// Guardado no Drive, fica.
//
// ⚠️ A LIMPEZA APAGA ARQUIVO DE CLIENTE. As mesmas travas de lá: só caminho
//    `{pessoa}/tarefa-…`; nunca o que o Drive aponta; leitura que falha não
//    apaga nada; a linha só sai depois que o storage confirmou.
// =============================================================================
const crypto = require('crypto');
const espaco = require('./espacoDrive');
const { DIAS, MAX, ErroAnexo, excluiEm, lerTudo, porPartes, pathsNoDrive } = require('./anexosAgenda');
const { hojeSP, somarDias } = require('./pesoRegistro');

const ok = ({ data, error }) => { if (error) throw error; return data; };
const caminhoDaTarefa = (u, path) => espaco.caminhoDaPessoa(u, path) && String(path).startsWith(`${u}/tarefa-`);
const faltaTabela = (e) => /(subtarefas|tarefa_anexos)/.test(String(e && e.message)) && /(does not exist|schema cache|find the table)/i.test(String(e && e.message));
const COL = { tarefa: 'tarefa_id', subtarefa: 'subtarefa_id' };

/**
 * Dia em que o arquivo sai; null = sem prazo (tarefa aberta). Pura.
 * `updated_at` da tarefa concluída anda a cada edição: no máximo o arquivo
 * fica mais tempo, nunca menos.
 */
function prazo(criadoEm, { tarefa = null, compromisso = null }) {
  if (compromisso) return excluiEm(compromisso, criadoEm);
  if (!tarefa || !tarefa.concluida) return null;
  const fim = [criadoEm, tarefa.updated_at].filter(Boolean).map((t) => hojeSP(new Date(t))).sort().pop();
  return somarDias(fim, DIAS);
}

/** 'manter' | 'apagar' | 'so_linha'. Pura. `dono` null = tarefa/subtarefa apagada. */
function destino(a, dono, noDrive, agora = new Date()) {
  if (!a.pronto) return agora.getTime() - Date.parse(a.created_at) > 86400000 ? (noDrive ? 'so_linha' : 'apagar') : 'manter';
  if (!dono) return noDrive ? 'so_linha' : 'apagar';
  const sai = prazo(a.created_at, dono);
  return !noDrive && sai && hojeSP(agora) >= sai ? 'apagar' : 'manter';
}

/** Limpeza diária (todo mundo) ou de uma pessoa, depois de ela apagar algo. */
async function limpar(db, { userId = null, agora = new Date() } = {}) {
  const anexos = await lerTudo(() => {
    const q = db.from('tarefa_anexos').select('id, tarefa_id, subtarefa_id, user_id, path, pronto, created_at');
    return userId ? q.eq('user_id', userId) : q;
  });
  if (!anexos.length) return { arquivos: 0 };
  const uniq = (l) => [...new Set(l.filter(Boolean))];
  const mapa = async (tabela, cols, ids) => new Map((await porPartes(uniq(ids), (p) => db.from(tabela).select(cols).in('id', p))).map((x) => [x.id, x]));
  const subs = await mapa('subtarefas', 'id, tarefa_id, compromisso_id', anexos.map((a) => a.subtarefa_id));
  const sub = [...subs.values()];
  const tarefas = await mapa('tarefas', 'id, concluida, updated_at', [...anexos.map((a) => a.tarefa_id), ...sub.map((s) => s.tarefa_id)]);
  const comps = await mapa('compromissos', 'id, data, data_fim', sub.map((s) => s.compromisso_id));
  const noDrive = await pathsNoDrive(db, anexos.map((a) => a.path));
  let arquivos = 0;
  for (const a of anexos) {
    let dono = null;
    if (a.tarefa_id || a.subtarefa_id) {
      const s = a.subtarefa_id ? subs.get(a.subtarefa_id) : { tarefa_id: a.tarefa_id };
      dono = s && { tarefa: tarefas.get(s.tarefa_id) || null, compromisso: comps.get(s.compromisso_id) || null };
      // Tem dono, mas ele não veio na leitura: apagado neste instante. Fica pra próxima.
      if (!dono || (!dono.tarefa && !dono.compromisso)) continue;
    }
    const d = destino(a, dono, noDrive.has(a.path), agora);
    if (d === 'manter') continue;
    if (d === 'apagar') {
      if (!caminhoDaTarefa(a.user_id, a.path)) continue;
      const { error } = await db.storage.from(espaco.BUCKET).remove([a.path]);
      if (error) { console.warn('[anexos tarefa] storage:', error.message); continue; }
      arquivos++;
    }
    await db.from('tarefa_anexos').delete().eq('id', a.id);
  }
  return { arquivos };
}

// ── Rotas ──────────────────────────────────────────────────────────────────
/** Confere que é da pessoa e devolve o que define o prazo. */
async function donoDaPessoa(db, u, tipo, id) {
  if (!COL[tipo]) throw new ErroAnexo('Arquivo não encontrado.', 404);
  const ler = async (tabela, cols, x) => ok(await db.from(tabela).select(cols).eq('id', x).eq('user_id', u).maybeSingle());
  let alvo = { tarefa_id: id };
  if (tipo === 'subtarefa') {
    alvo = await ler('subtarefas', 'id, tarefa_id, compromisso_id', id);
    if (!alvo) throw new ErroAnexo('Subtarefa não encontrada.', 404);
  }
  const tarefa = alvo.tarefa_id ? await ler('tarefas', 'id, concluida, updated_at', alvo.tarefa_id) : null;
  const compromisso = alvo.compromisso_id ? await ler('compromissos', 'id, data, data_fim', alvo.compromisso_id) : null;
  if (!tarefa && !compromisso) throw new ErroAnexo('Tarefa não encontrada.', 404);
  return { tarefa, compromisso };
}
async function anexoDaPessoa(db, u, id) {
  const a = ok(await db.from('tarefa_anexos').select('*').eq('id', id).eq('user_id', u).maybeSingle());
  if (!a) throw new ErroAnexo('Arquivo não encontrado.', 404);
  return a;
}
const donoDe = (a) => (a.subtarefa_id ? ['subtarefa', a.subtarefa_id] : a.tarefa_id ? ['tarefa', a.tarefa_id] : null);

async function listar(db, u, tipo, id) {
  const dono = await donoDaPessoa(db, u, tipo, id);
  const l = ok(await db.from('tarefa_anexos').select('*').eq(COL[tipo], id).eq('user_id', u).eq('pronto', true).order('created_at'));
  const noDrive = await pathsNoDrive(db, l.map((a) => a.path));
  return Promise.all(l.map(async (a) => {
    const abre = /\.(pdf|png|jpe?g|webp|gif)$/i.test(a.nome);
    const { data } = await db.storage.from(espaco.BUCKET).createSignedUrl(a.path, 3600, abre ? undefined : { download: a.nome });
    return { id: a.id, nome: a.nome, tamanho: a.tamanho, no_drive: noDrive.has(a.path), exclui_em: prazo(a.created_at, dono), url: data?.signedUrl || null };
  }));
}

async function conferirVaga(db, tipo, id, fora = null) {
  const tem = ok(await db.from('tarefa_anexos').select('id').eq(COL[tipo], id).eq('pronto', true));
  if (tem.filter((x) => x.id !== fora).length >= MAX) throw new ErroAnexo(`Cada ${tipo} aceita até ${MAX} arquivos.`);
}

async function preparar(db, u, tipo, id, { filename, tamanho }) {
  await donoDaPessoa(db, u, tipo, id);
  await conferirVaga(db, tipo, id);
  const uso = await espaco.usoDoDrive(db, u);
  const dec = espaco.decidirUpload(uso ? uso.bytes : null, tamanho);
  if (!dec.ok) throw new ErroAnexo(dec.erro, dec.motivo === 'cheio' ? 413 : 400);
  const nome = String(filename || 'arquivo').replace(/[\u0000-\u001f/\\]+/g, ' ').trim().slice(-120) || 'arquivo';
  const seguro = nome.normalize('NFD').replace(/[^\w.-]+/g, '_').slice(-60);
  const path = `${u}/tarefa-${crypto.randomUUID()}-${seguro}`;
  const a = ok(await db.from('tarefa_anexos').insert({ [COL[tipo]]: id, user_id: u, path, nome }).select('id').single());
  const up = ok(await db.storage.from(espaco.BUCKET).createSignedUploadUrl(path));
  return { id: a.id, path, token: up.token };
}

async function confirmar(db, u, id) {
  const a = await anexoDaPessoa(db, u, id), dono = donoDe(a);
  if (!dono) throw new ErroAnexo('Tarefa não encontrada.', 404);
  const nomeArq = a.path.slice(String(u).length + 1);
  const arqs = ok(await db.storage.from(espaco.BUCKET).list(String(u), { search: nomeArq, limit: 5 }));
  const arq = (arqs || []).find((x) => x.name === nomeArq);
  if (!arq) throw new ErroAnexo('O arquivo não chegou. Tente anexar de novo.');
  await conferirVaga(db, dono[0], dono[1], id);
  ok(await db.from('tarefa_anexos').update({ pronto: true, tamanho: arq.metadata?.size ?? null }).eq('id', id));
  return listar(db, u, ...dono);
}

async function guardarNoDrive(db, u, id) {
  const a = await anexoDaPessoa(db, u, id), dono = donoDe(a);
  if (!a.pronto || !dono) throw new ErroAnexo('Arquivo não encontrado.', 404);
  if (!(await pathsNoDrive(db, [a.path])).has(a.path)) {
    const { acharOuCriarQuadro, acharOuCriarSecao } = require('./drive');
    const quadro = await acharOuCriarQuadro(u, 'Tarefas', '#10b981', '✅');
    const secao = await acharOuCriarSecao(u, quadro, 'Arquivos', '📄');
    ok(await db.from('dados_itens').insert({ user_id: u, secao_id: secao.id, tipo: 'arquivo', titulo: null, arquivo_url: a.path, arquivo_nome: a.nome }));
  }
  return listar(db, u, ...dono);
}

async function remover(db, u, id) {
  const a = await anexoDaPessoa(db, u, id), dono = donoDe(a);
  if (!(await pathsNoDrive(db, [a.path])).has(a.path) && caminhoDaTarefa(u, a.path)) ok(await db.storage.from(espaco.BUCKET).remove([a.path]));
  ok(await db.from('tarefa_anexos').delete().eq('id', id).eq('user_id', u));
  return dono ? listar(db, u, ...dono) : [];
}

/** { tarefas: { id: n }, subtarefas: { id: n } } */
async function contar(db, u) {
  const n = { tarefas: {}, subtarefas: {} };
  for (const a of await lerTudo(() => db.from('tarefa_anexos').select('id, tarefa_id, subtarefa_id').eq('user_id', u).eq('pronto', true))) {
    const [m, id] = a.subtarefa_id ? [n.subtarefas, a.subtarefa_id] : [n.tarefas, a.tarefa_id];
    if (id) m[id] = (m[id] || 0) + 1;
  }
  return n;
}

module.exports = { prazo, destino, limpar, listar, preparar, confirmar, guardarNoDrive, remover, contar, faltaTabela };
