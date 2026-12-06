// =====================================================================
// Google Agenda — a parte PURA: o que cada item da Sora vira no Google e o
// que precisa ser gravado/apagado. Sem banco e sem rede (eval:google-agenda).
// =====================================================================
const crypto = require('crypto');
const P = require('./compromissoPeriodo');
const A = require('./aniversarios');

const FUSO = 'America/Sao_Paulo';
const OPCOES_PADRAO = { consultas: true, tarefas: true, aniversarios: true, contas: false, valores: false };

/** As opções gravadas, só com as chaves conhecidas (o resto é ignorado). */
function lerOpcoes(o) {
  const out = { ...OPCOES_PADRAO };
  for (const k of Object.keys(out)) if (o && typeof o[k] === 'boolean') out[k] = o[k];
  return out;
}

const dia = (v) => String(v || '').slice(0, 10);
const horaDe = (v) => (/^([01]\d|2[0-3]):[0-5]\d/.test(String(v || '')) ? String(v).slice(0, 5) : null);

/** Início e fim no formato do Google. Com hora: 1h (ou até o fim do último dia). */
function quando(data, hora, ultimo = data) {
  if (!hora) return { start: { date: data }, end: { date: P.somarDias(ultimo, 1) } };
  const fim = ultimo > data
    ? `${ultimo}T23:59:00`
    : new Date(Date.parse(`${data}T${hora}:00Z`) + 3600000).toISOString().slice(0, 19);
  return { start: { dateTime: `${data}T${hora}:00`, timeZone: FUSO }, end: { dateTime: fim, timeZone: FUSO } };
}

// ⚠️ Em evento de DIA INTEIRO o Google conta os minutos a partir da MEIA-NOITE
// do dia e não aceita aviso depois dela. 900 = 9h da véspera; 360 = 18h da véspera.
const VESPERA_9H = 900;
const VESPERA_18H = 360;
const SEMANA_ANTES_9H = 7 * 1440 - 540;

/** "X min antes" da Sora (dia inteiro conta das 9h, como no WhatsApp). */
function avisoDoCompromisso(c, hora) {
  if (!c.lembrete_ativo) return [];
  const n = c.lembrete_antecedencia == null ? NaN : Number(c.lembrete_antecedencia);
  const min = Number.isFinite(n) && n >= 0 ? n : 60;
  if (hora) return [min];
  return [min >= 540 ? min - 540 : VESPERA_18H];
}

function corpo({ titulo, descricao, local, avisos, ocupado, rrule, ...periodo }) {
  return {
    summary: String(titulo).slice(0, 300),
    ...(descricao ? { description: String(descricao).slice(0, 2000) } : {}),
    ...(local ? { location: String(local).slice(0, 300) } : {}),
    ...periodo,
    ...(rrule ? { recurrence: [rrule] } : {}),
    status: 'confirmed',
    transparency: ocupado ? 'opaque' : 'transparent',
    reminders: {
      useDefault: false,
      overrides: avisos.map((m) => ({ method: 'popup', minutes: Math.min(40320, Math.round(m)) })),
    },
  };
}

const ehContaAPagar = (e) => ['recorrencia', 'divida', 'fatura'].includes(e.source) && !e.receita;
const ehChaveDeConta = (k) => /^(rec|div|fat)-/.test(k);

/**
 * Tudo que deve estar no Google: { chave: { fim, corpo } }.
 * `contas` = eventos do montarFeed; `fmt` = formatador da moeda do grupo.
 */
function montarEventos(fontes, { de, ate, opcoes, fmt }) {
  const { compromissos = [], consultas = [], tarefas = [], aniversarios = [], contas = [] } = fontes;
  const o = lerOpcoes(opcoes);
  const out = {};
  const por = (chave, fim, dados) => { out[chave] = { fim, corpo: corpo(dados) }; };
  const naJanela = (d) => d && d >= de && d <= ate;

  for (const c of compromissos) {
    const data = dia(c.data);
    const ultimo = P.ultimoDia(c);
    const hora = horaDe(c.hora);
    const x = P.intervaloDe(c);
    if (!data || ultimo < de || data > ate) continue;
    por(`comp-${c.id}`, ultimo, {
      titulo: c.titulo, descricao: c.descricao, local: c.local,
      ocupado: !!hora, avisos: avisoDoCompromisso(c, hora),
      ...quando(data, hora, x ? data : ultimo),
      rrule: x && ultimo > data ? `RRULE:FREQ=DAILY;INTERVAL=${x};COUNT=${P.diasEntre(data, ultimo) / x + 1}` : null,
    });
  }

  if (o.consultas) for (const c of consultas) {
    if (c.status === 'cancelada') continue;
    const data = dia(c.data), ret = dia(c.retorno_data), hora = horaDe(c.hora);
    const avisa = c.lembrete_ativo !== false;
    // ⚠️ A observação da consulta NÃO vai: é dado de saúde e não ajuda a lembrar.
    if (naJanela(data)) {
      let avisos = [];
      if (avisa) avisos = hora ? [1440, 60] : [VESPERA_9H];
      por(`cons-${c.id}`, data, {
        titulo: `Consulta: ${c.especialidade || c.profissional || 'médica'}`,
        local: c.local || c.profissional, ocupado: !!hora, avisos, ...quando(data, hora),
      });
    }
    if (naJanela(ret)) {
      por(`ret-${c.id}`, ret, {
        titulo: `Retorno: ${c.especialidade || c.profissional || 'consulta'}`,
        avisos: avisa ? [VESPERA_9H] : [], ...quando(ret, null),
      });
    }
  }

  if (o.tarefas) for (const t of tarefas) {
    const data = dia(t.data_vencimento), hora = horaDe(t.hora);
    if (t.concluida || !naJanela(data)) continue;
    por(`tar-${t.id}`, data, { titulo: `Tarefa: ${t.titulo}`, avisos: [hora ? 30 : VESPERA_18H], ...quando(data, hora) });
  }

  if (o.aniversarios) for (const a of aniversarios) {
    for (const d of A.ocorrencias(a, de, ate)) {
      const anos = A.rotuloAnos(a, d);
      por(`aniv-${a.id}-${d}`, d, {
        titulo: A.tituloDe(a) + (anos ? ` (${anos})` : ''),
        avisos: [...(a.lembrete_semana ? [SEMANA_ANTES_9H] : []), ...(a.lembrete_dia ? [VESPERA_18H] : [])],
        ...quando(d, null),
      });
    }
  }

  if (o.contas) for (const e of contas) {
    if (!ehContaAPagar(e) || e.pago || !naJanela(e.data)) continue;
    const valor = o.valores && fmt && Number(e.valor) > 0 ? ` (${fmt(Number(e.valor))})` : '';
    por(e.id, e.data, {
      titulo: (e.source === 'recorrencia' ? `Conta: ${e.titulo}` : e.titulo) + valor,
      avisos: [VESPERA_9H], ...quando(e.data, null),
    });
  }
  return out;
}

const hashDe = (c) => crypto.createHash('sha1').update(JSON.stringify(c)).digest('hex').slice(0, 12);

/** Id do evento no Google: sempre o mesmo pro mesmo item (nunca duplica). */
const idNoGoogle = (userId, chave) => crypto.createHash('sha256').update(`${userId}|${chave}`).digest('hex').slice(0, 40);

/** Quanto tempo uma conta precisa ficar ausente pra ser apagada do Google. */
const ESPERA_CONTA_MS = 60 * 60 * 1000;

/**
 * Compara o que está no Google (`mapa`) com o que deveria estar.
 *
 * ⚠️ Evento que já PASSOU sai do mapa mas fica no Google (é o histórico).
 * ⚠️ CONTA some da leitura também quando o banco falha (o montarFeed engole
 * erro). Por isso ela só é apagada se vier como paga (`pagas`), ou se seguir
 * ausente por 1 hora. O resto vem de leitura estrita e é apagado na hora.
 */
function planejar(mapa, desejados, { de, hoje, agora, contasLigadas = false, pagas = new Set() }) {
  const gravar = [], apagar = [], novo = {};
  let aguardando = false;
  for (const [chave, d] of Object.entries(desejados)) {
    const hash = hashDe(d.corpo);
    const atual = mapa[chave];
    if (atual) novo[chave] = [atual[0], d.fim];
    if (!atual || atual[0] !== hash) {
      gravar.push({ chave, hash, fim: d.fim, corpo: d.corpo, existe: !!(atual && atual[0]) });
    }
  }
  for (const [chave, [hash, fim, desde]] of Object.entries(mapa)) {
    if (desejados[chave]) continue;
    const conta = ehChaveDeConta(chave);
    if (fim < (conta ? hoje : de)) continue;
    if (conta && contasLigadas && !pagas.has(chave)) {
      const ausenteDesde = desde || agora;
      if (agora - ausenteDesde < ESPERA_CONTA_MS) {
        novo[chave] = [hash, fim, ausenteDesde];
        aguardando = true;
        continue;
      }
    }
    novo[chave] = desde ? [hash, fim, desde] : [hash, fim];
    apagar.push({ chave });
  }
  // Os próximos primeiro: na 1ª vez pode não caber tudo numa passada.
  gravar.sort((a, b) => (a.fim < hoje) - (b.fim < hoje) || a.fim.localeCompare(b.fim));
  return { gravar, apagar, mapa: novo, aguardando };
}

module.exports = {
  OPCOES_PADRAO, ESPERA_CONTA_MS, lerOpcoes, quando, montarEventos, planejar, ehContaAPagar, hashDe, idNoGoogle,
};
