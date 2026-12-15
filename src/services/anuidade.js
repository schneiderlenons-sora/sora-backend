// =============================================================================
// ANUIDADE DO CARTÃO — tarifa cobrada MÊS A MÊS, não compra parcelada.
//
// O banco manda "ANUIDADE DIFERENCI08/12" com o marcador de parcela, mas cada
// cobrança vem com a data do PRÓPRIO mês (medido em 15/12/2026: nos 12 cartões
// com mais de uma cobrança, 100% andam um mês por parcela; nenhum manda as 12
// com a data da compra). Tratada como compra parcelada, ela errava duas vezes:
//   · a 8/12 cobrada em setembro ia pra abril do ano seguinte (data + 7 meses);
//   · CADA cobrança era projetada como um 12x novo — 413 das linhas de
//     `of_parcelas_previstas` da base, inflando as faturas que vêm.
//
// ⚠️ SÓ A TARIFA DO BANCO. "Oab anuidade", "Anuidade do Cartão Caixa" e
// "Anuidade" lançadas à mão são parcelamentos que a pessoa quis: ficam de fora.
// =============================================================================
const RE = /^\s*anuidade\s+(nac|int|dif)/i;

function ehAnuidadeDoCartao(descricao, feeType) {
  if (String(feeType || '').toUpperCase() === 'ANUIDADE') return true;
  return RE.test(String(descricao || ''));
}

module.exports = { ehAnuidadeDoCartao };
