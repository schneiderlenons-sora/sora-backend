const supabase = require('../db/supabase');
const { enviarTexto, enviarImagem, enviarBotaoLink } = require('../services/mensageiro');
const { growShareCfg } = require('../services/growShare');
const { grafiaPorPalavra } = require('../services/descricaoTx');
const {
  periodoDaFrase, janela: janelaAgenda, montarAgenda,
} = require('../services/agendaWhatsapp');
const APP_URL_GROW = process.env.NEXT_PUBLIC_APP_URL || 'https://forsora.com';
const SORA_CAPA_GROW = process.env.SORA_CAPA_URL || `${APP_URL_GROW}/sora-capa.png`;
const handleSaude   = require('./saude');
const handleEstudos = require('./estudos');

const HUMORES = {
  'otimo': 5, 'ótimo': 5, 'feliz': 5, 'maravilhoso': 5, 'incrivel': 5, 'incrível': 5,
  'bem': 4, 'bom': 4, 'tranquilo': 4, 'tranquila': 4, 'animado': 4, 'animada': 4,
  'mais ou menos': 3, 'normal': 3, 'ok': 3, 'medio': 3,
  'mal': 2, 'triste': 2, 'ansioso': 2, 'ansiosa': 2, 'estressado': 2, 'estressada': 2, 'cansado': 2, 'cansada': 2,
  'irritado': 2, 'irritada': 2, 'nervoso': 2, 'nervosa': 2, 'desanimado': 2, 'desanimada': 2, 'empolgado': 5, 'empolgada': 5, 'motivado': 4, 'motivada': 4,
  'pessimo': 1, 'péssimo': 1, 'horrivel': 1, 'horrível': 1, 'deprimido': 1, 'deprimida': 1,
};

// A palavra que a pessoa usou já diz a emoção (services/bemEstar.js).
const EMOCAO_DA_PALAVRA = [
  [/^(feliz|maravilhos|incrivel)/, 'Alegria'], [/^empolgad|^animad/, 'Empolgação'], [/^motivad/, 'Motivação'], [/^tranquil/, 'Calma'],
  [/^trist/, 'Tristeza'], [/^deprimid|^desanimad/, 'Desânimo'], [/^ansios/, 'Ansiedade'], [/^estressad/, 'Estresse'], [/^irritad|^nervos/, 'Irritação'],
];

const regraDespensa = require('../services/despensa');
async function getOrCreateLista(grupoId) {
  const { data: existing } = await supabase.from('listas_compras')
    .select('id').eq('grupo_id', grupoId).eq('ativa', true).maybeSingle();
  if (existing) return existing.id;
  const { data: nova } = await supabase.from('listas_compras')
    .insert({ grupo_id: grupoId }).select('id').single();
  return nova.id;
}

// O servidor roda em UTC: depois das 21h, `new Date()` já é amanhã. Devolve um Date
// cujos campos locais (dia, mês, hora) são os de São Paulo, em qualquer fuso.
const agoraSP = () => new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
const { hojeSP } = require('../services/pesoRegistro');
const hi = require('../services/habitoIntervalo');
const dataCurta = (iso) => iso.split('-').reverse().slice(0, 2).join('/');

async function calcularStreak(habitoId) {
  const { data } = await supabase.from('registros_habito')
    .select('data, concluido').eq('habito_id', habitoId).eq('concluido', true)
    .order('data', { ascending: false }).limit(60);
  if (!data?.length) return 0;
  let streak = 0;
  const hoje = agoraSP(); hoje.setHours(0,0,0,0);
  for (let i = 0; i < data.length; i++) {
    const d = new Date(data[i].data + 'T12:00:00');
    const esperado = new Date(hoje); esperado.setDate(esperado.getDate() - i);
    if (d.toDateString() === esperado.toDateString()) streak++;
    else break;
  }
  return streak;
}

// ─── Parser PT de data/hora pra criar compromisso por linguagem natural ──
const isoD = (d) => { const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 10); };

function proximoDiaSemana(alvo) { // alvo: 0=dom .. 6=sab
  const hoje = agoraSP(); hoje.setHours(12, 0, 0, 0);
  const delta = (alvo - hoje.getDay() + 7) % 7; // hoje se cair hoje
  const d = new Date(hoje); d.setDate(d.getDate() + delta); return d;
}

// Mês escrito → índice do Date (0 = janeiro). Chave já em minúsculas.
const MES_PT = {
  janeiro: 0, fevereiro: 1, 'março': 2, marco: 2, abril: 3, maio: 4, junho: 5,
  julho: 6, agosto: 7, setembro: 8, outubro: 9, novembro: 10, dezembro: 11,
};

// Compromisso de MAIS DE UM DIA ("de 27 a 28/11") — regra em services/compromissoPeriodo.js.
const {
  lerPeriodoNaFrase, inicioDaBusca: inicioDaBuscaComp, cruzaIntervalo: cruzaIntervaloComp,
  diasNoIntervalo: diasNoIntervaloComp, ultimoDia: ultimoDiaComp, dataCurta: dataCurtaComp,
  intervaloDe: intervaloDeComp, marcasDoLembrete: marcasDoLembreteComp,
} = require('../services/compromissoPeriodo');

function parseDataPt(t) {
  const txt = ' ' + t.toLowerCase() + ' ';
  let m;
  if (/\bdepois de amanh[ãa](?=\W|$)/.test(txt)) { const d = agoraSP(); d.setDate(d.getDate() + 2); return { iso: isoD(d), matched: (txt.match(/depois de amanh[ãa]/) || [])[0] }; }
  if (/\bamanh[ãa](?=\W|$)/.test(txt))           { const d = agoraSP(); d.setDate(d.getDate() + 1); return { iso: isoD(d), matched: (txt.match(/amanh[ãa]/) || [])[0] }; }
  if (/\bhoje\b/.test(txt))                { return { iso: hojeSP(), matched: 'hoje' }; }
  // dd/mm(/yyyy)
  if (m = txt.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/)) {
    const dd = +m[1], mo = +m[2];
    const yy = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : agoraSP().getFullYear();
    return { iso: isoD(new Date(yy, mo - 1, dd, 12)), matched: m[0] };
  }
  // "dia 20" · "dia 20 de dezembro" · "dia 20 de dezembro de 2027"
  //
  // ⚠️ O MÊS ESCRITO ERA IGNORADO. Só o "dia 20" casava e o mês saía do
  // calendário: "dia 5 de janeiro" dito em novembro virava 5 de DEZEMBRO, e o
  // "de janeiro" ficava preso no título ("Festa da Ana de novembro").
  //
  // Só o formato COM "dia" ganhou o mês, de propósito: ele já era data antes,
  // então nenhuma frase muda de rumo (agenda × tarefa × nota) — muda só o mês,
  // que passa a ser o que a pessoa disse. "5 de dezembro" sem o "dia" continua
  // não sendo data: o Brasil é cheio de "Rua 25 de Março", "Av. 7 de Setembro".
  if (m = txt.match(/\bdia\s+(\d{1,2})(?:\s+de\s+(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+de\s+(\d{4}))?)?\b/)) {
    const dd = +m[1], now = agoraSP();
    if (m[2]) {
      const mo = MES_PT[m[2]];
      const yy = m[3] ? +m[3] : now.getFullYear();
      let d = new Date(yy, mo, dd, 12);
      if (d.getMonth() === mo) { // "dia 31 de fevereiro" não existe → regra antiga abaixo
        // Sem ano: a próxima vez que essa data acontece (agenda é futuro).
        if (!m[3] && d < new Date(now.getFullYear(), now.getMonth(), now.getDate())) d = new Date(yy + 1, mo, dd, 12);
        return { iso: isoD(d), matched: m[0] };
      }
      m = m[0].match(/^dia\s+(\d{1,2})/);
    }
    let d = new Date(now.getFullYear(), now.getMonth(), dd, 12);
    if (d < new Date(now.getFullYear(), now.getMonth(), now.getDate())) d = new Date(now.getFullYear(), now.getMonth() + 1, dd, 12);
    return { iso: isoD(d), matched: m[0] };
  }
  // dias da semana (0=dom..6=sab)
  const dias = ['domingo', 'segunda', 'ter[çc]a', 'quarta', 'quinta', 'sexta', 's[áa]bado'];
  const abbr = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'];
  for (let i = 0; i < 7; i++) {
    const re = new RegExp(`\\b(${dias[i]}(?:-feira)?|${abbr[i]})\\b`);
    const mm = txt.match(re);
    if (mm) {
      let d = proximoDiaSemana(i);
      if (/\b(que vem|que vem|pr[óo]xim[ao])\b/.test(txt) && isoD(d) === hojeSP()) d.setDate(d.getDate() + 7);
      return { iso: isoD(d), matched: mm[0] };
    }
  }
  return null;
}

function parseHoraPt(t) {
  const txt = t.toLowerCase();
  let m, hh = null, mm = 0, matched = null;
  if (/\bmeio[\s-]?dia\b/.test(txt))   return { hora: '12:00', matched: (txt.match(/meio[\s-]?dia/) || [])[0] };
  if (/\bmeia[\s-]?noite\b/.test(txt)) return { hora: '00:00', matched: (txt.match(/meia[\s-]?noite/) || [])[0] };
  if (m = txt.match(/\b(\d{1,2})[:h](\d{2})\b/))      { hh = +m[1]; mm = +m[2]; matched = m[0]; }
  else if (m = txt.match(/\b(\d{1,2})\s*h\b/))        { hh = +m[1]; matched = m[0]; }
  else if (m = txt.match(/\b(\d{1,2})\s*horas?\b/))   { hh = +m[1]; matched = m[0]; }
  else if (m = txt.match(/(?:^|\s)[àa]s\s+(\d{1,2})\b/)) { hh = +m[1]; matched = m[0].trim(); }
  if (hh == null) return null;
  if (/\bda\s+(tarde|noite)\b/.test(txt) && hh < 12) hh += 12;
  if (/\bda\s+manh[ãa](?=\W|$)/.test(txt) && hh === 12) hh = 0;
  if (hh > 23 || mm > 59) return null;
  return { hora: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`, matched };
}

const escaparRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ─── A IA NÃO PODE MEXER NA DATA QUE A PESSOA ESCREVEU ──────────────────────
//
// ⚠️ BUG REAL (set/2026), relatado por cliente e reproduzido: mandar
// "Dr.Aluísio Cardiologista, 25/09 às 10:00" (sem o verbo "marca", então o
// parser local não reconhece e cai no fallback de IA) fazia a IA traduzir pra
// "marca Dr.Aluísio Cardiologista QUINTA 10h" — ela converteu a data numérica
// em dia da semana e ERROU a conta: 25/09/2026 é SEXTA. O parser local então
// calculou a próxima quinta, 24/09, e o compromisso nasceu no dia errado.
//
// Converter dd/mm em dia da semana exige aritmética de calendário, que é
// exatamente onde LLM falha. O prompt foi corrigido (regra explícita +
// few-shot com data numérica), mas prompt NÃO É GARANTIA: medido no modelo
// real, "Dr. Aluísio" (com espaço) devolvia "dia 25" e "Dr.Aluísio" (sem
// espaço) devolvia "quinta" — a MESMA data, um caractere de diferença.
//
// Por isso a trava é aqui, no código: quando a pessoa escreveu a data de forma
// EXPLÍCITA (25/09, "dia 25"), ela vence o que a IA devolveu. Data relativa
// ("amanhã", "terça") fica de fora de propósito — ali a IA só repassa a
// palavra, e é o parser local quem faz a conta.
const RE_DATA_EXPLICITA = /^\d{1,2}\/\d{1,2}|^dia\s+\d{1,2}/i;

function preservarDataOriginal(mensagem, cmd) {
  if (!cmd) return cmd;
  // Período ("de 27 a 28/11"): vence o que a IA devolveu, pelo mesmo motivo da
  // data explícita abaixo — e a IA costuma resumir o período num dia só.
  const perOrig = lerPeriodoNaFrase(String(mensagem || ''), agoraSP());
  if (perOrig) {
    const perCmd = lerPeriodoNaFrase(cmd, agoraSP());
    if (perCmd && perCmd.inicio === perOrig.inicio && perCmd.fim === perOrig.fim) return cmd;
    const dtCmd = perCmd || parseDataPt(cmd.toLowerCase());
    const semData = dtCmd ? cmd.replace(new RegExp(escaparRe(dtCmd.matched), 'i'), ' ') : cmd;
    return `${semData.replace(/\s+/g, ' ').trim()} ${perOrig.matched}`;
  }
  const dtOrig = parseDataPt(String(mensagem || '').toLowerCase());
  if (!dtOrig || !RE_DATA_EXPLICITA.test(dtOrig.matched)) return cmd;

  const dtCmd = parseDataPt(cmd.toLowerCase());
  if (dtCmd && dtCmd.iso === dtOrig.iso) return cmd;            // IA manteve — ok
  if (!dtCmd) return `${cmd} ${dtOrig.matched}`;                 // IA PERDEU a data
  return cmd.replace(new RegExp(escaparRe(dtCmd.matched), 'i'), dtOrig.matched); // IA TROCOU
}

// ─── Antecedência do lembrete em MINUTOS, a partir da fala ──────────────
// "me avisa 1 dia antes" · "avisa 30 min antes" · "lembra 2h antes" · "na hora".
// Cap em 2 dias (2880) — é a janela que o cron JOB 1J consegue antecipar.
function parseAntecedenciaPt(t) {
  const txt = t.toLowerCase();
  let m;
  if (/\b(na\s+hora|no\s+hor[áa]rio|em\s+cima\s+da\s+hora)\b/.test(txt))
    return { minutos: 0, matched: (txt.match(/(?:me\s+)?(?:avis\w+|lembr\w+)?\s*(?:na\s+hora|no\s+hor[áa]rio|em\s+cima\s+da\s+hora)/) || ['na hora'])[0] };
  if (/\bmeia\s+hora\s+antes\b/.test(txt))
    return { minutos: 30, matched: (txt.match(/(?:me\s+)?(?:avis\w+|lembr\w+)?\s*meia\s+hora\s+antes/) || ['meia hora antes'])[0] };
  if (m = txt.match(/(?:(?:me\s+)?(?:avis\w+|lembr\w+)\s+)?(\d{1,2})\s*dias?\s+antes/)) return { minutos: Math.min(+m[1] * 1440, 2880), matched: m[0] };
  if (/\bum\s+dia\s+antes\b/.test(txt)) return { minutos: 1440, matched: (txt.match(/(?:me\s+)?(?:avis\w+|lembr\w+)?\s*um\s+dia\s+antes/) || ['um dia antes'])[0] };
  // "1h30 antes", "1 hora e meia antes". ⚠️ Com ESPAÇO ("15h 30 min antes") são
  // duas coisas: o evento às 15h e o aviso 30 min antes. Por isso só colado ou com "e".
  if (m = txt.match(/(?:(?:me\s+)?(?:avis\w+|lembr\w+)\s+)?(?:com\s+)?\b(\d{1,2}|uma|duas)\s*(?:h(?:oras?)?([0-5]\d)|(?:h|horas?)\s+e\s+(meia|[0-5]?\d))\s*(?:min|minutos?|mins?)?\s+(?:antes|de\s+anteced[êe]ncia)/))
    return { minutos: Math.min(({ uma: 1, duas: 2 }[m[1]] || +m[1]) * 60 + (m[3] === 'meia' ? 30 : +(m[2] || m[3])), 2880), matched: m[0] };
  if (m = txt.match(/(?:(?:me\s+)?(?:avis\w+|lembr\w+)\s+)?(?:com\s+)?\b(\d{1,2}|uma|duas)\s*(?:h|horas?)\s+de\s+anteced[êe]ncia/)) return { minutos: Math.min(({ uma: 1, duas: 2 }[m[1]] || +m[1]) * 60, 2880), matched: m[0] };
  if (m = txt.match(/(?:(?:me\s+)?(?:avis\w+|lembr\w+)\s+)?(\d{1,2})\s*(?:h|horas?)\s+antes/)) return { minutos: Math.min(+m[1] * 60, 2880), matched: m[0] };
  if (m = txt.match(/(?:(?:me\s+)?(?:avis\w+|lembr\w+)\s+)?(\d{1,3})\s*(?:min|minutos?|mins?)\s+antes/)) return { minutos: +m[1], matched: m[0] };
  return null;
}

// Texto humano da antecedência pra confirmação. minutos=null → default do sistema.
function fmtAntecedencia(minutos, temHora) {
  if (minutos == null)     return temHora ? 'Te aviso 1h antes' : 'Te aviso de manhã';
  if (minutos === 0)       return 'Te aviso na hora';
  if (minutos % 1440 === 0) { const d = minutos / 1440; return `Te aviso ${d} dia${d > 1 ? 's' : ''} antes`; }
  if (minutos % 60 === 0)   { const h = minutos / 60;  return `Te aviso ${h}h antes`; }
  if (minutos > 60)         return `Te aviso ${Math.floor(minutos / 60)}h${String(minutos % 60).padStart(2, '0')} antes`;
  return `Te aviso ${minutos} min antes`;
}

// Acesso às features Premium+ do Grow (Saúde, Estudos, Casa-avançada).
// Base (hábitos/tarefas/bem-estar/compras/agenda) é de todos os planos.
function temGrowPremium(user) {
  if (!user) return false;
  if (user.plano === 'premium' || user.plano === 'platinum') return true;
  if (user.plano_grow === 'grow_premium') return true;
  if (user.plano_grow === 'trial' && user.grow_trial_fim && new Date(user.grow_trial_fim) > new Date()) return true;
  return false;
}

// Comando direto de marcar ("marca/agenda/anota dentista terça 15h")
const RE_AGENDA_DIRETO = /^(?:marca[r]?|marque|agenda[r]?|agende|anota[r]?\s+(?:a[íi]\s+)?(?:que\s+)?|novo\s+compromisso|criar\s+compromisso|adiciona[r]?\s+compromisso)\s+/i;
// Verbos/substantivos de agenda que, JUNTO de uma data/hora, indicam compromisso.
const RE_AGENDA_NATURAL = /\b(me\s+)?lembr\w+\b|\b(anota[r]?|agenda[r]?|marca[r]?)\b|\b(reuni[ãa]o|consulta|compromisso|m[ée]dic[oa]|dentista|encontro|anivers[áa]rio|evento|call|entrevista|apresenta[çc][ãa]o|audi[êe]ncia|prova)\b/i;

// Detecta intenção de marcar compromisso — fast-path determinístico no webhook
// (sem depender do classificador de IA). Mesmo gatilho do handler.
function pareceCompromisso(mensagem) {
  const msg = (mensagem || '').toLowerCase().trim();
  if (RE_AGENDA_DIRETO.test(msg)) return true;
  if (RE_AGENDA_NATURAL.test(msg) && (parseDataPt(msg) || parseHoraPt(msg))) return true;
  return false;
}

// Mensagem que SÓ ajusta a antecedência do último compromisso ("me lembra 1 dia
// antes", "6 horas antes", "me avise 30 min antes"). Tem antecedência, NÃO tem
// data nova, e o que sobra é só "fluff" (me/pode/por favor/sora...).
function pareceAjusteLembrete(mensagem) {
  const msg = (mensagem || '').toLowerCase().trim();
  const ant = parseAntecedenciaPt(msg);
  if (!ant) return false;
  const base = msg.replace(ant.matched, ' ');
  if (parseDataPt(base)) return false; // tem data → é compromisso novo, não ajuste
  const fluff = base
    .replace(/^\s*sora[,!.\s]+/i, '')
    .replace(/\b(me|pode|poderia|consegue|por\s*favor|pf|ent[aã]o|a[íi]|ai|na\s+verdade|melhor|prefiro|quero|queria|sim|ok|isso|t[áa]|pra|para|o|de)\b/gi, ' ')
    .replace(/\b(me\s+)?(avis\w+|lembr\w+)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  return fluff.length === 0;
}

// Detector combinado pro fast-path do webhook (criar OU ajustar lembrete).
function pareceAgenda(mensagem) {
  return pareceCompromisso(mensagem) || pareceAjusteLembrete(mensagem);
}

// ═══════════════════════════════════════════════════════════════════════════
// QUICK-CAPTURE (local-first, sem IA): TAREFA e NOTA por linguagem natural.
// Roda no webhook ANTES do fast-path da Agenda. Regra de ouro pra não brigar
// com a Agenda: tarefa/nota só disparam SEM data/hora (com data é compromisso).
// ═══════════════════════════════════════════════════════════════════════════

const _low = (s) => (s || '').toLowerCase().replace(/^\s*sora[,!.:\s]+/i, '').trim();

// Tem data OU hora explícita? Reusa os parsers PT locais da Agenda.
function temDataHora(mensagem) {
  const s = _low(mensagem);
  return !!(parseDataPt(s) || parseHoraPt(s));
}

// ── TÍTULO DO COMPROMISSO ───────────────────────────────────────────────────
//
// Extraído do handler pra ficar TESTÁVEL (era código solto no meio do fluxo, e
// por isso o bug do "De cancelar o hotel" não tinha eval que o pegasse).
//
// Recebe o texto já sem o verbo de agenda e os matches de data/hora, e devolve
// só a informação principal: "me lembra de cancelar o hotel amanhã" →
// "Cancelar o hotel".
//
// ⚠️ A remoção da data/hora é CASE-INSENSITIVE de propósito. `parseDataPt`
// devolve `matched` já em minúsculas (ele trabalha sobre `t.toLowerCase()`),
// mas o título mantém o texto ORIGINAL — e `String.replace` com string é
// sensível a maiúsculas. Em áudio o Whisper capitaliza a primeira palavra, e
// frases como "Amanhã preciso ligar…" deixavam o "Amanhã" no título.
const CONECTORES_BORDA = '(?:de|do|da|dos|das|no|na|nos|nas|em|para|pra|pro|por|com|a|o|as|os|à|às|ao|aos|um|uma|e|que)';

// ── O QUE SAI JUNTO COM A DATA E A HORA ─────────────────────────────────────
//
// Relato do Bruno (24/11/2026): "marca santo antonio dia 29/11 as 8" salvou
// "Santo antonio DIA". O parser reconhece "29/11" e tira só isso — o "dia" que
// vinha antes ficava. Mesma família, medida no handler real antes do conserto:
//   "jantar NO DIA 29/11"          → "Jantar no dia"
//   "reunião NA sexta com o Pedro" → "Reunião na com o pedro"
//   "reunião às 15h com o Pedro"   → o "às" ficava no meio
// Na BORDA o laço de conectores já limpava; no MEIO da frase, não.
//
// ⚠️ Só sai o que está COLADO na data. "Festa DA Ana dia 29/11" mantém o "da":
// entre ele e a data está "Ana", que não é artigo.
//
// ⚠️ PALAVRA INTEIRA (INI/FIM). A remoção antiga era por pedaço de texto: a
// abreviação "qua" (quarta) apagava o miolo de "quadra" — "futebol na quadra
// qua 20h" virava "Futebol na dra".
const INI = '(?<![\\p{L}\\p{M}\\p{N}])';
const FIM = '(?![\\p{L}\\p{M}\\p{N}])';
const ANTES_DA_DATA = '(?:(?:no|na|em|pro|pra|para|at[ée]|do|da|nest[ae]|ness[ae])\\s+(?:(?:o|a)\\s+)?)?(?:pr[óo]xim[ao]\\s+)?(?:dia\\s+)?';
const DEPOIS_DA_DATA = '(?:[\\s-]+feira)?(?:\\s+que\\s+vem)?';
const ANTES_DA_HORA = '(?:(?:[àa]s|pelas|perto\\s+das)\\s+)?';

// `grafia` (opcional): a mensagem como a pessoa escreveu — ou uma lista delas,
// aplicadas em ordem (a última vence). O título é montado em minúsculas, porque
// todo o reconhecimento trabalha assim; no fim cada palavra volta à grafia
// original ("Reunião com Pedro", não "Reunião com pedro"). Ver
// `grafiaPorPalavra` em services/descricaoTx.js.
function tituloCompromisso(base, dt, hr, grafia) {
  const semAcento = (s) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '');
  const escapar = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  let t = String(base || '');
  // Case-insensitive: o `matched` vem minúsculo, o título pode não vir.
  if (dt?.matched) t = t.replace(new RegExp(INI + ANTES_DA_DATA + escapar(dt.matched) + DEPOIS_DA_DATA + FIM, 'giu'), ' ');
  if (hr?.matched) t = t.replace(new RegExp(INI + ANTES_DA_HORA + escapar(hr.matched) + FIM, 'giu'), ' ');

  t = t.replace(/\b(?:de|pela|pela)\s+(manh[ãa]|tarde|noite)\b/gi, ' ');
  t = t.replace(/\bda\s+(manh[ãa]|tarde|noite)\b/gi, ' ');
  // Verbos do pedido, em qualquer posição ("me lembra", "me avisa", "lembrar").
  t = t.replace(/\b(?:me\s+)?(?:avis\w+|lembr\w+)\b/gi, ' ');
  // ⚠️ `:` e `–—-` entram na limpeza. A versão antiga era `[,;.!?]` e deixava
  // "me lembra: de cancelar o hotel" virar ": de cancelar o hotel" — aí a
  // remoção do conector nunca disparava (a string não COMEÇA com "de") e o
  // título saía com o "de" preso. Transcrição de áudio adiciona esses sinais
  // com frequência.
  t = t.replace(/[,;.!?:·–—-]+/g, ' ').replace(/\s+/g, ' ').trim();

  // ⚠️ EM LOOP, nas duas pontas. Uma passada só resolvia "de cancelar" mas não
  // "de a reunião" nem o que sobra depois de tirar a data do meio da frase.
  // Era o bug do relato: "me lembra DE cancelar o hotel amanhã" salvava
  // "De cancelar o hotel".
  const inicio = new RegExp(`^${CONECTORES_BORDA}\\s+`, 'i');
  const fim    = new RegExp(`\\s+${CONECTORES_BORDA}$`, 'i');
  for (let i = 0; i < 4; i++) {
    const antes = t;
    t = t.replace(inicio, '').replace(fim, '').trim();
    if (t === antes) break;
  }

  if (!t || semAcento(t).length < 2) return 'Compromisso';
  for (const fonte of [].concat(grafia || [])) if (fonte) t = grafiaPorPalavra(t, fonte);
  // Inicial maiúscula só quando a 1ª palavra está toda minúscula: quem escreveu
  // "iPhone" ou "eBay" quis assim, e "IPhone" seria corrigir a pessoa.
  const primeira = (t.match(/^[\p{L}\p{M}\p{N}]+/u) || [''])[0];
  if (primeira !== primeira.toLowerCase()) return t;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// ── TAREFA ──────────────────────────────────────────────────────────────────
const RE_TAREFA_NL = /\b(?:me\s+)?lembr(?:a|ar|e)\s+de\b|\btenho\s+que\b|\bpreciso\s+(?:de\s+)?(?=[a-zà-ú]+(?:ar|er|ir)\b)|\bn[ãa]o\s+(?:posso\s+)?esquecer(?:\s+de)?\b|\bn[ãa]o\s+esque[çc]a\s+de\b|^(?:tarefa|todo|to-?do)\b|\b(?:anota[r]?|cria[r]?|adiciona[r]?|nova)\s+tarefa\b/i;

// Marcador EXPLÍCITO de tarefa ("tarefa: X", "tarefa X", "todo: X") logo no
// COMEÇO da mensagem — instrução inequívoca, ninguém começa um lançamento
// financeiro com a palavra "tarefa". Usado pelo webhook pra vencer o
// interpretador de finanças ANTES dele rodar: sem isso, "Tarefa melhorar
// sistema de gastos fixos... do painel" era sequestrado pelo detector de
// "gastos" (achava "do painel" como preposição+termo e respondia "Nenhum
// gasto encontrado para 'painel'"), porque o interpretador de finanças roda
// PRIMEIRO no webhook e, se achar qualquer ação, o Grow nem é chamado.
const RE_TAREFA_MARCADOR = /^\s*(?:tarefa|todo|to-?do)\s*[:\-]?\s*\S/i;
function temMarcadorTarefaExplicito(mensagem) {
  return RE_TAREFA_MARCADOR.test(_low(mensagem));
}

// "anota que" / "anota aí que" — quando embrulha um CUE de tarefa por dentro
// ("anota que tenho que X", "anota que preciso X"), é tarefa disfarçada de
// nota. Mesma regra que RE_NOTA_FRACA (mais abaixo) usa pra detectar nota;
// aqui também serve pra DESEMBRULHAR o texto ao extrair o título da tarefa.
// ⚠️ O verbo aceita as 4 formas que a pessoa realmente fala: "anota", "anote"
// (imperativo em -e, o MAIS comum por áudio), "anotar" e "anotem". Só
// `anota[r]?` deixava "Anote que eu tenho que X" passar inteiro pro título —
// era o bug do print do cliente.
// Entre o verbo e o "que" cabe recheio: "anota AÍ que", "anota TAMBÉM que",
// "anota PRA MIM que" — e eles podem se empilhar, por isso o `*`.
const RE_ANOTA_QUE = /^\s*anot(?:a|e|ar|em)\s+(?:(?:a[íi]|tamb[ée]m|pra\s+mim|pro\s+mim|por\s+favor|isso|tudo)\s+)*que\s+/i;

// O pedido pode vir NO FIM ("preciso terminar o trabalho, anota pra mim").
// Duas regras separadas de propósito, pra não comer conteúdo legítimo:
//   1. com vírgula → basta o verbo ("…, anota pra mim" / "…, pode anotar")
//   2. sem vírgula → exige objeto explícito ("… anota aí"), senão uma tarefa
//      que TERMINA em "anotar" (ex.: "preciso anotar") perderia o verbo.
const RE_PEDIDO_FINAL = [
  /\s*[,;]\s*(?:por\s+favor[,\s]+)?(?:pode|poderia|consegue)?\s*anot(?:a|e|ar|em)\b[^,;]*$/i,
  /\s+anot(?:a|e|ar|em)\s+(?:a[íi]|isso|tudo|pra\s+mim|pro\s+mim)\s*$/i,
  /\s*[,;]?\s*por\s+favor\s*$/i,
];

// "até <dia>" é PRAZO de tarefa, não horário de compromisso — ex.: "preciso
// terminar o relatório até sexta". Só conta como prazo quando NÃO tem hora
// junto ("até sexta às 15h" vira compromisso, não prazo de tarefa) e quando
// o "até" de fato introduz uma data reconhecida ("até o mercado", "até mais
// tarde" não têm data → parseDataPt devolve null e isso não vira prazo).
function prazoTarefa(mensagem) {
  const s = _low(mensagem);
  if (parseHoraPt(s)) return null;
  const m = s.match(/\bat[ée]\s+(.+)$/);
  if (!m) return null;
  return parseDataPt(m[1]);
}

// Frases que NÃO são tarefa (ajuda/venda/dúvida) — evita falso positivo.
const RE_NAO_TAREFA = /\b(ajuda|suporte|cancelar|como\s+funciona|quanto\s+custa|pre[çc]o|planos?|assinar|d[úu]vida)\b/i;

function pareceTarefa(mensagem) {
  const s = _low(mensagem);
  // Data comum → Agenda; "até <dia>" sem hora junto é PRAZO e continua tarefa.
  if (temDataHora(mensagem) && !prazoTarefa(mensagem)) return false;
  if (RE_NAO_TAREFA.test(s)) return false;
  return RE_TAREFA_NL.test(s);
}

const CAT_TAREFA = [
  [/passage|\bvoo\b|viagem|hotel|hosped|reserva|passaporte|\bmala\b|embarque/i, 'Viagem'],
  [/mercado|comprar|\bcompra\b|feira|super|padaria|a[çc]ougue|farm[áa]cia|lista\s+de\s+compras/i, 'Compras'],
  [/reuni[ãa]o|e-?mail|\bcliente\b|projeto|relat[óo]rio|apresenta|proposta|contrato|\bchefe\b|\bequipe\b|planilha|slide/i, 'Trabalho'],
  [/m[ée]dic|dentista|consulta|exame|rem[ée]dio|academia|treino|fisio|vacina|psic[óo]log/i, 'Saúde'],
  [/estud|\bprova\b|facul|\bcurso\b|\baula\b|li[çc][ãa]o|\btcc\b|monografia|reda[çc][ãa]o/i, 'Estudos'],
  [/faxina|limpeza|lavar|arrumar|conserto|manuten[çc]|jardim|\blixo\b|lou[çc]a|passar\s+roupa/i, 'Casa'],
  [/ligar|telefonar|responder|retornar|mandar\s+(?:mensagem|zap|whats)|whatsapp/i, 'Contatos'],
  [/pagar|boleto|fatura|\bpix\b|transfer|\bbanco\b|imposto|conta\s+de\s+(?:luz|[áa]gua|internet)/i, 'Financeiro'],
];
function categoriaTarefa(titulo) {
  for (const [re, cat] of CAT_TAREFA) if (re.test(titulo)) return cat;
  return null;
}

// Prefixos de intenção que podem vir EMPILHADOS — "Tarefa: Tarefa melhorar X"
// (usuário repetiu o marcador), "nova tarefa: X" (o "tarefa" aqui tem ":"
// grudado, mesmo bug do \s+ que afetava o marcador bruto). extrairTituloTarefa
// tira essa lista em LOOP até não sobrar nenhum — uma passada só deixava
// "Tarefa:" (dobrado) ou "tarefa:" (depois de "nova") grudado no título.
const PREFIXOS_TAREFA = [
  RE_ANOTA_QUE,
  // ⚠️ Pronome sujeito é o elo que faltava: depois de tirar "anota que" sobrava
  // "EU tenho que terminar X", e o `^tenho que` (ancorado) não casava mais —
  // o título saía "Eu tenho que terminar X". Como os prefixos rodam em LOOP,
  // tirar o "eu" aqui deixa o "tenho que" casar na volta seguinte.
  /^\s*eu\s+/i,
  /^\s*(?:me\s+)?lembr(?:a|ar|e)\s+de\s+/i,
  /^\s*tenho\s+que\s+/i,
  /^\s*preciso\s+(?:de\s+)?/i,
  /^\s*n[ãa]o\s+(?:posso\s+)?esquecer\s+(?:de\s+)?/i,
  /^\s*n[ãa]o\s+esque[çc]a\s+(?:de\s+)?/i,
  /^\s*(?:anota[r]?|cria[r]?|adiciona[r]?|nova)\s+tarefa\s*[:\-]?\s*(?:de\s+|que\s+|pra\s+|para\s+)?/i,
  // ⚠️ Precisa aceitar ":"/"-" depois de "tarefa": "Tarefa: X" com \s+ puro não
  // casava (o ":" quebra o \s+) e "Tarefa:" ficava GRUDADO no título — era o
  // bug real: painel mostrando "Tarefa: corrigir recorrências...".
  /^\s*(?:tarefa|todo|to-?do)\s*[:\-]?\s*/i,
];

function extrairTituloTarefa(mensagem) {
  let t = mensagem.replace(/^\s*sora[,!.:\s]+/i, '').trim();
  // O pedido no FIM sai antes dos prefixos: "preciso terminar o trabalho, anota
  // pra mim" tem cue nas DUAS pontas, e só tirar o da frente deixaria o
  // "anota pra mim" grudado no título.
  for (let i = 0; i < 3; i++) {
    const antes = t;
    for (const re of RE_PEDIDO_FINAL) t = t.replace(re, '');
    if (t === antes) break;
  }
  t = t.trim();
  for (let i = 0; i < 4; i++) {   // teto de segurança; na prática nunca repete mais que 2x
    const antes = t;
    for (const re of PREFIXOS_TAREFA) t = t.replace(re, '');
    if (t === antes) break;
  }
  t = t
    .replace(/\b(?:me\s+)?lembr(?:a|ar|e)\b/gi, ' ')
    // Prazo ("até sexta") sai do título — vira data_vencimento (prazoTarefa).
    // Só no FIM da frase e só quando parseDataPt confirma que é mesmo uma
    // data ("até o mercado", "até mais tarde" não têm data → fica no título).
    .replace(/\s+at[ée]\s+([^?!.]+)$/i, (frag, resto) => (parseDataPt(_low(resto)) ? '' : frag))
    .replace(/[?!.]+\s*$/, '')
    .replace(/\s+/g, ' ').trim();
  t = t.replace(/^(?:de|do|da|pra|para|o|a|que)\s+/i, '').trim();
  if (!t) return null;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// ── NOTA / INSIGHT ───────────────────────────────────────────────────────────
const RE_NOTA_FORTE = /\b(?:tive|tenho)\s+uma\s+ideia\b|\b(?:guarda[r]?|salva[r]?|anota[r]?)\s+(?:esse|essa|este|esta|isso|aqui|a|o)?\s*(?:insight|ideia|nota|anota[çc][ãa]o|pensamento)\b|^\s*(?:nota|ideia|insight|anota[çc][ãa]o)\s*[:\-]/i;
// Mesma regra que RE_ANOTA_QUE (declarada lá em cima, na seção TAREFA) —
// reusa o mesmo objeto pra não ter duas fontes da mesma regex divergindo.
const RE_NOTA_FRACA = RE_ANOTA_QUE;

function pareceNota(mensagem) {
  const s = _low(mensagem);
  if (RE_NOTA_FORTE.test(s)) return true;
  if (RE_NOTA_FRACA.test(s) && !temDataHora(mensagem)) {
    // "anota que tenho que X" / "anota que preciso X" / "anota que não
    // esqueça de X" é uma TAREFA disfarçada de nota — o "anota" aqui é sobre
    // REGISTRAR o pedido, não sobre guardar uma ideia solta. Se o que sobra
    // depois de "anota que" já tem um cue de tarefa, vira tarefa (pareceTarefa
    // cuida disso a seguir), não nota.
    const resto = s.replace(RE_NOTA_FRACA, '');
    if (RE_TAREFA_NL.test(resto)) return false;
    return true; // "anota que X" sem data
  }
  return false;
}

function extrairTextoNota(mensagem) {
  let t = mensagem.replace(/^\s*sora[,!.:\s]+/i, '').trim()
    .replace(/^\s*anota[r]?\s+(?:a[íi]\s+)?que\s+/i, '')
    .replace(/^\s*(?:guarda[r]?|salva[r]?|anota[r]?)\s+(?:esse|essa|este|esta|isso|aqui|a|o)?\s*(?:insight|ideia|nota|anota[çc][ãa]o|pensamento)\s*(?:de\s+que\s+|que\s+|sobre\s+|:|-)?\s*/i, '')
    .replace(/^\s*(?:tive|tenho)\s+uma\s+ideia\s*(?:sobre\s+|de\s+|:|-)?\s*/i, '')
    .replace(/^\s*(?:nota|ideia|insight|anota[çc][ãa]o)\s*[:\-]\s*/i, '')
    .replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

const RE_NOTA_CONSULTAR = /\b(?:o\s+que\s+(?:eu\s+)?(?:anotei|guardei|salvei)|minhas?\s+(?:notas?|ideias?|anota[çc][õo]es|insights?)|(?:procura[r]?|acha[r]?|busca[r]?|encontra[r]?|cad[êe]|qual\s+(?:foi\s+)?(?:a\s+)?|quais)\s+(?:minha\s+|as\s+)?(?:nota|ideia|anota[çc][ãa]o|insight)|o\s+que\s+eu\s+(?:disse|falei|pensei)\s+sobre)\b/i;

function pareceConsultaNota(mensagem) {
  return RE_NOTA_CONSULTAR.test(_low(mensagem));
}

const _STOP_NOTA = new Set(['o','a','os','as','que','eu','anotei','guardei','salvei','disse','falei','pensei','minha','minhas','meu','meus','nota','notas','ideia','ideias','anotacao','anotacoes','insight','insights','procura','procurar','acha','achar','busca','buscar','encontra','encontrar','cade','qual','quais','foi','foram','era','eram','sobre','de','da','do','das','dos']);
function termoConsultaNota(mensagem) {
  const norm = (w) => w.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const palavras = _low(mensagem).replace(/[?!.,]/g, ' ').split(/\s+/)
    .filter((w) => w && !_STOP_NOTA.has(norm(w)));  // mantém a palavra ORIGINAL (com acento)
  const t = palavras.join(' ').trim();
  return t || null;
}

async function buscarNotas(userId, termo) {
  let query = supabase.from('notas').select('id, texto, titulo, created_at')
    .eq('user_id', userId).order('created_at', { ascending: false }).limit(5);
  const palavras = (termo || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\wà-ú ]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3).slice(0, 4);
  if (palavras.length) {
    query = query.or(palavras.flatMap((w) => [`texto.ilike.%${w}%`, `titulo.ilike.%${w}%`]).join(','));
  }
  const { data, error } = await query;
  if (error) return [];
  return data || [];
}

// Dispatcher chamado pelo webhook. Retorna true se TRATOU (tarefa/nota); senão
// false (segue o fluxo normal: agenda/FAQ/IA). Nunca lança.
async function capturaRapida(mensagem, ctx) {
  const { phone, grupoId, user } = ctx;

  // 1) CONSULTAR nota
  if (pareceConsultaNota(mensagem)) {
    const termo = termoConsultaNota(mensagem);
    const notas = await buscarNotas(user.id, termo);
    if (!notas.length) {
      await enviarTexto(phone, termo
        ? `🔎 Não achei nenhuma nota sobre "${termo}". Pra salvar: *anota que ...* ou *tive uma ideia ...*`
        : '📝 Você ainda não salvou nenhuma nota. Guarde uma com *anota que ...* ou *tive uma ideia ...* 😉');
      return true;
    }
    const linhas = notas.map((n) => `• ${(n.texto || '').length > 180 ? n.texto.slice(0, 180) + '…' : n.texto}`);
    await enviarTexto(phone, `📝 *Suas notas${termo ? ` sobre "${termo}"` : ''}* (${notas.length})\n\n${linhas.join('\n\n')}`);
    return true;
  }

  // 2) SALVAR nota
  if (pareceNota(mensagem)) {
    const texto = extrairTextoNota(mensagem);
    if (!texto) return false;
    const titulo = texto.length > 60 ? texto.slice(0, 57) + '…' : texto;
    const { error } = await supabase.from('notas').insert({
      grupo_id: grupoId, user_id: user.id, texto, titulo, origem: ctx.origem === 'audio' ? 'audio' : 'texto',
    });
    if (error) {
      // Detalhe técnico só no log: o cliente não precisa ler "migration".
      console.warn('[grow/nota] salvar falhou:', error.message);
      await enviarTexto(phone, '😕 Não consegui salvar a nota agora. Tenta de novo em instantes.');
      return true;
    }
    await enviarTexto(phone, `📝 *Nota salva!*\n\n_${titulo}_\n\nPra achar depois: *o que anotei sobre ...* — ou no painel, em *Drive → Notas*.`);
    return true;
  }

  // 3) CRIAR tarefa
  if (pareceTarefa(mensagem)) {
    const titulo = extrairTituloTarefa(mensagem);
    if (!titulo) return false;
    const s = _low(mensagem);
    let prioridade = 'media';
    if (/urgente|urgent[ií]ssim/i.test(s)) prioridade = 'urgente';
    else if (/importante|prioridade\s+alta/i.test(s)) prioridade = 'alta';
    const categoria = categoriaTarefa(titulo);
    // Prazo ("preciso terminar o relatório até sexta") — coluna já existe
    // (data_vencimento), o painel já lê/edita ela; só faltava o WhatsApp gravar.
    const prazo = prazoTarefa(mensagem);
    const novaTarefa = { grupo_id: grupoId, user_id: user.id, criado_por: user.id, titulo, prioridade };
    if (prazo) novaTarefa.data_vencimento = prazo.iso;
    const { data: tarefa, error } = await supabase.from('tarefas')
      .insert(novaTarefa).select('id').single();
    if (error) { await enviarTexto(phone, '😕 Não consegui criar a tarefa agora. Tenta de novo em instantes.'); return true; }
    // Categoria em update TOLERANTE (coluna nova — migration 062). Se ainda não
    // rodou, a tarefa fica sem categoria no banco; a resposta já mostra a inferida.
    if (categoria) { await supabase.from('tarefas').update({ categoria }).eq('id', tarefa.id); }
    const priTag = prioridade === 'urgente' ? ' 🔴 URGENTE' : prioridade === 'alta' ? ' 🟠 Alta prioridade' : '';
    const prazoTxt = prazo
      ? `\n📅 Prazo: ${new Date(prazo.iso + 'T12:00:00').toLocaleDateString('pt-BR', { day: '2-digit', month: 'long' })}`
      : '';
    await enviarTexto(phone, `📋 *Tarefa criada*${priTag}\n\n${titulo}${categoria ? `\n🏷️ ${categoria}` : ''}${prazoTxt}\n\nVer todas: *tarefas*`);
    return true;
  }

  return false;
}

module.exports = async function handleGrow(mensagem, ctx, opts = {}) {
  const { phone, grupoId, user } = ctx;
  // Tira o vocativo "Sora," do começo — senão quebra as âncoras ^ de vários
  // padrões (ex.: "Sora, comi 2 ovos" não casava o registro de refeição).
  mensagem = (mensagem || '').replace(/^\s*sora[,!.:\s]+/i, '');
  const msg = mensagem.toLowerCase().trim();
  const growPremium = temGrowPremium(user);

  // Privacidade do Grow: Hábitos/Tarefas/Agenda são sempre por user.id.
  // Casa (despensa/receitas/manutenções/compras) lê por grupo_id só quando
  // a flag do grupo está ligada — senão por user.id. Coleções não passam aqui.
  const cfg = await growShareCfg(grupoId);
  const escCasa = (q) => cfg.casa ? q.eq('grupo_id', grupoId) : q.eq('user_id', user.id);

  // Saúde e Estudos são Premium+ — só roteia pra esses handlers se o plano dá
  // acesso (medicamentos, peso, água, treino, consultas / estudei, provas, notas).
  if (growPremium) {
    const tratouSaude = await handleSaude(mensagem, ctx);
    if (tratouSaude) return;
    const tratouEstudos = await handleEstudos(mensagem, ctx);
    if (tratouEstudos) return;
  }

  // ── LISTAR (hábitos / tarefas / compras) ────────────────────────────
  if (/^(meus\s+habitos|habitos|meus\s+hábitos|hábitos)$/i.test(msg)) {
    const { data: lista } = await supabase.from('habitos')
      .select('*').eq('user_id', user.id).eq('ativo', true);
    if (!lista?.length) {
      await enviarTexto(phone, '🌱 Voce ainda nao tem habitos cadastrados. Crie no painel Grow ou diga: *novo habito beber agua*');
      return;
    }
    const hoje = hojeSP();
    const { data: regs } = await supabase.from('registros_habito')
      .select('habito_id, concluido, data').eq('user_id', user.id).eq('data', hoje);
    const concluidos = new Set((regs || []).filter(r => r.concluido).map(r => r.habito_id));
    // "A cada X dias" que ainda não chegou vai num bloco à parte, com a data.
    const habitos = await hi.comHistorico(supabase, lista, hoje);
    const depois = habitos.filter(h => hi.porIntervalo(h) && !hi.ehDoDia(h, hi.feitosDe(h, regs), hoje));
    const linhas = habitos.filter(h => !depois.includes(h)).map(h => `${concluidos.has(h.id) ? '✅' : '⬜'} ${h.icone} ${h.nome}`);
    const blocoDepois = depois.map(h => {
      const prox = hi.proximaData(h, hi.feitosDe(h, regs), hoje);
      return `${h.icone} ${h.nome} · ${dataCurta(prox)} (${hi.quandoTexto(prox, hoje)})`;
    });
    await enviarTexto(phone, `🌱 *Seus habitos de hoje*\n\n${linhas.join('\n') || 'Nada pra hoje.'}`
      + (blocoDepois.length ? `\n\n📅 *Mais pra frente*\n${blocoDepois.join('\n')}` : '')
      + '\n\nPara marcar: *fiz [nome do habito]*');
    return;
  }

  if (/^(minhas\s+tarefas|tarefas|todo|todos)$/i.test(msg)) {
    const { data: tarefas } = await supabase.from('tarefas')
      .select('titulo, prioridade').eq('user_id', user.id).eq('concluida', false)
      .order('created_at', { ascending: false }).limit(15);
    if (!tarefas?.length) {
      await enviarTexto(phone, '✨ Nenhuma tarefa pendente! Voce esta em dia.');
      return;
    }
    const priIcon = { urgente: '🔴', alta: '🟠', media: '🟡', baixa: '🟢' };
    const linhas = tarefas.map(t => `${priIcon[t.prioridade] || '🟡'} ${t.titulo}`);
    await enviarTexto(phone, `📋 *Tarefas pendentes* (${tarefas.length})\n\n${linhas.join('\n')}\n\nPara criar: *tarefa [titulo]*`);
    return;
  }

  // ── Casa (Compras, Despensa, Receitas, Manutenções) = Premium+ ──────
  // Intercepta TODOS os comandos de Casa antes dos handlers abaixo; Básico
  // vê o convite de upgrade. (Hábitos, Tarefas, Agenda e Bem-estar são base.)
  if (!growPremium && (
        /^(lista\s+de\s+compras|minha\s+lista|compras)$/i.test(msg)
        || /\bcomprar\s+/i.test(msg)
        || /^(limpar\s+(a\s+)?lista|enviar\s+(a\s+)?lista)\b/i.test(msg)
        || /\b(manuten[çc]|despensa|receita|cozinh|ingrediente)/i.test(msg)
        || /^(acabou|acabando|t[aá]\s+acabando|est[aá]\s+acabando)\b/i.test(msg)
        || /o\s+que\s+.*(cozinhar|falta\s+em\s+casa)/i.test(msg))) {
    await enviarBotaoLink(phone, {
      message:
        '🔒 *Casa* — lista de compras, despensa, receitas e manutenções — faz parte do plano *Premium*.\n\n' +
        'No seu plano você já tem hábitos, tarefas, agenda e bem-estar. ✨',
      label: 'Ver os planos',
      url: `${APP_URL_GROW}/planos`,
    });
    return;
  }

  if (/^(lista\s+de\s+compras|minha\s+lista|compras)$/i.test(msg)) {
    const { data: lista } = await supabase.from('listas_compras')
      .select('id').eq('grupo_id', grupoId).eq('ativa', true).maybeSingle();
    if (!lista) { await enviarTexto(phone, '🛒 Lista vazia. Adicione: *comprar leite*'); return; }
    let qItens = supabase.from('itens_lista_compras')
      .select('nome, quantidade, unidade, comprado').eq('lista_id', lista.id);
    if (!cfg.casa) qItens = qItens.eq('user_id', user.id);
    const { data: itens } = await qItens
      .order('comprado').order('created_at', { ascending: false });
    if (!itens?.length) { await enviarTexto(phone, '🛒 Lista vazia. Adicione: *comprar leite*'); return; }
    const linhas = itens.map(i => `${i.comprado ? '✅' : '⬜'} ${i.nome}${regraDespensa.qtdDaLista(i)}`);
    const pendentes = itens.filter(i => !i.comprado).length;
    await enviarTexto(phone, `🛒 *Lista de compras* (${pendentes} pendente${pendentes === 1 ? '' : 's'})\n\n${linhas.join('\n')}`);
    return;
  }

  let m;

  // ── MANUTENÇÕES: listar ─────────────────────────────────────────────
  if (/^(minhas\s+manuten[çc][õo]es|manuten[çc][õo]es|manuten[çc][aã]o)$/i.test(msg)) {
    const { data: mans } = await escCasa(supabase.from('manutencoes')
      .select('nome, icone, frequencia_dias, ultima_data'));
    if (!mans?.length) {
      await enviarTexto(phone, '🔧 Nenhuma manutenção cadastrada. Adicione no painel: *Casa → Manutenções*.');
      return;
    }
    const hoje = agoraSP(); hoje.setHours(0, 0, 0, 0);
    const linhas = mans.map(mn => {
      let dias = 0;
      if (mn.ultima_data) {
        const prox = new Date(mn.ultima_data + 'T12:00:00');
        prox.setDate(prox.getDate() + (mn.frequencia_dias || 90));
        prox.setHours(0, 0, 0, 0);
        dias = Math.round((prox - hoje) / 86400000);
      }
      const ic = !mn.ultima_data ? '🆕' : dias < 0 ? '🔴' : dias <= 7 ? '🟡' : '🟢';
      const txt = !mn.ultima_data ? 'nunca feita' : dias < 0 ? `atrasada ${-dias}d` : dias === 0 ? 'vence hoje' : `em ${dias}d`;
      return `${ic} ${mn.icone || '🔧'} ${mn.nome} — ${txt}`;
    });
    await enviarTexto(phone, `🔧 *Manutenções da casa*\n\n${linhas.join('\n')}\n\nPra marcar feita: *fiz a manutenção [nome]*`);
    return;
  }

  // ── MANUTENÇÕES: marcar feita (antes do "fiz X" de hábitos) ──────────
  if ((m = msg.match(/^(?:fiz|fa[çc]o|completei|realizei)\s+(?:a\s+)?manuten[çc][aã]o\s+(?:d[eoa]s?\s+)?(.+)$/i))) {
    const termo = m[1].trim();
    const { data: achados } = await escCasa(supabase.from('manutencoes')
      .select('id, nome, icone, frequencia_dias')).ilike('nome', `%${termo}%`);
    if (!achados?.length) {
      await enviarTexto(phone, `❌ Não encontrei manutenção com *"${termo}"*. Cadastre no painel: *Casa → Manutenções*.`);
      return;
    }
    const man = achados[0];
    const hojeStr = hojeSP();
    await supabase.from('manutencoes').update({ ultima_data: hojeStr, lembrete_ultimo: null }).eq('id', man.id);
    const prox = agoraSP(); prox.setDate(prox.getDate() + (man.frequencia_dias || 90));
    await enviarTexto(phone, `✅ *${man.icone || '🔧'} ${man.nome}* marcada como feita hoje!\n\n📅 Próxima: ${prox.toLocaleDateString('pt-BR')}`);
    return;
  }

  // ── CRIAR HABITO ────────────────────────────────────────────────────
  if ((m = msg.match(/^(?:novo|criar|adicionar)\s+h[aá]bito\s+(.+)$/i))) {
    const { nome, intervalo } = hi.lerIntervalo(m[1]); // "… a cada 15 dias"
    const { data: h, error } = await supabase.from('habitos').insert({
      grupo_id: grupoId, user_id: user.id, nome, icone: '🎯', cor: '#7c3aed',
      ...(intervalo ? { intervalo_dias: intervalo, intervalo_inicio: hojeSP() } : {}),
    }).select().single();
    if (error) {
      console.error('[grow/habito] criar:', error.message);
      await enviarTexto(phone, '😕 Não consegui criar o hábito agora. Tenta de novo em instantes.');
      return;
    }
    const repete = intervalo ? `\n🔁 A cada ${intervalo} dias, a partir de hoje` : '';
    await enviarTexto(phone, `🌱 *Habito criado!*\n\n🎯 ${h.nome}${repete}\n\nPara marcar como feito hoje: *fiz ${nome}*`);
    return;
  }

  // ── MARCAR TODOS OS HABITOS DE HOJE ─────────────────────────────────
  // Vem ANTES do "fiz [nome]" pra "fiz todos" não cair na busca por nome.
  if (/^(?:fiz|completei|conclu[ií]|terminei|marquei|fechei)\s+(?:todos?|tudo)(?:\s+(?:os\s+)?h[aá]bitos?)?(?:\s+(?:de\s+)?hoje)?$/i.test(msg)) {
    const hoje = hojeSP();
    const { data: ativos } = await supabase.from('habitos')
      .select('*').eq('user_id', user.id).eq('ativo', true);
    const habitos = await hi.comHistorico(supabase, ativos, hoje);
    const doDia = habitos.filter(h => hi.ehDoDia(h, hi.feitosDe(h, []), hoje));
    if (!doDia.length) {
      await enviarTexto(phone, '🌱 Voce nao tem habitos pra hoje. Crie no painel ou diga: *novo habito beber agua*');
      return;
    }
    await supabase.from('registros_habito').upsert(
      doDia.map(h => ({ habito_id: h.id, grupo_id: grupoId, user_id: user.id, data: hoje, concluido: true })),
      { onConflict: 'habito_id,data' }
    );
    const lista = doDia.map(h => `✅ ${h.icone} ${h.nome}`).join('\n');
    await enviarTexto(phone, `🎉 *${doDia.length} habito${doDia.length === 1 ? '' : 's'} de hoje marcado${doDia.length === 1 ? '' : 's'}!*\n\n${lista}\n\nMandou bem! 💪`);
    return;
  }

  // ── MARCAR HABITO COMO FEITO ────────────────────────────────────────
  if ((m = msg.match(/^(?:fiz|completei|conclu[ií]|terminei|marquei)\s+(.+)$/i))) {
    const termo = m[1].trim();
    const { data: habitos } = await supabase.from('habitos')
      .select('*').eq('user_id', user.id).eq('ativo', true)
      .ilike('nome', `%${termo}%`);
    if (!habitos?.length) {
      await enviarTexto(phone, `❌ Nao encontrei habito com *"${termo}"*.\nCrie com: *novo habito ${termo}*`);
      return;
    }
    if (habitos.length > 1) {
      const lista = habitos.map(h => `• ${h.icone} ${h.nome}`).join('\n');
      await enviarTexto(phone, `🤔 Mais de um habito com *"${termo}"*:\n${lista}\n\nSeja mais especifico.`);
      return;
    }
    const habito = habitos[0];
    const hoje = hojeSP();
    await supabase.from('registros_habito').upsert(
      { habito_id: habito.id, grupo_id: grupoId, user_id: user.id, data: hoje, concluido: true },
      { onConflict: 'habito_id,data' }
    );
    if (hi.porIntervalo(habito)) {
      await enviarTexto(phone, `✅ *${habito.icone} ${habito.nome}* concluido hoje!\n\n📅 Próxima vez: ${dataCurta(hi.somaDias(hoje, habito.intervalo_dias))} (a cada ${habito.intervalo_dias} dias)`);
      return;
    }
    const streak = await calcularStreak(habito.id);
    const cauda = streak >= 30 ? ` 🏆 *${streak} dias seguidos!* Voce e uma maquina!`
              : streak >= 14 ? ` 🔥 *${streak} dias seguidos!* Imparavel!`
              : streak >= 7  ? ` 🔥 *${streak} dias seguidos!*`
              : streak > 1   ? ` Sequencia: ${streak} dias!`
              : '';
    await enviarTexto(phone, `✅ *${habito.icone} ${habito.nome}* concluido hoje!${cauda}`);
    return;
  }

  // ── CRIAR TAREFA ────────────────────────────────────────────────────
  if ((m = msg.match(/^(?:tarefa|todo|lembrar\s+de|preciso|anota[r]?\s+tarefa)\s+(.+)$/i))) {
    const titulo = m[1].trim();
    let prioridade = 'media';
    if (/urgente|urgent[ií]ssim/i.test(titulo)) prioridade = 'urgente';
    else if (/importante|prioridade\s+alta/i.test(titulo)) prioridade = 'alta';
    const { data: t } = await supabase.from('tarefas').insert({
      grupo_id: grupoId, user_id: user.id, titulo, prioridade, criado_por: user.id,
    }).select().single();
    const priLabel = { urgente: ' 🔴 URGENTE', alta: ' 🟠 Alta prioridade', media: '', baixa: ' 🟢' };
    await enviarTexto(phone, `📋 *Tarefa criada*${priLabel[prioridade]}\n\n${t.titulo}\n\nVer todas: *tarefas*`);
    return;
  }

  // ── DESPENSA: listar status ─────────────────────────────────────────
  if (/^(minha\s+despensa|despensa|o\s+que\s+(t[aá]|est[aá])\s+acabando|que\s+falta\s+em\s+casa)$/i.test(msg)) {
    const { data: itens } = await escCasa(supabase.from('despensa_itens')
      .select('*'));
    if (!itens?.length) {
      await enviarTexto(phone, '🧺 Sua despensa está vazia. Cadastre o que costuma ter em casa no painel, ou diga *acabou o café* que eu já começo a montar.');
      return;
    }
    const ic = { tem: '✅', acabando: '🟡', acabou: '🔴' };
    const ordem = { acabou: 0, acabando: 1, tem: 2 };
    const linhas = itens
      .sort((a, b) => (ordem[a.status] ?? 3) - (ordem[b.status] ?? 3))
      .map(i => `${ic[i.status] || '•'} ${i.nome}${regraDespensa.contado(i) && Number(i.quantidade) > 0 ? ` · ${regraDespensa.fmtQtd(i.quantidade, i.unidade)}` : ''}`);
    const faltando = itens.filter(i => i.status !== 'tem').length;
    const contado = itens.find(i => regraDespensa.contado(i) && Number(i.quantidade) > 0);
    const dica = contado ? `Pra dar baixa: *usei 1 ${contado.nome.toLowerCase()}*`
      : `Quer contar a quantidade? Diga: *tenho 5 ${require('../services/despensaComando').nomeNoPlural(itens[0].nome)} na despensa*`;
    await enviarTexto(phone, `🧺 *Sua despensa*\n\n${linhas.join('\n')}\n\n${faltando ? `🛒 ${faltando} ${faltando === 1 ? 'item' : 'itens'} pra repor. Ver: *lista de compras*` : 'Tudo abastecido! 🎉'}\n\n${dica}`);
    return;
  }

  // ── DESPENSA: marcar acabou / acabando ──────────────────────────────
  if ((m = msg.match(/^(?:acabou|acabando|t[aá]\s+acabando|est[aá]\s+acabando)\s+(?:o|a|os|as)\s+(.+)$/i))
    || (m = msg.match(/^(?:acabou|acabando)\s+(.+)$/i))) {
    const termo = m[1].trim();
    const novoStatus = /acabando/i.test(msg) ? 'acabando' : 'acabou';
    const { data: emCasa } = await escCasa(supabase.from('despensa_itens').select('*'));
    // Nome igual vence o parecido ("café" não marca "Café descafeinado").
    const achados = require('../services/despensaComando').acharItens(emCasa, termo);
    let item;
    if (achados.length) {
      // Item contado: "acabou" zera a quantidade (senão a tela diria "5" e "Acabou").
      const { patch } = regraDespensa.montarCampos({ status: novoStatus }, achados[0]);
      const { data: salvo } = await supabase.from('despensa_itens')
        .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', achados[0].id).select().single();
      item = salvo || achados[0];
    } else {
      const { data: novo } = await supabase.from('despensa_itens')
        .insert({ grupo_id: grupoId, user_id: user.id, nome: termo, status: novoStatus }).select().single();
      item = novo;
    }
    // Garante na lista de compras (linkado, sem duplicar)
    await regraDespensa.sincronizarLista(supabase, grupoId, item);
    await enviarTexto(phone, `🛒 *${item.nome}* ${novoStatus === 'acabando' ? 'tá acabando' : 'acabou'} — já coloquei na lista de compras!\n\nVer lista: *lista de compras*`);
    return;
  }

  // ── RECEITAS: o que dá pra cozinhar com o que tem em casa ───────────
  if (/^(?:o\s+que\s+(?:eu\s+)?(?:posso|d[aá]\s+(?:pra?|para))\s+cozinhar|o\s+que\s+(?:eu\s+)?fa[çc]o\s+(?:pra?|para)\s+(?:comer|jantar|almo[çc]ar)|sugest[ãa]o\s+de\s+receita)/i.test(msg)) {
    const { data: receitas } = await escCasa(supabase.from('receitas')
      .select('id, nome, icone'));
    if (!receitas?.length) {
      await enviarTexto(phone, '🍳 Você ainda não cadastrou receitas. Crie no painel: *Casa → Receitas*.');
      return;
    }
    const { data: ings } = await supabase.from('receita_ingredientes')
      .select('receita_id, nome').in('receita_id', receitas.map(r => r.id));
    const { data: despensa } = await escCasa(supabase.from('despensa_itens')
      .select('nome, status'));
    const tem = (despensa || []).filter(d => d.status === 'tem').map(d => d.nome.toLowerCase());
    const temIng = nome => tem.some(t => t.includes(nome.toLowerCase()) || nome.toLowerCase().includes(t));
    const ranking = receitas.map(r => {
      const lista = (ings || []).filter(i => i.receita_id === r.id);
      const ok = lista.filter(i => temIng(i.nome)).length;
      return { r, ok, total: lista.length, falta: lista.length - lista.filter(i => temIng(i.nome)).length };
    }).filter(x => x.total > 0).sort((a, b) => a.falta - b.falta);
    if (!ranking.length) {
      await enviarTexto(phone, '🍳 Suas receitas estão sem ingredientes cadastrados. Adicione no painel: *Casa → Receitas*.');
      return;
    }
    const prontas = ranking.filter(x => x.falta === 0);
    const quase = ranking.filter(x => x.falta > 0 && x.falta <= 2);
    let txt = '🍳 *O que dá pra cozinhar*\n';
    if (prontas.length) txt += `\n✅ *Dá pra fazer agora:*\n${prontas.map(x => `${x.r.icone || '🍳'} ${x.r.nome}`).join('\n')}`;
    if (quase.length) txt += `\n\n🛒 *Quase lá (falta pouco):*\n${quase.map(x => `${x.r.icone || '🍳'} ${x.r.nome} — falta ${x.falta} item${x.falta === 1 ? '' : 's'}`).join('\n')}`;
    if (!prontas.length && !quase.length) txt += '\nNenhuma receita pronta com o que tem na despensa. Dá uma olhada na sua lista de compras! 🛒';
    txt += '\n\nPra cozinhar e mandar o que falta pra lista: *cozinhar [receita]*';
    await enviarTexto(phone, txt);
    return;
  }

  // ── RECEITAS: listar ────────────────────────────────────────────────
  if (/^(minhas\s+receitas|receitas)$/i.test(msg)) {
    const { data: receitas } = await escCasa(supabase.from('receitas')
      .select('id, nome, icone, tempo_min, porcoes'))
      .order('created_at', { ascending: false });
    if (!receitas?.length) {
      await enviarTexto(phone, '🍳 Você ainda não tem receitas. Cadastre no painel: *Casa → Receitas*.');
      return;
    }
    const linhas = receitas.map(r => {
      const meta = [r.tempo_min ? `${r.tempo_min}min` : null, r.porcoes ? `${r.porcoes} porç.` : null].filter(Boolean).join(' · ');
      return `${r.icone || '🍳'} ${r.nome}${meta ? ` — ${meta}` : ''}`;
    });
    await enviarTexto(phone, `🍳 *Suas receitas* (${receitas.length})\n\n${linhas.join('\n')}\n\nVer ingredientes: *receita [nome]*\nCozinhar: *cozinhar [nome]*`);
    return;
  }

  // ── RECEITAS: cozinhar (manda o que falta pra lista de compras) ─────
  if ((m = msg.match(/^(?:vou\s+cozinhar|cozinhar|fazer\s+(?:a\s+)?receita|preparar)\s+(.+)$/i))) {
    const termo = m[1].trim();
    const { data: achadas } = await escCasa(supabase.from('receitas')
      .select('id, nome, icone')).ilike('nome', `%${termo}%`);
    if (!achadas?.length) {
      await enviarTexto(phone, `❌ Não encontrei receita com *"${termo}"*. Veja as suas: *receitas*`);
      return;
    }
    const rec = achadas[0];
    const { data: ings } = await supabase.from('receita_ingredientes')
      .select('id, nome, quantidade, categoria').eq('receita_id', rec.id).order('ordem');
    if (!ings?.length) {
      await enviarTexto(phone, `🍳 *${rec.icone || '🍳'} ${rec.nome}* ainda não tem ingredientes cadastrados. Adicione no painel: *Casa → Receitas*.`);
      return;
    }
    const { data: despensa } = await escCasa(supabase.from('despensa_itens')
      .select('*'));
    const acha = nome => (despensa || []).find(d => {
      const a = d.nome.toLowerCase(), b = nome.toLowerCase();
      return a.includes(b) || b.includes(a);
    });
    const listaId = await getOrCreateLista(grupoId);
    const adicionados = [], jaTem = [];
    for (const ing of ings) {
      const match = acha(ing.nome);
      if (match && match.status === 'tem') { jaTem.push(ing.nome); continue; }
      // Item contado que falta: a lista já pede a quantidade certa dele.
      if (match && regraDespensa.contado(match)) {
        await regraDespensa.sincronizarLista(supabase, grupoId, match);
        adicionados.push(ing.nome);
        continue;
      }
      let qDup = supabase.from('itens_lista_compras')
        .select('id').eq('lista_id', listaId).ilike('nome', ing.nome).eq('comprado', false);
      if (!cfg.casa) qDup = qDup.eq('user_id', user.id);
      const { data: dup } = await qDup.maybeSingle();
      if (!dup) {
        await supabase.from('itens_lista_compras').insert({
          lista_id: listaId, nome: ing.nome, quantidade: ing.quantidade || '1', user_id: user.id,
          categoria: ing.categoria || null, despensa_item_id: match ? match.id : null,
        });
      }
      adicionados.push(ing.nome);
    }
    let txt = `🍳 *Bora cozinhar ${rec.nome}!*\n`;
    if (jaTem.length) txt += `\n✅ Você já tem: ${jaTem.join(', ')}`;
    if (adicionados.length) txt += `\n🛒 Adicionei à lista: ${adicionados.join(', ')}`;
    else txt += '\n\n🎉 Você tem tudo que precisa! Mãos à obra.';
    if (adicionados.length) txt += '\n\nVer lista: *lista de compras*';
    await enviarTexto(phone, txt);
    return;
  }

  // ── RECEITAS: ver uma receita (ingredientes + preparo) ──────────────
  if ((m = msg.match(/^(?:receita|como\s+(?:eu\s+)?(?:fa[çc]o|faz|se\s+faz)(?:\s+(?:o|a|os|as))?|ingredientes\s+(?:d[eoa]s?\s+)?)\s*(.+)$/i))) {
    const termo = m[1].trim();
    const { data: achadas } = await escCasa(supabase.from('receitas')
      .select('id, nome, icone, tempo_min, porcoes, modo_preparo')).ilike('nome', `%${termo}%`);
    if (!achadas?.length) {
      await enviarTexto(phone, `❌ Não encontrei receita com *"${termo}"*. Veja as suas: *receitas*`);
      return;
    }
    const rec = achadas[0];
    const { data: ings } = await supabase.from('receita_ingredientes')
      .select('nome, quantidade').eq('receita_id', rec.id).order('ordem');
    const meta = [rec.tempo_min ? `⏱️ ${rec.tempo_min}min` : null, rec.porcoes ? `🍽️ ${rec.porcoes} porç.` : null].filter(Boolean).join('  ');
    const listaIng = (ings || []).length
      ? (ings || []).map(i => `• ${i.nome}${i.quantidade ? ` — ${i.quantidade}` : ''}`).join('\n')
      : '_sem ingredientes cadastrados_';
    let txt = `${rec.icone || '🍳'} *${rec.nome}*${meta ? `\n${meta}` : ''}\n\n🧺 *Ingredientes:*\n${listaIng}`;
    if (rec.modo_preparo) txt += `\n\n👩‍🍳 *Preparo:*\n${rec.modo_preparo}`;
    txt += '\n\nPra cozinhar e mandar o que falta pra lista: *cozinhar ' + rec.nome.toLowerCase() + '*';
    await enviarTexto(phone, txt);
    return;
  }

  // ── AGENDA: hoje / próximos dias ────────────────────────────────────
  //
  // O período (30 dias por padrão, desde 30/09/2026), o fuso e o corte da
  // mensagem vivem em `services/agendaWhatsapp.js`, com eval. Ver lá por que
  // nenhum dos três podia ficar inline.
  const periodo = periodoDaFrase(msg);
  if (periodo) {
    const soHoje = periodo.dias === 0;
    const { de: deStr, ate: ateStr } = janelaAgenda(periodo.dias);
    // `*` (e não as 4 colunas de antes) pra trazer o `data_fim` quando a
    // migration 204 já rodou, sem quebrar quando ainda não rodou.
    const { data: brutos } = await supabase.from('compromissos')
      .select('*').eq('user_id', user.id)
      .gte('data', inicioDaBuscaComp(deStr)).lte('data', ateStr)
      .order('data', { ascending: true }).order('hora', { ascending: true, nullsFirst: true });
    const comps = (brutos || [])
      .filter((c) => cruzaIntervaloComp(c, deStr, ateStr))
      .map((c) => {
        const [primeiro] = diasNoIntervaloComp(c, deStr, ateStr);
        if (!primeiro || primeiro.total === 1) return c;
        const ate = dataCurtaComp(ultimoDiaComp(c));
        const quando = primeiro.intervalo ? ` (a cada ${primeiro.intervalo} dias, até ${ate})` : primeiro.dia === 1 ? ` (até ${ate})` : ` (dia ${primeiro.dia} de ${primeiro.total}, até ${ate})`;
        return { ...c, data: primeiro.data, titulo: `${c.titulo}${quando}` };
      })
      .sort((a, b) => String(a.data).localeCompare(String(b.data))
        || (a.hora ? 1 : 0) - (b.hora ? 1 : 0) || String(a.hora || '').localeCompare(String(b.hora || '')));
    if (!comps?.length) {
      await enviarTexto(phone, soHoje
        ? '📅 Você não tem compromissos hoje. Aproveita! 😎'
        : `📅 Nenhum compromisso ${periodo.rotulo}. Pra adicionar, é só me dizer — ex.: *marca dentista terça 15h*.`);
      return;
    }
    const { texto } = montarAgenda({
      compromissos: comps,
      hojeStr: deStr,
      titulo: soHoje ? '📅 *Sua agenda de hoje*' : `📅 *Seus compromissos ${periodo.rotulo}*`,
    });
    await enviarBotaoLink(phone, {
      message: texto,
      label: 'Ver agenda',
      url: `${APP_URL_GROW}/grow/agenda`,
    });
    return;
  }

  // ── AJUSTE do lembrete do último compromisso ────────────────────────
  // "me lembra 1 dia antes" · "6 horas antes" · "me avise 30 min antes".
  // Vem ANTES de criar — senão "6 horas antes" viraria evento às 06:00.
  if (pareceAjusteLembrete(msg)) {
    const ant = parseAntecedenciaPt(msg);
    const hojeStr = hojeSP();
    const { data: ultimo } = await supabase.from('compromissos')
      .select('*') // `*`: traz a repetição (213) sem quebrar antes da migration
      .eq('user_id', user.id).gte('data', hojeStr)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (!ultimo) {
      await enviarTexto(phone, '🤔 Não achei um compromisso futuro pra ajustar o lembrete. Marca um primeiro, ex.: *marca dentista terça 15h*.');
      return;
    }
    await supabase.from('compromissos')
      .update({
        lembrete_antecedencia: ant.minutos, lembrete_ativo: true, lembrete_enviado: false,
        ...(intervaloDeComp(ultimo) ? marcasDoLembreteComp({ ...ultimo, lembrete_ativo: true }) : {}),
      })
      .eq('id', ultimo.id);
    await enviarTexto(phone, `🔔 Feito! Pro *${ultimo.titulo}*, ${fmtAntecedencia(ant.minutos, !!ultimo.hora).toLowerCase()}.`);
    return;
  }

  // ── AGENDA: criar compromisso por linguagem natural ─────────────────
  // "marca dentista terça 15h" · "agendar reunião amanhã 9h" · "marcar aniversário dia 20"
  // Aceita 2 formas:
  //   1. Direto: "marca dentista terça 15h" · "agendar reunião amanhã 9h"
  //   2. Natural: "tenho uma reunião amanhã às 19, me lembra?" — pedido de
  //      lembrete (lembr…) JUNTO de uma data/hora. Local-first: sem IA.
  let restoAg = null;
  if ((m = msg.match(RE_AGENDA_DIRETO))) {
    restoAg = msg.slice(m[0].length).trim();   // tira o verbo do começo ("marca/anota que ...")
  } else if (RE_AGENDA_NATURAL.test(msg) && (parseDataPt(msg) || parseHoraPt(msg))) {
    restoAg = msg
      .replace(/^\s*sora[,!.\s]+/i, '')                              // "Sora, ..."
      .replace(/^\s*(anota[r]?|agenda[r]?|marca[r]?)(\s+a[íi])?\s+(que\s+)?/i, '') // "anota aí que ..."
      .replace(/\b(que\s+eu\s+)?tenho\b|\btem\b|\bvou\s+ter\b/gi, ' ') // "tenho/tem/vou ter"
      .replace(/\bque\s+vem\b/gi, ' ')                              // "terça que vem" → "terça"
      .replace(/\b(me\s+)?lembr\w+\b/gi, ' ')                       // "me lembra"
      .replace(/\b(uma|um)\b/gi, ' ')
      .replace(/\bque\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  if (restoAg) {
    const resto = restoAg;
    // Antecedência do lembrete sai do texto ANTES da hora — senão "avisa 2h
    // antes" seria confundido com o horário do evento.
    const ant = parseAntecedenciaPt(resto);
    const base = ant?.matched ? resto.replace(ant.matched, ' ') : resto;
    // Período primeiro ("de 27 a 28/11"): sem isso o parser de um dia pegaria
    // só o "28/11" e o "de 27 a" ficaria no título.
    const per = lerPeriodoNaFrase(base, agoraSP());
    const dt = per ? { iso: per.inicio, matched: per.matched } : parseDataPt(base);
    const hr = parseHoraPt(dt?.matched ? base.replace(dt.matched, ' ') : base);
    if (!dt && !hr) {
      await enviarTexto(phone, '📅 Pra marcar, me diz *o quê* e *quando*.\n\nEx.: *marca dentista terça 15h* · *agendar reunião amanhã 9h me avisa 1 dia antes*');
      return;
    }
    const dataISO = dt ? dt.iso : hojeSP();
    // A grafia vem da mensagem da PESSOA (a última da lista vence). Quando a
    // frase passou pela IA, `mensagem` é o comando que ela devolveu e
    // `opts.original` é o que a pessoa escreveu.
    const titulo = tituloCompromisso(base, dt, hr, [mensagem, opts.original]);
    const hora = hr ? hr.hora : null;
    const antecedencia = ant ? ant.minutos : (hora ? 60 : 0);
    const linhaComp = {
      grupo_id: grupoId, user_id: user.id, titulo, data: dataISO, hora,
      categoria: 'pessoal', cor: '#7c3aed',
      lembrete_ativo: true, lembrete_antecedencia: antecedencia,
      ...(per ? { data_fim: per.fim } : {}),
    };
    let { data: novoComp, error } = await supabase.from('compromissos').insert(linhaComp).select().single();
    // Sem a migration 204: marca o 1º dia e diz isso (melhor que não marcar).
    let soPrimeiroDia = false;
    if (error && per && /data_fim/i.test(String(error.message || ''))) {
      delete linhaComp.data_fim;
      ({ data: novoComp, error } = await supabase.from('compromissos').insert(linhaComp).select().single());
      soPrimeiroDia = !error;
    }
    const periodoSalvo = per && !soPrimeiroDia;

    // Também marca no Planejamento Semanal — como bloco PONTUAL (só nesse dia),
    // sem entrar no template que se repete toda semana.
    if (novoComp) {
      const { sincronizarCompromisso } = require('../services/rotinaSync');
      await sincronizarCompromisso(novoComp);
    }
    if (error) {
      await enviarBotaoLink(phone, {
        message: '😕 Não consegui salvar agora. Tenta pelo painel:',
        label: 'Abrir agenda',
        url: `${APP_URL_GROW}/grow/agenda`,
      });
      return;
    }
    const dataFmt = new Date(dataISO + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
    // Vários dias: "sex, 27/11 a sáb, 28/11 (dia todo)" e o aviso vale pro 1º dia.
    const quandoFmt = periodoSalvo
      ? `${dataCurtaComp(dataISO)} a ${dataCurtaComp(per.fim)}${hora ? `, às ${hora}` : ' (dia todo)'}`
      : `${dataFmt}${hora ? ` às ${hora}` : ' (dia todo)'}`;
    const avisoPeriodo = periodoSalvo ? ' (do 1º dia)' : '';
    const notaSoPrimeiro = soPrimeiroDia
      ? `⚠️ Por enquanto marquei só o 1º dia: evento de vários dias ainda está sendo liberado.\n\n`
      : '';
    await enviarBotaoLink(phone, {
      message:
        `📅 *Marquei!*\n\n*${titulo}*\n🗓️ ${quandoFmt}\n` +
        `🔔 ${fmtAntecedencia(ant ? ant.minutos : null, !!hora)}${avisoPeriodo}\n\n` + notaSoPrimeiro +
        `_Quer ser avisado em outro momento? É só me dizer aqui, ex.: *me lembra 1 dia antes* ou *2 horas antes*._`,
      label: 'Ver agenda',
      url: `${APP_URL_GROW}/grow/agenda`,
    });
    return;
  }

  // ── REGISTRAR HUMOR ─────────────────────────────────────────────────
  if ((m = msg.match(/(?:me\s+sinto|estou|to|tô|hoje\s+estou|hoje\s+to)\s+(.+)/i))) {
    const palavra = m[1].trim().toLowerCase().split(/[\s.,!]/)[0];
    let humor = HUMORES[palavra] || HUMORES[m[1].trim().toLowerCase()] || null;
    if (humor == null) {
      for (const k of Object.keys(HUMORES)) {
        if (m[1].toLowerCase().includes(k)) { humor = HUMORES[k]; break; }
      }
    }
    // "Não estou bem" virava 4/5 com "que bom saber". Outra negação ("não estou triste") não diz o humor.
    const negado = /(^|\s)n[aã]o\s+(me\s+sinto|estou|to|tô)\s/i.test(msg);
    if (negado) humor = /^(bem|bom|boa|feliz|legal|[oó]tim[oa]|animad[oa]|tranquil[oa])$/.test(palavra) ? 2 : null;
    if (humor != null) {
      // ⚠️ Dia de São Paulo (era UTC: das 21h à meia-noite caía no dia seguinte).
      const hoje = require('../services/humorRegistro').hojeSP();
      await supabase.from('registros_humor').upsert({
        grupo_id: grupoId, user_id: user.id, data: hoje, humor, nota: mensagem,
      }, { onConflict: 'grupo_id,user_id,data' });
      const semAc = require('../services/bemEstar').semAcento(palavra);
      const emocao = negado ? null : EMOCAO_DA_PALAVRA.find(([re]) => re.test(semAc))?.[1];
      if (emocao) {
        const { data: ja } = await supabase.from('registros_humor').select('id, emocoes').eq('grupo_id', grupoId).eq('user_id', user.id).eq('data', hoje).maybeSingle();
        if (ja) await supabase.from('registros_humor').update({ emocoes: [...new Set([...(ja.emocoes || []), emocao])] }).eq('id', ja.id);
      }
      const r = humor >= 4 ? '😊 Que bom saber! Continue cuidando de voce.'
            : humor === 3 ? '😐 Tudo passa. Tenha um bom dia!'
            : '💜 Sinto muito. Lembre-se: nao precisa estar bem o tempo todo. Cuide-se.';
      const apoio = humor === 1 ? '\n\nSe quiser conversar com alguém, o CVV atende de graça, 24 horas, no 188.' : '';
      await enviarTexto(phone, `${r}${apoio}\n\n📊 Humor registrado: ${'⭐'.repeat(humor)}${'☆'.repeat(5 - humor)} (${humor}/5)`);
      return;
    }
  }

  // ── LISTA DE COMPRAS ────────────────────────────────────────────────
  // "comprar X" no começo OU em frase de intenção ("tô precisando comprar X").
  if ((m = msg.match(/^(?:comprar|adicionar\s+na\s+lista|lista)\s+(.+)$/i))
    || (m = msg.match(/\bcomprar\s+(.+)$/i))) {
    // Vários itens numa frase: "pão, leite e café" → 3 itens.
    const itens = m[1].trim().replace(/^(mais|uns|umas|um|uma)\s+/i, '')
      .split(/\s*,\s*|\s+e\s+/i).map(s => s.trim()).filter(Boolean);
    if (!itens.length) { await enviarTexto(phone, '🛒 O que você quer comprar? Ex.: *comprar leite e pão*'); return; }
    const { data: existing } = await supabase.from('listas_compras')
      .select('id').eq('grupo_id', grupoId).eq('ativa', true).maybeSingle();
    let listaId = existing?.id;
    if (!listaId) {
      const { data: nova } = await supabase.from('listas_compras')
        .insert({ grupo_id: grupoId }).select('id').single();
      listaId = nova.id;
    }
    await supabase.from('itens_lista_compras').insert(itens.map(nome => ({ lista_id: listaId, nome, user_id: user.id })));
    const txtItens = itens.length > 1 ? `Adicionei à lista: *${itens.join(', ')}*` : `*"${itens[0]}"* adicionado à lista!`;
    await enviarTexto(phone, `🛒 ${txtItens}\n\nVer tudo: *lista de compras*`);
    return;
  }

  // ── FALLBACK ────────────────────────────────────────────────────────
  // Antes de desistir: a IA traduz a frase natural num comando canônico (só
  // quando o parser local não reconheceu nada) e reexecuta UMA vez sem IA.
  // Local-first preservado — a IA só roda nesse caso raro.
  if (!opts.semIA) {
    try {
      const { interpretarGrowComando } = require('../services/ia');
      // ⚠️ `preservarDataOriginal` é a trava: a IA traduz o FORMATO da frase,
      // nunca a data que a pessoa escreveu. Ver o comentário na declaração.
      const cmd = preservarDataOriginal(mensagem, await interpretarGrowComando(mensagem));
      if (cmd && cmd.toLowerCase().trim() !== msg) {
        console.log(`🌱→IA traduziu: "${mensagem}" → "${cmd}"`);
        return await handleGrow(cmd, ctx, { semIA: true, original: mensagem });
      }
    } catch { /* cai no menu padrão */ }
  }

  await enviarBotaoLink(phone,
    {
      message:
        `🌱 *Sora Grow*\n\n` +
        `Nao entendi. Exemplos:\n\n` +
        `🎯 *fiz academia* — marca habito como feito\n` +
        `📋 *tarefa ligar pro medico* — cria tarefa\n` +
        `🛒 *comprar leite* — adiciona na lista\n` +
        `💭 *me sinto bem hoje* — registra humor\n` +
        `📊 *habitos* / *tarefas* / *lista de compras* — listar`,
      label: 'Abrir painel',
      url: `${APP_URL_GROW}/grow/dashboard`,
    }
  );
};

// Detectores expostos pro webhook usar como fast-path (sem IA).
module.exports.pareceCompromisso = pareceCompromisso;
module.exports.pareceAgenda = pareceAgenda; // criar OU ajustar lembrete
// Marcador explícito de tarefa ("tarefa: X") — vence o interpretador de
// finanças ANTES dele rodar. Ver o comentário na declaração (seção TAREFA).
module.exports.temMarcadorTarefaExplicito = temMarcadorTarefaExplicito;

// Quick-capture (tarefa/nota por linguagem natural). capturaRapida é o dispatcher
// usado no webhook; o resto é exposto pra testes.
module.exports.capturaRapida       = capturaRapida;
module.exports.pareceTarefa        = pareceTarefa;
module.exports.pareceNota          = pareceNota;
module.exports.pareceConsultaNota  = pareceConsultaNota;
module.exports.extrairTituloTarefa = extrairTituloTarefa;
module.exports.tituloCompromisso   = tituloCompromisso;
// Parsers PT expostos pro eval montar o cenário real (data/hora → matched).
module.exports.parseDataPt         = parseDataPt;
module.exports.parseHoraPt         = parseHoraPt;
// Trava contra a IA reescrever a data da pessoa (eval:agenda-data-ia).
module.exports.preservarDataOriginal = preservarDataOriginal;
module.exports.extrairTextoNota    = extrairTextoNota;
module.exports.categoriaTarefa     = categoriaTarefa;
module.exports.temDataHora         = temDataHora;
module.exports.prazoTarefa         = prazoTarefa;
module.exports.termoConsultaNota   = termoConsultaNota;
module.exports.parseAntecedenciaPt = parseAntecedenciaPt;
module.exports.fmtAntecedencia     = fmtAntecedencia;
