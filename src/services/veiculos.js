// =============================================================================
// Veículos no Sora Grow (Fábio, 29/12/2026) — migration 252.
//
// "Registrar as manutenções do carro: troca de óleo, pneus, lavagem, peças,
// corretivas e preventivas, com o valor gasto, onde foi feita, em qual KM e
// qual KM será a próxima, peças trocadas [...] e mais de um carro (família)."
//
// Regra pura (sem banco): validar o que o painel manda, o KM de hoje e o
// estado de cada "próxima" (por KM e/ou data). A rota só orquestra.
// Eval: evals/veiculos.eval.js (npm run eval:veiculos)
// =============================================================================

const TIPOS = {
  oleo:       'Troca de óleo',
  pneus:      'Pneus',
  lavagem:    'Lavagem',
  pecas:      'Peças e acessórios',
  revisao:    'Revisão',
  corretiva:  'Manutenção corretiva',
  preventiva: 'Manutenção preventiva',
  outro:      'Outro',
};
const TIPOS_VEICULO = ['carro', 'moto', 'outro'];

// "Perto" = dá tempo de agendar. 1.000 km ≈ um mês de uso médio no Brasil.
const PERTO_KM = 1000;
const PERTO_DIAS = 30;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function texto(v, max) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, max);
}

/** "45.000", "45000 km", 45000 → 45000. Vazio → null. Inválido → NaN. */
function inteiroKm(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : NaN;
  const s = String(v).replace(/km/i, '').replace(/[.\s]/g, '').replace(',', '.').trim();
  if (!s) return null;
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  return Math.round(Number(s));
}

/** Placa em maiúsculas, sem espaço nem traço ("abc-1d23" → "ABC1D23"). */
function placaLimpa(v) {
  const t = texto(v, 12);
  if (t === undefined || t === null) return t;
  return t.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || null;
}

/**
 * O que o painel manda ao cadastrar/editar um veículo → linha pro banco.
 * `parcial` (edição): só os campos que vieram.
 */
function limparVeiculo(body = {}, { parcial = false } = {}) {
  const l = {};
  const put = (k, v) => { if (v !== undefined) l[k] = v; };
  if (body.tipo !== undefined || !parcial) {
    const tipo = body.tipo === undefined ? 'carro' : body.tipo;
    if (!TIPOS_VEICULO.includes(tipo)) return { ok: false, erro: 'Tipo de veículo inválido.' };
    l.tipo = tipo;
  }
  put('apelido', texto(body.apelido, 40));
  put('marca', texto(body.marca, 40));
  put('modelo', texto(body.modelo, 60));
  put('cor', texto(body.cor, 30));
  put('placa', placaLimpa(body.placa));
  if (body.ano !== undefined) {
    const ano = body.ano === null || body.ano === '' ? null : Number(String(body.ano).trim());
    if (ano !== null && !(Number.isInteger(ano) && ano >= 1900 && ano <= 2100)) return { ok: false, erro: 'Ano inválido.' };
    l.ano = ano;
  }
  const km = inteiroKm(body.km_atual);
  if (Number.isNaN(km) || (km !== undefined && km !== null && km > 9999999)) return { ok: false, erro: 'KM inválido.' };
  put('km_atual', km);
  if (body.arquivado !== undefined) l.arquivado = !!body.arquivado;
  if (!parcial && !(l.apelido || l.marca || l.modelo || l.placa)) {
    return { ok: false, erro: 'Dê um nome ao veículo (apelido, marca, modelo ou placa).' };
  }
  return { ok: true, linha: l };
}

/**
 * O que o painel manda ao registrar/editar uma manutenção → linha pro banco.
 * A data é a do serviço feito (nunca no futuro); a próxima é que olha pra frente.
 */
function limparServico(body = {}, { hoje, parcial = false } = {}) {
  const l = {};
  const put = (k, v) => { if (v !== undefined) l[k] = v; };
  if (body.tipo !== undefined || !parcial) {
    if (!TIPOS[body.tipo]) return { ok: false, erro: 'Escolha o tipo de manutenção.' };
    l.tipo = body.tipo;
  }
  if (body.data !== undefined || !parcial) {
    const d = body.data || hoje;
    if (!ISO.test(String(d || ''))) return { ok: false, erro: 'Data inválida.' };
    if (hoje && d > hoje) return { ok: false, erro: 'A data é a do serviço feito: escolha hoje ou um dia que já passou. A próxima vai em "Próxima troca".' };
    l.data = d;
  }
  put('descricao', texto(body.descricao, 80));
  put('local', texto(body.local, 80));
  put('pecas', texto(body.pecas, 500));
  put('observacao', texto(body.observacao, 500));
  for (const k of ['km', 'proxima_km']) {
    const v = inteiroKm(body[k]);
    if (Number.isNaN(v) || (v !== undefined && v !== null && v > 9999999)) return { ok: false, erro: 'KM inválido.' };
    put(k, v);
  }
  if (body.valor !== undefined) {
    const v = body.valor === null || body.valor === '' ? null : Number(body.valor);
    if (v !== null && !(Number.isFinite(v) && v >= 0 && v < 1e8)) return { ok: false, erro: 'Valor inválido.' };
    l.valor = v === null ? null : Math.round(v * 100) / 100;
  }
  if (body.proxima_data !== undefined) {
    const p = body.proxima_data || null;
    if (p !== null && !ISO.test(String(p))) return { ok: false, erro: 'Data da próxima inválida.' };
    l.proxima_data = p;
  }
  // Coerência só com os dois lados no mesmo pedido (na edição a rota junta
  // com a linha atual antes de chamar `conferirProxima`).
  const erro = conferirProxima(l);
  if (erro) return { ok: false, erro };
  return { ok: true, linha: l };
}

/** A próxima tem de ficar DEPOIS do serviço (KM maior, data igual ou depois). */
function conferirProxima(s) {
  if (s.km != null && s.proxima_km != null && s.proxima_km <= s.km) {
    return 'A próxima troca tem de ser num KM maior que o de agora.';
  }
  if (s.data && s.proxima_data && s.proxima_data < s.data) {
    return 'A data da próxima tem de ser depois da data do serviço.';
  }
  return null;
}

/** KM de hoje: o maior entre o informado no carro e o de qualquer serviço. */
function kmAtual(veiculo, servicos = []) {
  let km = Number.isFinite(veiculo && veiculo.km_atual) ? veiculo.km_atual : null;
  for (const s of servicos) if (Number.isFinite(s.km) && (km === null || s.km > km)) km = s.km;
  return km;
}

const diasEntre = (de, ate) => Math.round((Date.parse(ate + 'T12:00:00Z') - Date.parse(de + 'T12:00:00Z')) / 86400000);

/** Mais recente primeiro: data, depois KM, depois quando foi lançado. */
function maisRecentePrimeiro(a, b) {
  if (a.data !== b.data) return a.data < b.data ? 1 : -1;
  const ka = a.km ?? -1, kb = b.km ?? -1;
  if (ka !== kb) return kb - ka;
  return String(b.created_at || '').localeCompare(String(a.created_at || ''));
}

/**
 * O que vem pela frente em UM veículo. Por tipo de manutenção vale só a MAIS
 * RECENTE: trocar o óleo de novo substitui a "próxima" da troca anterior; e se
 * a mais recente não marcou próxima, aquele tipo não tem nada pendente.
 * "Outro" agrupa pela descrição (dois "outros" diferentes não se substituem).
 *
 * status: 'vencida' (passou do KM ou da data) · 'perto' (≤ 1.000 km ou ≤ 30
 * dias) · 'ok'. Ordem: mais urgente primeiro.
 */
function proximas(veiculo, servicos = [], hoje) {
  const km = kmAtual(veiculo, servicos);
  const doVeiculo = servicos.filter((s) => !veiculo || !veiculo.id || s.veiculo_id === veiculo.id);
  const vistos = new Set();
  const out = [];
  for (const s of [...doVeiculo].sort(maisRecentePrimeiro)) {
    const chave = s.tipo === 'outro' ? `outro:${(s.descricao || '').toLowerCase()}` : s.tipo;
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    if (s.proxima_km == null && !s.proxima_data) continue;
    const faltamKm = s.proxima_km != null && km != null ? s.proxima_km - km : null;
    const faltamDias = s.proxima_data && hoje ? diasEntre(hoje, s.proxima_data) : null;
    let status = 'ok';
    if ((faltamKm != null && faltamKm <= 0) || (faltamDias != null && faltamDias < 0)) status = 'vencida';
    else if ((faltamKm != null && faltamKm <= PERTO_KM) || (faltamDias != null && faltamDias <= PERTO_DIAS)) status = 'perto';
    out.push({
      servico_id: s.id, tipo: s.tipo,
      rotulo: s.tipo === 'outro' && s.descricao ? s.descricao : TIPOS[s.tipo],
      proxima_km: s.proxima_km ?? null, proxima_data: s.proxima_data || null,
      faltam_km: faltamKm, faltam_dias: faltamDias, status,
    });
  }
  const peso = { vencida: 0, perto: 1, ok: 2 };
  const urg = (p) => Math.min(
    p.faltam_km != null ? p.faltam_km / PERTO_KM : Infinity,
    p.faltam_dias != null ? p.faltam_dias / PERTO_DIAS : Infinity,
  );
  return out.sort((a, b) => peso[a.status] - peso[b.status] || urg(a) - urg(b));
}

/** Gasto total e do ano (São Paulo) de um veículo. */
function gastos(servicos = [], hoje) {
  const ano = (hoje || '').slice(0, 4);
  let total = 0, doAno = 0;
  for (const s of servicos) {
    const v = Number(s.valor) || 0;
    total += v;
    if (ano && String(s.data || '').startsWith(ano)) doAno += v;
  }
  const r2 = (x) => Math.round(x * 100) / 100;
  return { total: r2(total), ano: r2(doAno) };
}

/** Título do serviço pra Transações e pra Agenda ("Troca de óleo · Civic"). */
function nomeDoVeiculo(v) {
  if (!v) return 'veículo';
  return v.apelido || [v.marca, v.modelo].filter(Boolean).join(' ') || v.placa || 'veículo';
}

module.exports = {
  TIPOS, TIPOS_VEICULO, PERTO_KM, PERTO_DIAS,
  limparVeiculo, limparServico, conferirProxima, kmAtual, proximas, gastos, nomeDoVeiculo, inteiroKm,
};
