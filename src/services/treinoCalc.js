// =============================================================================
// Aba Treinos (migration 254, 30/12/2026) — a regra pura: volume, força
// estimada, recordes, "da última vez" e a limpeza do que o painel manda.
// eval: evals/treinoCalc.eval.js
//
// ⚠️ RECORDE SÓ COM HISTÓRICO. A primeira vez num exercício não é recorde
// (seria "recorde" em todo exercício da 1ª semana e a palavra perderia o
// valor). Um recorde por exercício por sessão: carga maior que a maior de
// antes; se a carga empatou, mais repetições na mesma carga máxima.
// =============================================================================

const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;

/** Força estimada (1 repetição máxima, fórmula de Epley). 0 sem carga/reps. */
function e1rm(carga, reps) {
  const c = Number(carga) || 0, r = Number(reps) || 0;
  if (c <= 0 || r <= 0) return 0;
  if (r === 1) return r1(c);
  return r1(c * (1 + Math.min(r, 30) / 30));
}

/** Σ carga × reps. Série sem carga (peso do corpo) entra com 0. */
function volume(series) {
  return r2((series || []).reduce((s, x) => s + (Number(x.carga) || 0) * (Number(x.reps) || 0), 0));
}

/** Melhor carga e, nela, o maior nº de reps; mais a maior força estimada. */
function melhorDe(series) {
  let cargaMax = 0, repsNaMax = 0, e1rmMax = 0;
  for (const s of series || []) {
    const c = Number(s.carga) || 0, r = Number(s.reps) || 0;
    if (r <= 0) continue;
    if (c > cargaMax) { cargaMax = c; repsNaMax = r; }
    else if (c === cargaMax && r > repsNaMax) repsNaMax = r;
    e1rmMax = Math.max(e1rmMax, e1rm(c, r));
  }
  return { cargaMax, repsNaMax, e1rmMax };
}

const agrupar = (series) => {
  const m = new Map();
  for (const s of series || []) {
    if (!s || !s.exercicio_ref) continue;
    if (!m.has(s.exercicio_ref)) m.set(s.exercicio_ref, []);
    m.get(s.exercicio_ref).push(s);
  }
  return m;
};

/** { ref: { cargaMax, repsNaMax, e1rmMax } } de todo o histórico. */
function recordesPorExercicio(historico) {
  const out = {};
  for (const [ref, ss] of agrupar(historico)) out[ref] = melhorDe(ss);
  return out;
}

/**
 * Recordes batidos na sessão nova contra o histórico ANTERIOR a ela.
 * @returns {{ exercicio_ref, exercicio_nome, tipo: 'carga'|'reps', valor, reps, antes }[]}
 */
function recordesBatidos(novas, anteriores) {
  const antes = recordesPorExercicio(anteriores);
  const out = [];
  for (const [ref, ss] of agrupar(novas)) {
    const a = antes[ref];
    if (!a || a.cargaMax <= 0) continue;               // sem histórico com carga: não é recorde
    const n = melhorDe(ss);
    if (n.cargaMax <= 0) continue;
    const nome = ss[0].exercicio_nome;
    if (n.cargaMax > a.cargaMax) {
      out.push({ exercicio_ref: ref, exercicio_nome: nome, tipo: 'carga', valor: n.cargaMax, reps: n.repsNaMax, antes: a.cargaMax });
    } else if (n.cargaMax === a.cargaMax && n.repsNaMax > a.repsNaMax) {
      out.push({ exercicio_ref: ref, exercicio_nome: nome, tipo: 'reps', valor: n.cargaMax, reps: n.repsNaMax, antes: a.repsNaMax });
    }
  }
  return out;
}

/**
 * "Da última vez": as séries da sessão MAIS RECENTE de cada exercício.
 * `historico` em qualquer ordem; precisa de registro_id, data e n.
 * @returns {{ [ref]: { data, series: {carga, reps}[] } }}
 */
function ultimasPorExercicio(historico) {
  const out = {};
  for (const [ref, ss] of agrupar(historico)) {
    let melhor = null;
    for (const s of ss) {
      const chave = `${s.data}|${s.created_at || ''}`;
      if (!melhor || chave > melhor.chave) melhor = { chave, registro: s.registro_id, data: s.data };
    }
    const daSessao = ss.filter((s) => s.registro_id === melhor.registro).sort((a, b) => (a.n || 0) - (b.n || 0));
    out[ref] = { data: melhor.data, series: daSessao.map((s) => ({ carga: s.carga == null ? null : Number(s.carga), reps: s.reps == null ? null : Number(s.reps) })) };
  }
  return out;
}

// ── Limpeza do que vem do painel ────────────────────────────────────────────
const texto = (v, max) => {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const numero = (v, min, max) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
};

/** Série válida ou null. Série sem reps não foi feita e não é gravada. */
function limparSerie(s, i) {
  const ref = texto(s && s.exercicio_ref, 80);
  const nome = texto(s && s.exercicio_nome, 80);
  const reps = numero(s && s.reps, 0, 999);
  if (!ref || !nome || reps === null || reps <= 0) return null;
  const carga = numero(s.carga, 0, 2000);
  return {
    exercicio_ref: ref,
    exercicio_nome: nome,
    musculo: texto(s.musculo, 30),
    ordem_exercicio: Math.max(0, Math.min(200, Math.trunc(numero(s.ordem_exercicio, 0, 200) || 0))),
    n: Math.max(1, Math.min(50, Math.trunc(numero(s.n, 1, 50) || i + 1))),
    carga: carga === null ? null : r2(carga),
    reps: Math.trunc(reps),
  };
}

/** Duração em minutos a partir de início/fim (ISO). Fora de 0–600 → null. */
function duracaoMin(iniciado, finalizado) {
  const a = Date.parse(iniciado), b = Date.parse(finalizado);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  const m = Math.round((b - a) / 60000);
  return m > 600 ? null : m;
}

/** Item de ficha válido ou null. */
function limparItem(it, i) {
  const ref = texto(it && it.exercicio_ref, 80);
  const nome = texto(it && it.exercicio_nome, 80);
  if (!ref || !nome) return null;
  const series = Math.trunc(numero(it.series, 1, 20) || 3);
  const reps = texto(it.reps, 10) || '10';
  const carga = numero(it.carga, 0, 2000);
  const desc = numero(it.descanso_s, 0, 900);
  return {
    ordem: i,
    exercicio_ref: ref,
    exercicio_nome: nome,
    musculo: texto(it.musculo, 30),
    series,
    reps: /^\d{1,3}(?:\s*-\s*\d{1,3})?$/.test(reps) ? reps.replace(/\s+/g, '') : '10',
    carga: carga === null ? null : r2(carga),
    descanso_s: desc === null ? 90 : Math.trunc(desc),
    observacao: texto(it.observacao, 300),
  };
}

/** Dias da semana válidos (0–6), sem repetir, em ordem. */
const limparDias = (d) => [...new Set((Array.isArray(d) ? d : []).map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))].sort();

module.exports = {
  e1rm, volume, melhorDe, recordesPorExercicio, recordesBatidos, ultimasPorExercicio,
  limparSerie, limparItem, limparDias, duracaoMin, texto,
};
