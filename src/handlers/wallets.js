const supabase = require('../db/supabase');
const { enviarTexto, enviarBotaoLink } = require('../services/mensageiro');
const { criarPendente } = require('../services/pendentes');
const { registrarAjuste } = require('../services/ajusteSaldo');
const { contaCitada } = require('../services/contaCitada');
// Conta do Open Finance nunca tem saldo ajustado à mão (regra de ouro).
const { moverSaldo, gravarSaldo, avisoContaDoBanco } = require('../services/saldoCarteira');
// Conta em moeda estrangeira (migration 144). Cada linha sai NA MOEDA DELA; o
// total converte pra moeda BASE do grupo (migration 168), porque somar dólar
// com real seria mentira.
const { normalizarMoeda, taxasParaBase, moedaBaseDoGrupo, somarSaldos, formatar: fmtMoeda } = require('../services/moeda');
const { aPagarCartoes, avisoParcial: avisoParcialCartoes } = require('../services/aPagarCartoes');
const { marcarDaEmpresa, doPessoal, ehDaEmpresa } = require('../services/contaDaEmpresa');

// Soma os gastos de uma carteira (conta/cartão) num intervalo [ini, fimExcl).
// excluirTransfer = ignora transferências (elas não são gasto de verdade).
//
// Devolve a soma nas DUAS moedas (migration 168): `naBase` soma `valor` (moeda
// do grupo — é o que entra num total junto com outras carteiras) e `naCarteira`
// soma o ORIGINAL (`valor_moeda`), que é o que o CARTÃO compara com o limite.
// Carteira na base não tem `valor_moeda`: os dois números são iguais.
async function somarGastosCarteira(grupoId, nome, ini, fimExcl, excluirTransfer = false) {
  const { data } = await supabase.from('transacoes')
    .select('valor, valor_moeda, transferencia')
    .eq('grupo_id', grupoId).eq('tipo', 'Gasto')
    .ilike('carteira_nome', nome).gte('data', ini).lt('data', fimExcl);
  return (data || [])
    .filter(t => !(excluirTransfer && t.transferencia))
    .reduce((s, t) => ({
      naBase: s.naBase + (t.valor || 0),
      naCarteira: s.naCarteira + ((t.valor_moeda ?? t.valor) || 0),
    }), { naBase: 0, naCarteira: 0 });
}

// Tipos válidos de conta
const TIPOS_CONTA = ['Corrente', 'Poupança', 'Vale Alimentação', 'Dinheiro'];
const BANDEIRAS = ['Visa', 'Mastercard', 'Elo', 'Amex', 'Hipercard'];

// Nomes oficiais dos bancos
const BANCOS = {
  'nubank':'Nubank','inter':'Inter','itau':'Itaú','itaú':'Itaú',
  'bradesco':'Bradesco','santander':'Santander','caixa':'Caixa',
  'c6 bank':'C6 Bank','c6bank':'C6 Bank','mercado pago':'Mercado Pago',
  'picpay':'Picpay','banco do brasil':'Banco do Brasil','safra':'Safra',
  'dinheiro':'Dinheiro'
};

// Normaliza nome do banco: "NUBANK CREDITO" → "Nubank Crédito"
function normalizarBanco(nome) {
  const lower = nome.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace('credito','crédito').trim();

  const ehCredito = lower.includes('crédito');
  const base      = lower.replace('crédito','').trim();
  const nomeOficial = BANCOS[base];

  if (!nomeOficial) return null; // banco não reconhecido
  return ehCredito ? `${nomeOficial} Crédito` : nomeOficial;
}

// "Não achei" com as contas da pessoa, nunca com uma lista de bancos.
function textoContaNaoAchada(dito, duvida, carteiras) {
  const lista = (duvida.length ? duvida : carteiras.filter((w) => w.tipo !== 'Crédito' && !w.arquivada)).map((w) => `• ${w.nome}`).join('\n');
  if (duvida.length) return `🤔 *${dito}* pode ser mais de uma conta:\n${lista}\n\nManda de novo com o nome completo.`;
  return `❌ Não achei a conta *${dito}*.` + (lista ? `\n\nSuas contas:\n${lista}\n\nManda de novo com o nome dela.` : ' Crie primeiro pelo painel.');
}

// Limite de contas por plano
function limitePorPlano(plano) {
  if (plano === 'premium' || plano === 'platinum') return Infinity;
  return 3; // básico
}

module.exports = async function handleWallets(data, ctx) {
  const { phone, grupoId, user } = ctx;
  // Dinheiro na moeda do GRUPO (Fase 3). Valor de UMA conta sai na moeda DELA
  // — é o número que o cliente vê no app do banco (`fmtMoeda(v, w.moeda)`).
  const base = await moedaBaseDoGrupo(grupoId);
  const fmt = (v) => fmtMoeda(v, base);
  const lerCarteiras = async () => {
    const { data: ws, error } = await supabase.from('wallets').select('*').eq('grupo_id', grupoId);
    if (error) throw error;
    return ws || [];
  };

  // ── CRIAR / DEFINIR SALDO ───────────────────────────────────────
  if (data.acao === 'set_wallet') {
    const nomeFinal = normalizarBanco(data.nome);
    if (!nomeFinal) {
      const { conta } = await contaCitada(grupoId, data.nome, await lerCarteiras());
      if (conta && conta.tipo !== 'Crédito') {
        await enviarTexto(phone, `🏦 Você já tem a conta *${conta.nome}*.\n\nPara mudar o saldo dela: *ajustar saldo ${conta.nome} ${data.valor ?? 100}*\nPara lançar um gasto: *gastei ${data.valor ?? 100} no mercado ${conta.nome}*`);
        return;
      }
      await enviarTexto(phone, `⚠️ *"${data.nome}"* não é um banco reconhecido.\nUse: Nubank, Inter, Itaú, Bradesco, Santander, C6 Bank, Mercado Pago, Picpay, Caixa, Banco do Brasil.`);
      return;
    }

    // Verifica limite de contas
    const { count } = await supabase.from('wallets')
      .select('*', { count: 'exact', head: true }).eq('grupo_id', grupoId);

    const jaExiste = await supabase.from('wallets')
      .select('id, saldo, moeda').eq('grupo_id', grupoId).ilike('nome', nomeFinal).single();

    if (!jaExiste.data && count >= limitePorPlano(user.plano)) {
      await enviarTexto(phone, `⚠️ Limite de ${limitePorPlano(user.plano)} contas atingido no seu plano.\nRemova uma conta antes de adicionar outra, ou faça upgrade.`);
      return;
    }

    const ehCredito = nomeFinal.includes('Crédito');
    // Tipo vindo da IA (Corrente/Poupança/Vale Alimentação/Dinheiro) ou
    // default conforme o nome.
    let tipo = data.tipo;
    if (!tipo || !TIPOS_CONTA.includes(tipo)) {
      if (ehCredito) tipo = 'Crédito';
      else if (/dinheiro|carteira/i.test(nomeFinal)) tipo = 'Dinheiro';
      else tipo = 'Corrente';
    }

    const { data: walletCriada } = await supabase.from('wallets').upsert({
      grupo_id: grupoId,
      nome:     nomeFinal,
      tipo,
      saldo:    parseFloat(data.valor)
    }, { onConflict: 'grupo_id,nome' }).select().single();
    // Dono da conta (só na criação) — tolerante se a migration 049 não rodou.
    if (walletCriada?.id && !walletCriada.criado_por && user?.id) {
      await supabase.from('wallets').update({ criado_por: user.id }).eq('id', walletCriada.id);
    }

    const emojiTipo = tipo === 'Poupança' ? '🐷'
                    : tipo === 'Vale Alimentação' ? '🍔'
                    : tipo === 'Dinheiro' ? '💵'
                    : tipo === 'Crédito' ? '💳'
                    : '🏦';

    // A conta JÁ existia → isso foi um AJUSTE de saldo, não criação. Registra o
    // rastro (mesma regra do "ajustar saldo") e fala a verdade na resposta.
    const existia = !!jaExiste.data;
    let diffAjuste = 0;
    if (existia) {
      diffAjuste = Math.round((parseFloat(data.valor) - (jaExiste.data.saldo || 0)) * 100) / 100;
      await registrarAjuste({ grupoId, criadoPor: user?.id, carteiraNome: nomeFinal, diff: diffAjuste });
    }

    // Conta que já existe pode estar em OUTRA moeda; a nova nasce na base.
    const fmtEsta = (v) => fmtMoeda(v, jaExiste.data?.moeda || base);
    const sinalAj = diffAjuste > 0 ? `+${fmtEsta(diffAjuste)}` : `−${fmtEsta(Math.abs(diffAjuste))}`;
    await enviarTexto(phone,
      `${emojiTipo} Conta *${nomeFinal}* (${tipo}) ${existia ? 'atualizada' : 'criada'} com saldo de ${fmtEsta(parseFloat(data.valor))}.` +
      (diffAjuste !== 0 ? `\n\n🔧 Registrei a diferença (*${sinalAj}*) como *Ajuste*, pra o histórico bater com o saldo.` : '')
    );

    // Se foi criada como Corrente (default) e o usuário não especificou,
    // oferece chance de mudar o tipo na próxima mensagem.
    const tipoVeioDoUsuario = !!data.tipo && TIPOS_CONTA.includes(data.tipo);
    if (!tipoVeioDoUsuario && tipo === 'Corrente' && user?.id && walletCriada && !existia) {
      await enviarTexto(phone,
        `💡 É conta corrente mesmo? Se for *poupança*, *vale alimentação* ou *dinheiro*, é só responder com o tipo.`
      );
      await criarPendente({
        userId: user.id,
        tipoPergunta: 'tipo_conta',
        contexto: { wallet_id: walletCriada.id, wallet_nome: nomeFinal },
      });
    }

    return;
  }

  // ── CRIAR / DEFINIR CARTÃO DE CRÉDITO ───────────────────────────
  if (data.acao === 'set_cartao') {
    const nomeFinal = normalizarBanco(data.nome);
    if (!nomeFinal) {
      await enviarTexto(phone,
        `⚠️ *"${data.nome}"* não é um banco reconhecido.\nUse: Nubank, Inter, Itaú, Bradesco, Santander, C6 Bank, Mercado Pago, Picpay, Caixa, Banco do Brasil.`);
      return;
    }
    const nomeCartao = nomeFinal.includes('Crédito') ? nomeFinal : `${nomeFinal} Crédito`;

    // Verifica limite do plano
    const { count } = await supabase.from('wallets')
      .select('*', { count: 'exact', head: true }).eq('grupo_id', grupoId);
    const jaExiste = await supabase.from('wallets')
      .select('id').eq('grupo_id', grupoId).ilike('nome', nomeCartao).single();
    if (!jaExiste.data && count >= limitePorPlano(user.plano)) {
      await enviarTexto(phone, `⚠️ Limite de ${limitePorPlano(user.plano)} contas atingido.`);
      return;
    }

    // Cria com dados parciais (saldo = 0 pra cartão, limite vem como metadata)
    const { data: walletCartao } = await supabase.from('wallets').upsert({
      grupo_id: grupoId,
      nome:     nomeCartao,
      tipo:     'Crédito',
      saldo:    0,
      limite:        data.limite || null,
      dia_fechamento: data.dia_fechamento || null,
      dia_vencimento: data.dia_vencimento || null,
      bandeira:      data.bandeira && BANDEIRAS.includes(data.bandeira) ? data.bandeira : null,
    }, { onConflict: 'grupo_id,nome' }).select().single();
    if (walletCartao?.id && !walletCartao.criado_por && user?.id) {
      await supabase.from('wallets').update({ criado_por: user.id }).eq('id', walletCartao.id);
    }

    // Verifica quais campos faltam pra iniciar o wizard
    const faltam = [];
    if (!data.limite)         faltam.push('limite');
    if (!data.dia_fechamento) faltam.push('dia_fechamento');
    if (!data.dia_vencimento) faltam.push('dia_vencimento');
    if (!data.bandeira)       faltam.push('bandeira');

    if (faltam.length === 0) {
      await enviarTexto(phone,
        `💳 *Cartão criado!*\n\n` +
        `🏦 ${nomeCartao}\n` +
        `💳 Bandeira: ${data.bandeira}\n` +
        `💰 Limite: ${fmt(data.limite)}\n` +
        `📅 Fecha dia ${data.dia_fechamento} · Vence dia ${data.dia_vencimento}`
      );
      return;
    }

    // Inicia wizard pra preencher o que falta
    const proximoCampo = faltam[0];
    const perguntas = {
      limite:         '💰 Qual o *limite total* do cartão?',
      dia_fechamento: '📅 Em qual *dia fecha a fatura*? (1 a 28)',
      dia_vencimento: '📅 E qual *dia vence*? (1 a 28)',
      bandeira:       '💳 Qual a *bandeira*?\n1️⃣ Visa  2️⃣ Mastercard  3️⃣ Elo  4️⃣ Amex  5️⃣ Hipercard\nOu responda *pular* se não quiser informar.',
    };

    await enviarTexto(phone,
      `💳 *${nomeCartao}* registrado!\n\n` +
      `Pra eu gerenciar a fatura direito, preciso de mais alguns dados.\n\n${perguntas[proximoCampo]}`
    );

    if (user?.id && walletCartao) {
      await criarPendente({
        userId: user.id,
        tipoPergunta: 'criar_cartao',
        contexto: {
          wallet_id: walletCartao.id,
          wallet_nome: nomeCartao,
          faltam,           // ordem dos campos a preencher
          campo_atual: proximoCampo,
        },
      });
    }
    return;
  }

  // ── ADICIONAR SALDO ─────────────────────────────────────────────
  if (data.acao === 'adicionar_saldo') {
    const carteiras = await lerCarteiras();
    const { conta: wallet, duvida } = await contaCitada(grupoId, data.nome, carteiras);
    if (!wallet) {
      await enviarTexto(phone, textoContaNaoAchada(data.nome, duvida, carteiras));
      return;
    }
    const nomeFinal = wallet.nome;
    // ⚠️ Conta do banco: o próximo sync desfaria o ajuste, e o lançamento de
    // Ajuste ficaria no histórico sem dinheiro nenhum por trás.
    if (wallet.of_conta_id) {
      await enviarTexto(phone, `🏦 *${wallet.nome}* está conectada ao seu banco pelo Open Finance: o saldo vem de lá e eu não altero à mão — ele se atualiza sozinho a cada sincronização.`);
      return;
    }
    // Saldo é NATIVO: uma conta em coroa responde em coroa.
    const fmtConta = (v) => fmtMoeda(v, wallet.moeda || base);

    const add = parseFloat(data.valor);
    const novoSaldo = (wallet.saldo || 0) + add;
    await supabase.from('wallets').update({ saldo: novoSaldo }).eq('id', wallet.id);

    // Mesmo rastro do "ajustar saldo": o dinheiro que entrou na conta vira uma
    // transação de Ajuste, senão some do histórico.
    await registrarAjuste({ grupoId, criadoPor: user?.id, carteiraNome: wallet.nome, diff: add });

    await enviarTexto(phone,
      `✅ ${fmtConta(add)} adicionados à conta *${nomeFinal}*.\nNovo saldo: ${fmtConta(novoSaldo)}` +
      (add ? `\n\n🔧 Registrei como *Ajuste* pra o histórico bater com o saldo.` : ''));
    return;
  }

  // ── ALTERAR SALDO ───────────────────────────────────────────────
  if (data.acao === 'alterar_saldo') {
    const carteiras = await lerCarteiras();
    const { conta: wallet, duvida } = await contaCitada(grupoId, data.nome, carteiras);
    if (!wallet) {
      await enviarTexto(phone, textoContaNaoAchada(data.nome, duvida, carteiras));
      return;
    }
    const nomeFinal = wallet.nome;
    if (wallet.of_conta_id) {
      await enviarTexto(phone, `🏦 *${wallet.nome}* está conectada ao seu banco pelo Open Finance: o saldo vem de lá e eu não altero à mão — ele se atualiza sozinho a cada sincronização.`);
      return;
    }
    const fmtConta = (v) => fmtMoeda(v, wallet.moeda || base);

    const novo  = parseFloat(data.valor);
    const atual = wallet.saldo || 0;
    const diff  = Math.round((novo - atual) * 100) / 100;

    await supabase.from('wallets').update({ saldo: novo }).eq('id', wallet.id);

    // RASTRO: a diferença vira transação de AJUSTE (senão o dinheiro some do
    // histórico, já que o saldo era só sobrescrito).
    await registrarAjuste({ grupoId, criadoPor: user?.id, carteiraNome: wallet.nome, diff });

    const sinal = diff > 0 ? `+${fmtConta(diff)}` : `−${fmtConta(Math.abs(diff))}`;
    await enviarTexto(phone,
      `✅ Saldo da conta *${nomeFinal}* atualizado para ${fmtConta(novo)}.` +
      (diff !== 0
        ? `\n\n🔧 Registrei a diferença (*${sinal}*) como *Ajuste*, pra o histórico bater com o saldo.`
        : ''));
    return;
  }

  // ── VER SALDOS ──────────────────────────────────────────────────
  if (data.acao === 'ver_saldos') {
    const { data: todas } = await supabase.from('wallets')
      .select('*').eq('grupo_id', grupoId).order('nome');
    // ⚠️ Conta "só da empresa" (Sora Negócios) NÃO entra nos saldos da pessoa
    // — nem na lista, nem no total. Ela é citada no fim, pra não parecer que
    // sumiu (services/contaDaEmpresa.js; leitura que falha devolve a conta).
    const marcadas = await marcarDaEmpresa(todas || []);
    const wallets = doPessoal(marcadas);
    const daEmpresa = marcadas.filter(ehDaEmpresa);
    const notaEmpresa = daEmpresa.length
      ? `\n\n🏢 _${daEmpresa.map(w => w.nome).join(', ')} ${daEmpresa.length === 1 ? 'é conta' : 'são contas'} da empresa e ${daEmpresa.length === 1 ? 'fica' : 'ficam'} no Sora Negócios._`
      : '';

    if (!wallets?.length) {
      if (daEmpresa.length) { await enviarTexto(phone, `🏦 Nenhuma conta pessoal cadastrada.${notaEmpresa}`); return; }
      await enviarTexto(phone, '🏦 Nenhuma conta cadastrada.\nCrie com: "nubank 1000"');
      return;
    }

    // Câmbio só quando existe conta estrangeira — em 99% dos grupos isto não
    // faz nenhuma ida de rede e o comportamento é idêntico ao de antes.
    const baseSaldos = await moedaBaseDoGrupo(grupoId);
    const temEstrangeira = wallets.some(w => normalizarMoeda(w.moeda) !== baseSaldos);
    const tabela = temEstrangeira ? await taxasParaBase(wallets.map(w => w.moeda), baseSaldos) : {};


    const contas  = wallets.filter(w => w.tipo !== 'Crédito');
    const rc = somarSaldos(contas, tabela, baseSaldos);
    const emContas = rc.total;

    // ⚠️ MESMA CORREÇÃO DO `resumo`: o cartão não sai de `−saldo`. Aquilo é a
    // fatura BRUTA (sem descontar `pagamentos_fatura`) e, no cartão manual, o
    // saldo ACUMULADO em vez da fatura do ciclo em curso. Fonte única em
    // services/aPagarCartoes.js — a mesma do painel e do Oráculo.
    const rk = await aPagarCartoes(grupoId, wallets, tabela, { base: baseSaldos });
    const aPagar = rk.total;

    // ⚠️ Se alguma conta ficou de fora por falta de câmbio, o total é PARCIAL e
    // tem de dizer isso. Number redondo escondendo dinheiro é pior que aviso.
    const avisoCambio = avisoParcialCartoes({
      semCambio: rc.semCambio + rk.semCambio,
      semFatura: rk.semFatura,
    });

    // ⚠️ NO CARTÃO A LINHA MOSTRA A FATURA, NÃO O `saldo`. Sem isto a
    // mensagem se contradiz sozinha: a lista diria "Mercado Pago (OF):
    // −R$ 3.496,13" e o rodapé logo abaixo "A pagar: R$ 1.041,05". Duas
    // respostas pra mesma pergunta na mesma tela é pior que uma errada.
    // Por isso a lista é montada DEPOIS do cálculo, não antes.
    const faturaDe = new Map(rk.porCartao.map(c => [c.id, c.restante]));
    const linhas = wallets.map(w => {
      const emoji = w.tipo === 'Crédito' ? '💳' : w.tipo === 'Poupança' ? '🐷' : w.tipo === 'Dinheiro' ? '💵' : '🏦';
      if (w.tipo === 'Crédito') {
        // ⚠️ Cartão cuja fatura não pôde ser calculada DIZ ISSO. Cair de volta
        // no `saldo` aqui reimprimiria o número errado, calado, justamente no
        // cartão em que já se sabe que algo falhou.
        const f = faturaDe.get(w.id);
        return f === undefined
          ? `${emoji} *${w.nome}:* fatura indisponível agora`
          : `${emoji} *${w.nome}:* ${fmtMoeda(f, w.moeda)} _(fatura)_`;
      }
      // A linha mostra o valor NA MOEDA DA CONTA — é o número que o cliente vê
      // no app do banco dele. Converter aqui esconderia quanto ele tem de fato.
      return `${emoji} *${w.nome}:* ${fmtMoeda(w.saldo, w.moeda)}`;
    }).join('\n');

    // Com cartão a pagar, mostra o líquido (contas − fatura). Sem cartão, só o total.
    const rodape = (aPagar > 0
      ? `💵 Total em contas: ${fmt(emContas)}\n` +
        `💳 A pagar no cartão: ${fmt(aPagar)}\n` +
        `💰 *Saldo líquido: ${fmt(emContas - aPagar)}*`
      : `💵 *Total: ${fmt(emContas)}*`) + avisoCambio;

    await enviarTexto(phone, `💰 *SEUS SALDOS:*\n\n${linhas}\n\n${rodape}${notaEmpresa}`);
    return;
  }

  // ── TRANSFERIR ──────────────────────────────────────────────────
  if (data.acao === 'transferir') {
    const valor = parseFloat(data.valor);
    if (!(valor > 0)) { await enviarTexto(phone, '⚠️ Não entendi o valor da transferência.'); return; }
    const carteiras = await lerCarteiras();

    const o = await contaCitada(grupoId, data.origem, carteiras);
    if (!o.conta) { await enviarTexto(phone, textoContaNaoAchada(data.origem, o.duvida, carteiras)); return; }
    const origem = o.conta;
    const nomeOrigem = origem.nome;

    // Destino que não existe só é criado quando é um banco conhecido e nenhuma
    // conta dela parece ser a citada (senão nascia um "Nubank" a mais).
    const d = await contaCitada(grupoId, data.destino, carteiras);
    const bancoDito = d.conta || d.duvida.length ? null : normalizarBanco(String(data.destino || ''));
    const destino = d.conta || (bancoDito && carteiras.find((w) => w.nome.trim().toLowerCase() === bancoDito.toLowerCase())) || null;
    const nomeDestino = destino ? destino.nome : bancoDito;
    if (!nomeDestino) { await enviarTexto(phone, textoContaNaoAchada(data.destino, d.duvida, carteiras)); return; }
    if (destino && destino.id === origem.id) {
      await enviarTexto(phone, `⚠️ A saída e a entrada são a mesma conta (*${nomeOrigem}*). Diga as duas com o nome completo.`);
      return;
    }

    // cheque_especial (migration 094): permite ir negativo até esse teto.
    const disponivel = (origem.saldo || 0) + Math.abs(Number(origem.cheque_especial) || 0);
    if (disponivel < valor) {
      await enviarTexto(phone, `⚠️ Saldo insuficiente em *${nomeOrigem}*. Disponível: ${fmtMoeda(disponivel, origem.moeda || base)}`);
      return;
    }

    // Debita origem
    await moverSaldo(origem, -valor);

    // Credita destino (cria se não existir)
    if (destino) {
      await moverSaldo(destino, valor);
    } else {
      const { data: novoDest, error: eDest } = await supabase.from('wallets').insert({
        grupo_id: grupoId, nome: nomeDestino,
        tipo: nomeDestino.includes('Crédito') ? 'Crédito' : 'Corrente',
        saldo: valor
      }).select('id').single();
      if (eDest) {
        // Sem destino não há transferência: devolve o que saiu da origem.
        await gravarSaldo(origem, origem.saldo);
        await enviarTexto(phone, `❌ Não consegui criar a conta *${nomeDestino}*. Nada foi transferido.`);
        return;
      }
      if (novoDest?.id && user?.id) {
        await supabase.from('wallets').update({ criado_por: user.id }).eq('id', novoDest.id);
      }
    }

    // Grava no histórico (transferencia=true → fora dos relatórios de gasto).
    const { registrarTransferencia } = require('../services/contaDebito');
    await registrarTransferencia({ grupoId, origemNome: nomeOrigem, destinoNome: nomeDestino, valor, userId: user?.id })
      .catch(() => {});

    await enviarTexto(phone,
      `💸 *Transferência realizada!*\n\n` +
      `📤 Saída: *${nomeOrigem}*\n` +
      `📥 Entrada: *${nomeDestino}*\n` +
      `💵 Valor: ${fmtMoeda(valor, origem.moeda || base)}` +
      (origem.of_conta_id ? `\n\n${avisoContaDoBanco(nomeOrigem)}` : '') +
      (destino && destino.of_conta_id ? `\n\n${avisoContaDoBanco(nomeDestino)}` : '')
    );
    return;
  }

  // ── DELETAR CONTA ───────────────────────────────────────────────
  if (data.acao === 'deletar_conta') {
    const nomeFinal = normalizarBanco(data.nome) || data.nome;

    const { data: wallet } = await supabase.from('wallets')
      .select('id, nome').eq('grupo_id', grupoId).ilike('nome', nomeFinal).single();

    if (!wallet) {
      await enviarTexto(phone, `❌ Conta *${nomeFinal}* não encontrada.`);
      return;
    }

    await supabase.from('wallets').delete().eq('id', wallet.id);
    await enviarTexto(phone, `🗑️ Conta *${wallet.nome}* removida com sucesso.`);
    return;
  }

  // ── GASTOS POR CARTÃO / CONTA ───────────────────────────────────
  // "gastos dos meus cartões", "quanto gastei nas contas", "gastos por cartão".
  // Cartões pela FATURA ABERTA (ciclo de fechamento); contas pelo gasto do MÊS.
  if (data.acao === 'gastos_carteiras') {
    const { data: wallets } = await supabase.from('wallets')
      .select('nome, tipo, limite, dia_fechamento, dia_vencimento, ciclos_anteriores, fechamento_dia_proxima, moeda, of_conta_id').eq('grupo_id', grupoId).order('nome');

    if (!wallets?.length) {
      await enviarTexto(phone,
        '🏦 Você ainda não tem contas nem cartões cadastrados.\n' +
        'Crie com: *nubank 1000* ou *cartão nubank limite 5000 fecha 5 vence 15*.');
      return;
    }

    // Cartão pelo CICLO da fatura atual (fonte única); conta pelo mês.
    const { competenciaAtual, cicloPorCompetencia } = require('../services/cicloFatura');
    const [Y, M] = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).split('-').map(Number);
    const iniMes = new Date(Date.UTC(Y, M - 1, 1, 12)).toISOString().slice(0, 10);
    const fimMes = new Date(Date.UTC(Y, M, 1, 12)).toISOString().slice(0, 10);

    const cartoes = [], contas = [];
    for (const w of wallets) {
      if (w.tipo === 'Crédito') {
        const c = cicloPorCompetencia(w, competenciaAtual(w));
        const soma = await somarGastosCarteira(grupoId, w.nome, c.ini, c.fimExcl);
        // `fatura` na moeda do cartão (a do limite); `faturaBase` pro total.
        cartoes.push({ nome: w.nome, moeda: w.moeda, fatura: soma.naCarteira, faturaBase: soma.naBase, limite: w.limite });
      } else {
        const gasto = (await somarGastosCarteira(grupoId, w.nome, iniMes, fimMes, true)).naBase;
        contas.push({ nome: w.nome, gasto, tipo: w.tipo });
      }
    }

    const mesNome = new Date(Date.UTC(Y, M - 1, 1)).toLocaleDateString('pt-BR', { month: 'long' });
    let msg = `💸 *Gastos por cartão e conta* · ${mesNome}`;

    if (cartoes.length) {
      msg += `\n\n*💳 Cartões (fatura aberta):*\n` + cartoes.map(c => {
        const uso = c.limite ? ` · ${Math.round((c.fatura / c.limite) * 100)}% do limite` : '';
        return `💳 *${c.nome}:* ${fmtMoeda(c.fatura, c.moeda || base)}${uso}`;
      }).join('\n');
    }
    if (contas.length) {
      msg += `\n\n*🏦 Contas (gasto no mês):*\n` + contas.map(c => {
        const emoji = c.tipo === 'Poupança' ? '🐷' : c.tipo === 'Dinheiro' ? '💵' : '🏦';
        return `${emoji} *${c.nome}:* ${fmt(c.gasto)}`;
      }).join('\n');
    }

    const total = cartoes.reduce((s, c) => s + c.faturaBase, 0) + contas.reduce((s, c) => s + c.gasto, 0);
    msg += `\n\n💰 *Total: ${fmt(total)}*`;

    await enviarBotaoLink(phone, { message: msg, label: 'Ver no painel', url: 'https://forsora.com/dashboard' });
    return;
  }
};