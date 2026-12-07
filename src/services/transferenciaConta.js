// =============================================================================
// TRANSFERÊNCIA ENTRE CONTAS PRÓPRIAS (a linha de tipo 'Transferência').
//
// É UMA linha só, gravada na conta de ORIGEM, com a rota em `observacao`:
// "Nubank Empresa → C6". Ela mexe em DUAS contas, e quem tratava como linha
// comum errava (relato do Tiago, 06/12/2026):
//   · o extrato do destino não mostrava a entrada;
//   · ⚠️ excluir TIRAVA de novo da origem (tudo que não é 'Gasto' era estornado
//     como receita) e não devolvia nada do destino: R$ 50 viravam R$ 100 a menos
//     numa conta e R$ 50 a mais na outra.
//
// ⚠️ Pagamento de fatura e Pix marcado como transferência são 'Gasto' /
// 'Recebimento' com `transferencia: true`: NÃO passam por aqui.
// A tela tem o espelho da leitura em lib/transferencia-conta.ts.
// =============================================================================
const SETA = ' → ';
const NOTA = ' · ';
const chave = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

const ehTransferenciaDeContas = (t) => !!t && t.tipo === 'Transferência';

/** A carteira de destino da rota, ou null (renomeada antes do ajuste, excluída). */
function destinoDaTransferencia(observacao, carteiras) {
  const obs = String(observacao || '');
  const i = obs.indexOf(SETA);
  if (i < 0) return null;
  const resto = chave(obs.slice(i + SETA.length));
  const ord = [...(carteiras || [])].filter((w) => chave(w.nome)).sort((a, b) => b.nome.length - a.nome.length);
  return ord.find((w) => chave(w.nome) === resto)
      || ord.find((w) => resto.startsWith(chave(w.nome) + NOTA)) || null;
}

/** Efeito da linha em cada carteira: Map(id → delta), na moeda em que foi gravada. */
function efeito(t, carteiras) {
  const m = new Map();
  if (!ehTransferenciaDeContas(t) || t.pago === false) return m;
  const v = Number(t.valor_moeda ?? t.valor) || 0;
  const soma = (w, d) => w && m.set(w.id, (m.get(w.id) || 0) + d);
  soma((carteiras || []).find((w) => chave(w.nome) === chave(t.carteira_nome)), -v);
  soma(destinoDaTransferencia(t.observacao, carteiras), v);
  return m;
}

/**
 * O que mexer no saldo pra ir de `antes` a `depois`. Excluir = `depois` null.
 * ⚠️ Somado POR CARTEIRA: aplicar dois deltas na mesma conta com o saldo lido
 * uma vez só gravaria apenas o último.
 */
function ajustesDaTransferencia(antes, depois, carteiras) {
  const a = efeito(antes, carteiras);
  const d = efeito(depois, carteiras);
  return (carteiras || [])
    .map((carteira) => ({ carteira, delta: Math.round(((d.get(carteira.id) || 0) - (a.get(carteira.id) || 0)) * 100) / 100 }))
    .filter((x) => x.delta);
}

/**
 * Edição de uma transferência: continua transferência e continua paga, e a rota
 * fica no texto (é por ela que se acha o destino). O que a pessoa escrever na
 * descrição vira nota depois dela.
 */
function patchDaTransferencia(antes, patch) {
  const p = { ...patch };
  if (p.tipo !== undefined) p.tipo = antes.tipo;
  if (p.pago !== undefined) p.pago = antes.pago;
  if (p.observacao !== undefined) {
    const rota = String(antes.observacao || '').split(NOTA)[0];
    const nova = String(p.observacao || '').trim();
    if (rota.includes(SETA) && nova !== rota && !nova.startsWith(rota + NOTA)) {
      p.observacao = nova ? rota + NOTA + nova : rota;
    }
  }
  return p;
}

/** Conta renomeada: troca o nome nas duas pontas da rota. Sem mudança, devolve igual. */
function renomearNaRota(observacao, de, para) {
  const obs = String(observacao || '');
  const i = obs.indexOf(SETA);
  if (i < 0) return obs;
  let origem = obs.slice(0, i);
  let resto = obs.slice(i + SETA.length);
  if (chave(origem) === chave(de)) origem = para;
  if (chave(resto) === chave(de)) resto = para;
  else if (resto.toLowerCase().startsWith(String(de).toLowerCase() + NOTA)) resto = para + resto.slice(String(de).length);
  return origem + SETA + resto;
}

// ── Com banco ───────────────────────────────────────────────────────────────
/** Aplica a diferença nos saldos. Conta do Open Finance é pulada (`moverSaldo`). */
async function aplicarNosSaldos(grupoId, antes, depois) {
  const supabase = require('../db/supabase');
  const { moverSaldo } = require('./saldoCarteira');
  const { data: carteiras, error } = await supabase.from('wallets')
    .select('id, nome, saldo, of_conta_id').eq('grupo_id', grupoId);
  if (error) throw error;
  for (const { carteira, delta } of ajustesDaTransferencia(antes, depois, carteiras)) await moverSaldo(carteira, delta);
  return { destinoAchado: !!destinoDaTransferencia(antes.observacao, carteiras) };
}

/** Renomeou a conta: atualiza a rota das transferências dela. */
async function renomearNasTransferencias(grupoId, de, para) {
  const supabase = require('../db/supabase');
  const { data, error } = await supabase.from('transacoes').select('id, observacao')
    .eq('grupo_id', grupoId).eq('tipo', 'Transferência');
  if (error) throw error;
  for (const t of data || []) {
    const nova = renomearNaRota(t.observacao, de, para);
    if (nova !== t.observacao) await supabase.from('transacoes').update({ observacao: nova }).eq('id', t.id).eq('grupo_id', grupoId);
  }
}

module.exports = {
  ehTransferenciaDeContas, destinoDaTransferencia, ajustesDaTransferencia,
  patchDaTransferencia, renomearNaRota, aplicarNosSaldos, renomearNasTransferencias,
};
