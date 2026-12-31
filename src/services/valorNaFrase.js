// A frase fala de um valor em dinheiro? ("40 reais", "R$ 10,90", "10 reais e 90", "50 conto")
//
// Usado no webhook ANTES de a IA classificar Finanças × Grow: compra com valor é
// gasto, nunca item da lista de compras. Bug real (Ademir, 30/12/2026): por áudio,
// "compra no cartão elite, parada obrigatória lanches, 40 reais" virou o item
// "lanche" na lista, e "compra na farmácia satélite, 10 reais e 90, remédio pra
// pressão" virou "médico-pressão". O leitor local não pega "compra no/na …", a
// classificação da IA oscila (a palavra "compra" e "remédio" puxam pro Grow), e o
// Grow transformava em "comprar X". A IA de Finanças lê as duas certo.
//
// Pura. Eval: evals/valorNaFrase.eval.js
const NUM = String.raw`\d+(?:[.,]\d+)?`;
const MOEDA = String.raw`(?:reais|real|conto|contos|pila|pilas|mangos?)`;

const PADROES = [
  /r\$\s*\d/i,                                                     // R$ 40 / r$40
  new RegExp(String.raw`(?:^|[^\w])${NUM}\s*(?:mil\s+)?${MOEDA}\b`, 'i'), // 40 reais / 2 mil reais / 50 conto
  /\breais\b/i,                                                    // "quarenta reais" (número por extenso)
];

function temValorEmDinheiro(msg) {
  const t = String(msg || '');
  return PADROES.some((re) => re.test(t));
}

module.exports = { temValorEmDinheiro };
