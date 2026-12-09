// =============================================================================
// HÁBITO "A CADA X DIAS" (migration 220) — regra pura + a leitura do histórico.
// ⚠️ Porte fiel em sora-frontend/lib/habito-intervalo.ts (eval compara os dois).
//
// Regra:
//  • a próxima vez = última vez feita + X dias (ou `intervalo_inicio`, se nunca);
//  • chegou o dia e não fez: continua na lista de hoje até fazer;
//  • fez antes da hora: conta, e a próxima parte desse dia;
//  • dia passado sem marcar não vira falha: só conta no dia em que foi feito;
//  • sequência conta VEZES, com folga de 20% do intervalo (mínimo 1 dia).
// Hábito sem `intervalo_dias` segue os dias da semana, exatamente como antes.
// =============================================================================
const MIN_INTERVALO = 2;
const MAX_INTERVALO = 365;
const TODOS_OS_DIAS = [1, 2, 3, 4, 5, 6, 7];

const somaDias = (dia, n) => {
  const [Y, M, D] = String(dia).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(Y, M - 1, D + n)).toISOString().slice(0, 10);
};
const diasEntre = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
/** 1 = segunda … 7 = domingo. */
const diaDaSemana = (dia) => new Date(`${dia}T00:00:00Z`).getUTCDay() || 7;

const intervaloValido = (n) => Number.isInteger(n) && n >= MIN_INTERVALO && n <= MAX_INTERVALO;
const porIntervalo = (h) => intervaloValido(h?.intervalo_dias);

/** Dias em que o hábito foi feito, em ordem: os registros da tela + os antigos. */
function feitosDe(h, registros) {
  const s = new Set(h.feitos_antes || []);
  for (const r of registros || []) if (r.habito_id === h.id && r.concluido) s.add(r.data);
  return [...s].sort();
}

/** Próxima data, olhando só o que foi feito ANTES de `antesDe`. */
function proximaData(h, feitos, antesDe) {
  const desde = h.intervalo_desde || '';
  const validos = feitos.filter((d) => d < antesDe && d >= desde);
  if (validos.length) return somaDias(validos[validos.length - 1], h.intervalo_dias);
  return h.intervalo_inicio || String(h.created_at || '2000-01-01').slice(0, 10);
}

/** O hábito está na lista de `dia`? */
function ehDoDia(h, feitos, dia) {
  if (!porIntervalo(h)) return (h.dias_semana || TODOS_OS_DIAS).includes(diaDaSemana(dia));
  return feitos.includes(dia) || proximaData(h, feitos, dia) <= dia;
}

/** O hábito entra na conta (feitos/total) de `dia`? */
function contaNoDia(h, feitos, dia, hoje) {
  if (!porIntervalo(h) || dia === hoje) return ehDoDia(h, feitos, dia);
  return feitos.includes(dia);
}

const limiteDaSequencia = (h) => h.intervalo_dias + Math.max(1, Math.round(h.intervalo_dias * 0.2));

/** Vezes seguidas, e o recorde. Marcar em dias colados não infla a conta. */
function sequencia(h, feitos, hoje) {
  const limite = limiteDaSequencia(h);
  const minimo = Math.ceil(h.intervalo_dias / 2);
  let atual = 0, maior = 0, anterior = null;
  for (const d of feitos) {
    if (d > hoje) break;
    const salto = anterior ? diasEntre(anterior, d) : null;
    if (salto === null || salto > limite) atual = 1;
    else if (salto >= minimo) atual += 1;
    maior = Math.max(maior, atual);
    anterior = d;
  }
  if (anterior && diasEntre(anterior, hoje) > limite) atual = 0;
  return { atual, maior };
}

/** Resumo de um período fechado [ini, fim): quantas vezes cabiam e se ficou em dia. */
function noPeriodo(h, feitos, ini, fim) {
  const n = feitos.filter((d) => d >= ini && d < fim).length;
  const devendo = proximaData(h, feitos, fim) < fim;
  return { feitos: n, possiveis: n + (devendo ? 1 : 0), emDia: !devendo };
}

// ─── WhatsApp: "novo hábito trocar o filtro a cada 15 dias" ──────────────────
const NUMEROS = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10,
  doze: 12, quinze: 15, vinte: 20, trinta: 30, quarenta: 40, sessenta: 60, noventa: 90,
};
const UNIDADES = [[/^dia/, 1], [/^semana/, 7], [/^m[eê]s/, 30], [/^ano/, 365]];
const semAcento = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const UN = '(dias?|semanas?|m[eê]s(?:es)?|anos?)';
const RE_CADA = new RegExp(`[\\s,]+(?:(?:a\\s+)?cada\\s+(?:([\\p{L}\\d]+)\\s+)?${UN}|de\\s+([\\p{L}\\d]+)\\s+em\\s+([\\p{L}\\d]+)\\s+${UN})\\s*[.!]?$`, 'iu');
const RE_NOME = /[\s,]+(quinzenal(?:mente)?|mensal(?:mente)?)\s*[.!]?$/i;

/** Separa o nome e o intervalo. Sem intervalo entendido, o texto volta inteiro. */
function lerIntervalo(texto) {
  const t = String(texto || '').trim();
  if (/^(?:a\s+)?cada\s/i.test(t)) return { nome: t, intervalo: null }; // faltou o nome
  let m = t.match(RE_NOME);
  if (m && m.index > 0) return { nome: t.slice(0, m.index).trim(), intervalo: /^q/i.test(m[1]) ? 15 : 30 };
  m = t.match(RE_CADA);
  if (m && m.index > 0) {
    const bruto = semAcento(m[1] || m[3] || '1');
    if (m[3] && semAcento(m[3]) !== semAcento(m[4])) return { nome: t, intervalo: null };
    const n = /^\d+$/.test(bruto) ? Number(bruto) : NUMEROS[bruto];
    const un = UNIDADES.find(([re]) => re.test((m[2] || m[5]).toLowerCase()));
    const intervalo = n && un ? n * un[1] : null;
    if (intervaloValido(intervalo)) return { nome: t.slice(0, m.index).trim(), intervalo };
  }
  return { nome: t, intervalo: null };
}

/** "hoje", "amanhã", "em 5 dias", "atrasado há 3 dias". */
function quandoTexto(proxima, hoje) {
  const d = diasEntre(hoje, proxima);
  if (d === 0) return 'hoje';
  if (d === 1) return 'amanhã';
  if (d > 1) return `em ${d} dias`;
  return d === -1 ? 'atrasado há 1 dia' : `atrasado há ${-d} dias`;
}

// ─── Banco ───────────────────────────────────────────────────────────────────
const colunaFaltando = (error) => /intervalo_/.test(error?.message || '') && /column|schema cache/i.test(error?.message || '');

/**
 * Preenche `feitos_antes` (dias feitos antes de `antesDe`, até 60) nos hábitos
 * por intervalo. Sem nenhum, não consulta o banco. ⚠️ Lança no erro: com o
 * histórico vazio o hábito feito ontem apareceria como pendente hoje.
 */
async function comHistorico(supabase, habitos, antesDe) {
  const ids = (habitos || []).filter(porIntervalo).map((h) => h.id);
  if (!ids.length) return habitos || [];
  const { data, error } = await supabase.from('registros_habito')
    .select('habito_id, data').in('habito_id', ids).eq('concluido', true).lt('data', antesDe)
    .order('data', { ascending: false }).limit(1000);
  if (error) throw error;
  const porHabito = new Map();
  for (const r of data || []) {
    const l = porHabito.get(r.habito_id) || [];
    if (l.length < 60) l.push(r.data);
    porHabito.set(r.habito_id, l);
  }
  return habitos.map((h) => (porIntervalo(h) ? { ...h, feitos_antes: porHabito.get(h.id) || [] } : h));
}

module.exports = {
  MIN_INTERVALO, MAX_INTERVALO, somaDias, intervaloValido, porIntervalo, feitosDe, proximaData, ehDoDia, contaNoDia,
  sequencia, noPeriodo, lerIntervalo, quandoTexto, colunaFaltando, comHistorico,
};
