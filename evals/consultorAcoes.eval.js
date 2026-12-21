// EVAL — Consultor com IA: propostas de mudança (migration 237).
// services/consultorAcoes.js (regras puras) + handlers/consultorWhatsapp.js (respostas curtas).
// Rodar: node evals/consultorAcoes.eval.js
const A = require('../src/services/consultorAcoes');
const W = require('../src/handlers/consultorWhatsapp');
let ok = 0; const falhas = [];
const eq = (a, b, m) => (JSON.stringify(a) === JSON.stringify(b) ? ok++ : falhas.push(`${m}\n  esperado ${JSON.stringify(b)}\n  veio     ${JSON.stringify(a)}`));

// Conta pelo nome
const contas = [{ nome: 'Nubank' }, { nome: 'Nubank Ultravioleta' }, { nome: 'Itaú' }, { nome: 'Dinheiro' }, { nome: 'Velha', arquivada: true }];
eq(A.acharConta(contas, 'nubank').conta?.nome, 'Nubank', 'nome igual vence o "contém"');
eq(A.acharConta(contas, 'itau').conta?.nome, 'Itaú', 'sem acento acha');
eq(A.acharConta(contas, 'ultravioleta').conta?.nome, 'Nubank Ultravioleta', 'trecho único acha');
eq(A.acharConta(contas, 'velha').erro, 'nao_achei', 'conta arquivada não serve');
eq(A.acharConta([{ nome: 'Inter PF' }, { nome: 'Inter PJ' }], 'inter').erro, 'ambigua', 'dois parecidos: pergunta');
eq(A.acharConta(contas, '').erro, 'sem_nome', 'sem nome');

// Lançamento novo
const hoje = '2026-12-21';
eq(A.limparLancamento({ tipo: 'despesa', valor: 30, descricao: 'Mercado' }, { hoje }), { valor: 30, descricao: 'Mercado', tipo: 'despesa', data: hoje }, 'sem data = hoje');
eq(A.limparLancamento({ tipo: 'despesa', valor: 10.555, descricao: 'x' }, { hoje }).valor, 10.56, 'centavos');
eq(A.limparLancamento({ tipo: 'despesa', valor: 0, descricao: 'x' }, { hoje }).erro, 'O valor precisa ser maior que zero.', 'zero');
eq(A.limparLancamento({ tipo: 'despesa', valor: -5, descricao: 'x' }, { hoje }).erro, 'O valor precisa ser maior que zero.', 'negativo');
eq(A.limparLancamento({ tipo: 'despesa', valor: 5, descricao: '  ' }, { hoje }).erro, 'Falta a descrição do lançamento.', 'sem descrição');
eq(A.limparLancamento({ tipo: 'transferencia', valor: 5, descricao: 'x' }, { hoje }).erro, 'O tipo precisa ser despesa ou receita.', 'tipo inválido');
eq(A.limparLancamento({ tipo: 'receita', valor: 5, descricao: 'x', data: '2026-02-30' }, { hoje }).erro, 'A data precisa estar no formato AAAA-MM-DD.', '30 de fevereiro não existe');

// Edição: só o que muda, e o "antes" pra desfazer
const tx = { valor: 25, observacao: 'Uber', categoria: 'Transporte', data: '2026-12-18T00:00:00+00:00', carteira_nome: 'Nubank' };
const d1 = A.diffEdicao(tx, { categoria: 'Lazer', valor: 25 }, {});
eq(d1.patch, { categoria: 'Lazer' }, 'valor igual não entra no patch');
eq(d1.antes, { categoria: 'Transporte' }, 'antes guarda só o que muda');
eq(A.diffEdicao(tx, { data: '2026-12-18' }, {}).erro, 'Nada muda: os valores pedidos já são os do lançamento.', 'data igual (com hora no banco) não muda');
eq(A.diffEdicao(tx, { valor: 30 }, {}).patch, { valor: 30 }, 'valor novo');
eq(A.diffEdicao(tx, { conta: 'x' }, { contaNova: { nome: 'Itaú' } }).patch, { carteira_nome: 'Itaú' }, 'troca de conta');
const banco = { nome: 'Nubank', of_conta_id: 'abc' };
eq(!!A.diffEdicao(tx, { valor: 30 }, { contaAtual: banco }).erro, true, 'conta do banco: valor não muda');
eq(!!A.diffEdicao(tx, { data: '2026-12-19' }, { contaAtual: banco }).erro, true, 'conta do banco: data não muda');
eq(A.diffEdicao(tx, { categoria: 'Lazer', descricao: 'Uber Black' }, { contaAtual: banco }).patch, { observacao: 'Uber Black', categoria: 'Lazer' }, 'conta do banco: categoria e descrição podem');
eq(!!A.diffEdicao(tx, { conta: 'x' }, { contaNova: banco }).erro, true, 'mover PARA conta do banco não pode');
eq(!!A.diffEdicao({ ...tx, moeda: 'USD', valor_moeda: 5 }, { valor: 30 }, {}).erro, true, 'outra moeda: valor pelo painel');

// O que o Consultor não mexe
eq(A.bloqueio(null), 'Não encontrei esse lançamento.', 'sem lançamento');
eq(!!A.bloqueio({ parcela_total: 3 }), true, 'parcela: painel');
eq(!!A.bloqueio({ parcela_grupo: 'g' }), true, 'grupo de parcelas: painel');
eq(!!A.bloqueio({}, { apagar: true, contaAtual: banco }), true, 'apagar do banco: volta na sincronização');
eq(A.bloqueio({}, { apagar: false, contaAtual: banco }), null, 'editar do banco: pode (só categoria/descrição)');
eq(!!A.bloqueio({ recorrencia_id: 'r' }, { apagar: true }), true, 'apagar conta fixa: painel');
eq(A.bloqueio({ recorrencia_id: 'r' }, { apagar: false }), null, 'editar conta fixa: pode');
eq(!!A.bloqueio({ transferencia: true }, { apagar: true }), true, 'apagar uma ponta da transferência: painel');
eq(!!A.diffEdicao({ ...tx, transferencia: true }, { valor: 30 }, {}).erro, true, 'transferência: valor não muda');
eq(A.diffEdicao({ ...tx, transferencia: true }, { descricao: 'Reserva' }, {}).patch, { observacao: 'Reserva' }, 'transferência: descrição pode');

// Mesma mudança proposta de novo
const agora = Date.parse('2026-12-21T12:00:00Z'); const depois = '2026-12-21T12:20:00Z'; const antes = '2026-12-21T11:50:00Z';
eq(A.repeticao([], agora), null, 'nunca proposta: pode');
eq(A.repeticao([{ estado: 'pendente', expira_em: depois }], agora), 'pendente', 'ainda na tela: não repete');
eq(A.repeticao([{ estado: 'pendente', expira_em: antes }], agora), null, 'pendente vencida: pode propor de novo');
eq(A.repeticao([{ estado: 'desfeita' }], agora), 'desfeita', 'desfeita há pouco: só se pedir de novo');
eq(A.repeticao([{ estado: 'cancelada' }], agora), 'cancelada', 'cancelada há pouco: só se pedir de novo');
eq(A.repeticao([{ estado: 'cancelada', erro: 'expirou' }], agora), null, 'vencida (marcada cancelada): pode');
eq(A.repeticao([{ estado: 'feita' }], agora), null, 'feita: lançar igual de novo é outro lançamento');
eq(A.pedeDeNovo('apagar_lancamento', 'pensando bem, apaga sim aquele lançamento'), true, 'apaga de novo');
eq(A.pedeDeNovo('apagar_lancamento', 'cria uma meta de viagem de 100 reais'), false, 'pedido de meta não reapaga');
eq(A.pedeDeNovo('apagar_lancamento', 'quanto eu gastei esse mês?'), false, 'pergunta não reapaga');
eq(A.pedeDeNovo('lancar', 'lança de novo aquele 1 real'), true, 'lança de novo');
eq(A.pedeDeNovo('editar_lancamento', 'troca a categoria pra lazer'), true, 'troca de novo');
eq(A.pedeDeNovo('criar_meta', 'quanto falta pra minha dívida?'), false, 'pergunta não recria meta');
eq(A.FERRAMENTAS_ESCRITA.some((f) => 'pedido_de_novo' in f.inputSchema.properties), false, 'a IA não decide se é pedido de novo');

// As ferramentas são só de PROPOSTA
eq(A.FERRAMENTAS_ESCRITA.every((f) => f.name.startsWith('propor_')), true, 'toda ferramenta de escrita é propor_*');
eq(A.FERRAMENTAS_ESCRITA.every((f) => /Não grava nada/.test(f.description)), true, 'toda descrição avisa que não grava');

// WhatsApp: respostas curtas e o que gasta crédito
for (const s of ['sim', 'Sim!', 'pode', 'confirmo', 'ok', '👍']) eq(W.SIM.test(s), true, `"${s}" confirma`);
for (const s of ['sim, mas antes me diz quanto gastei', 'simples', 'okay vou ver']) eq(W.SIM.test(s), false, `"${s}" não confirma`);
for (const s of ['não', 'nao', 'cancela', 'deixa pra lá']) eq(W.NAO.test(s), true, `"${s}" cancela`);
eq(W.DESFAZER.test('desfazer'), true, '"desfazer"');
eq(W.DESFAZER.test('desfazer o lançamento do mercado de ontem'), false, 'frase longa não é o desfazer curto');
for (const s of ['oi', 'obrigado!', 'bom dia', 'valeu', 'kkkk']) eq(W.valeConsultor(s), false, `"${s}" não gasta crédito`);
for (const s of ['to gastando demais?', 'como posso economizar com mercado', 'vale a pena quitar o carro antes?']) eq(W.valeConsultor(s), true, `"${s}" vai pro Consultor`);
eq(W.paraWhats('Saíram **R$ 4.120** no mês\n## Título'), 'Saíram *R$ 4.120* no mês\nTítulo', 'negrito do WhatsApp e sem título');

console.log(`consultor-acoes: ${ok} ok, ${falhas.length} falha(s)`); falhas.forEach((f) => console.log('✗', f)); process.exit(falhas.length ? 1 : 0);
