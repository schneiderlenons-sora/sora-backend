// =============================================================================
// Diário de SINTOMAS e CUIDADOS periódicos — regra pura (eval:saude-diario).
// Migration 216. Tudo é da PESSOA (`user_id`), nunca do grupo.
// =============================================================================
const { hojeSP, somarDias, dataDaFrase } = require('./pesoRegistro');
const { dataReal, dias, limpar, QUANDO } = require('./ciclo');

const TIPOS = ['remedio', 'exame', 'consulta', 'vacina', 'tratamento', 'outro'];
const UNIDADES = ['dias', 'semanas', 'meses', 'anos'];
const texto = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || null;

/** Valida um registro do diário. @returns {{linha}|{erro}} */
function validarSintoma(b = {}, hoje = hojeSP()) {
  const nome = texto(b.nome, 60);
  if (!nome) return { erro: 'Diga o que você sentiu.' };
  const data = b.data ? dataReal(b.data) : hoje;
  if (!data || data < '2000-01-01') return { erro: 'Data inválida.' };
  if (data > hoje) return { erro: 'A data não pode ser no futuro.' };
  const intensidade = b.intensidade == null || b.intensidade === '' ? null : Number(b.intensidade);
  if (intensidade != null && !(Number.isInteger(intensidade) && intensidade >= 1 && intensidade <= 5)) return { erro: 'Intensidade inválida.' };
  const em_curso = b.em_curso === true;
  let duracao_min = b.duracao_min == null || b.duracao_min === '' || em_curso ? null : Math.round(Number(b.duracao_min));
  if (duracao_min != null && !(duracao_min >= 1 && duracao_min <= 525600)) return { erro: 'Duração inválida.' };
  const h = /^([01]\d|2[0-3]):([0-5]\d)/.exec(String(b.hora || ''));
  return {
    linha: {
      nome, data, hora: h ? `${h[1]}:${h[2]}` : null, intensidade, duracao_min, em_curso,
      tags: Array.isArray(b.tags) ? [...new Set(b.tags.map((t) => texto(t, 40)).filter(Boolean))].slice(0, 10) : [],
      remedio: texto(b.remedio, 100), observacao: String(b.observacao || '').trim().slice(0, 500) || null,
    },
  };
}

/** Minutos do começo (data/hora de SP) até agora. Sem hora, conta em dias inteiros. */
function duracaoAteAgora(s, agora = new Date()) {
  const dia = String(s.data).slice(0, 10);
  if (s.hora) {
    const ini = Date.parse(`${dia}T${String(s.hora).slice(0, 5)}:00-03:00`);
    return Math.min(525600, Math.max(1, Math.round((agora.getTime() - ini) / 60000)));
  }
  return Math.min(525600, Math.max(1, dias(dia, hojeSP(agora)) + 1) * 1440);
}

/** Data + intervalo. Meses e anos respeitam o fim do mês (31/08 + 6 meses = 28/02). */
function somarIntervalo(data, n, unidade) {
  if (unidade === 'dias') return somarDias(data, n);
  if (unidade === 'semanas') return somarDias(data, n * 7);
  const [y, m, d] = data.split('-').map(Number);
  const alvo = y * 12 + (m - 1) + (unidade === 'anos' ? n * 12 : n);
  const Y = Math.floor(alvo / 12), M = alvo % 12;
  const ult = new Date(Date.UTC(Y, M + 1, 0)).getUTCDate();
  return `${Y}-${String(M + 1).padStart(2, '0')}-${String(Math.min(d, ult)).padStart(2, '0')}`;
}

/**
 * Valida um cuidado. Com `ultima` (última vez que fez) e intervalo, a próxima é
 * calculada; senão vale a `proxima_data` escolhida.
 */
function validarCuidado(b = {}, hoje = hojeSP()) {
  const nome = texto(b.nome, 80);
  if (!nome) return { erro: 'Dê um nome ao cuidado.' };
  const temIntervalo = b.intervalo != null && b.intervalo !== '';
  const intervalo = temIntervalo ? Number(b.intervalo) : null;
  if (temIntervalo && (!Number.isInteger(intervalo) || intervalo < 1 || intervalo > 365 || !UNIDADES.includes(b.unidade))) {
    return { erro: 'Confira de quanto em quanto tempo ele se repete.' };
  }
  let ultima = null;
  if (b.ultima) {
    ultima = dataReal(b.ultima);
    if (!ultima || ultima < '1950-01-01') return { erro: 'Data da última vez inválida.' };
    if (ultima > hoje) return { erro: 'A última vez não pode ser no futuro.' };
  }
  let proxima = b.proxima_data ? dataReal(b.proxima_data) : null;
  if (b.proxima_data && (!proxima || proxima > '2100-01-01')) return { erro: 'Próxima data inválida.' };
  if (!proxima && ultima && intervalo) proxima = somarIntervalo(ultima, intervalo, b.unidade);
  if (!proxima) return { erro: 'Escolha a próxima data, ou diga quando foi a última vez e de quanto em quanto tempo se repete.' };
  const avisar = b.avisar_dias == null || b.avisar_dias === '' ? 3 : Number(b.avisar_dias);
  if (!Number.isInteger(avisar) || avisar < 0 || avisar > 60) return { erro: 'Antecedência do aviso inválida.' };
  return {
    ultima,
    linha: {
      nome, tipo: TIPOS.includes(b.tipo) ? b.tipo : 'outro',
      intervalo, unidade: intervalo ? b.unidade : null, proxima_data: proxima,
      lembrete_ativo: b.lembrete_ativo !== false, avisar_dias: avisar,
      observacao: String(b.observacao || '').trim().slice(0, 500) || null,
    },
  };
}

/**
 * A próxima data depois dos registros feitos. Sem repetição: null (concluído).
 * ⚠️ Conta a partir do registro MAIS RECENTE: lançar uma dose antiga no
 * histórico não pode puxar a próxima pra trás.
 */
function proximaDepoisDe(cuidado, datas) {
  if (!cuidado.intervalo || !datas.length) return null;
  const ultima = [...datas].map((d) => String(d).slice(0, 10)).sort().pop();
  return somarIntervalo(ultima, cuidado.intervalo, cuidado.unidade);
}

/** Aviso do cuidado hoje: 'antes' | 'hoje' | 'atrasado' | null. Um de cada por data. */
function avisoDoCuidado(c, hoje, { briefing = false } = {}) {
  const prox = c.proxima_data && String(c.proxima_data).slice(0, 10);
  if (!c.lembrete_ativo || !prox) return null;
  const falta = dias(hoje, prox);
  let tipo = null;
  if (falta > 0 && falta <= c.avisar_dias) tipo = 'antes';
  else if (falta === 0) tipo = briefing ? null : 'hoje';   // o briefing já lista o que é hoje
  else if (falta <= -7 && falta >= -10) tipo = 'atrasado';
  if (!tipo) return null;
  const ja = String(c.ultimo_aviso || '');
  if (ja === `${prox}:${tipo}`) return null;
  return { tipo, chave: `${prox}:${tipo}`, falta };
}

// ── WhatsApp ───────────────────────────────────────────────────────────────
// Só sintoma CONHECIDO depois de "estou com…": "estou com 80 reais" e "estou com
// uma dívida" não podem cair aqui. Com a palavra "sintoma" na frente, vale qualquer um.
const CONHECIDOS = {
  'dor de cabeca': 'Dor de cabeça', enxaqueca: 'Enxaqueca', 'crise de asma': 'Crise de asma', asma: 'Crise de asma',
  'falta de ar': 'Falta de ar', amigdalite: 'Amigdalite', 'crise de amigdalite': 'Amigdalite', 'dor de garganta': 'Dor de garganta',
  febre: 'Febre', tosse: 'Tosse', gripe: 'Gripe', rinite: 'Rinite', 'crise de rinite': 'Rinite', sinusite: 'Sinusite',
  'crise de sinusite': 'Sinusite', 'dor de barriga': 'Dor de barriga', 'dor no estomago': 'Dor no estômago', 'dor de estomago': 'Dor no estômago',
  azia: 'Azia', enjoo: 'Enjoo', nausea: 'Enjoo', tontura: 'Tontura', diarreia: 'Diarreia', 'dor nas costas': 'Dor nas costas',
  'dor na coluna': 'Dor nas costas', colica: 'Cólica', 'crise de ansiedade': 'Crise de ansiedade', insonia: 'Insônia', alergia: 'Alergia',
  'crise de alergia': 'Alergia', 'crise alergica': 'Alergia',
};
const NOMES = Object.keys(CONHECIDOS).sort((a, b) => b.length - a.length).join('|');
const INTENS = { 'muito leve': 1, fraca: 2, fraco: 2, leve: 2, moderada: 3, moderado: 3, media: 3, forte: 4, intensa: 4, intenso: 4, 'muito forte': 5, 'muito intensa': 5, fortissima: 5, insuportavel: 5 };
const RE_INT = Object.keys(INTENS).sort((a, b) => b.length - a.length).join('|');
const CAUDA = `(?: (${RE_INT}))?(?: ${QUANDO})?$`;
const RE_CONHECIDO = new RegExp(`^(?:eu )?(estou com|to com|tive|tive uma|tive um|estou com uma|to com uma|senti|comecei a ter) (${NOMES})${CAUDA}`);
const RE_LIVRE = new RegExp(`^(?:registrar |registra |anotar |anota )?sintomas? (?:de )?([a-z][a-z ]{2,58}?)${CAUDA}`);
const RE_PASSOU = new RegExp(`^(?:(?:ja )?passou (?:a |o )?(?:minha |meu )?(${NOMES})|(?:a |o )?(?:minha |meu )?(${NOMES}) (?:ja )?passou)$`);

/** @returns {{tipo:'novo', nome, intensidade, data, em_curso}|{tipo:'passou', nome}|null} */
function lerComandoSintoma(mensagem, hoje = hojeSP()) {
  const t = limpar(mensagem);
  if (t.length > 100) return null;
  let m = RE_PASSOU.exec(t);
  if (m) return { tipo: 'passou', nome: CONHECIDOS[m[1] || m[2]] };
  m = RE_CONHECIDO.exec(t);
  let nome, verbo = '', intens, quando;
  if (m) [, verbo, nome, intens, quando] = m;
  else {
    m = RE_LIVRE.exec(t);
    if (!m) return null;
    [, nome, intens, quando] = m;
    nome = nome.trim();
  }
  const data = quando ? dataDaFrase(quando, hoje) : hoje;
  if (!data) return null;
  return {
    tipo: 'novo', nome: CONHECIDOS[nome] || nome.charAt(0).toUpperCase() + nome.slice(1),
    intensidade: intens ? INTENS[intens] : null, data,
    em_curso: /^(estou|to|comecei)/.test(verbo) && data === hoje,
  };
}

module.exports = {
  TIPOS, UNIDADES, validarSintoma, duracaoAteAgora, somarIntervalo, validarCuidado, proximaDepoisDe, avisoDoCuidado, lerComandoSintoma,
};
