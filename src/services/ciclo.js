// =============================================================================
// CICLO MENSTRUAL — regra única e pura (eval:ciclo-menstrual). Migration 216.
//
// O painel, o WhatsApp e o lembrete leem TUDO daqui; o front só desenha.
//
// De onde saem os números (nada inventado):
//  · Ciclo = do 1º dia de uma menstruação ao dia anterior da seguinte.
//  · Ovulação estimada = 14 dias ANTES da próxima menstruação. A fase lútea
//    varia pouco; contar "dia 14 do ciclo" só acerta em quem tem ciclo de 28.
//  · Janela fértil = os 5 dias antes da ovulação, o dia dela e o seguinte.
//  · Sinais pra comentar com ginecologista: FIGO/ACOG (ciclo < 21 ou > 38 dias,
//    variação > 9, menstruação > 8 dias, 90 dias sem menstruar).
//
// ⚠️ ESTIMATIVA, NUNCA GARANTIA. Nenhum texto daqui pode dizer "pode ter relação
// sem risco", "dia seguro" ou dar diagnóstico. Método de calendário não é
// anticoncepcional, e a tela repete isso onde mostra a janela fértil.
// ⚠️ Com hormônio (pílula, DIU hormonal, implante) não há ovulação a estimar:
// `fertil` sai null. Pausado (gravidez, pós-parto, menopausa): sem previsão.
// ⚠️ Atrasou? A previsão NÃO "pula" pro mês seguinte: mostra o atraso.
// =============================================================================
const { hojeSP, somarDias } = require('./pesoRegistro');

const MODOS = ['acompanhar', 'engravidar', 'hormonal', 'pausado'];
const FLUXOS = ['escape', 'leve', 'moderado', 'intenso'];
const MUCOS = ['seco', 'pegajoso', 'cremoso', 'elastico'];
const RELACOES = ['protegida', 'sem_protecao'];
const LUTEA = 14;
const CICLO_MIN = 15;      // fora disto não entra na média (registro faltando ou
const CICLO_MAX = 60;      // sangramento que não é menstruação)
const DIST_MIN = 10;       // dois inícios mais perto que isto = a mesma menstruação
const DURACAO_MAX = 30;

const dias = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const dia10 = (v) => (v ? String(v).slice(0, 10) : null);
const media = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const mediana = (xs) => {
  const o = [...xs].sort((a, b) => a - b), m = o.length >> 1;
  return o.length % 2 ? o[m] : (o[m - 1] + o[m]) / 2;
};
const limitar = (n, a, b) => Math.min(b, Math.max(a, n));
const ddmm = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

function dataReal(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  if (!m) return null;
  const d = `${m[1]}-${m[2]}-${m[3]}`;
  const t = new Date(`${d}T12:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d ? d : null;
}

/** Valida um período contra os outros. @returns {{data_inicio,data_fim}|{erro}} */
function validarPeriodo({ data_inicio, data_fim } = {}, outros = [], hoje = hojeSP()) {
  const ini = dataReal(data_inicio);
  if (!ini || ini < '2000-01-01') return { erro: 'Escolha o dia em que a menstruação começou.' };
  if (ini > hoje) return { erro: 'O início não pode ser no futuro.' };
  let fim = null;
  if (data_fim) {
    fim = dataReal(data_fim);
    if (!fim) return { erro: 'Data do fim inválida.' };
    if (fim > hoje) return { erro: 'O fim não pode ser no futuro. Deixe em branco se ela ainda não terminou.' };
    if (fim < ini) return { erro: 'O fim não pode ser antes do início.' };
    if (dias(ini, fim) + 1 > DURACAO_MAX) return { erro: `São mais de ${DURACAO_MAX} dias. Confira as datas.` };
  }
  for (const o of outros) {
    const oi = dia10(o.data_inicio), of = dia10(o.data_fim) || oi;
    const perto = Math.abs(dias(oi, ini)) < DIST_MIN;
    const cruza = ini <= of && (fim || ini) >= oi;
    if (perto || cruza) return { erro: `Você já tem uma menstruação que começou em ${ddmm(oi)}. Corrija as datas dela em vez de criar outra.`, conflito: o.id };
  }
  return { data_inicio: ini, data_fim: fim };
}

const listaTexto = (v, max = 20) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim().slice(0, 40)).filter(Boolean))].slice(0, max) : []);

/** Valida as anotações de um dia. `vazio` = não sobrou nada (apagar a linha). */
function validarDia(b = {}, hoje = hojeSP()) {
  const data = dataReal(b.data);
  if (!data || data < '2000-01-01') return { erro: 'Dia inválido.' };
  if (data > hoje) return { erro: 'Só dá para anotar dias que já chegaram.' };
  const um = (v, lista) => (lista.includes(v) ? v : null);
  const dor = b.dor == null || b.dor === '' ? null : Number(b.dor);
  const linha = {
    data,
    fluxo: um(b.fluxo, FLUXOS),
    dor: Number.isInteger(dor) && dor >= 0 && dor <= 3 ? dor : null,
    sintomas: listaTexto(b.sintomas),
    humor: listaTexto(b.humor),
    muco: um(b.muco, MUCOS),
    relacao: um(b.relacao, RELACOES),
    observacao: String(b.observacao || '').trim().slice(0, 500) || null,
  };
  const vazio = !linha.fluxo && linha.dor == null && !linha.sintomas.length && !linha.humor.length
    && !linha.muco && !linha.relacao && !linha.observacao;
  return { linha, vazio };
}

function validarConfig(b = {}) {
  const out = {};
  if ('modo' in b) { if (!MODOS.includes(b.modo)) return { erro: 'Opção inválida.' }; out.modo = b.modo; }
  const num = (campo, a, z, rotulo) => {
    if (!(campo in b)) return null;
    const n = Number(b[campo]);
    if (!Number.isInteger(n) || n < a || n > z) return `${rotulo}: use um número de ${a} a ${z}.`;
    out[campo] = n; return null;
  };
  const erro = num('duracao_ciclo', CICLO_MIN, CICLO_MAX, 'Duração do ciclo')
    || num('duracao_menstruacao', 1, 15, 'Duração da menstruação') || num('lembrete_dias', 0, 7, 'Antecedência');
  if (erro) return { erro };
  for (const k of ['lembrete_ativo', 'lembrete_discreto']) if (k in b) out[k] = b[k] === true;
  return { patch: out };
}

/** Janela fértil de um ciclo cuja PRÓXIMA menstruação é `proxima`. */
function fertilDe(inicio, proxima) {
  const ovulacao = somarDias(proxima, -LUTEA);
  if (ovulacao <= inicio) return null;       // ciclo curto demais pra estimar
  const ini = somarDias(ovulacao, -5);
  return { inicio: ini > inicio ? ini : inicio, fim: somarDias(ovulacao, 1), ovulacao };
}

/**
 * A análise inteira. `registros` = diário de sintomas ({data, nome}), só pros padrões.
 */
function analisar({ config = {}, periodos = [], dias: anotados = [], registros = [], hoje = hojeSP() } = {}) {
  const modo = MODOS.includes(config.modo) ? config.modo : 'acompanhar';
  const durInformada = config.duracao_menstruacao || 5;
  const cicloInformado = config.duracao_ciclo || 28;
  const ps = periodos.map((p) => ({ id: p.id, inicio: dia10(p.data_inicio), fim: dia10(p.data_fim) }))
    .filter((p) => p.inicio && p.inicio <= hoje).sort((a, b) => (a.inicio < b.inicio ? -1 : 1));
  const porDia = new Map(anotados.map((d) => [dia10(d.data), d]));
  const sangra = (d) => ['leve', 'moderado', 'intenso'].includes(porDia.get(d)?.fluxo);

  // ── Números ──────────────────────────────────────────────────────────────
  const duracoes = ps.slice(0, -1).map((p, i) => dias(p.inicio, ps[i + 1].inicio));
  const validos = duracoes.filter((n) => n >= CICLO_MIN && n <= CICLO_MAX).slice(-6);
  const n = validos.length;
  const mediaCiclo = Math.round(n === 0 ? cicloInformado : n === 1 ? (cicloInformado + validos[0]) / 2 : n === 2 ? media(validos) : mediana(validos));
  const variacao = n >= 2 ? Math.max(...validos) - Math.min(...validos) : null;
  const margem = n < 3 ? (n === 0 ? 3 : 2)
    : limitar(Math.round(media(validos.map((x) => Math.abs(x - mediaCiclo)))), 1, 7);
  const durs = ps.filter((p) => p.fim).slice(-6).map((p) => dias(p.inicio, p.fim) + 1);
  const mediaMenst = durs.length ? Math.round(media(durs)) : durInformada;
  const regular = n >= 3 ? variacao <= 9 : null;

  // ── Ciclos registrados ───────────────────────────────────────────────────
  const ciclos = ps.map((p, i) => {
    const prox = ps[i + 1]?.inicio || null;
    let fim = p.fim;
    if (!fim) {
      // Fim não informado: a duração de costume, esticada pelos dias em que a
      // pessoa anotou fluxo em seguida.
      fim = somarDias(p.inicio, mediaMenst - 1);
      while (sangra(somarDias(fim, 1)) && dias(p.inicio, fim) < DURACAO_MAX) fim = somarDias(fim, 1);
      if (prox && fim >= prox) fim = somarDias(prox, -1);
    }
    const duracao = prox ? dias(p.inicio, prox) : null;
    const entra = duracao != null && duracao >= CICLO_MIN && duracao <= CICLO_MAX;
    return {
      id: p.id, inicio: p.inicio, fim, fim_informado: !!p.fim, duracao, na_media: entra,
      menstruacao_dias: p.fim ? dias(p.inicio, p.fim) + 1 : null,
      fertil: modo === 'acompanhar' || modo === 'engravidar' ? (entra ? fertilDe(p.inicio, prox) : null) : null,
    };
  });

  const estatisticas = {
    ciclos: n, media: mediaCiclo, menstruacao: mediaMenst, margem, variacao, regular,
    menor: n ? Math.min(...validos) : null, maior: n ? Math.max(...validos) : null,
    base: n === 0 ? 'informado' : n < 3 ? 'poucos' : 'historico',
  };

  // ── Hoje ─────────────────────────────────────────────────────────────────
  const ult = ciclos[ciclos.length - 1] || null;
  let atual = null;
  const previsoes = [];
  if (ult) {
    const diaCiclo = dias(ult.inicio, hoje) + 1;
    const menstruando = hoje <= ult.fim;
    atual = {
      inicio: ult.inicio, periodo_id: ult.id, dia: diaCiclo, menstruando,
      // Pergunta "já terminou?" enquanto o fim não foi dito (e ainda é recente).
      perguntar_fim: !ult.fim_informado && diaCiclo >= 2 && diaCiclo <= 15,
      fase: menstruando ? 'menstrual' : null,
      previsto: null, previsto_de: null, previsto_ate: null, faltam: null, atraso: 0, sem_registro: false,
    };
    if (modo !== 'pausado') {
      const previsto = somarDias(ult.inicio, mediaCiclo);
      const semRegistro = diaCiclo > CICLO_MAX && dias(previsto, hoje) > 14;
      Object.assign(atual, { sem_registro: semRegistro });
      if (!semRegistro) {
        Object.assign(atual, {
          previsto, previsto_de: somarDias(previsto, -margem), previsto_ate: somarDias(previsto, margem),
          faltam: dias(hoje, previsto), atraso: Math.max(0, dias(previsto, hoje)),
        });
        if (modo !== 'hormonal') {
          ult.fertil = fertilDe(ult.inicio, previsto);
          const f = ult.fertil;
          if (!menstruando) atual.fase = f && hoje >= f.inicio && hoje <= f.fim ? 'fertil' : f && hoje < f.inicio ? 'folicular' : 'lutea';
        }
        // Próximos 6. Atrasada, o 1º é "a partir de hoje", nunca no passado.
        let ini = previsto > hoje ? previsto : hoje;
        for (let k = 0; k < 6; k++) {
          const prox = somarDias(ini, mediaCiclo), m = Math.min(7, margem + k);
          previsoes.push({
            inicio: ini, fim: somarDias(ini, mediaMenst - 1), de: somarDias(ini, -m), ate: somarDias(ini, m),
            fertil: modo === 'hormonal' ? null : fertilDe(ini, prox),
          });
          ini = prox;
        }
      }
    }
  }

  return {
    hoje, modo, estatisticas, ciclos, atual, previsoes,
    alertas: alertasDe({ modo, ciclos, porDia, validos, variacao, atual }),
    padroes: padroesDe({ ciclos, porDia, registros, hoje }),
  };
}

/** Sinais que valem uma conversa com ginecologista. Nunca diagnóstico. */
function alertasDe({ modo, ciclos, porDia, validos, variacao, atual }) {
  const out = [];
  const ult3 = validos.slice(-3);
  const comHormonio = modo === 'hormonal' || modo === 'pausado';
  if (!comHormonio) {
    if (ult3.filter((x) => x < 21).length >= 2) out.push({ id: 'curto', titulo: 'Ciclos curtos', texto: 'Dois dos seus últimos três ciclos tiveram menos de 21 dias.' });
    if (ult3.filter((x) => x > 38).length >= 2) out.push({ id: 'longo', titulo: 'Ciclos longos', texto: 'Dois dos seus últimos três ciclos passaram de 38 dias.' });
    if (validos.length >= 4 && variacao > 9) out.push({ id: 'variavel', titulo: 'Ciclos que variam bastante', texto: `Entre o mais curto e o mais longo há ${variacao} dias de diferença.` });
    if (atual && atual.dia > 90) out.push({ id: 'ausente', titulo: 'Mais de 90 dias sem menstruação', texto: `A última que você registrou começou há ${atual.dia - 1} dias.` });
  }
  if (modo !== 'pausado') {
    const longas = ciclos.filter((c) => c.menstruacao_dias).slice(-3).filter((c) => c.menstruacao_dias > 8);
    if (longas.length >= 2) out.push({ id: 'prolongada', titulo: 'Menstruação longa', texto: 'Duas das suas últimas três menstruações passaram de 8 dias.' });
  }
  const recentes = ciclos.slice(-3);
  let comEscape = 0, comDor = 0;
  recentes.forEach((c, i) => {
    const ate = recentes[i + 1]?.inicio || '9999';
    let esc = false, dor = false;
    for (const [d, v] of porDia) {
      if (d < c.inicio || d >= ate) continue;
      // Na véspera da menstruação um escape é comum: não conta.
      if (v.fluxo === 'escape' && d > somarDias(c.fim, 2) && !(ate !== '9999' && dias(d, ate) <= 2)) esc = true;
      if (v.dor === 3) dor = true;
    }
    if (esc) comEscape++;
    if (dor) comDor++;
  });
  if (comEscape >= 2) out.push({ id: 'escape', titulo: 'Sangramento fora da menstruação', texto: 'Você anotou escape entre as menstruações em mais de um ciclo recente.' });
  if (comDor >= 2) out.push({ id: 'dor', titulo: 'Cólica forte que se repete', texto: 'Você anotou cólica forte em mais de um ciclo recente. Dor que atrapalha a rotina tem tratamento.' });
  return out;
}

/** O que se repete em cada fase: precisa de 3 ciclos e de 60% deles. */
function padroesDe({ ciclos, porDia, registros, hoje }) {
  const eventos = [];
  for (const [d, v] of porDia) {
    for (const s of v.sintomas || []) eventos.push([d, s]);
    if (v.dor >= 1) eventos.push([d, 'Cólica']);
  }
  for (const r of registros) eventos.push([dia10(r.data), String(r.nome || '').trim()]);
  const ult = ciclos.slice(-7);
  const conta = new Map(), comAnotacao = new Set();
  for (const [d, nome] of eventos) {
    if (!nome || d > hoje) continue;
    const i = ult.findIndex((c, k) => d >= c.inicio && (k === ult.length - 1 || d < ult[k + 1].inicio));
    if (i < 0) continue;
    const c = ult[i], prox = ult[i + 1]?.inicio;
    comAnotacao.add(i);
    const fase = d <= c.fim ? 'menstruacao' : prox && dias(d, prox) <= 5 ? 'antes' : c.fertil && d >= c.fertil.inicio && d <= c.fertil.fim ? 'fertil' : null;
    if (!fase) continue;
    const k = `${nome.toLowerCase()}|${fase}`;
    if (!conta.has(k)) conta.set(k, { nome, fase, em: new Set() });
    conta.get(k).em.add(i);
  }
  const total = comAnotacao.size;
  return [...conta.values()].filter((x) => x.em.size >= 3 && x.em.size / total >= 0.6)
    .map((x) => ({ nome: x.nome, fase: x.fase, ciclos: x.em.size, total }))
    .sort((a, b) => b.ciclos - a.ciclos || a.nome.localeCompare(b.nome)).slice(0, 6);
}

/**
 * Qual lembrete sai HOJE (ou null). Um de cada tipo por ciclo: a chave é o
 * início do ciclo atual, gravada em `ciclo_config.avisos`.
 */
function avisoDoDia(config, analise) {
  const a = analise.atual;
  if (!config?.lembrete_ativo || !a || !a.previsto || a.menstruando) return null;
  const ja = config.avisos || {};
  const { faltam, atraso } = a;
  const f = analise.ciclos[analise.ciclos.length - 1].fertil;
  if (analise.modo === 'engravidar' && f && analise.hoje >= f.inicio && analise.hoje < f.ovulacao && ja.fertil !== a.inicio) return { tipo: 'fertil', chave: a.inicio };
  if (faltam >= 0 && faltam <= (config.lembrete_dias ?? 2) && ja.menstruacao !== a.inicio) return { tipo: 'menstruacao', chave: a.inicio };
  const limite = Math.max(3, analise.estatisticas.margem + 1);
  if (atraso >= limite && atraso <= limite + 3 && ja.atraso !== a.inicio) return { tipo: 'atraso', chave: a.inicio };
  return null;
}

/** Texto do lembrete. Discreto (padrão): nada que entregue o assunto na tela bloqueada. */
function textoDoAviso(tipo, analise, discreto = true) {
  const { previsto, faltam, atraso } = analise.atual;
  const quando = faltam === 0 ? 'hoje' : faltam === 1 ? 'amanhã' : `daqui a ${faltam} dias`;
  if (discreto) {
    if (tipo === 'menstruacao') return `📅 Lembrete da Sora: a data que você acompanha está prevista para ${quando} (${ddmm(previsto)}).`;
    if (tipo === 'atraso') return '📅 Lembrete da Sora: a data que você acompanha já passou. Se tiver novidade, atualize no painel.';
    return '📅 Lembrete da Sora: começou hoje o período que você pediu para acompanhar.';
  }
  if (tipo === 'menstruacao') return `🌸 Sua menstruação deve chegar ${quando} (${ddmm(previsto)}). É uma estimativa pelos seus registros.`;
  if (tipo === 'atraso') return `🌸 Sua menstruação estava prevista para ${ddmm(previsto)}, há ${atraso} dias. Quando descer, responda *menstruei hoje*.`;
  return '🌸 Sua janela fértil estimada começou. É uma estimativa pelos seus registros.';
}

// ── WhatsApp (frases estritas, sem IA) ─────────────────────────────────────
const QUANDO = '(hoje|ontem|anteontem|(?:no )?dia \\d{1,2}|(?:em |no dia |dia )?\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?)';
const limpar = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[.!?,]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:oi |ola )?(?:sora )?/, '');
const RE_INICIO = new RegExp(`^(?:eu )?(?:(?:acabei de )?menstruei|fiquei menstruada|(?:a )?(?:minha )?menstruacao (?:desceu|chegou|veio|comecou)|desceu (?:a )?(?:minha )?menstruacao)(?: ${QUANDO})?$`);
const RE_FIM = new RegExp(`^(?:a )?(?:minha )?menstruacao (?:acabou|terminou|parou|foi embora)(?: ${QUANDO})?$`);
const RE_PERGUNTA = /^(?:(?:quando|que dia|qual (?:o )?dia)(?: e que| que)? (?:vem|vai vir|chega|desce|vou|e|sera|comeca)(?: (?:a|minha|a minha|proxima|a proxima|minha proxima|a minha proxima))? ?(?:menstruacao|menstruar)(?: (?:vem|chega|desce|vai vir|vai descer))?|(?:quando )?(?:a )?minha (?:proxima )?menstruacao (?:vem|chega|desce|vai vir|vai descer|esta prevista|esta atrasada|ta atrasada|atrasou)(?: quando)?|quanto(?:s dias)? falta(?:m)? (?:pra|para) (?:a )?(?:minha )?(?:menstruacao|menstruar)|meu ciclo(?: menstrual)?|em que (?:fase|dia) do (?:meu )?ciclo (?:eu )?(?:estou|to)|(?:estou|to) (?:no|em) periodo fertil|(?:quando e )?(?:o )?meu periodo fertil)$/;

/** @returns {{tipo:'inicio'|'fim'|'pergunta', quando:string|null}|null} */
function lerComandoCiclo(mensagem) {
  const t = limpar(mensagem);
  if (t.length > 90 || !/menstru|ciclo|fertil/.test(t)) return null;
  let m = RE_INICIO.exec(t);
  if (m) return { tipo: 'inicio', quando: m[1] || null };
  m = RE_FIM.exec(t);
  if (m) return { tipo: 'fim', quando: m[1] || null };
  return RE_PERGUNTA.test(t) ? { tipo: 'pergunta', quando: null } : null;
}

const FASES = { menstrual: 'menstruação', folicular: 'fase folicular', fertil: 'janela fértil estimada', lutea: 'fase lútea' };

/** Resposta do WhatsApp pra "quando vem minha menstruação?". */
function resumoTexto(an) {
  const a = an.atual;
  if (!a) return '🌸 Ainda não tenho nenhuma menstruação registrada. Quando ela começar, me diga *menstruei hoje*.';
  if (an.modo === 'pausado') return '🌸 O acompanhamento do seu ciclo está pausado. Dá para retomar no painel, em Saúde > Ciclo.';
  if (a.sem_registro) return `🌸 A última menstruação que tenho aqui começou em ${ddmm(a.inicio)}. Se houve outra depois, me diga por exemplo *menstruei dia 10*.`;
  const l = [`🌸 *Dia ${a.dia} do ciclo*${a.fase ? ` (${FASES[a.fase]})` : ''}`];
  if (a.atraso > an.estatisticas.margem) l.push(`A menstruação estava prevista para ${ddmm(a.previsto)}, há ${a.atraso} dias.`);
  else if (a.atraso > 0 || a.faltam === 0) l.push(`A menstruação estava prevista para ${a.faltam === 0 ? 'hoje' : ddmm(a.previsto)} e pode chegar a qualquer momento.`);
  else l.push(`Próxima menstruação: por volta de *${ddmm(a.previsto)}* (${a.faltam === 1 ? 'amanhã' : `em ${a.faltam} dias`}), entre ${ddmm(a.previsto_de)} e ${ddmm(a.previsto_ate)}.`);
  const f = an.ciclos[an.ciclos.length - 1].fertil;
  if (f && an.hoje <= f.fim) l.push(`Janela fértil estimada: ${ddmm(f.inicio)} a ${ddmm(f.fim)}.`);
  l.push(f ? '_Estimativa pelos seus registros. Não serve para evitar gravidez._' : '_Estimativa pelos seus registros._');
  return l.join('\n');
}

module.exports = {
  MODOS, FLUXOS, CICLO_MIN, CICLO_MAX, DIST_MIN,
  analisar, validarPeriodo, validarDia, validarConfig, avisoDoDia, textoDoAviso, lerComandoCiclo, resumoTexto,
  dataReal, dias, ddmm, limpar, QUANDO, ontem: (hoje) => somarDias(hoje, -1),
};
