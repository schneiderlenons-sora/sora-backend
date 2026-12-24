// =============================================================================
// DIVISÃO DA RENDA EM POTES (dez/2026, sugestão de cliente) — migration 234.
//
// A pessoa divide a renda do mês em potes ("50% gastos do mês, 15% viagem,
// 20% investimentos, 10% poupança, 5% imprevistos") e acompanha quanto usou de
// cada um. Mora na aba Limites, como "Pela renda".
//
// É SÓ UM PLANO POR CIMA DOS LANÇAMENTOS: não grava transação, não muda saldo,
// limite, fatura nem relatório.
//
// ── As regras (todas com eval em evals/divisaoRenda.eval.js) ──
//
// 1. RENDA DO MÊS. 'automatica' = receitas do mês (o MESMO número do resumo do
//    painel, `calcularResumo`) + as receitas fixas que AINDA VÊM no mês (a MESMA
//    conta dos Previstos, `previstosRestantesDoMes`). Somar as duas deixa a base
//    estável: quando o salário cai, ele sai do "ainda vem" e entra nas receitas.
//    'fixa' = o valor que a pessoa digitou (renda que varia muito, ou quem
//    prefere planejar com um número redondo).
//
// 2. MODO. 'pct' = cada pote é uma porcentagem da renda e a soma TEM de dar
//    100% (é o pedido: "categoria de 100% do valor"). 'valor' = cada pote é um
//    valor fixo; pode sobrar renda sem pote, e a tela mostra quanto.
//    ⚠️ Um modo pro plano inteiro, não por pote: misturar R$ e % obrigaria a
//    decidir de onde sai a porcentagem (da renda? do que sobra dos fixos?) e
//    nenhuma das duas respostas é óbvia pra quem lê a tela.
//
// 3. QUAL POTE RECEBE CADA GASTO. O nome mais ESPECÍFICO vence: um gasto em
//    "Viagem" vai pro pote que tem "Viagem"; se nenhum tiver, vai pro pote que
//    tem a categoria-mãe ("Lazer"); se nenhum tiver, vai pro pote marcado como
//    "recebe o resto"; se não houver, fica "fora dos potes" (a tela mostra).
//    É o caso do próprio pedido: "Viagem" num pote e o resto do "Lazer" nos
//    gastos do mês.
//    ⚠️ Uma categoria em DOIS potes é recusada ao salvar: o gasto contaria duas
//    vezes e a soma dos potes passaria do total gasto.
//
// 4. POTE DE GUARDAR. "Investimentos" e "Metas" são as categorias que a Sora
//    grava nos aportes (routes/investimentos.js e routes/metas.js), então um
//    pote de guardar mede o aporte sem nada novo. Pra ele, "usado" é quanto já
//    guardou — a barra enche, e encher é bom.
//
// 5. ALERTA. Pote de GASTO avisa no WhatsApp aos 80% e aos 100%, uma vez por
//    nível, por pote, por mês. Usa o modelo `limite_atingido` (já aprovado).
// =============================================================================
const { limpaCat } = require('./limites');

const cent = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MAX_POTES = 12;
const MAX_CATEGORIAS = 60;
const NIVEIS_ALERTA = [80, 100];

// ── Validação do que a tela manda ───────────────────────────────────────────

/**
 * Limpa e confere o plano. Devolve `{ plano }` ou `{ erro }` (texto pra
 * mostrar ao cliente, sem jargão).
 */
function limparPlano(corpo) {
  const b = corpo || {};
  const modo = b.modo === 'valor' ? 'valor' : 'pct';
  const base = b.base === 'fixa' ? 'fixa' : 'automatica';
  const rendaFixa = b.renda_fixa == null || b.renda_fixa === '' ? null : Number(b.renda_fixa);
  if (base === 'fixa' && !(Number.isFinite(rendaFixa) && rendaFixa > 0)) {
    return { erro: 'Digite a renda do mês para usar um valor fixo.' };
  }
  if (rendaFixa != null && !(Number.isFinite(rendaFixa) && rendaFixa >= 0 && rendaFixa < 1e10)) {
    return { erro: 'A renda digitada não é um valor válido.' };
  }

  const lista = Array.isArray(b.potes) ? b.potes : null;
  if (!lista || !lista.length) return { erro: 'Crie pelo menos um pote.' };
  if (lista.length > MAX_POTES) return { erro: `O plano aceita até ${MAX_POTES} potes.` };

  const ids = new Set();
  const donoDaCategoria = new Map(); // limpaCat(nome) -> nome do pote
  let potesResto = 0;
  const potes = [];
  for (let i = 0; i < lista.length; i++) {
    const p = lista[i] || {};
    const nome = String(p.nome || '').trim().slice(0, 40);
    if (!nome) return { erro: `Dê um nome ao pote ${i + 1}.` };
    let id = String(p.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || ids.has(id)) id = `p${Date.now().toString(36)}${i}`;
    ids.add(id);

    const tipo = p.tipo === 'guardar' ? 'guardar' : 'gasto';
    const valor = Number(p.valor);
    if (!Number.isFinite(valor) || valor < 0) return { erro: `O valor do pote "${nome}" não é válido.` };
    if (modo === 'pct' && valor > 100) return { erro: `O pote "${nome}" passa de 100%.` };
    if (modo === 'valor' && valor >= 1e10) return { erro: `O valor do pote "${nome}" não é válido.` };

    const resto = p.resto === true && tipo === 'gasto';
    if (resto) potesResto++;

    const categorias = [];
    const vistas = new Set();
    for (const c of Array.isArray(p.categorias) ? p.categorias : []) {
      const txt = String(c || '').trim().slice(0, 60);
      const k = limpaCat(txt);
      if (!k || vistas.has(k)) continue;
      vistas.add(k);
      if (donoDaCategoria.has(k)) {
        return { erro: `"${txt}" está em dois potes ("${donoDaCategoria.get(k)}" e "${nome}"). Deixe em um só.` };
      }
      donoDaCategoria.set(k, nome);
      categorias.push(txt);
    }
    if (categorias.length > MAX_CATEGORIAS) return { erro: `O pote "${nome}" tem categorias demais.` };

    potes.push({
      id, nome, tipo, valor: modo === 'pct' ? Math.round(valor * 100) / 100 : cent(valor), categorias, resto,
      cor: /^#[0-9a-fA-F]{6}$/.test(String(p.cor || '')) ? String(p.cor) : null,
      icone: /^[a-z-]{2,24}$/.test(String(p.icone || '')) ? String(p.icone) : null,
    });
  }
  if (potesResto > 1) return { erro: 'Só um pote pode receber o resto dos gastos.' };

  const soma = potes.reduce((s, p) => s + p.valor, 0);
  if (modo === 'pct' && Math.abs(soma - 100) > 0.001) {
    const dif = Math.round((100 - soma) * 100) / 100;
    return { erro: dif > 0 ? `Faltam ${fmtPct(dif)} para fechar 100%.` : `A soma passou ${fmtPct(-dif)} de 100%.` };
  }
  if (modo === 'valor' && soma <= 0) return { erro: 'Coloque um valor em pelo menos um pote.' };

  return {
    plano: {
      modo, base, renda_fixa: rendaFixa == null ? null : cent(rendaFixa), potes,
      alerta_ativo: b.alerta_ativo !== false,
    },
  };
}

const fmtPct = (n) => `${String(Math.round(n * 100) / 100).replace('.', ',')}%`;

// ── Cálculo ─────────────────────────────────────────────────────────────────

/** Quanto o pote recebe da renda. */
function valorPlanejado(pote, modo, renda) {
  return modo === 'valor' ? cent(pote.valor) : cent((Number(renda) || 0) * (Number(pote.valor) || 0) / 100);
}

/**
 * Reparte os gastos do mês pelos potes (regra 3 do cabeçalho).
 * `gastos`: [{ categoria, total | valor }] · `cats`: [{ id, nome, parent_id }].
 */
function distribuirGastos({ potes, gastos, cats }) {
  const exato = new Map();
  let idResto = null;
  for (const p of potes || []) {
    for (const c of p.categorias || []) exato.set(limpaCat(c), p.id);
    if (p.resto) idResto = p.id;
  }
  const porId = new Map((cats || []).map((c) => [c.id, c]));
  const pai = new Map();
  for (const c of cats || []) {
    const mae = c.parent_id ? porId.get(c.parent_id) : null;
    if (mae) pai.set(limpaCat(c.nome), limpaCat(mae.nome));
  }

  const usado = {};
  const detalhe = {}; // id -> Map(categoria -> total)
  const fora = new Map();
  for (const g of gastos || []) {
    const v = Number(g.total ?? g.valor) || 0;
    if (!v) continue;
    const nome = String(g.categoria || 'Outros');
    const k = limpaCat(nome);
    const id = exato.get(k) ?? (pai.has(k) ? exato.get(pai.get(k)) : undefined) ?? idResto;
    if (!id) { fora.set(nome, (fora.get(nome) || 0) + v); continue; }
    usado[id] = (usado[id] || 0) + v;
    const d = detalhe[id] || (detalhe[id] = new Map());
    d.set(nome, (d.get(nome) || 0) + v);
  }
  const ordenar = (m) => [...m.entries()].map(([categoria, total]) => ({ categoria, total: cent(total) }))
    .sort((a, b) => b.total - a.total);
  return {
    usado: Object.fromEntries(Object.entries(usado).map(([k, v]) => [k, cent(v)])),
    detalhe: Object.fromEntries(Object.entries(detalhe).map(([k, m]) => [k, ordenar(m)])),
    fora: { total: cent([...fora.values()].reduce((s, v) => s + v, 0)), categorias: ordenar(fora) },
  };
}

/**
 * O plano com os números do mês. `renda`: { receitas, aReceber, aproximado }.
 */
function montarDivisao({ plano, renda, gastos, cats }) {
  const receitas = cent(renda?.receitas);
  const aReceber = cent(renda?.aReceber);
  const base = plano.base === 'fixa' ? cent(plano.renda_fixa) : cent(receitas + aReceber);
  const dist = distribuirGastos({ potes: plano.potes, gastos, cats });

  const potes = plano.potes.map((p) => {
    const planejado = valorPlanejado(p, plano.modo, base);
    const usado = dist.usado[p.id] || 0;
    return {
      ...p,
      planejado,
      pct_renda: base > 0 ? Math.round((planejado / base) * 10000) / 100 : (plano.modo === 'pct' ? p.valor : 0),
      usado,
      pct_usado: planejado > 0 ? Math.round((usado / planejado) * 1000) / 10 : (usado > 0 ? 100 : 0),
      restante: cent(planejado - usado),
      detalhe: dist.detalhe[p.id] || [],
    };
  });
  const distribuido = cent(potes.reduce((s, p) => s + p.planejado, 0));
  return {
    modo: plano.modo,
    base: plano.base,
    renda_fixa: plano.renda_fixa,
    alerta_ativo: plano.alerta_ativo !== false,
    renda: { valor: base, receitas, a_receber: aReceber, aproximado: !!renda?.aproximado },
    potes,
    distribuido,
    sem_pote: cent(base - distribuido),
    fora: dist.fora,
  };
}

/** Os níveis (80, 100) que o pote alcançou e ainda não foram avisados. */
function nivelParaAvisar(pote, jaAvisado) {
  if (pote.tipo !== 'gasto' || !(pote.planejado > 0)) return null;
  const pct = (pote.usado / pote.planejado) * 100;
  const alcancado = NIVEIS_ALERTA.filter((n) => pct >= n).pop();
  if (!alcancado) return null;
  return alcancado > (Number(jaAvisado) || 0) ? alcancado : null;
}

// ── Leitura (I/O) ───────────────────────────────────────────────────────────

const hojeSP = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

/** A linha do grupo, ou null. `{ error }` só quando a tabela não existe. */
async function lerPlano(grupoId) {
  const supabase = require('../db/supabase');
  const { data, error } = await supabase.from('divisao_renda').select('*').eq('grupo_id', grupoId).maybeSingle();
  if (error) return { error };
  return { data: data || null };
}

/**
 * Receitas fixas que AINDA VÊM no mês corrente — a mesma conta dos Previstos.
 * Fora do mês corrente não há "ainda vem": devolve 0.
 */
async function aReceberNoMes(grupoId, mes, agora = new Date()) {
  if (mes !== hojeSP().slice(0, 7)) return { aReceber: 0, aproximado: false };
  const { lerRecorrenciasAtivas } = require('./widgetResumo');
  const { previstosRestantesDoMes, itensDoSaldoProjetado, calcularSaldoProjetado } = require('./aindaVemMes');
  const recorrencias = (await lerRecorrenciasAtivas(grupoId, mes)).filter((r) => r.tipo === 'Recebimento');
  const restantes = previstosRestantesDoMes({ recorrencias, dividas: [], faturas: [], agora });
  const proj = calcularSaldoProjetado([], itensDoSaldoProjetado(restantes, []), [], agora);
  return { aReceber: proj.aReceber, aproximado: proj.aproximado };
}

/** O plano + os números do mês (o que a aba mostra). null = sem plano. */
/** Categorias que a Sora grava nos aportes (espelho de CATEGORIAS_APORTE na tela). */
const CATEGORIAS_APORTE = ['Investimentos', 'Metas'];

/**
 * Aportes do mês que o RESUMO não conta: saída marcada como transferência em
 * Investimentos / Metas (ou subcategoria delas).
 *
 * ⚠️ Relato do Fabricio (24/12/2026): o aporte passou a sair como
 * transferência (não infla a despesa do mês, igual ao resgate). Sem isto, ele
 * SUMIRIA do pote de guardar, que lia só `por_categoria` do resumo. Os aportes
 * vindos do banco (aplicação RDB, poupança) já eram transferência e nunca
 * entravam no pote: passam a entrar.
 * Só essas categorias: o pote "recebe o resto" não pode engolir Pix pra si
 * mesmo nem pagamento de fatura.
 *
 * @param {object[]} rows  linhas do mês { tipo, categoria, valor, transferencia, ignorar_em }
 * @param {object[]} cats  [{ id, nome, parent_id }]
 * @returns {{ categoria: string, total: number }[]}
 */
function aportesForaDoResumo(rows, cats) {
  const alvo = new Set(CATEGORIAS_APORTE.map(limpaCat));
  const porId = new Map((cats || []).map((c) => [c.id, c]));
  for (const c of cats || []) {
    const mae = c.parent_id ? porId.get(c.parent_id) : null;
    if (mae && alvo.has(limpaCat(mae.nome))) alvo.add(limpaCat(c.nome));
  }
  const soma = new Map();
  for (const r of rows || []) {
    if (!r || r.tipo !== 'Gasto' || r.transferencia !== true || r.ignorar_em) continue;
    const nome = String(r.categoria || '');
    if (!alvo.has(limpaCat(nome))) continue;
    soma.set(nome, (soma.get(nome) || 0) + (Number(r.valor) || 0));
  }
  return [...soma.entries()].map(([categoria, total]) => ({ categoria, total: cent(total) }));
}

async function lerAportesDoMes(supabase, grupoId, mes) {
  const [y, m] = mes.split('-').map(Number);
  const prox = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  let q = supabase.from('transacoes')
    .select('tipo, categoria, valor, transferencia, ignorar_em')
    .eq('grupo_id', grupoId).eq('tipo', 'Gasto').eq('transferencia', true)
    .gte('data', `${mes}-01`).lt('data', prox);
  q = await require('./arquivadas').filtrar(q, {});
  const { data, error } = await q;
  // Tolerante: falhar aqui não pode derrubar a divisão inteira — o pote de
  // guardar só fica sem os aportes, como era antes.
  if (error) { console.warn('[divisão] aportes do mês:', error.message); return []; }
  return data || [];
}

async function divisaoDoMes(grupoId, mes) {
  const supabase = require('../db/supabase');
  const { calcularResumo } = require('./resumoTransacoes');
  const lido = await lerPlano(grupoId);
  if (lido.error) return { error: lido.error };
  if (!lido.data) return { data: null };
  const plano = lido.data;

  const [resumo, falta, cats, aportes] = await Promise.all([
    calcularResumo({ grupoId, mes }),
    plano.base === 'fixa' ? { aReceber: 0, aproximado: false } : aReceberNoMes(grupoId, mes),
    supabase.from('categorias').select('id, nome, parent_id').eq('grupo_id', grupoId),
    lerAportesDoMes(supabase, grupoId, mes),
  ]);
  if (cats.error) return { error: cats.error };
  return {
    data: montarDivisao({
      plano: { ...plano, potes: Array.isArray(plano.potes) ? plano.potes : [] },
      renda: { receitas: resumo?.receitas || 0, aReceber: falta.aReceber, aproximado: falta.aproximado },
      // Linhas disjuntas: o resumo só tem as que NÃO são transferência.
      gastos: [...(resumo?.por_categoria || []), ...aportesForaDoResumo(aportes, cats.data || [])],
      cats: cats.data || [],
    }),
  };
}

// ── Alerta no WhatsApp ──────────────────────────────────────────────────────

// ⚠️ CACHE DE "NÃO TEM PLANO" (10 min). O alerta roda em TODO lançamento de
// TODO grupo, e quase ninguém tem plano: sem isto seria uma ida a mais ao banco
// por gasto lançado (o custo do Supabase é o NÚMERO de idas). Salvar ou apagar
// o plano limpa a entrada (`esquecerCache`), então quem acabou de criar o plano
// é avisado já no próximo gasto.
const SEM_PLANO = new Map();
function esquecerCache(grupoId) { SEM_PLANO.delete(grupoId); }

/**
 * Chamado pelo `verificarLimite` (os três caminhos de entrada de gasto).
 * Tolerante: sem a 234, sem plano ou com o alerta desligado, sai calado.
 *
 * ⚠️ USA O MESMO `divisaoDoMes` DA TELA. Somar os gastos por conta própria
 * aqui (como o alerta de limite fazia antes) abriria a divergência "zap ×
 * painel": avisar 100% de um pote que a aba mostra em 90%.
 */
async function verificarPotes({ grupoId, phone, mesRef, moeda, avisarGrupo, templateLimite, brl }) {
  const supabase = require('../db/supabase');
  if (SEM_PLANO.has(grupoId) && SEM_PLANO.get(grupoId) > Date.now()) return;
  const lido = await lerPlano(grupoId);
  if (!lido.error && !lido.data) SEM_PLANO.set(grupoId, Date.now() + 10 * 60 * 1000);
  if (lido.error || !lido.data) return;
  const plano = lido.data;
  if (plano.alerta_ativo === false) return;
  if (!(plano.potes || []).some((p) => p.tipo !== 'guardar')) return;

  const r = await divisaoDoMes(grupoId, mesRef);
  const div = r.data;
  // Sem renda não há pote pra medir: avisar "100%" de um pote de R$ 0 seria susto falso.
  if (r.error || !div || !(div.renda.valor > 0)) return;

  const enviados = plano.alertas_enviados || {};
  const doMes = { ...(enviados[mesRef] || {}) };
  let mudou = false;
  for (const p of div.potes) {
    const nivel = nivelParaAvisar(p, doMes[p.id]);
    if (!nivel) continue;
    const pct = (p.usado / p.planejado) * 100;
    const alvo = `${String(p.nome).replace(/\p{Extended_Pictographic}/gu, '').trim()} (divisão da renda)`;
    const ok = await avisarGrupo(grupoId, phone,
      `⚠️ *Pote ${p.nome}*: os gastos chegaram a *${pct.toFixed(0)}%* do que você separou da renda.\n` +
      `Separado: ${brl(p.planejado, moeda)} | Gasto: ${brl(p.usado, moeda)}`,
      (nome, seed) => templateLimite(nome, alvo, pct, p.usado, p.planejado, seed, moeda));
    // Só marca se saiu de verdade: senão o aviso morre num envio que falhou.
    if (ok) { doMes[p.id] = nivel; mudou = true; }
  }
  if (!mudou) return;
  // Guarda só o mês corrente: o jsonb não cresce pra sempre.
  const { error } = await supabase.from('divisao_renda')
    .update({ alertas_enviados: { [mesRef]: doMes } }).eq('grupo_id', grupoId);
  if (error) console.warn('[divisao renda] flag alerta:', error.message);
}

module.exports = {
  limparPlano, valorPlanejado, distribuirGastos, montarDivisao, nivelParaAvisar,
  lerPlano, aReceberNoMes, divisaoDoMes, verificarPotes, esquecerCache, MAX_POTES, NIVEIS_ALERTA,
  aportesForaDoResumo, CATEGORIAS_APORTE,
};
