// =============================================================================
// "Esta recorrência vence HOJE?" — aritmética canônica de frequência.
//
// ⚠️ ISTO DECIDE LANÇAMENTO AUTOMÁTICO DE DINHEIRO. Errar aqui não estoura: faz
// a Sora debitar a conta de alguém no dia errado, ou deixar de debitar e o
// saldo do painel divergir do banco em silêncio.
//
// ⚠️ ANTES, A DECISÃO MORAVA NA QUERY DO CRON: ele fazia
// `.in('dia_vencimento', diasAlvo)`, ou seja, o banco filtrava. Isso funcionava
// enquanto TODA recorrência era mensal — e é exatamente por isso que semanal e
// anual não podiam existir: elas nunca seriam carregadas. A decisão subiu pra
// cá; a query passa a trazer as ativas e quem julga é esta função.
//
// REGRESSÃO ZERO É REQUISITO. Recorrência sem `frequencia` (todas as que já
// existem) é tratada como mensal, e o resultado tem de ser IDÊNTICO ao da regra
// antiga — inclusive o clamp de fim de mês. O eval compara os dois lado a lado.
// =============================================================================

/** Último dia do mês (1..12 em `mes`). */
function ultimoDiaDoMes(ano, mes) {
  return new Date(ano, mes, 0).getDate();
}

/** Partes de 'YYYY-MM-DD'. */
function partes(iso) {
  const [ano, mes, dia] = String(iso).slice(0, 10).split('-').map(Number);
  return { ano, mes, dia };
}

/**
 * Dia da semana de 'YYYY-MM-DD' (0 = domingo … 6 = sábado).
 *
 * ⚠️ Construído por PARTES, nunca `new Date('YYYY-MM-DD')` — essa forma é
 * interpretada como UTC, e no Brasil devolveria o dia anterior.
 */
function diaDaSemana(iso) {
  const { ano, mes, dia } = partes(iso);
  return new Date(ano, mes - 1, dia).getDay();
}

/**
 * O dia do mês bate, com o CLAMP de fim de mês.
 *
 * ⚠️ O CLAMP É A REGRA ANTIGA, PRESERVADA AO PÉ DA LETRA. Conta marcada pro dia
 * 31 tem de cair em 28/02; sem isso ela simplesmente não aconteceria nos meses
 * curtos — e a pessoa descobriria pelo boleto vencido, não pelo app.
 */
function diaBate(diaVenc, hojeStr) {
  const { ano, mes, dia } = partes(hojeStr);
  const alvo = Number(diaVenc);
  if (!alvo || alvo < 1 || alvo > 31) return false;
  if (alvo === dia) return true;
  // Hoje é o último dia do mês e o alvo passou dele → cai hoje.
  const ultimo = ultimoDiaDoMes(ano, mes);
  return dia === ultimo && alvo > ultimo;
}

/** Junta ano/mês/dia numa string ISO. */
function iso(ano, mes, dia) {
  return `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

/**
 * Dias corridos de `de` até `ate` ('YYYY-MM-DD'). Negativo se `ate` vem antes.
 *
 * ⚠️ Por Date.UTC das PARTES: em hora local, o dia em que muda o horário de
 * verão tem 23 ou 25 horas e a divisão por 86.400.000 erraria por um.
 */
function diasEntre(de, ate) {
  const a = partes(de), b = partes(ate);
  return Math.round((Date.UTC(b.ano, b.mes - 1, b.dia) - Date.UTC(a.ano, a.mes - 1, a.dia)) / 86400000);
}

/** Soma `n` dias a 'YYYY-MM-DD'. */
function somarDias(isoStr, n) {
  const { ano, mes, dia } = partes(isoStr);
  const d = new Date(Date.UTC(ano, mes - 1, dia + n));
  return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** `intervalo_dias` utilizável (2 a 365) ou null. */
function intervaloValido(rec) {
  const n = Number(rec && rec.intervalo_dias);
  return Number.isInteger(n) && n >= 2 && n <= 365 ? n : null;
}

/**
 * Cai MAIS DE UMA VEZ no mesmo mês? Semanal e "a cada X dias" (migration 242).
 *
 * ⚠️ É ISTO QUE DESLIGA AS CHAVES POR MÊS (`recorrencia_id + competencia`):
 * pular, mover, "Paguei", vínculo de quitação. Numa conta que cai várias vezes
 * no mês, a chave mensal faria a 1ª ocorrência resolver (ou esconder) as
 * outras. "A cada X dias" entra aqui mesmo com X grande: o mês em que ela cai
 * duas vezes não é previsível pela tela, e errar pro lado de NÃO deduplicar é
 * o que o cron já faz pela semanal (dedupe diário).
 */
function variasNoMes(rec) {
  const freq = (rec && rec.frequencia) || 'mensal';
  return freq === 'semanal' || freq === 'dias';
}

/**
 * A recorrência já terminou?
 *
 * ⚠️ `data_fim` é a fonte, não uma contagem de ocorrências. Contador precisaria
 * ser incrementado a cada lançamento e sair de sincronia é questão de tempo —
 * um restart no meio do laço, um lançamento manual, um restore de backup. A
 * data é imutável depois de escrita e não depende de o cron ter rodado.
 */
function jaTerminou(rec, hojeStr) {
  const fim = rec && rec.data_fim ? String(rec.data_fim).slice(0, 10) : null;
  return !!fim && String(hojeStr).slice(0, 10) > fim;
}

/**
 * Vence hoje?
 *
 * `rec` precisa de: `frequencia`, `dia_vencimento`, `dia_semana`,
 * `mes_vencimento`, `data_fim`, `data_inicio`.
 */
function venceHoje(rec, hojeStr) {
  if (!rec) return false;
  if (jaTerminou(rec, hojeStr)) return false;

  // Recorrência criada hoje pra frente não pode disparar retroativo.
  const inicio = rec.data_inicio ? String(rec.data_inicio).slice(0, 10) : null;
  if (inicio && String(hojeStr).slice(0, 10) < inicio) return false;

  // ⚠️ SEM `frequencia` = MENSAL. É o estado de toda recorrência que já existe
  // na base, e o default preserva o comportamento delas byte a byte.
  const freq = rec.frequencia || 'mensal';

  if (freq === 'semanal') {
    const alvo = Number(rec.dia_semana);
    if (!Number.isInteger(alvo) || alvo < 0 || alvo > 6) return false;
    return diaDaSemana(hojeStr) === alvo;
  }

  if (freq === 'anual') {
    const { mes } = partes(hojeStr);
    if (Number(rec.mes_vencimento) !== mes) return false;
    return diaBate(rec.dia_vencimento, hojeStr);
  }

  // "A cada X dias" (242): a ÂNCORA é `data_inicio` — vence nela e depois de X
  // em X dias. ⚠️ Sem âncora ou sem intervalo NÃO dispara: cair no mensal pelo
  // `dia_vencimento` lançaria dinheiro numa data que a pessoa não escolheu.
  if (freq === 'dias') {
    const n = intervaloValido(rec);
    if (!n || !inicio) return false;
    const d = diasEntre(inicio, hojeStr);
    return d >= 0 && d % n === 0;
  }

  return diaBate(rec.dia_vencimento, hojeStr);
}


/**
 * PRIMEIRA vez que esta recorrência vai disparar, a partir de `dataInicio`.
 *
 * ⚠️ É O ANCORADOURO DA DURAÇÃO, e ignorá-lo custava uma repetição INTEIRA.
 * Medido: conta fixa do dia 5 criada no dia 20 (o dia 5 deste mês já passou)
 * marcada como "12x" disparava 11 vezes; semanal "3x" criada numa sexta com
 * alvo na segunda disparava 2. A pessoa escolhe um número e recebe outro —
 * e o que fica faltando é a última parcela, que é justamente a que ela
 * lembraria de conferir.
 *
 * Sem o campo que a frequência exige (`diaSemana` no semanal, `mesVencimento`
 * no anual), devolve a própria `dataInicio`: é o comportamento antigo, e é o
 * que mantém os casos que já existiam idênticos.
 */
function primeiraOcorrencia({ frequencia, dataInicio, diaVencimento, diaSemana, mesVencimento }) {
  const base = String(dataInicio || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return null;
  const { ano, mes, dia } = partes(base);
  const freq = frequencia || 'mensal';

  // "A cada X dias": a data de início É a primeira vez.
  if (freq === 'dias') return base;

  if (freq === 'semanal') {
    const alvo = Number(diaSemana);
    if (!Number.isInteger(alvo) || alvo < 0 || alvo > 6) return base;
    const adiante = (alvo - diaDaSemana(base) + 7) % 7;   // 0 = hoje mesmo
    const d = new Date(ano, mes - 1, dia + adiante);
    return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  if (freq === 'anual') {
    const mAlvo = Number(mesVencimento);
    if (!Number.isInteger(mAlvo) || mAlvo < 1 || mAlvo > 12) return base;
    const dAlvo = Number(diaVencimento) || dia;
    const candidato = iso(ano, mAlvo, Math.min(dAlvo, ultimoDiaDoMes(ano, mAlvo)));
    if (candidato >= base) return candidato;
    return iso(ano + 1, mAlvo, Math.min(dAlvo, ultimoDiaDoMes(ano + 1, mAlvo)));
  }

  const dAlvo = Number(diaVencimento) || dia;
  const candidato = iso(ano, mes, Math.min(dAlvo, ultimoDiaDoMes(ano, mes)));
  if (candidato >= base) return candidato;
  const proxAno = mes === 12 ? ano + 1 : ano;
  const proxMes = mes === 12 ? 1 : mes + 1;
  return iso(proxAno, proxMes, Math.min(dAlvo, ultimoDiaDoMes(proxAno, proxMes)));
}

/**
 * Data em que a recorrência deve PARAR, a partir do número de repetições.
 *
 * Devolve `null` para "sempre" — e null é o default, então nada muda para quem
 * já existe.
 *
 * ⚠️ Conta a partir da PRIMEIRA OCORRÊNCIA, não da data de criação. Ver a
 * nota em `primeiraOcorrencia`.
 */
function calcularDataFim({
  frequencia, repeticoes, dataInicio, diaVencimento, diaSemana, mesVencimento, intervaloDias,
}) {
  const n = Number(repeticoes);
  if (!Number.isFinite(n) || n <= 0) return null;      // sempre

  const primeira = primeiraOcorrencia({
    frequencia, dataInicio, diaVencimento, diaSemana, mesVencimento,
  });
  if (!primeira) return null;
  const { ano, mes, dia } = partes(primeira);
  const freq = frequencia || 'mensal';

  // A ÚLTIMA ocorrência é a de índice n-1 a partir da primeira.
  const passos = n - 1;

  if (freq === 'semanal') {
    const d = new Date(ano, mes - 1, dia + passos * 7);
    return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  if (freq === 'dias') {
    const intervalo = intervaloValido({ intervalo_dias: intervaloDias });
    if (!intervalo) return null;
    return somarDias(primeira, passos * intervalo);
  }

  const mesesAdiante = freq === 'anual' ? passos * 12 : passos;
  const total = (ano * 12) + (mes - 1) + mesesAdiante;
  const anoFim = Math.floor(total / 12);
  const mesFim = (total % 12) + 1;
  // Mesmo clamp do disparo: dia 31 em fevereiro vira o último dia.
  const alvo = Number(diaVencimento) || dia;
  const diaFim = Math.min(alvo, ultimoDiaDoMes(anoFim, mesFim));
  return iso(anoFim, mesFim, diaFim);
}
/**
 * O lembrete desta recorrência sai hoje?
 *
 * `lembrete_dias` = quantos dias ANTES avisar. 0 (ou ausente) = no próprio dia,
 * que é o comportamento de hoje.
 */
function lembreteHoje(rec, hojeStr) {
  if (!rec || rec.lembrete === false) return false;
  const dias = Number(rec.lembrete_dias) || 0;
  if (dias <= 0) return venceHoje(rec, hojeStr);

  const { ano, mes, dia } = partes(hojeStr);
  const alvo = new Date(ano, mes - 1, dia + dias);
  const alvoStr = `${alvo.getFullYear()}-${String(alvo.getMonth() + 1).padStart(2, '0')}-${String(alvo.getDate()).padStart(2, '0')}`;
  return venceHoje(rec, alvoStr);
}

/**
 * "A cada X dias" (migration 242): a âncora é a PRÓXIMA vez, nunca o passado.
 *
 * Data que já passou ROLA pro primeiro dia do mesmo ciclo a partir de hoje:
 * quem diz "o último barbeiro foi dia 20, de 15 em 15" mantém o ritmo (04/01,
 * 19/01…) sem a Sora inventar ocorrências atrasadas entre o dia 20 e hoje.
 * Data inválida ou ausente = hoje.
 */
function ancoraDoIntervalo(dataInicio, intervalo, hojeSP) {
  const d = String(dataInicio || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return hojeSP;
  const atras = diasEntre(d, hojeSP);
  if (atras <= 0) return d;
  return somarDias(d, Math.ceil(atras / intervalo) * intervalo);
}

/** 2 a 365, ou null se não der pra usar. */
function intervaloDoPedido(v) {
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n >= 2 && n <= 365 ? n : null;
}

module.exports = {
  venceHoje, lembreteHoje, calcularDataFim, jaTerminou, primeiraOcorrencia,
  diaBate, diaDaSemana, ultimoDiaDoMes, variasNoMes, intervaloValido, diasEntre, somarDias,
  ancoraDoIntervalo, intervaloDoPedido,
};
