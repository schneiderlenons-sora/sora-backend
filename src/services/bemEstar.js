// =============================================================================
// Bem-estar: emoções × sintomas (eval:bem-estar). Migration 217.
// Pedido da Tatiane (25/11/2026): "perceber que irritabilidade coincide com dor
// de cabeça e sugerir uma avaliação, sem estabelecer diagnósticos".
//
// ⚠️ COINCIDÊNCIA NÃO PODE VIRAR CONCLUSÃO. São ~100 pares possíveis: só com
// porcentagem, o acaso "acha" padrão em quase toda pessoa. Por isso um par só
// aparece se passar em TUDO:
//   · 14 dias com emoções respondidas, 5 com a emoção e 5 sem ela;
//   · 4 dias juntos, em 3 épocas separadas (uma gripe de 5 dias é UMA época);
//   · o dobro da frequência dos outros dias e 25 pontos a mais;
//   · Fisher exato com correção pra muitas comparações (Benjamini-Hochberg).
// O texto diz "aparecem juntas", nunca "causa".
//
// ⚠️ Dado sensível: só por `user_id`, e nunca pra IA, log ou grupo.
// =============================================================================
const { hojeSP, somarDias } = require('./pesoRegistro');
const { dias: diasEntre } = require('./ciclo');

const DIFICEIS = ['Ansiedade', 'Estresse', 'Irritação', 'Tristeza', 'Desânimo', 'Medo', 'Solidão', 'Cansaço mental'];
const EMOCOES = ['Alegria', 'Empolgação', 'Calma', 'Motivação', ...DIFICEIS];
const PARA_BAIXO = ['Tristeza', 'Desânimo', 'Solidão'];
const TENSAO = ['Ansiedade', 'Estresse', 'Medo'];
const JANELA = 180, MIN_DIAS = 14, FDR = 0.03, SONO_CURTO = 6;

const dia10 = (d) => String(d).slice(0, 10);
const semAcento = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Emoções da lista, sem repetir. `undefined` = não veio (não mexe). */
function limparEmocoes(v) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) return null;
  return EMOCOES.filter((e) => v.includes(e));
}

// O mesmo sintoma tem nomes diferentes no diário, no ciclo e no WhatsApp.
const ALIAS = { nausea: 'Enjoo', nauseas: 'Enjoo', enjoo: 'Enjoo', 'intestino solto': 'Diarreia', diarreia: 'Diarreia', enxaqueca: 'Dor de cabeça', 'dor de cabeca': 'Dor de cabeça' };
const nomeDe = (n) => { const t = String(n || '').trim(); return ALIAS[semAcento(t)] || t; };

const QUEM = [
  [/cabeca|tontura|desmaio/, 'clínico geral ou neurologista'], [/enjoo|diarreia|estomago|azia|intestino|barriga|vomito/, 'clínico geral ou gastroenterologista'],
  [/asma|falta de ar|tosse/, 'clínico geral ou pneumologista'], [/palpitacao|peito|coracao/, 'clínico geral ou cardiologista'],
  [/amigdal|garganta|sinus|ouvido/, 'clínico geral ou otorrino'], [/alerg|rinite/, 'clínico geral ou alergista'],
  [/costas|muscular|coluna|articul|joelho/, 'clínico geral, ortopedista ou fisioterapeuta'], [/colica|seios/, 'ginecologista'],
  [/ansiedade|panico/, 'psicólogo ou clínico geral'],
];
const quemProcurar = (s) => (QUEM.find(([re]) => re.test(semAcento(s))) || [0, 'clínico geral'])[1];

/** dia → Map(chave → {nome, remedio}). Sintoma de vários dias conta em cada um. */
function sintomasPorDia(sintomas, cicloDias, hoje) {
  const m = new Map();
  const por = (d, nome, remedio) => {
    if (!nome || d > hoje) return;
    if (!m.has(d)) m.set(d, new Map());
    const k = semAcento(nome), x = m.get(d).get(k);
    m.get(d).set(k, { nome: x?.nome || nome, remedio: !!(x?.remedio || remedio) });
  };
  for (const s of sintomas) {
    const ini = dia10(s.data), nome = nomeDe(s.nome);
    // "Em curso" esquecido aberto não pode pintar o mês inteiro: até 7 dias.
    const n = s.em_curso ? Math.min(7, diasEntre(ini, hoje) + 1) : Math.min(14, Math.max(1, Math.round((s.duracao_min || 0) / 1440)));
    for (let i = 0; i < n; i++) por(somarDias(ini, i), nome, i === 0 && s.remedio);
  }
  for (const c of cicloDias) {
    for (const s of c.sintomas || []) por(dia10(c.data), nomeDe(s));
    if (c.dor >= 2) por(dia10(c.data), 'Cólica');
  }
  return m;
}

/** Um dia por data (a pessoa pode ter registro em dois grupos): junta. */
function humorPorDia(registros, hoje) {
  const m = new Map();
  for (const r of registros) {
    const d = dia10(r.data);
    if (d > hoje) continue;
    const x = m.get(d);
    m.set(d, {
      data: d, humor: x ? Math.min(x.humor, r.humor) : r.humor, sono: r.sono_horas != null ? Number(r.sono_horas) : x?.sono ?? null,
      emocoes: r.emocoes || x?.emocoes ? [...new Set([...(x?.emocoes || []), ...(r.emocoes || [])])] : null,
    });
  }
  return [...m.values()].sort((a, b) => a.data.localeCompare(b.data));
}

const LF = [0]; const lf = (n) => { for (let i = LF.length; i <= n; i++) LF[i] = LF[i - 1] + Math.log(i); return LF[n]; };
/** Fisher exato, uma cauda: chance de `a` ou mais juntos por acaso. */
function fisher(a, b, c, d) {
  const n = a + b + c + d, fixo = lf(a + b) + lf(c + d) + lf(a + c) + lf(b + d) - lf(n);
  let p = 0;
  for (let i = 0; i <= Math.min(b, c); i++) p += Math.exp(fixo - lf(a + i) - lf(b - i) - lf(c - i) - lf(d + i));
  return Math.min(1, p);
}
/** Épocas separadas: 3 dias ou mais sem coincidir abrem outra. */
const epocas = (ds) => ds.reduce((n, d, i) => n + (i === 0 || diasEntre(ds[i - 1], d) > 3 ? 1 : 0), 0);

function padroesDe(humor, sint) {
  const base = humor.filter((h) => h.emocoes);
  if (base.length < MIN_DIAS) return [];
  const nomes = new Map();
  for (const h of base) for (const [k, v] of sint.get(h.data) || []) nomes.set(k, v.nome);
  const sintomas = [...nomes].map(([k, nome]) => ({ nome, tem: (h) => !!sint.get(h.data)?.has(k) }));
  const emocoes = DIFICEIS.map((e) => ({ nome: e, tem: (h) => h.emocoes.includes(e) }));
  const pares = [];
  const testar = (tipo, A, B, ds) => {
    const com = ds.filter(A.tem), sem = ds.filter((h) => !A.tem(h));
    const a = com.filter(B.tem), c = sem.filter(B.tem).length;
    if (com.length < 5 || sem.length < 5 || a.length + c < 4) return;
    pares.push({
      tipo, a: A.nome, b: B.nome, juntos: a.length, dias_a: com.length, sem: c, dias_sem: sem.length,
      p: fisher(a.length, com.length - a.length, c, sem.length - c), epocas: epocas(a.map((h) => h.data)),
    });
  };
  for (const e of emocoes) for (const s of sintomas) testar('emocao', e, s, base);
  const comSono = base.filter((h) => h.sono != null);
  if (comSono.length >= MIN_DIAS) for (const B of [...sintomas, ...emocoes]) testar('sono', { nome: 'Dormir pouco', tem: (h) => h.sono < SONO_CURTO }, B, comSono);

  // Benjamini-Hochberg sobre TODOS os pares testados, antes dos outros filtros.
  pares.sort((x, y) => x.p - y.p);
  let corte = -1;
  pares.forEach((x, i) => { if (x.p <= ((i + 1) / pares.length) * FDR) corte = i; });
  const vistos = {};
  return pares.slice(0, corte + 1).filter((x) => {
    const pa = x.juntos / x.dias_a, ps = x.sem / x.dias_sem;
    return x.juntos >= 4 && x.epocas >= 3 && pa >= 0.4 && pa >= ps * 2 && pa - ps >= 0.25;
  }).filter((x) => (vistos[x.b] = (vistos[x.b] || 0) + 1) <= 2).slice(0, 5)
    .map(({ p, epocas: _e, ...x }) => ({ ...x, quem: DIFICEIS.includes(x.b) ? 'psicólogo ou clínico geral' : quemProcurar(x.b) }));
}

/** Sinais que valem uma conversa. Nunca diagnóstico. `apoio` = mostrar o CVV. */
function alertasDe(humor, sint, hoje, comSintomas) {
  const out = [];
  const d14 = humor.filter((h) => h.data > somarDias(hoje, -14));
  if (d14.length >= 10) {
    const baixo = d14.filter((h) => h.humor <= 2 || h.emocoes?.some((e) => PARA_BAIXO.includes(e))).length;
    const tenso = d14.filter((h) => h.emocoes?.some((e) => TENSAO.includes(e))).length;
    if (baixo >= 8) out.push({ id: 'baixo', apoio: true, titulo: `Dias difíceis em ${baixo} dos últimos 14`, texto: 'Quando o desânimo dura duas semanas, vale conversar com um psicólogo ou médico. No SUS, comece pelo posto de saúde.' });
    else if (tenso >= 8) out.push({ id: 'tenso', apoio: true, titulo: `Ansiedade, estresse ou medo em ${tenso} dos últimos 14 dias`, texto: 'Quando isso vira rotina, conversar com um psicólogo ou médico ajuda. No SUS, comece pelo posto de saúde.' });
  }
  if (!comSintomas) return out;
  const conta = new Map();
  for (const [d, m] of sint) {
    if (d <= somarDias(hoje, -30)) continue;
    for (const [k, v] of m) { const x = conta.get(k) || { nome: v.nome, dias: 0, remedio: 0 }; x.dias++; if (v.remedio) x.remedio++; conta.set(k, x); }
  }
  for (const x of [...conta.values()].sort((a, b) => b.dias - a.dias)) {
    const cabeca = x.nome === 'Dor de cabeça';
    if (cabeca && x.remedio >= 10) out.push({ id: 'remedio', titulo: `Remédio para dor de cabeça em ${x.remedio} dos últimos 30 dias`, texto: 'Usar remédio para dor com muita frequência pode fazer a dor voltar mais. Converse com um clínico geral ou neurologista.' });
    else if (x.dias >= 8) out.push({ id: `freq-${semAcento(x.nome)}`, titulo: `${x.nome} em ${x.dias} dos últimos 30 dias`, texto: `Vale contar isso a um profissional: ${quemProcurar(x.nome)}.` });
  }
  return out.slice(0, 4);
}

/** Tudo que a tela mostra. Sem Premium: só emoções e os sinais de humor. */
function analisar({ registros = [], sintomas = [], cicloDias = [], premium = false, hoje = hojeSP() }) {
  const humor = humorPorDia(registros, hoje);
  const sint = premium ? sintomasPorDia(sintomas, cicloDias, hoje) : new Map();
  const ini = somarDias(hoje, -29);
  const linhas = (tipo, pares) => {
    const m = new Map();
    for (const [d, nome] of pares) if (d >= ini) m.set(nome, [...(m.get(nome) || []), d]);
    return [...m].map(([nome, ds]) => ({ tipo, nome, dias: ds.sort() })).sort((a, b) => b.dias.length - a.dias.length || a.nome.localeCompare(b.nome));
  };
  return {
    premium, completos: humor.filter((h) => h.emocoes).length, minimo: MIN_DIAS,
    emocoes: linhas('emocao', humor.flatMap((h) => (h.emocoes || []).map((e) => [h.data, e]))),
    sintomas: linhas('sintoma', [...sint].flatMap(([d, m]) => [...m.values()].map((v) => [d, v.nome]))),
    padroes: premium ? padroesDe(humor, sint) : [],
    alertas: alertasDe(humor, sint, hoje, premium),
  };
}

/**
 * Deixa o diário do dia igual ao que foi marcado no registro de humor. Só mexe
 * em linha `origem='humor'`: sintoma detalhado na Saúde nunca é tocado.
 */
async function sincronizarSintomas(supabase, userId, data, nomes) {
  const { data: atuais, error } = await supabase.from('sintomas').select('id, nome, origem').eq('user_id', userId).eq('data', data);
  if (error) throw error;
  const quer = new Map((Array.isArray(nomes) ? nomes : []).map((n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 60)).filter(Boolean).slice(0, 15).map((n) => [semAcento(n), n]));
  const sair = atuais.filter((s) => s.origem === 'humor' && !quer.has(semAcento(s.nome))).map((s) => s.id);
  const ja = new Set(atuais.map((s) => semAcento(s.nome)));
  const entrar = [...quer].filter(([k]) => !ja.has(k)).map(([, nome]) => ({ user_id: userId, data, nome, tags: [], origem: 'humor' }));
  if (entrar.length) { const r = await supabase.from('sintomas').insert(entrar); if (r.error) throw r.error; }
  if (sair.length) { const r = await supabase.from('sintomas').delete().eq('user_id', userId).in('id', sair); if (r.error) throw r.error; }
}

module.exports = { EMOCOES, DIFICEIS, JANELA, MIN_DIAS, limparEmocoes, analisar, sincronizarSintomas, fisher, semAcento };
