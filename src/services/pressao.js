// =============================================================================
// PRESSÃO ARTERIAL — regra pura (eval:pressao). Migration 218.
//
// ⚠️ Referência de medida EM CASA: abaixo de 130/80 (diretrizes brasileiras). De
// 130/80 a 134/84 é "no limite": a referência internacional é 135/85, e 12/8 não
// pode soar como alarme. 180 ou 110 pede nova medida e atendimento. Nunca se
// escreve "hipertensão" nem se sugere remédio: uma medida não é diagnóstico.
// =============================================================================
const { hojeSP, somarDias, dataDaFrase } = require('./pesoRegistro');
const { dataReal, QUANDO } = require('./ciclo');

const horaSP = (agora = new Date()) => agora.toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
const ROTULO = { muito_alta: 'Muito acima do normal', acima: 'Acima da referência', limite: 'No limite da referência', ok: 'Dentro da referência', baixa: 'Abaixo do habitual' };

function faixaDe(s, d) {
  if (s >= 180 || d >= 110) return 'muito_alta';
  if (s >= 135 || d >= 85) return 'acima';
  if (s >= 130 || d >= 80) return 'limite';
  if (s < 90 || d < 60) return 'baixa';
  return 'ok';
}

/** "12" (cmHg, como se fala) vira 120; "120" fica. */
const emMmHg = (v) => {
  const n = Number(String(v ?? '').trim().replace(',', '.'));
  return Math.round(n > 0 && n <= 30 ? n * 10 : n);
};

/** @returns {{linha}|{erro}} */
function validarPressao(b = {}, agora = new Date()) {
  const hoje = hojeSP(agora);
  const sistolica = emMmHg(b.sistolica), diastolica = emMmHg(b.diastolica);
  if (!(sistolica >= 50 && sistolica <= 300) || !(diastolica >= 30 && diastolica <= 200)) return { erro: 'Confira os dois números. Exemplo: 120 por 80.' };
  if (sistolica <= diastolica) return { erro: 'O primeiro número (máxima) precisa ser maior que o segundo (mínima).' };
  const pulso = b.pulso == null || b.pulso === '' ? null : Number(b.pulso);
  if (pulso != null && !(Number.isInteger(pulso) && pulso >= 25 && pulso <= 250)) return { erro: 'Confira os batimentos por minuto.' };
  const data = b.data ? dataReal(b.data) : hoje;
  if (!data || data < '2000-01-01') return { erro: 'Data inválida.' };
  const h = /^([01]\d|2[0-3]):([0-5]\d)/.exec(String(b.hora || ''));
  const hora = h ? `${h[1]}:${h[2]}` : null;
  // 5 minutos de folga: o relógio do aparelho pode estar adiantado.
  if (data > hoje || (data === hoje && hora && hora > horaSP(new Date(agora.getTime() + 300000)) && horaSP(agora) < '23:55')) return { erro: 'A medida não pode ser no futuro.' };
  return { linha: { sistolica, diastolica, pulso, data, hora, observacao: String(b.observacao || '').trim().slice(0, 300) || null } };
}

const media = (l) => Math.round(l.reduce((a, b) => a + b, 0) / l.length);
function mediaDe(regs) {
  if (!regs.length) return null;
  const pulsos = regs.map((r) => r.pulso).filter((p) => p != null);
  const sistolica = media(regs.map((r) => r.sistolica)), diastolica = media(regs.map((r) => r.diastolica));
  return { medidas: regs.length, dias: new Set(regs.map((r) => String(r.data).slice(0, 10))).size, sistolica, diastolica, pulso: pulsos.length ? media(pulsos) : null, faixa: faixaDe(sistolica, diastolica) };
}

/** Resumo dos últimos `n` dias (contando hoje). */
function resumir(regs, n, hoje = hojeSP()) {
  const desde = somarDias(hoje, 1 - n);
  const l = regs.filter((r) => String(r.data).slice(0, 10) >= desde);
  const m = mediaDe(l);
  if (!m) return null;
  const parte = (f) => { const x = l.filter((r) => r.hora && f(Number(String(r.hora).slice(0, 2)))); return x.length >= 3 ? mediaDe(x) : null; };
  return { ...m, na_referencia: l.filter((r) => r.sistolica < 130 && r.diastolica < 80).length, manha: parte((h) => h >= 4 && h < 12), noite: parte((h) => h >= 18 || h < 4) };
}

/** Tudo que a tela mostra. O aviso da média só vale com 6 medidas em 3 dias. */
function analisar(regs, hoje = hojeSP()) {
  const resumos = Object.fromEntries([7, 30, 90, 365].map((n) => [n, resumir(regs, n, hoje)]));
  const m = resumos[30];
  const aviso = m && m.medidas >= 6 && m.dias >= 3 && (m.sistolica >= 130 || m.diastolica >= 80)
    ? `A sua média em 30 dias é ${m.sistolica}/${m.diastolica}. A referência para medidas em casa é abaixo de 130/80. Vale mostrar este histórico a um médico.` : null;
  return { registros: regs.map((r) => ({ ...r, faixa: faixaDe(r.sistolica, r.diastolica) })), resumos, aviso };
}

// ── WhatsApp ───────────────────────────────────────────────────────────────
// ⚠️ Frase ESTRITA: sem a palavra "pressão", "12/8" é data, parcela ou valor. Com
// dinheiro, compromisso ou pneu na frase, não é medida. A pressão de
// outra pessoa nunca entra no histórico de quem escreveu.
const NUM = { sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20, cinco: 5, seis: 6 };
const N = `(\\d{1,3}(?:[.,]\\d)?|${Object.keys(NUM).join('|')})(?: ?mmhg)?`;
const PAR = `${N} ?(?:/|x|por|e|:|-) ?${N}(?![\\d/])`;
const LIGA = '(?: arterial)?(?:[,:]? (?:agora|hoje|aqui|ta|esta|estava|tava|deu|foi|e|ficou|em|de|com|marcou|veio|subiu|baixou|caiu|pra|para|a|que|muito|alta|baixa))*[:,]?';
const COMECO = '^(?:(?:oi|ola|sora|bom dia|boa tarde|boa noite|agora|hoje|anota|anotar|anote|registra|registrar|registre|salva|ai|que|acabei de|eu)[,!.]? )*';
const RE_MEDIDA = new RegExp(`${COMECO}(?:(?:medi|aferi|tirei|acabei de (?:medir|aferir|tirar)|verifiquei|medicao|medida) )?(?:(?:a|da|de|com|estou com|to com) )*(?:minha )?pressao${LIGA} ?${PAR}`);
// Só em primeira pessoa: "estou com dor de cabeça, minha pressão tá 18/11".
const RE_SENTINDO = new RegExp(`^(?:eu )?(?:estou|to|tive|acordei|senti|sentindo|passei mal|passando mal)\\b[^\\d]{0,80}?\\b(?:a )?(?:minha )?pressao${LIGA} ?${PAR}`);
const OUTRO = '(?:mae|pai|avo|marido|esposa|mulher|esposo|namorad[oa]|filh[oa]|irmao|irma|sogr[oa]|ti[oa]|prim[oa]|amig[oa]|vizinh[oa]|bebe|dele|dela)';
const RE_OUTRO = new RegExp(`^(?:a )?(?:pressao (?:arterial )?(?:do|da|de|dele|dela)(?: meu| minha)?(?: ${OUTRO})?|(?:(?:o|a) )?(?:meu|minha) ${OUTRO} (?:esta|ta|estava|tava)(?: com)?(?: a)? pressao)${LIGA} ?${PAR}`);
const BLOQUEIO = /\b(gast\w+|pag\w+|compr\w+|cust\w+|vend\w+|receb\w+|reais|real|parcel\w+|pix|cartao|marca|marcar|agend\w+|lembr\w+|amanha|tarefa|panela|pneu\w*|calibr\w+|bomba|compressor|caldeira|psi|libras|bar)\b|r\$/;
const RE_PERGUNTA = /^(?:(?:como (?:esta|ta|anda)|qual (?:e |foi )?|quanto (?:esta|ta)|ver|mostra|mostrar|me mostra|resumo d|historico d|media d|qual (?:e )?a media d)? ?(?:a |da |de )?(?:media )?(?:da |de )?(?:minha )(?:ultima )?pressao(?: arterial)?|(?:historico|media|resumo) (?:da|de) pressao(?: arterial)?|(?:ver )?(?:as )?(?:minhas )(?:medidas|medicoes|ultimas medidas) (?:de|da) (?:minha )?pressao)$/;
const RE_SEM_NUMERO = /^(?:(?:acho que )?(?:a )?minha pressao (?:arterial )?(?:esta|ta|subiu|caiu|baixou|aumentou|disparou)(?: (?:muito|bem|meio|um pouco|demais))*(?: (?:alta|baixa|subindo|caindo))?(?: (?:hoje|agora|demais))*|(?:eu )?(?:estou|to) com (?:a )?(?:minha )?pressao (?:muito |bem |meio )?(?:alta|baixa))$/;
const RE_QUASE = /^(?:(?:a )?minha pressao|(?:medi|aferi|tirei) (?:a )?(?:minha )?pressao|pressao arterial)\b/;
const RE_OBS = /^(?:e )?(?:antes|depois|apos|em jejum|em repouso|deitad[oa]|sentad[oa]|em pe|no braco|braco|de manha|de tarde|de noite|a noite|a tarde|pela manha|ao acordar|acordei|estou|to|sentindo|com|(?:ja |nao |ainda nao )?tomei|esqueci|na consulta|no medico|na farmacia|no posto)\b/;

/** Minúsculas e sem acento, com o MESMO tamanho (o índice vale no texto original). */
const plano = (s) => [...s].map((c) => c.normalize('NFD')[0].toLowerCase()).join('');
const valor = (t) => NUM[t] ?? t.replace(',', '.');

/**
 * @returns {{tipo:'medida', sistolica, diastolica, pulso, data, hora, observacao}
 *   | {tipo:'outra_pessoa', faixa} | {tipo:'pergunta'|'sem_numero'|'ajuda'} | null}
 */
function lerComandoPressao(mensagem, agora = new Date()) {
  const orig = [...String(mensagem || '').normalize('NFC').replace(/\s+/g, ' ').trim().replace(/[.!?\s]+$/, '')].filter((c) => c.length === 1).join('');
  const t = plano(orig);
  if (t.length > 160 || !/\bpressao\b/.test(t) || BLOQUEIO.test(t)) return null;
  if (RE_PERGUNTA.test(t)) return { tipo: 'pergunta' };
  if (RE_SEM_NUMERO.test(t)) return { tipo: 'sem_numero' };
  let m = RE_OUTRO.exec(t);
  if (m) return { tipo: 'outra_pessoa', faixa: faixaDe(emMmHg(valor(m[1])), emMmHg(valor(m[2]))) };
  if (new RegExp(`\\b${OUTRO}\\b`).test(t)) return null;

  let antes = '';
  m = RE_MEDIDA.exec(t);
  if (!m) {
    m = RE_SENTINDO.exec(t);
    if (m) antes = orig.slice(0, t.search(/,? ?(?:e )?(?:com )?(?:a )?(?:minha )?pressao/)).trim();
  }
  const quase = RE_QUASE.test(t) && /\d/.test(t) && t.length <= 60 ? { tipo: 'ajuda' } : null;
  if (!m) return quase;

  // O resto da frase: batimentos, dia, hora e uma observação curta, em qualquer ordem.
  const hoje = hojeSP(agora);
  let i = m[0].length, pulso = null, data = null, hora = null, mudou = true;
  const come = (re) => { const r = new RegExp(`^[ ,;.]*(?:${re})(?=$|[ ,;.])`).exec(t.slice(i)); if (r) { i += r[0].length; mudou = true; } return r; };
  while (mudou && i < t.length) {
    mudou = false;
    let r = pulso == null && come('(?:e |com )?(?:o |os )?(?:pulso|pulsacao|batimentos?(?: cardiacos?)?|frequencia(?: cardiaca)?|fc|bpm)(?: (?:de|em|a|ta|esta|deu))? ?(\\d{2,3})(?: ?bpm)?|(?:e |com )?(\\d{2,3}) ?(?:bpm|batimentos)');
    if (r) { pulso = Number(r[1] || r[2]); continue; }
    r = !data && come(`(?:de )?${QUANDO}`);
    if (r) { data = dataDaFrase(r[1], hoje); if (!data) return quase; continue; }
    r = !hora && come('(?:as |a |umas )?([01]?\\d|2[0-3])(?:h|:| horas?)([0-5]\\d)?(?: horas?)?');
    if (r) { hora = `${r[1].padStart(2, '0')}:${r[2] || '00'}`; continue; }
    come('agora|mmhg|aqui|por favor|obrigad[oa]|ta bom');
  }
  const resto = t.slice(i).replace(/^[ ,;.]+/, '');
  if (resto && (/\d/.test(resto.replace(/\d+ ?mg\b/g, '')) || resto.length > 80 || !RE_OBS.test(resto))) return quase;
  const obs = [antes, resto && orig.slice(orig.length - resto.length)].filter(Boolean).join('. ');
  // Sem hora dita, vale agora. "De manhã" já diz outra hora: fica sem.
  if (!hora && (data || hoje) === hoje && !/manha|acord|tarde|noite/.test(resto)) hora = horaSP(agora);
  return { tipo: 'medida', sistolica: valor(m[1]), diastolica: valor(m[2]), pulso, data: data || hoje, hora, observacao: obs || null };
}

const SINAIS = 'dor no peito, falta de ar, dor de cabeça muito forte, confusão, desmaio, fraqueza ou dormência de um lado do corpo, ou dificuldade para falar ou enxergar';

module.exports = { ROTULO, SINAIS, faixaDe, emMmHg, horaSP, validarPressao, resumir, analisar, lerComandoPressao };
