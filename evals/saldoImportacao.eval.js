// EVAL: importar extrato e o saldo da conta (Tiago, 06/12/2026; migration 215).
// Sem banco. Rodar: npm run eval:saldo-importacao
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso';
const { efeitoDoLote } = require('../src/services/importacaoExtrato');
const { ajustesDeSaldo } = require('../src/services/alterarTransacao');
const { montarRateio } = require('../src/services/rateio');
const falhas = [];
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m}: ${JSON.stringify(a)}`); };
const l = (tipo, valor, carteira_nome = 'C6', x = {}) => ({ tipo, valor, carteira_nome, pago: true, ...x });
const W = [{ nome: 'C6', tipo: 'Corrente' }, { nome: 'Cartão', tipo: 'Crédito' }, { nome: 'Banco', tipo: 'Corrente', of_conta_id: 'x' }];
const d = (rows) => efeitoDoLote(rows, W).map((x) => [x.carteira.nome, x.delta]);

// saldo inicial + entradas − saídas, sem resto de ponto flutuante
eq(d([l('Recebimento', 18.1), l('Gasto', 9.1), l('Gasto', 8)]), [['C6', 1]], 'entradas menos saídas');
eq(d([l('Recebimento', 0.1), l('Recebimento', 0.2)]), [['C6', 0.3]], 'centavos exatos');
eq(d([l('Gasto', 5, 'Cartão'), l('Gasto', 5, 'Banco'), l('Gasto', 5, 'C6', { pago: false })]), [], 'cartão, conta do banco e pendente não somam');

// fora do saldo: editar não mexe; comum segue igual
const tx = l('Gasto', 50, 'C6', { categoria: 'Mercado' });
eq(ajustesDeSaldo(tx, { ...tx, valor: 80 }).ajustes, [{ nome: 'C6', delta: -30 }], 'comum ajusta');
const fora = { ...tx, fora_do_saldo: true };
eq(ajustesDeSaldo(fora, { ...fora, valor: 80, carteira_nome: 'Outra' }).ajustes, [], 'importado fora do saldo não ajusta');
const partes = [{ categoria: 'A', valor: 20 }, { categoria: 'B', valor: 30 }];
eq((montarRateio(fora, partes, 'g').linhas || []).map((x) => x.fora_do_saldo), [true, true], 'dividir mantém a marca');
eq('fora_do_saldo' in (montarRateio(tx, partes, 'g').linhas || [{}])[0], false, 'sem a migration não manda a coluna');

if (falhas.length) { console.error(falhas.join(' | ')); process.exit(1); }
console.log('OK saldoImportacao'); process.exit(0);
