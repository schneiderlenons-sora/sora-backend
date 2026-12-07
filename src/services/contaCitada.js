// =============================================================================
// QUAL CONTA A PESSOA CITOU num comando de saldo ou transferência do WhatsApp.
//
// ⚠️ Estes comandos só aceitavam 13 nomes de banco cravados no código: "Nubank
// Empresa", "C6" ou "Neon" voltavam como "banco não reconhecido", mesmo com a
// conta cadastrada. Medido em 07/12/2026: 471 das 935 contas da base.
//
// Quem decide é o `resolverCarteiraReal`, o mesmo do lançamento. ⚠️ Conta e
// cartão não se misturam: sem dizer "crédito"/"cartão" só vale conta; dizendo,
// só cartão. E nome que serve a mais de uma NÃO escolhe: devolve `duvida` e
// quem chamou pergunta, porque palpite aqui é dinheiro na conta errada.
// =============================================================================
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

async function contaCitada(grupoId, dito, carteiras) {
  const alvo = norm(dito);
  if (!alvo) return { conta: null, duvida: [] };
  const ativas = (carteiras || []).filter((w) => !w.arquivada);
  // Nome exato vale até pra conta arquivada: ela existe, e criar outra igual falha.
  const exata = ativas.find((w) => norm(w.nome) === alvo) || (carteiras || []).find((w) => norm(w.nome) === alvo);
  if (exata) return { conta: exata, duvida: [] };

  const querCartao = /\b(credito|cartao)\b/.test(alvo);
  const lista = ativas.filter((w) => (w.tipo === 'Crédito') === querCartao);
  const { resolverCarteiraReal } = require('../handlers/transacoes');
  const nome = await resolverCarteiraReal(grupoId, dito, lista);
  if (nome) return { conta: lista.find((w) => w.nome === nome) || null, duvida: [] };

  const termo = alvo.replace(/\b(conta|carteira|cartao|credito|banco|no|na|do|da|de|em)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const duvida = termo.length < 2 ? [] : lista.filter((w) => ` ${norm(w.nome)} `.includes(` ${termo} `));
  return { conta: null, duvida };
}

module.exports = { contaCitada };
