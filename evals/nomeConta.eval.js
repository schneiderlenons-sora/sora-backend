const { contaComEsseNome, avisoNomeEmUso } = require('../src/services/nomeConta');
let ok = 0, falhas = 0;
const t = (c, m) => { if (c) ok++; else { falhas++; console.log('✗', m); } };
const ws = [
  { id: 1, nome: 'Nubank', tipo: 'Corrente' }, { id: 2, nome: 'Havan', tipo: 'Crédito' },
  { id: 3, nome: 'Itaú Crédito', tipo: 'Crédito' },
];
t(contaComEsseNome('Nubank', ws)?.id === 1, 'cartão com o nome da conta corrente é barrado');
t(contaComEsseNome(' havan ', ws)?.id === 2, 'caixa e espaço não criam um segundo cartão');
t(contaComEsseNome('itau  credito', ws)?.id === 3, 'acento e espaço duplo não criam um segundo cartão');
t(contaComEsseNome('Nubank Crédito', ws) === null, 'nome diferente passa');
t(contaComEsseNome('Havan 2', ws) === null, 'numeração passa');
t(contaComEsseNome('Nubank+', ws) === null, 'símbolo distingue');
t(contaComEsseNome('', ws) === null, 'vazio não casa com nada');
t(contaComEsseNome('Renner', null) === null, 'sem lista não quebra');
t(/cartão chamado "Havan"/.test(avisoNomeEmUso(ws[1])), 'aviso diz que é cartão');
t(/conta chamada "Nubank".*"Nubank Crédito"/.test(avisoNomeEmUso(ws[0])), 'aviso da conta sugere nome');
console.log(`nome-conta: ${ok} ok, ${falhas} falha(s)`);
process.exit(falhas ? 1 : 0);
