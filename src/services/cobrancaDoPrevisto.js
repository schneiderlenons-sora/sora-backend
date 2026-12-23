// =============================================================================
// "A COBRANÇA DESTA CONTA FIXA JÁ CHEGOU DO BANCO?" — parte PURA.
// (eval:cobranca-previsto)
//
// Relato do dono (15/12/2026): marcou 5 contas fixas como pagas por "Marcar como
// paga sem escolher lançamento". O banco JÁ tinha trazido as cobranças, com
// outro valor (Supabase R$ 120 previsto × R$ 144,65 cobrado; Claude 110 ×
// 113,85) — e a Sora criou um gasto novo pra cada uma. Conta em dobro.
//
// As redes que existiam não pegavam: "Já chegou do banco" exige o MESMO valor e
// até 1 dia de distância, e a sugestão do Extrato (`casarPrevisao`) exige a mesma
// carteira e até 15%.
//
// ⚠️ ISTO SÓ SERVE PRA PERGUNTAR. Nada aqui liga, cria ou apaga sozinho: a
// resposta vira "Foi esta?" na tela, e quem decide é a pessoa. É por isso que a
// faixa de valor pode ser mais larga que a do automático — errar custa um toque.
// Não usar em caminho automático.
// =============================================================================
const { afinidade, relacaoCategoria, diasEntre } = require('./casarPrevisao');
const { ehTransferencia } = require('./resumoTransacoes');
const { ehPagamentoFatura } = require('./categorizar');

/** Com nome em comum o valor pode variar (dólar, consumo): até 40%. */
const FOLGA_COM_NOME = 0.40;
/** Nome em comum mas categorias que se desmentem: só com valor quase igual.
 *  Medido: "NETFLIX … BARUERI" × "LANCHETERIA … BARUERI" — a cidade em comum. */
const FOLGA_NOME_CONFLITO = 0.05;
/** Mesma categoria específica, sem nome: reajuste pequeno ("Internet" × "MP*MP"). */
const FOLGA_CATEGORIA = 0.10;
/** Sem nome e sem categoria: só valor IGUAL, ao centavo (49,99 × 50,00 é coincidência). */
const FOLGA_VALOR = 0.004;
/** Dias antes / depois do vencimento em que a cobrança ainda é desta conta. */
const ANTES = 20, DEPOIS = 15;
/** Sem nome em comum, a data tem de estar perto: valor igual é coincidência comum. */
const PERTO_SEM_NOME = 7;

const ymd = (d) => String(d || '').slice(0, 10);

/** Vencimento da ocorrência (dia 31 em fevereiro = último dia). Null na semanal. */
function vencimentoDa(rec, competencia) {
  if (!rec || !/^\d{4}-\d{2}$/.test(String(competencia || ''))) return null;
  // A baixa é por mês: semanal e "a cada X dias" (242) caem várias vezes nele.
  if (rec.frequencia === 'semanal' || rec.frequencia === 'dias') return null;
  const dia = Number(rec.dia_vencimento);
  if (!(dia >= 1 && dia <= 31)) return null;
  const [a, m] = competencia.split('-').map(Number);
  const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return `${competencia}-${String(Math.min(dia, ultimo)).padStart(2, '0')}`;
}

/**
 * Esta cobrança do banco pode ser o pagamento desta ocorrência?
 * @param alvo { descricao, categoria, tipo, valor, vencimento, outras? } — outras: nomes das demais contas fixas
 * @returns null | { motivo: 'nome' | 'valor' | 'categoria', dif, dias }
 */
function combina(alvo, tx) {
  if (!alvo || !tx || !tx.of_tx_id || tx.recorrencia_id) return null;
  if (tx.pago === false) return null;                       // parcela futura: ainda não foi paga
  // O que já não soma como gasto não duplica — e ligar faria a conta paga não
  // somar em lugar nenhum.
  if (ehTransferencia(tx) || tx.ignorar_em || ehPagamentoFatura(tx.categoria)) return null;
  if (alvo.tipo !== tx.tipo) return null;
  const previsto = Number(alvo.valor), real = Number(tx.valor);
  if (!(previsto > 0) || !(real > 0) || !alvo.vencimento) return null;
  const dias = diasEntre(alvo.vencimento, ymd(tx.data));
  if (!(dias >= -ANTES && dias <= DEPOIS)) return null;
  const dif = Math.abs(real - previsto);
  const cat = relacaoCategoria(alvo.categoria, tx.categoria);
  if (afinidade(alvo.descricao, tx.observacao)) {
    const folga = previsto * (cat === 'conflito' ? FOLGA_NOME_CONFLITO : FOLGA_COM_NOME);
    return dif <= Math.max(1, folga) ? { motivo: 'nome', dif, dias } : null;
  }
  // Sem nome em comum o valor igual pode ser coincidência: exige data perto, que
  // a categoria não desminta e que a cobrança não tenha o nome de OUTRA conta
  // fixa da pessoa (Vercel e Claude são as duas "Assinaturas").
  if (cat === 'conflito' || Math.abs(dias) > PERTO_SEM_NOME) return null;
  if ((alvo.outras || []).some((d) => afinidade(d, tx.observacao))) return null;
  if (dif <= FOLGA_VALOR) return { motivo: 'valor', dif, dias };
  if (cat === 'igual' && dif <= previsto * FOLGA_CATEGORIA) return { motivo: 'categoria', dif, dias };
  return null;
}

const ORDEM = { nome: 0, valor: 1, categoria: 2 };

/**
 * As cobranças prováveis, a melhor primeiro. ⚠️ Só as do MELHOR motivo: com a
 * cobrança da CHUBB na lista, a padaria de R$ 33,99 só atrapalha.
 */
function cobrancasProvaveis(alvo, txs, { limite = 3 } = {}) {
  const achadas = (txs || []).map((tx) => ({ tx, c: combina(alvo, tx) })).filter((x) => x.c);
  const melhor = Math.min(...achadas.map((x) => ORDEM[x.c.motivo]));
  return achadas.filter((x) => ORDEM[x.c.motivo] === melhor)
    .sort((a, b) => a.c.dif - b.c.dif || Math.abs(a.c.dias) - Math.abs(b.c.dias) || String(a.tx.id).localeCompare(String(b.tx.id)))
    .slice(0, limite)
    .map(({ tx, c }) => ({ ...tx, motivo: c.motivo }));
}

/** O alvo da régua pra esta ocorrência. `recs` = contas fixas do grupo (pra `outras`). */
function alvoDa(rec, competencia, valor, recs) {
  return {
    descricao: rec.descricao, categoria: rec.categoria, tipo: rec.tipo,
    valor: Number(valor) > 0 ? Number(valor) : Number(rec.valor),
    vencimento: vencimentoDa(rec, competencia),
    outras: (recs || []).filter((r) => r.id !== rec.id && r.ativa !== false).map((r) => r.descricao),
  };
}

/** A linha é uma baixa feita à mão de uma conta fixa (o "marcar como paga")? */
const ehBaixaManual = (t) => !!t && t.pago === true && !t.of_tx_id && !t.pluggy_tx_id
  && !!t.recorrencia_id && !!t.competencia;

/** Esta cobrança pode ser a mesma desta baixa manual? (a prova que o /fundir refaz) */
function baixaCombina(baixa, banco, recs) {
  if (!ehBaixaManual(baixa) || baixa.dividida_com) return null;
  const rec = (recs || []).find((r) => r.id === baixa.recorrencia_id);
  return rec ? combina(alvoDa(rec, baixa.competencia, baixa.valor, recs), banco) : null;
}

/**
 * Baixas manuais × cobranças que chegaram DEPOIS com outro valor ou outro dia.
 * ⚠️ Só sugestão, uma a uma: nunca entra no "juntar todas" (a rota marca
 * `aproximado`). Cobrança disputada por duas baixas fica de fora.
 */
function paresDeBaixa(baixas, cobrancas, recs) {
  const achados = [];
  for (const b of baixas || []) {
    if (!ehBaixaManual(b) || b.dividida_com) continue;
    const rec = (recs || []).find((r) => r.id === b.recorrencia_id);
    if (!rec) continue;
    const [melhor] = cobrancasProvaveis(alvoDa(rec, b.competencia, b.valor, recs), cobrancas, { limite: 1 });
    if (melhor) achados.push({ previsto: b, banco: melhor });
  }
  const pedidos = new Map();
  for (const p of achados) pedidos.set(p.banco.id, (pedidos.get(p.banco.id) || 0) + 1);
  return achados.filter((p) => pedidos.get(p.banco.id) === 1);
}

module.exports = { vencimentoDa, combina, cobrancasProvaveis, alvoDa, ehBaixaManual, baixaCombina, paresDeBaixa, FOLGA_COM_NOME, FOLGA_NOME_CONFLITO, FOLGA_CATEGORIA, FOLGA_VALOR, ANTES, DEPOIS, PERTO_SEM_NOME };
