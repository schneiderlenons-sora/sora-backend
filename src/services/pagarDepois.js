// =============================================================================
// "Comprei agora, pago depois" pelo WhatsApp (Ademir, 29/12/2026).
//
// Quem compra no convênio, fiado ou a prazo assina a nota e paga num dia
// combinado. A foto da nota lançava como gasto PAGO e o saldo caía na hora.
// Com uma frase de prazo na legenda (ou no texto), o gasto nasce como CONTA A
// PAGAR: `pago: false`, data = vencimento, saldo intacto — a mesma regra do
// painel pra lançamento com data futura (routes/transacoes.js). A baixa é o
// "Paguei" de Previstos → Contas.
//
// ⚠️ Só serve pra GASTO comum (acao 'salvar', tipo 'Gasto'). Recebimento
// ("vendi fiado") e compra parcelada têm caminho próprio.
//
// ⚠️ "pago dia 10" NÃO é gatilho de propósito: "gastei 50 no mercado pago dia
// 10" é a conta Mercado Pago. Os gatilhos com dia exigem vence/vencimento/
// pagar/pagamento.
//
// ⚠️ "convênio" solto é plano de saúde ("paguei o convênio 300"). No TEXTO só
// vale "no/pelo/via convênio" e nunca seguido de médico/saúde/odonto. Na
// LEGENDA da foto a palavra sozinha vale: legenda é instrução, não frase.
// =============================================================================

const norm = (s) => ' ' + String(s || '').toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\s+/g, ' ') + ' ';

const SAUDE = '(?:medic\\w*|de saude|saude|odont\\w*|dentario|hospitalar|unimed|amil|bradesco saude|sulamerica|hapvida)';

// Com dia. Grupo 1 = dia, grupo 2 = mês (opcional).
// 30/12/2026: + "vencendo", "venc.", "pagamento para dia 10" e "só/e/eu pago
// dia 10". O "pago" só vale com so/e/eu/que antes: "mercado pago dia 10"
// continua sendo a conta Mercado Pago. "boleto dia 10" fica de fora de
// propósito: "paguei o boleto dia 10" é pagamento feito, não conta a pagar.
const COM_DIA = new RegExp(
  '\\b(?:vence|vencendo|vencimento|venc\\.?|vencer|(?:pra |para |a |vou |so )?pagar|pagamento|(?:so|e|eu|que) pago)' +
  '\\s+(?:(?:so|em|no|na|o|a|pro|para o|pra o|para|pra)\\s+)?(?:dia\\s+)?(\\d{1,2})(?:\\s*[/.-]\\s*(\\d{1,2}))?(?!\\d)'
);

// Sem dia (pergunta o dia). Ordem não importa: basta um.
const SEM_DIA_TEXTO = [
  new RegExp(`\\b(?:no|pelo|via|com o|na conta do) convenio\\b(?!\\s+${SAUDE})`),
  /\bfiado\b/,
  /\ba prazo\b/,
  /\bna caderneta\b/,
  /\bpendur\w*\b/,
  /\b(?:pra |para |vou |so )?pagar (?:depois|mais tarde|(?:no |o )?mes que vem|(?:no |o )?proximo mes)\b/,
  /\bpago depois\b/,
];
const SEM_DIA_LEGENDA = [
  new RegExp(`\\bconvenio\\b(?!\\s+${SAUDE})`),
  ...SEM_DIA_TEXTO,
];

// "dia 10 do mês que vem" / "próximo mês" força o mês seguinte.
const PROXIMO_MES = /\b(?:mes que vem|proximo mes|mes seguinte)\b/;

const pad = (n) => String(n).padStart(2, '0');
const ultimoDia = (ano, mes) => new Date(Date.UTC(ano, mes, 0)).getUTCDate(); // mes 1-12

/**
 * Próximo dia `dia` a partir de `hoje` (YYYY-MM-DD, São Paulo). Dia que já
 * passou neste mês cai no mês que vem; o próprio dia de hoje vale hoje. Dia
 * que o mês não tem (31 em fevereiro) vira o último dia do mês.
 */
function vencimentoDoDia(dia, hoje, { mes = null, proximoMes = false } = {}) {
  const [hy, hm, hd] = hoje.split('-').map(Number);
  if (!(dia >= 1 && dia <= 31)) return null;
  if (mes != null) {
    if (!(mes >= 1 && mes <= 12)) return null;
    let ano = hy;
    const d = Math.min(dia, ultimoDia(ano, mes));
    if (mes < hm || (mes === hm && d < hd)) ano += 1;
    return `${ano}-${pad(mes)}-${pad(Math.min(dia, ultimoDia(ano, mes)))}`;
  }
  let ano = hy, m = hm;
  if (proximoMes || dia < hd) { m += 1; if (m > 12) { m = 1; ano += 1; } }
  return `${ano}-${pad(m)}-${pad(Math.min(dia, ultimoDia(ano, m)))}`;
}

/**
 * @param {string} texto  mensagem ou legenda da foto
 * @param {{ hoje: string, legenda?: boolean }} opts
 * @returns {null | { vencimento: string } | { semDia: true }}
 */
function detectarPagarDepois(texto, { hoje, legenda = false } = {}) {
  const t = norm(texto);
  if (!t.trim()) return null;
  const m = t.match(COM_DIA);
  if (m) {
    const venc = vencimentoDoDia(Number(m[1]), hoje, {
      mes: m[2] != null ? Number(m[2]) : null,
      proximoMes: PROXIMO_MES.test(t),
    });
    if (venc) return { vencimento: venc };
  }
  const lista = legenda ? SEM_DIA_LEGENDA : SEM_DIA_TEXTO;
  if (lista.some((r) => r.test(t))) return { semDia: true };
  return null;
}

/**
 * Resposta a "Qual dia vence?": "10", "dia 10", "10/01", "vence dia 10",
 * "dia 5 do mês que vem" → vencimento; "já paguei" → jaPago; "cancela" →
 * cancelar. Qualquer outra coisa → null (a mensagem segue o fluxo normal).
 */
function respostaDoDia(texto, hoje) {
  const t = norm(texto).trim();
  if (/^(?:ja )?(?:paguei|pago|ta pago|esta pago|foi pago|ja foi)\b/.test(t)) return { jaPago: true };
  if (/^(?:cancela\w*|esquece|deixa (?:pra la|quieto)|nao anota\w*)\b/.test(t)) return { cancelar: true };
  const m = t.match(/^(?:(?:vence|vencimento|pagar|pagamento)\s+)?(?:(?:em|no|o)\s+)?(?:dia\s+)?(\d{1,2})(?:\s*[/.-]\s*(\d{1,2}))?(?:\s+do\s+(?:mes que vem|proximo mes))?\s*[.!]?$/);
  if (!m) return null;
  const venc = vencimentoDoDia(Number(m[1]), hoje, {
    mes: m[2] != null ? Number(m[2]) : null,
    proximoMes: PROXIMO_MES.test(t),
  });
  return venc ? { vencimento: venc } : null;
}

/** Tira a frase de prazo da descrição: "mercado pra pagar" → "mercado". */
function limparPrazo(texto) {
  if (!texto) return texto;
  const limpo = String(texto)
    .replace(/[,;-]?\s*\b(?:(?:pra|para|a|vou|s[oó])\s+)?(?:pagar|pagamento|venc\w*)\b.*$/i, '')
    .replace(/[,;-]?\s*\b(?:s[oó]|e|eu|que)\s+pago\b.*$/i, '')
    .replace(/\b(?:no|pelo|via|com o|na conta do)?\s*conv[eê]nio\b/gi, '')
    .replace(/\bfiado\b|\ba prazo\b|\bna caderneta\b|\bpendur\w*\b|\bpago depois\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,;.-]+|[\s,;.-]+$/g, '')
    .trim();
  return limpo;
}

/** DD/MM pra resposta. */
const fmtDiaMes = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

module.exports = { detectarPagarDepois, respostaDoDia, limparPrazo, vencimentoDoDia, fmtDiaMes };
