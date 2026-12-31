// =============================================================================
// Espaço do Drive por pessoa — 500 MB + o pacote pago (eval:espaco-drive).
//
// Decisão do dono (nov/2026): cada pessoa tem até 500 MB de arquivos no Drive.
// Sem cota, um único cliente podia encher o armazenamento do projeto inteiro
// (o plano gratuito do Supabase tem 1 GB pra todos).
//
// PACOTE PAGO (dez/2026, migration 225): +5, +20 ou +50 GB SOMADOS aos 500 MB.
// Quem grava `users.drive_gb_extra` é o webhook do Stripe (frontend,
// lib/espaco-drive-stripe.ts); aqui só se lê. Acabou o pacote: NADA é apagado,
// a pessoa só não sobe arquivo novo enquanto estiver acima do limite.
// ⚠️ Os textos daqui também aparecem no app de iPhone, onde nada se vende:
// nunca oferecer o pacote num `erro`. Quem oferece é a tela (no site) e o
// WhatsApp (routes/webhook.js).
//
// O que conta: os arquivos da pessoa no bucket privado `dados-arquivos`
// (pasta `{userId}/`), medidos NO PRÓPRIO STORAGE — é o que custa de verdade.
// Notas e campos de texto ficam no banco e não entram aqui.
//
// ⚠️ ARQUIVO ÓRFÃO NÃO CONTA CONTRA A PESSOA. Órfão = está no storage mas
// nenhum item aponta pra ele (subiu e o formulário foi fechado, ou sobrou de
// uma pasta apagada antes da correção de nov/2026). É lixo NOSSO: a pessoa não
// vê nem consegue apagar. Só conta se tiver menos de 24h (upload em andamento,
// o item ainda vai ser salvo). Se a leitura dos itens falhar, conta TUDO.
//
// ⚠️ SE NÃO DER PRA MEDIR, DEIXA SUBIR. A cota protege o custo, não a
// segurança: um soluço do storage não pode travar o Drive de todo mundo.
// O excesso possível é de um arquivo (o bucket limita cada um a 50 MB).
// =============================================================================

const BUCKET = 'dados-arquivos';
const COTA_BYTES = 500 * 1024 * 1024;
/** Igual ao `file_size_limit` do bucket (migration 225; era 10 MB na 042). */
const MAX_ARQUIVO = 50 * 1024 * 1024;
/** Pelo WhatsApp o arquivo passa pela memória do servidor: teto menor. */
const MAX_WHATSAPP = 25 * 1024 * 1024;
const CARENCIA_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;
const GB = 1024 * MB;

/** "1,8 MB" · "500 MB" · "5,5 GB" · "0,1 MB" (nunca "0 MB" pra quem tem algo). */
function fmtMB(bytes) {
  const n = Math.max(0, Number(bytes) || 0) / MB;
  if (n === 0) return '0 MB';
  if (n >= 1024) return `${(n / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} GB`;
  const v = n < 0.1 ? 0.1 : n;
  const casas = v >= 100 || Number.isInteger(v) ? 0 : 1;
  return `${v.toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas })} MB`;
}

/** O caminho é da pasta da pessoa? (nunca de outra, nunca com "..") */
function caminhoDaPessoa(userId, path) {
  return !!userId && typeof path === 'string' && path.startsWith(`${userId}/`)
    && path.length > String(userId).length + 1 && !path.includes('..');
}

/**
 * Soma o que conta contra a cota. Pura.
 * @param objetos  arquivos da pasta (do `storage.list`): { name, metadata: { size }, created_at }
 * @param usados   Set dos `arquivo_url` dos itens — null = não deu pra ler (conta tudo)
 */
function somarUso(userId, objetos, usados, agora = Date.now()) {
  let bytes = 0, arquivos = 0;
  for (const o of objetos || []) {
    const size = Number(o && o.metadata && o.metadata.size);
    if (!Number.isFinite(size) || size < 0) continue;
    const criado = Date.parse(o.created_at);
    const recente = Number.isNaN(criado) || agora - criado < CARENCIA_MS;
    if (!usados || usados.has(`${userId}/${o.name}`) || recente) { bytes += size; arquivos++; }
  }
  return { bytes, arquivos };
}

/** GB do pacote que valem agora. `drive_extra_ate` nulo = assinatura em dia. Pura. */
function gbExtraEmVigor(u, agora = Date.now()) {
  const gb = Math.max(0, Math.floor(Number(u && u.drive_gb_extra) || 0));
  if (!gb) return 0;
  if (u.drive_extra_ate == null) return gb;
  return Date.parse(u.drive_extra_ate) > agora ? gb : 0;
}

/** Limite da pessoa: 500 MB + o pacote. */
const limiteCom = (gbExtra) => COTA_BYTES + Math.max(0, Number(gbExtra) || 0) * GB;

/**
 * Pode subir um arquivo de `tamanho` bytes com `usado` já ocupado?
 * @returns {{ ok: true } | { ok: false, motivo: 'grande'|'cheio', erro: string }}
 */
function decidirUpload(usado, tamanho, limite = COTA_BYTES, maximo = MAX_ARQUIVO) {
  const t = Math.max(0, Number(tamanho) || 0);
  if (t > maximo) return { ok: false, motivo: 'grande', erro: `Esse arquivo é grande demais (máx. ${fmtMB(maximo)}).` };
  if (usado == null) return { ok: true };
  if (usado + t > limite) {
    return {
      ok: false, motivo: 'cheio',
      erro: usado >= limite
        ? `Seu Drive está cheio (${fmtMB(usado)} de ${fmtMB(limite)}). Apague arquivos que não usa mais pra liberar espaço.`
        : `Esse arquivo não cabe: você está usando ${fmtMB(usado)} de ${fmtMB(limite)}. Apague arquivos que não usa mais pra liberar espaço.`,
    };
  }
  return { ok: true };
}

/** Lê todas as linhas (de 1000 em 1000) — o PostgREST corta em 1000. */
async function lerTudo(montar) {
  const linhas = [];
  for (let de = 0; ; de += 1000) {
    const { data, error } = await montar().range(de, de + 999);
    if (error) return null;
    linhas.push(...(data || []));
    if (!data || data.length < 1000) return linhas;
  }
}

/**
 * O pacote da pessoa. Sem a migration 225: 0 GB e `pronto: false` (a tela não
 * oferece o que não dá pra entregar). Outro erro → null: quem pagou não pode ser
 * barrado em 500 MB por um soluço do banco.
 */
async function pacoteDe(supabase, userId) {
  const { data, error } = await supabase.from('users').select('drive_gb_extra, drive_extra_ate').eq('id', userId).maybeSingle();
  if (error) return /drive_(gb_extra|extra_ate)/.test(error.message || '') ? { gb: 0, pronto: false } : null;
  return { gb: gbExtraEmVigor(data), pronto: true };
}

/** Tamanho máximo que o bucket aceita hoje (50 MB depois da 225). Lido 1× a cada 10 min. */
let maxLido = { valor: MAX_ARQUIVO, ate: 0 };
async function maximoPorArquivo(supabase) {
  if (Date.now() < maxLido.ate) return maxLido.valor;
  try {
    const { data } = await supabase.storage.getBucket(BUCKET);
    const doBucket = Number(data && data.file_size_limit);
    if (doBucket > 0) maxLido = { valor: Math.min(MAX_ARQUIVO, doBucket), ate: Date.now() + 10 * 60 * 1000 };
  } catch { /* fica o último valor lido */ }
  return maxLido.valor;
}

/**
 * Mede o uso e decide, tudo com o limite DESTA pessoa. É o que toda porta de
 * entrada de arquivo chama (Drive, Agenda, Tarefas, WhatsApp).
 */
async function conferirEspaco(supabase, userId, tamanho, teto = MAX_ARQUIVO) {
  const [uso, maximo] = await Promise.all([usoDoDrive(supabase, userId), maximoPorArquivo(supabase)]);
  if (!uso) console.warn('[drive] não consegui medir o espaço de', userId, '— deixei subir');
  return { ...decidirUpload(uso ? uso.bytes : null, tamanho, uso ? uso.limite : undefined, Math.min(teto, maximo)), uso };
}

/**
 * Quanto a pessoa usa e quanto ela tem. `null` quando não deu pra medir.
 * @returns {Promise<{ bytes, arquivos, limite, gbExtra, vende } | null>}
 */
async function usoDoDrive(supabase, userId) {
  if (!userId) return null;
  const pacote = await pacoteDe(supabase, userId);
  if (!pacote) return null;
  const objetos = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.storage.from(BUCKET).list(String(userId), { limit: 1000, offset });
    if (error) return null;
    // Pasta vem com id null; arquivo tem id e metadata.
    objetos.push(...(data || []).filter((o) => o && o.id !== null));
    if (!data || data.length < 1000) break;
  }
  const itens = await lerTudo(() => supabase.from('dados_itens').select('arquivo_url')
    .eq('user_id', userId).not('arquivo_url', 'is', null));
  // Anexos da Agenda (219) contam na mesma cota. Sem a tabela, conta só o Drive.
  const anexos = await lerTudo(() => supabase.from('compromisso_anexos').select('path').eq('user_id', userId).eq('pronto', true)).catch(() => null);
  // Arquivos de tarefa e subtarefa (223), idem.
  const deTarefa = await lerTudo(() => supabase.from('tarefa_anexos').select('path').eq('user_id', userId).eq('pronto', true)).catch(() => null);
  // Fotos do Mapa dos sonhos (255): a grande e a pequena, idem.
  const doMapa = await lerTudo(() => supabase.from('mapa_sonhos_fotos').select('path, path_mini').eq('user_id', userId).eq('pronto', true)).catch(() => null);
  const usados = itens ? new Set([...itens.map((i) => i.arquivo_url), ...(anexos || []).map((a) => a.path), ...(deTarefa || []).map((a) => a.path),
    ...(doMapa || []).flatMap((f) => [f.path, f.path_mini])]) : null;
  return { ...somarUso(userId, objetos, usados), limite: limiteCom(pacote.gb), gbExtra: pacote.gb, vende: pacote.pronto };
}

/** Os arquivos dos itens de uma pasta (quadro) ou subpasta (seção). */
async function arquivosDe(supabase, userId, { quadroId = null, secaoId = null }) {
  let secoes = secaoId ? [secaoId] : [];
  if (quadroId) {
    const s = await lerTudo(() => supabase.from('dados_secoes').select('id').eq('user_id', userId).eq('quadro_id', quadroId));
    if (!s) return null;
    secoes = s.map((x) => x.id);
  }
  if (!secoes.length) return [];
  const itens = await lerTudo(() => supabase.from('dados_itens').select('arquivo_url')
    .eq('user_id', userId).in('secao_id', secoes).not('arquivo_url', 'is', null));
  if (!itens) return null;
  return itens.map((i) => i.arquivo_url).filter((p) => caminhoDaPessoa(userId, p));
}

/** Apaga arquivos do storage — só os da pasta da pessoa. Falha não derruba nada. */
async function apagarArquivos(supabase, userId, caminhos) {
  let meus = [...new Set((caminhos || []).filter((p) => caminhoDaPessoa(userId, p)))];
  // Arquivo que veio da Agenda e ainda está num compromisso: sai do Drive, mas
  // continua lá até o prazo dele (services/anexosAgenda.js).
  const daAgenda = meus.filter((p) => p.startsWith(`${userId}/agenda-`));
  if (daAgenda.length) {
    const emUso = await lerTudo(() => supabase.from('compromisso_anexos').select('path').eq('user_id', userId).eq('pronto', true).not('compromisso_id', 'is', null));
    const fica = new Set(emUso ? emUso.map((a) => a.path) : daAgenda);
    meus = meus.filter((p) => !fica.has(p));
  }
  // Idem pro que veio de uma tarefa (services/anexosTarefa.js).
  const deTarefa = meus.filter((p) => p.startsWith(`${userId}/tarefa-`));
  if (deTarefa.length) {
    const emUso = await lerTudo(() => supabase.from('tarefa_anexos').select('path, tarefa_id, subtarefa_id').eq('user_id', userId).eq('pronto', true));
    const fica = new Set(emUso ? emUso.filter((a) => a.tarefa_id || a.subtarefa_id).map((a) => a.path) : deTarefa);
    meus = meus.filter((p) => !fica.has(p));
  }
  for (let i = 0; i < meus.length; i += 100) {
    try { await supabase.storage.from(BUCKET).remove(meus.slice(i, i + 100)); }
    catch (e) { console.warn('[drive] não apaguei arquivos do storage:', e.message); }
  }
  return meus.length;
}

module.exports = {
  BUCKET, COTA_BYTES, MAX_ARQUIVO, MAX_WHATSAPP, CARENCIA_MS,
  fmtMB, caminhoDaPessoa, somarUso, gbExtraEmVigor, limiteCom, decidirUpload, conferirEspaco, maximoPorArquivo, usoDoDrive, arquivosDe, apagarArquivos,
};
