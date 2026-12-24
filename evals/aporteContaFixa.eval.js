// =============================================================================
// EVAL da conta fixa de APORTE (services/aporteContaFixa, migration 245).
//
// O erro caro aqui é dinheiro em dobro ou sumindo:
//   · somar no investimento duas vezes pela mesma vez paga;
//   · "Ainda não paguei" não devolver o dinheiro à conta (a marca de
//     transferência faz o cálculo de saldo pular a linha — seção 4);
//   · desfazer o que já foi somado quando a pessoa só trocou o destino.
//
// Rodar:  npm run eval:aporte-conta-fixa
// =============================================================================
const A = require('../src/services/aporteContaFixa');
const { especial, ajustesDeSaldo } = require('../src/services/alterarTransacao');
const { mexeNoSaldo } = require('../src/services/quitacao');

const falhas = [];
const ok = (c, m) => { if (!c) falhas.push(m); };

const REC = { id: 'r1', descricao: 'Aporte CDB', aporte_destino_tipo: 'investimento', aporte_destino_id: 'i1' };
const TX = { id: 't1', tipo: 'Gasto', valor: 500, pago: true, recorrencia_id: 'r1', carteira_nome: 'Nubank' };
const CONTA = { tipo: 'Corrente' };

// ── 1. desejado: quando a vez soma ─────────────────────────────────────────
console.log('── 1. o que a vez deveria somar ──');
{
  const d = A.desejado({ tx: TX, rec: REC, carteira: CONTA });
  ok(d.valor === 500 && d.destino.tipo === 'investimento' && d.destino.id === 'i1', 'vez paga soma 500 no investimento');
  ok(A.desejado({ tx: null, rec: REC }).ausente === 'tx_sumiu', 'linha apagada');
  ok(A.desejado({ tx: { ...TX, recorrencia_id: null }, rec: REC }).ausente === 'desvinculado', 'desvinculada da conta fixa');
  ok(A.desejado({ tx: { ...TX, pago: false }, rec: REC }).ausente === 'nao_pago', 'pendente não soma');
  ok(A.desejado({ tx: { ...TX, tipo: 'Recebimento' }, rec: REC }).ausente === 'nao_e_gasto', 'receita não soma');
  ok(A.desejado({ tx: TX, rec: REC, carteira: { tipo: 'Cartão de Crédito' } }).ausente === 'cartao', 'cartão não soma');
  ok(A.desejado({ tx: TX, rec: { ...REC, aporte_destino_id: null } }).ausente === 'conta_sem_aporte', 'conta fixa sem destino');
  ok(A.desejado({ tx: TX, rec: { ...REC, id: 'outra' } }).ausente === 'conta_sem_aporte', 'conta fixa de outra linha');
  ok(A.desejado({ tx: { ...TX, valor: 0 }, rec: REC }).ausente === 'sem_valor', 'valor zero');
  ok(A.desejado({ tx: { ...TX, valor: 100.005 }, rec: REC }).valor === 100.01, 'valor em centavos');
  ok(A.destinoDa({ aporte_destino_tipo: 'acao', aporte_destino_id: 'x' }) === null, 'tipo de destino desconhecido');
}

// ── 2. plano: idempotência, desfazer e história ────────────────────────────
console.log('── 2. o que fazer ──');
{
  const alvo = A.desejado({ tx: TX, rec: REC, carteira: CONTA });
  const exist = { tipo: 'investimento', id: 'a1', destino_id: 'i1', valor: 500 };
  ok(A.plano({ alvo, existente: null }).acao === 'criar', 'primeira vez: cria');
  ok(A.plano({ alvo, existente: null }).marca === true, 'primeira vez: marca transferência');
  // Rodar de novo não soma em dobro.
  ok(A.plano({ alvo, existente: exist }).acao === 'nada', 'segunda vez: nada (idempotente)');
  ok(A.plano({ alvo, existente: { ...exist, valor: 500.0 } }).acao === 'nada', 'mesmo valor numérico');
  // Valor editado → refaz no mesmo destino.
  ok(A.plano({ alvo, existente: { ...exist, valor: 450 } }).acao === 'refazer', 'valor editado: refaz');
  // Destino trocado na conta fixa → o passado fica.
  ok(A.plano({ alvo, existente: { ...exist, destino_id: 'i2' } }).acao === 'nada', 'destino trocado: não mexe no passado');
  ok(A.plano({ alvo, existente: { ...exist, tipo: 'meta' } }).acao === 'nada', 'tipo de destino trocado: não mexe');
  // Desfazer.
  for (const aus of ['tx_sumiu', 'desvinculado', 'nao_pago', 'cartao', 'sem_valor', 'nao_e_gasto']) {
    ok(A.plano({ alvo: { ausente: aus }, existente: exist }).acao === 'remover', `${aus}: desfaz`);
  }
  ok(A.plano({ alvo: { ausente: 'nao_pago' }, existente: exist }).marca === false, '"ainda não paguei": tira a marca');
  ok(A.plano({ alvo: { ausente: 'tx_sumiu' }, existente: exist }).marca === null, 'linha apagada: nada a marcar');
  // Conta fixa perdeu o destino: o que somou fica, e a linha continua fora dos gastos.
  const semDest = A.plano({ alvo: { ausente: 'conta_sem_aporte' }, existente: exist });
  ok(semDest.acao === 'nada' && semDest.marca === true, 'aporte desligado: passado fica');
  // Sem aporte e sem destino: não toca na linha (99% da base).
  const nada = A.plano({ alvo: { ausente: 'conta_sem_aporte' }, existente: null });
  ok(nada.acao === 'nada' && nada.marca === null, 'linha comum: intocada');
  ok(A.plano({ alvo: { ausente: 'nao_pago' }, existente: null }).marca === null, 'pendente sem aporte: intocada');
}

// ── 3. aritmética de desfazer ──────────────────────────────────────────────
console.log('── 3. desfazer no investimento e na meta ──');
{
  const p = A.desfazerNoInvestimento({ valor_aportado: 1500, valor_atual: 1620.4 }, 500);
  ok(p.valor_aportado === 1000 && p.valor_atual === 1120.4, 'investimento volta 500 nos dois campos');
  const z = A.desfazerNoInvestimento({ valor_aportado: 100, valor_atual: 80 }, 500);
  ok(z.valor_aportado === 0 && z.valor_atual === 0, 'nunca fica negativo');
  ok(A.metaDepois({ valor_atual: 900, valor_objetivo: 1000 }, 100).status === 'concluido', 'meta atinge o objetivo');
  ok(A.metaDepois({ valor_atual: 1000, valor_objetivo: 1000 }, -100).status === 'ativo', 'desfazer reabre a meta');
  ok(A.metaDepois({ valor_atual: 50, valor_objetivo: 1000 }, -100).valor_atual === 0, 'meta nunca negativa');
  ok(A.metaDepois({ valor_atual: 0.1, valor_objetivo: 0 }, 0.2).valor_atual === 0.3, 'centavos sem lixo de ponto flutuante');
}

// ── 4. SALDO: a marca não pode travar o "Ainda não paguei" ─────────────────
console.log('── 4. saldo ──');
{
  const pago = { ...TX, transferencia: true, aporte_fixo: true, valor_moeda: null };
  const pend = { ...pago, pago: false };
  ok(especial(pago) === false, 'aporte fixo não é "especial"');
  ok(mexeNoSaldo(pago) === true, 'quitação: aporte fixo mexe no saldo');
  const { ajustes } = ajustesDeSaldo(pago, pend);
  ok(ajustes.length === 1 && ajustes[0].delta === 500 && ajustes[0].nome === 'Nubank', '"ainda não paguei" devolve 500 à conta');
  const v = ajustesDeSaldo(pago, { ...pago, valor: 450 });
  ok(v.ajustes.length === 1 && v.ajustes[0].delta === 50, 'valor 500→450 devolve 50');
  // REGRESSÃO ZERO: transferência comum continua especial.
  ok(especial({ ...TX, transferencia: true }) === true, 'transferência comum segue especial');
  ok(mexeNoSaldo({ ...TX, transferencia: true }) === false, 'quitação: transferência comum não mexe');
  ok(ajustesDeSaldo({ ...TX, transferencia: true }, { ...TX, transferencia: true, pago: false }).ajustes.length === 0,
    'transferência comum: "ainda não paguei" não mexe (como antes)');
  const { CATEGORIA_FATURA } = require('../src/services/categorizar');
  ok(especial({ ...pago, categoria: CATEGORIA_FATURA }) === true, 'pagamento de fatura continua especial mesmo com a marca virtual');
  ok(especial({ ...pago, categoria: 'Transferências' }) === true, 'categoria Transferências continua especial');
}

// ── 5. destino recusado ────────────────────────────────────────────────────
console.log('── 5. destinos que não aceitam ──');
{
  ok(A.recusaDoDestino('investimento', null) !== null, 'investimento inexistente');
  ok(A.recusaDoDestino('meta', null) !== null, 'meta inexistente');
  ok(A.recusaDoDestino('investimento', { id: 'i', of_id: 'x' }) !== null, 'investimento do Open Finance');
  ok(A.recusaDoDestino('investimento', { id: 'i', origem: 'of' }) !== null, 'origem of');
  ok(A.recusaDoDestino('investimento', { id: 'i', ticker: 'PETR4' }) !== null, 'com ticker');
  ok(A.recusaDoDestino('investimento', { id: 'i', ticker: null }) === null, 'renda fixa aceita');
  ok(A.recusaDoDestino('meta', { id: 'm' }) === null, 'meta aceita');
}

if (falhas.length) {
  console.log(`\n❌ ${falhas.length} falha(s):`);
  for (const f of falhas) console.log('  - ' + f);
  process.exit(1);
}
console.log('\n✅ aporte de conta fixa: tudo certo');
