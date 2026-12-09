/**
 * METAS DE VIDA (Grow) — regra pura, sem banco. Migration 221.
 *
 * Sugestão da Tatiane (25/11/2026): "as metas podiam ir além de guardar
 * dinheiro: 300 dias de treino vinculado a um hábito, emagrecer 10 kg…".
 *
 * Três tipos, e o progresso de dois deles SAI DO QUE A PESSOA JÁ REGISTRA:
 *   habito   → dias em que o hábito foi marcado desde `inicio` (até hoje).
 *   peso     → de `peso_inicial` até `alvo` (kg), pelo último registro de peso.
 *              Perder ou ganhar = o lado em que o alvo fica.
 *   contagem → `atual`, somado à mão (livros, km…). `base` = o que já tinha
 *              ao criar: conta no total, mas NÃO no ritmo.
 *
 * ⚠️ O cálculo mora só aqui (o painel recebe o progresso pronto): não há porte
 * no frontend pra divergir. Eval: `npm run eval:meta-vida`.
 *
 * ⚠️ Sem conselho de saúde: o ritmo do peso só descreve o que já aconteceu
 * ("0,5 kg por semana"), nunca diz se é rápido ou lento demais.
 */

const TIPOS = ['habito', 'peso', 'contagem'];
const MAX_VALOR = 999999;
const MAX_HABITO = 10000;
const DATA_MIN = '2000-01-01';
const DIAS_PRA_RITMO = 7;        // antes de uma semana, o ritmo é chute
const DIAS_PRA_RITMO_PESO = 14;  // peso oscila de um dia pro outro
const MAX_SERIE = 60;

const pad = (n) => String(n).padStart(2, '0');

function hojeSP(agora = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(agora).reduce((o, x) => (o[x.type] = x.value, o), {});
  return `${p.year}-${p.month}-${p.day}`;
}

function dataValida(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Dias de `a` até `b` (b − a). Datas ISO. */
function diasEntre(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

function somarDias(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/** "10,5" / "10.5" / 10.5 → 10.5. Vazio ou lixo → NaN (nunca zero). */
function lerNumero(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v !== 'string') return NaN;
  const s = v.trim().replace(/\s/g, '');
  if (!s || !/^\d+([.,]\d+)?$/.test(s)) return NaN;
  return Number(s.replace(',', '.'));
}

const arred = (n, casas = 2) => Math.round(n * 10 ** casas) / 10 ** casas;

/**
 * Valida o que chega do painel. `meta` = o objeto inteiro (na edição, o que já
 * existe + o que mudou). Devolve `{ erro }` ou `{ campos }` prontos pro banco.
 */
function validarMeta(meta = {}, { hoje = hojeSP(), criando = true, podePeso = true } = {}) {
  const tipo = meta.tipo;
  if (!TIPOS.includes(tipo)) return { erro: 'Escolha o tipo da meta.' };
  if (tipo === 'peso' && criando && !podePeso) return { erro: 'Meta de peso faz parte da Saúde, nos planos Premium e Platinum.' };

  const titulo = String(meta.titulo ?? '').trim().replace(/\s+/g, ' ');
  if (!titulo) return { erro: 'Dê um nome pra meta.' };
  if (titulo.length > 80) return { erro: 'O nome pode ter até 80 letras.' };

  const alvo = lerNumero(meta.alvo);
  const campos = { tipo, titulo };

  if (tipo === 'habito') {
    if (!meta.habito_id && criando) return { erro: 'Escolha o hábito que conta pra meta.' };
    if (!Number.isInteger(alvo) || alvo < 1 || alvo > MAX_HABITO) return { erro: `Quantas vezes? Use um número inteiro de 1 a ${MAX_HABITO}.` };
    campos.alvo = alvo;
    campos.habito_id = meta.habito_id || null;
    campos.unidade = null;
    campos.peso_inicial = null;
  } else if (tipo === 'peso') {
    const ini = lerNumero(meta.peso_inicial);
    if (!(ini >= 1 && ini < 600)) return { erro: 'Informe o seu peso de hoje, em kg.' };
    if (!(alvo >= 1 && alvo < 600)) return { erro: 'Informe o peso que você quer alcançar, em kg.' };
    const dif = Math.abs(arred(ini, 1) - arred(alvo, 1));
    if (dif < 0.1) return { erro: 'O peso da meta precisa ser diferente do de hoje.' };
    if (dif > 300) return { erro: 'Confira os pesos: a diferença ficou grande demais.' };
    campos.alvo = arred(alvo, 1);
    campos.peso_inicial = arred(ini, 1);
    campos.unidade = 'kg';
    campos.habito_id = null;
  } else {
    if (!(alvo > 0 && alvo <= MAX_VALOR)) return { erro: 'Qual é o número a alcançar? Use um valor maior que zero.' };
    const unidade = String(meta.unidade ?? '').trim().replace(/\s+/g, ' ');
    if (unidade.length > 20) return { erro: 'A unidade pode ter até 20 letras (ex.: livros, km).' };
    campos.alvo = arred(alvo);
    campos.unidade = unidade || null;
    campos.habito_id = null;
    campos.peso_inicial = null;
    if (criando) {
      const ja = meta.atual === undefined || meta.atual === null || meta.atual === '' ? 0 : lerNumero(meta.atual);
      if (!(ja >= 0 && ja <= MAX_VALOR)) return { erro: 'O quanto você já tem precisa ser um número (ou zero).' };
      campos.atual = arred(ja);
      campos.base = arred(ja);
    }
  }

  const inicio = meta.inicio || hoje;
  if (!dataValida(inicio) || inicio < DATA_MIN) return { erro: 'Data de início inválida.' };
  if (inicio > somarDias(hoje, 366)) return { erro: 'A meta precisa começar em até um ano.' };
  campos.inicio = inicio;

  const prazo = meta.prazo || null;
  if (prazo) {
    if (!dataValida(prazo)) return { erro: 'Prazo inválido.' };
    if (prazo < inicio) return { erro: 'O prazo precisa ser depois do início.' };
    if (criando && prazo < hoje) return { erro: 'O prazo precisa ser hoje ou depois.' };
    if (prazo > somarDias(hoje, 365 * 30)) return { erro: 'Prazo longe demais.' };
  }
  campos.prazo = prazo;

  const icone = meta.icone == null ? null : String(meta.icone).trim();
  campos.icone = icone && [...icone].length <= 4 ? icone : null;
  campos.cor = typeof meta.cor === 'string' && /^#[0-9a-f]{6}$/i.test(meta.cor) ? meta.cor.toLowerCase() : null;
  return { campos };
}

/** Soma (ou tira) da contagem. Nunca abaixo de zero. */
function aplicarDelta(atual, delta) {
  const txt = typeof delta === 'string' ? delta.trim() : null;
  const neg = txt !== null && txt.startsWith('-');
  const d = txt !== null ? (neg ? -1 : 1) * lerNumero(neg ? txt.slice(1) : txt) : lerNumero(delta);
  if (!Number.isFinite(d) || d === 0 || Math.abs(d) > MAX_VALOR) return { erro: 'Quanto somar?' };
  const v = arred(Math.max(0, Math.min(MAX_VALOR, Number(atual || 0) + d)));
  return { atual: v };
}

/**
 * O ritmo até aqui e quando chega lá. `feitoNoPeriodo` = o que a pessoa fez
 * DESDE o início (sem a base); `dias` = dias corridos que contam.
 */
function ritmo({ faltam, feitoNoPeriodo, dias, minimoDias, hoje, prazo, atingida, ancora = hoje }) {
  const r = { porSemana: null, previsao: null, precisaPorSemana: null, diasAtePrazo: null, status: null };
  if (atingida) return r;
  if (dias >= minimoDias && feitoNoPeriodo > 0) {
    const porDia = feitoNoPeriodo / dias;
    r.porSemana = arred(porDia * 7, 1);
    r.previsao = somarDias(ancora, Math.max(1, Math.ceil(faltam / porDia)));
    if (r.previsao <= hoje) r.previsao = somarDias(hoje, 1); // ainda não chegou: hoje não é previsão
  }
  if (prazo) {
    r.diasAtePrazo = diasEntre(hoje, prazo);
    if (r.diasAtePrazo < 0) { r.status = 'prazo_passou'; return r; }
    r.precisaPorSemana = arred(faltam / (r.diasAtePrazo + 1) * 7, 1);
    if (r.previsao) r.status = r.previsao <= prazo ? 'no_ritmo' : 'atrasada';
  }
  return r;
}

/**
 * Progresso pronto pro card.
 * ctx.habito: { feitos, feitoHoje, existe, intervalo_dias } (tipo hábito)
 * ctx.pesos:  [{ data, peso_kg }] em ordem de data, desde o início (tipo peso)
 * ctx.ultimoPeso: { data, peso_kg } | null — o mais recente de todos
 */
function calcularProgresso(meta, ctx = {}, hoje = hojeSP()) {
  const inicio = meta.inicio || hoje;
  const comecou = inicio <= hoje;
  const diasCorridos = comecou ? diasEntre(inicio, hoje) + 1 : 0;
  const prazo = meta.prazo || null;
  const out = { tipo: meta.tipo, comecou, diasCorridos };

  if (meta.tipo === 'peso') {
    const ini = Number(meta.peso_inicial);
    const alvoKg = Number(meta.alvo);
    const perder = alvoKg < ini;
    // Registro de ANTES do início não é o peso atual: a meta partiu de `peso_inicial`.
    const ult = ctx.ultimoPeso && Number(ctx.ultimoPeso.peso_kg) > 0 && ctx.ultimoPeso.data >= inicio ? ctx.ultimoPeso : null;
    const atualKg = ult ? Number(ult.peso_kg) : ini;
    const total = arred(Math.abs(ini - alvoKg), 1);
    const feito = arred((ini - atualKg) * (perder ? 1 : -1), 1);
    const atingida = perder ? atualKg <= alvoKg : atualKg >= alvoKg;
    const faltam = atingida ? 0 : arred(Math.max(total - feito, 0), 1);
    const pts = (ctx.pesos || []).filter((p) => p.data >= inicio && p.data <= hoje && Number(p.peso_kg) > 0);
    const ultimoNoPeriodo = pts.length ? pts[pts.length - 1] : null;
    const diasPeso = ultimoNoPeriodo ? diasEntre(inicio, ultimoNoPeriodo.data) : 0;
    // O gráfico parte do peso do início; um registro NO dia do início o substitui.
    const serie = pts.map((p) => ({ data: p.data, v: Number(p.peso_kg) }));
    if (!serie.length || serie[0].data !== inicio) serie.unshift({ data: inicio, v: ini });
    Object.assign(out, {
      direcao: perder ? 'perder' : 'ganhar',
      pesoInicial: ini, pesoAlvo: alvoKg, pesoAtual: atualKg, pesoData: ult ? ult.data : null,
      atual: feito, alvo: total, faltam, atingida,
      pct: atingida ? 100 : Math.max(0, Math.min(99, Math.floor((feito / total) * 100))),
      serie: serie.slice(-MAX_SERIE),
      ritmo: ritmo({
        faltam, feitoNoPeriodo: feito, dias: diasPeso, minimoDias: DIAS_PRA_RITMO_PESO,
        hoje, prazo, atingida, ancora: ultimoNoPeriodo ? ultimoNoPeriodo.data : hoje,
      }),
    });
    return out;
  }

  let atual; let feitoNoPeriodo;
  if (meta.tipo === 'habito') {
    const h = ctx.habito || {};
    atual = Math.max(0, Number(h.feitos) || 0);
    feitoNoPeriodo = atual;
    out.habitoExiste = h.existe !== false && !!meta.habito_id;
    out.feitoHoje = !!h.feitoHoje;
    out.porVezes = Number(h.intervalo_dias) > 1;
    out.unidade = out.porVezes ? (atual === 1 ? 'vez' : 'vezes') : (atual === 1 ? 'dia' : 'dias');
  } else {
    atual = Math.max(0, Number(meta.atual) || 0);
    feitoNoPeriodo = Math.max(0, atual - (Number(meta.base) || 0));
    out.unidade = meta.unidade || null;
  }
  const alvo = Number(meta.alvo);
  const atingida = atual >= alvo;
  const faltam = atingida ? 0 : arred(alvo - atual);
  Object.assign(out, {
    atual: arred(atual), alvo, faltam, atingida,
    pct: atingida ? 100 : Math.max(0, Math.min(99, Math.floor((atual / alvo) * 100))),
    ritmo: ritmo({ faltam, feitoNoPeriodo, dias: diasCorridos, minimoDias: DIAS_PRA_RITMO, hoje, prazo, atingida }),
  });
  // Hábito de todo dia não passa de 7 por semana: avisar em vez de prometer.
  if (meta.tipo === 'habito' && out.ritmo.precisaPorSemana != null && !out.porVezes) {
    out.ritmo.impossivel = out.ritmo.precisaPorSemana > 7;
  }
  return out;
}

/** A tabela (221) ainda não existe? */
function tabelaFaltando(error) {
  if (!error) return false;
  const c = String(error.code || '');
  return c === '42P01' || c === 'PGRST205' || /metas_vida/.test(String(error.message || '')) && /does not exist|schema cache|not find/i.test(String(error.message || ''));
}

module.exports = {
  TIPOS, MAX_HABITO, hojeSP, dataValida, diasEntre, somarDias, lerNumero,
  validarMeta, aplicarDelta, calcularProgresso, ritmo, tabelaFaltando,
};
