// =============================================================================
// EVAL: "entre contas próprias" só com o CPF do titular (services/titularConta.js)
// e o efeito no sync (normalizeTxConta). Casos montados a partir do formato real
// da Celcoin na conta do dono (Mercado Pago, 22/12/2026), com CPFs fictícios.
//
// Rodar: npm run eval:titular-conta
// =============================================================================
process.env.OF_DOC_PEPPER = 'pepper-do-eval';
const T = require('../src/services/titularConta');
const S = require('../src/services/polpCelcoinSync');

const falhas = [];
const ok = (c, m) => { if (!c) falhas.push(m); };

const EU = '111.222.333-44';
const AMIGA = '55566677788';
const COMPRADOR = '99988877766';
const tx = (o) => ({
  id: o.id || Math.random().toString(36).slice(2), transaction_date_time: '2026-12-19T12:00:00Z',
  transaction_amount: { amount: String(o.valor || 100), currency: 'BRL' },
  credit_debit_type: o.sai ? 'DEBITO' : 'CREDITO', type: o.type || 'PIX',
  transaction_name: o.nome || 'Pix recebido', category_ref: o.ref, partie_cnpj_cpf: o.doc ?? null,
  partie_person_type: 'PESSOA_NATURAL', completed_authorised_payment_type: 'TRANSACAO_EFETIVADA',
});

console.log('── 1. hashDoc ──');
ok(T.hashDoc(EU) === T.hashDoc('11122233344'), 'máscara não pode mudar o hash');
ok(T.hashDoc(EU) && !T.hashDoc(EU).includes('11122233344'), 'hash não pode conter o CPF');
ok(T.hashDoc('123') === null && T.hashDoc(null) === null, 'documento inválido → null');
ok(T.hashDoc(EU, 'a') !== T.hashDoc(EU, 'b'), 'segredo diferente → hash diferente');

console.log('── 2. aprenderTitular ──');
const reserva = tx({ type: 'TRANSFERENCIA_SALDO_RESERVADO', ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: EU, nome: 'Dinheiro retirado Cofrinho' });
ok(T.aprenderTitular([reserva, tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: AMIGA })], '') === '11122233344', 'cofrinho revela o titular');
ok(T.aprenderTitular([tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: EU, nome: 'Pix recebido SHINEIDER LENON DA SILVA' })], 'Shineider Lenon da Silva') === '11122233344', 'nome completo revela o titular');
ok(T.aprenderTitular([tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: EU, nome: 'Pix recebido Shineider' })], 'Shineider') === null, 'nome de uma palavra só não basta');
ok(T.aprenderTitular([tx({ doc: AMIGA, nome: 'Pix recebido Ana Silva' })], 'Ana Silva Souza') === null, 'nome incompleto não casa');
ok(T.aprenderTitular([reserva, tx({ type: 'TRANSFERENCIA_SALDO_RESERVADO', doc: AMIGA })], '') === null, 'dois docs no cofrinho → não aprende');
ok(T.aprenderTitular([reserva, tx({ doc: AMIGA, nome: 'Pix Maria Souza' })], 'Maria Souza') === null, 'sinais que discordam → não aprende');
ok(T.aprenderTitular([tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: AMIGA })], '') === null, 'sem sinal → não aprende (nunca chuta o mais frequente)');

console.log('── 3. ehDeTerceiro ──');
const H = T.hashDoc(EU);
ok(T.ehDeTerceiro(tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: AMIGA }), H) === true, 'Pix da amiga marcado como próprio → terceiro');
ok(T.ehDeTerceiro(tx({ ref: 'TRANSFER_OUT_ACCOUNT_TRANSFER', doc: AMIGA, sai: true }), H) === true, 'Pix enviado à amiga → terceiro');
ok(T.ehDeTerceiro(tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: EU }), H) === false, 'Pix do próprio CPF → continua próprio');
ok(T.ehDeTerceiro(tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: null }), H) === false, 'sem documento → confia no banco');
ok(T.ehDeTerceiro(tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: AMIGA }), null) === false, 'sem titular → confia no banco');
ok(T.ehDeTerceiro(tx({ ref: 'TRANSFER_IN_TRANSFER_IN_FROM_APPS', doc: AMIGA }), H) === false, 'só mexe no que o banco chamou de próprio');
ok(T.ehDeTerceiro({ ...reserva, partie_cnpj_cpf: AMIGA }, H) === false, 'cofrinho nunca vira terceiro');

console.log('── 4. normalizeTxConta com o titular ──');
const jen = tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: AMIGA, nome: 'Pix recebido Jeniffer Layne da Silva', valor: 1275 });
const antes = S.normalizeTxConta(jen);
const depois = S.normalizeTxConta(jen, { titularHash: H });
ok(antes.transferencia === true, 'sem titular: regra antiga (transferência)');
ok(depois.transferencia === false && depois.ehGasto === false && depois.categoria !== 'Transferências', 'com titular: Pix da amiga vira receita', depois);
const lib = S.normalizeTxConta(tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: COMPRADOR, nome: 'Liberação de dinheiro Venda com Pix', valor: 86.44 }), { titularHash: H });
ok(lib.transferencia === false && lib.categoria === 'Venda de produtos', 'liberação de venda vira Venda de produtos', lib);
const env = S.normalizeTxConta(tx({ ref: 'TRANSFER_OUT_ACCOUNT_TRANSFER', doc: AMIGA, sai: true, nome: 'Pix enviado Jeniffer Layne da Silva', valor: 30 }), { titularHash: H });
ok(env.transferencia === false && env.ehGasto === true, 'Pix enviado à amiga vira gasto', env);
const meu = S.normalizeTxConta(tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: EU, nome: 'Pix recebido SHINEIDER LENON DA SILVA', valor: 2685.55 }), { titularHash: H });
ok(meu.transferencia === true && meu.categoria === 'Transferências', 'Pix do próprio titular continua transferência', meu);
const cof = S.normalizeTxConta(reserva, { titularHash: H });
ok(cof.transferencia === true, 'cofrinho continua transferência', cof);
// `.map(normalizeTxConta)` passa o ÍNDICE como 2º argumento — não pode quebrar.
ok([jen].map(S.normalizeTxConta)[0].transferencia === true, 'chamada antiga via map segue igual');

// Contraparte só com nome (empresa enriquecida, sem 'pix' no texto): o mapa da
// Celcoin cairia em 'Transferências', que tira das somas. Tem de CONTAR.
const pj = S.normalizeTxConta({ ...tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: '12345678000199', nome: 'CAIO CESAR DE FRANCA 37248503878' }), partie_person_type: 'PESSOA_JURIDICA' }, { titularHash: H });
ok(pj.transferencia === false && pj.categoria === 'Transferência recebida', 'Pix de empresa sem palavra-chave conta como receita', pj);
const pjPix = S.normalizeTxConta({ ...tx({ ref: 'TRANSFER_IN_ACCOUNT_TRANSFER', doc: '12345678000199', nome: 'Pix' }), counterparty: { name: 'CAIO CESAR DE FRANCA' } }, { titularHash: H });
ok(pjPix.transferencia === false && pjPix.categoria !== 'Transferências', 'Pix · empresa conta como receita', pjPix);
const pjSai = S.normalizeTxConta(tx({ ref: 'TRANSFER_OUT_ACCOUNT_TRANSFER', doc: AMIGA, sai: true, nome: 'MARIA SOUZA' }), { titularHash: H });
ok(pjSai.transferencia === false && pjSai.categoria !== 'Transferências', 'saída para terceiro sem palavra-chave conta como gasto', pjSai);

console.log('── 5. categorizador: liberação de dinheiro ──');
const { categorizarDescricao } = require('../src/services/categorizar');
ok(categorizarDescricao('Liberação de dinheiro') === 'Venda de produtos', 'liberação → Venda de produtos');
ok(categorizarDescricao('Liberação de dinheiro Venda com Pix') === 'Venda de produtos', 'liberação com Pix → Venda de produtos');
ok(categorizarDescricao('Venda cancelada') === 'Transferências', 'venda cancelada segue em Transferências');

if (falhas.length) { console.error(`\n✗ ${falhas.length} falha(s):`); falhas.forEach((f) => console.error('  -', typeof f === 'string' ? f : JSON.stringify(f))); process.exit(1); }
console.log('\n✓ titularConta: todos os casos passaram');
