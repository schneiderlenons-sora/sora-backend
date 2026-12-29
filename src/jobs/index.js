// ⚠️ TODO agendamento passa por este `cron` — a TRAVA mora aqui
// (config/crons.js). Com `CRONS_ATIVOS=0` nenhum dos jobs abaixo é registrado:
// é como se sobe um segundo backend (troca de região) sem lembrete em dobro.
// O `require('node-cron')` continua aqui de propósito: os evals trocam esse
// módulo por um falso, e a trava passa por ele.
const cronReal  = require('node-cron');
const { cronsLigados, valorReconhecido } = require('../config/crons');
const CRONS_LIGADOS = cronsLigados();
let cronsAgendados = 0;
const cron = {
  schedule(expr, fn, opts) {
    cronsAgendados++;
    if (CRONS_LIGADOS) return cronReal.schedule(expr, fn, opts);
    return { start() {}, stop() {}, destroy() {} };
  },
};
const { venceHoje, lembreteHoje, variasNoMes, somarDias: somarDiasISO } = require('../services/frequenciaRecorrencia');
const { CATEGORIA_FATURA } = require('../services/categorizar');
const { jaLancadoHoje } = require('../services/porCategoria');
const supabase  = require('../db/supabase');
const hi = require('../services/habitoIntervalo');
const { enviarTexto, enviarLink, enviarImagem } = require('../services/mensageiro');
const { criarPendente } = require('../services/pendentes');
const { garantirCarteira } = require('../services/carteiraGarantida');
const { avisosLigados, briefingLigado, briefingCobriuCompromisso } = require('../services/avisos');
const { semAcesso } = require('../config/planos');
const { resolvidasNoMes: resolvidasDoMes } = require('../services/resolvidasNoMes');
const { enviarProativo, enviarProativoDetalhado, provedor } = require('../services/proativo');
const { falar, templateAgente, templateDoAviso, templateLista, aberturaDe } = require('../agentes');
// ⚠️ NADA de `require('yahoo-finance2').default` direto aqui — é o padrão da
// v2, que quebrou na v3 ("Call `new YahooFinance()` first"). O cliente CERTO
// já existe em services/cotacoes.js (é o mesmo que services/moeda.js usa pro
// câmbio); reaproveitar em vez de manter um segundo cliente.

// Gera ID curto de 6 caracteres
const gerarId = () => Math.random().toString(36).substring(2,8).toUpperCase();

// Colapsa quebras de linha/tab em espaço → parâmetro de template válido pra Meta
// (a Meta REJEITA parâmetro com \n; ver reference das regras de template).
const oneLine = (s) => String(s || '').replace(/\s*[\r\n\t]+\s*/g, ' ').trim();

// Atalho de LEMBRETE proativo: no Z-API vai o `texto` rico de sempre; na Meta
// (fora da janela de 24h) vai o template aprovado `lembretes_gerais` com `core`
// no {{1}} — SEMPRE em linha única (senão a Meta rejeita e o lembrete não chega).
// A escolha é do enviarProativo (via WHATSAPP_PROVIDER); no 'zapi' o texto rico
// de hoje é preservado.
// `agente` (opcional) = { id, aviso, seed } → veste a mensagem com a VOZ do
// agente dono daquele aviso (src/agentes). Com AGENTES_VOZ desligado, `falar`
// devolve o texto original intacto — por isso dá pra passar o agente em todos
// os pontos sem mudar nada no que é entregue hoje.
// Formatador de dinheiro DO GRUPO pros textos dos crons (Fase 3 do plano da
// moeda base): `const fmt = await fmtDoGrupo(grupoId)`. A base é cacheada por
// 10 min em services/moeda, então chamar por item não custa ida de rede.
const fmtDoGrupo = (grupoId) => require('../services/moeda').formatadorDoGrupo(grupoId);

// `lembreteDetalhado` devolve `{ ok, nadaSaiu }`: `nadaSaiu` só é verdade
// quando a Meta PROVOU que recusou todos os modelos — é o único caso em que
// tentar de novo não arrisca mandar a mesma mensagem duas vezes.
const lembreteDetalhado = async (phone, texto, core, agente) => {
  const vestida = agente
    // `direto` = voz CURTA. Repassado aqui senão o aviso diario continua
    // saindo com abertura e fecho — que e o texto que cansa.
    ? falar(agente.id, agente.aviso, { texto, core, seed: agente.seed, direto: agente.direto })
    : { texto, core };

  // ── CADEIA DE TEMPLATES, do mais bonito pro mais garantido ────────────────
  //
  // Fora da janela de 24h só existe template, então o aviso precisa de mais de
  // uma saída: modelo em análise na Meta, imagem com 404 ou parâmetro recusado
  // fazem o envio falhar, e um aviso financeiro não pode simplesmente sumir.
  //
  // 1. `lista`  → família `agente_lista_N` (um item por linha).
  // 2. `campos` → modelo DEDICADO daquele aviso (campos estruturados).
  // 3. `tplReserva` → modelo antigo específico, quando existe (ex.: o
  //    `briefing_matinal`, que ainda entrega tudo em linha corrida).
  // 4. `lembretes_gerais` → o recado inteiro num parâmetro só. Nunca sai da
  //    lista: é ele que garante que o aviso chega, ainda que sem enfeite.
  //
  // ⚠️ Sem `campos`/`lista` nem se tenta o modelo novo — não há como preencher
  // os {{n}} estruturados. É o que mantém funcionando os avisos que ainda não
  // têm modelo próprio (versículo do dia, cópia informativa pro parceiro,
  // oferta de pagar fatura).
  const candidatos = [];
  if (agente) {
    if (agente.lista) {
      candidatos.push(templateLista(agente.id, agente.aviso, { ...agente.lista, seed: agente.seed }));
    }
    if (agente.campos) {
      candidatos.push(templateDoAviso(agente.id, agente.aviso, agente.campos));
    }
    if (agente.tplReserva) candidatos.push(agente.tplReserva);
  }

  // O 'lembretes_gerais' tem cabeçalho de IMAGEM → a Meta EXIGE a capa no
  // header em todo envio (senão rejeita e o lembrete não chega). `CAPA` é
  // resolvido em tempo de chamada (o cron dispara após o módulo carregar).
  candidatos.push({
    name: 'lembretes_gerais',
    params: [oneLine(vestida.core || vestida.texto)],
    opts: { headerImage: CAPA },
  });

  const fila = candidatos.filter(Boolean);

  // ⚠️ Só vale tentar mais de um no provider 'meta'. Fora dele o
  // `enviarProativo` ignora o template e manda o TEXTO — que retorna
  // `undefined` (o `enviarTexto` não devolve nada). Aí o "não entregou" seria
  // falso e a pessoa receberia a MESMA mensagem duas vezes.
  if (provedor() !== 'meta') {
    const r = await enviarProativo(phone, { texto: vestida.texto, template: fila[fila.length - 1] });
    return { ok: r !== false, nadaSaiu: false, retorno: r };
  }

  // ⚠️ A REGRA QUE IMPEDE ENVIO DUPLICADO: só passa pro próximo modelo quando a
  // falha PROVA que nada saiu — a família 132xxx, que é a Meta recusando o
  // modelo (não existe, não aprovado, pausado, nº de parâmetros errado).
  //
  // Qualquer outra falha é AMBÍGUA. Timeout, 5xx e rate limit acontecem DEPOIS
  // que a Meta já aceitou a mensagem com frequência suficiente pra importar:
  // insistir ali entrega o mesmo aviso duas vezes, e com 4 modelos na fila
  // seriam até 4 cópias. Diante da dúvida, para — um aviso que falta é MUITO
  // menos grave do que quatro iguais no WhatsApp do cliente.
  for (const template of fila) {
    const r = await enviarProativoDetalhado(phone, { texto: vestida.texto, template });
    if (r.ok) return { ok: true, nadaSaiu: false };
    if (!r.falhaDeModelo) {
      console.warn(`[lembrete] parei a fila em "${template.name}" (code ${r.code}) — falha ambígua, não repito o envio`);
      return { ok: false, nadaSaiu: false };
    }
  }
  // Todos os modelos foram RECUSADOS pela Meta (família 132xxx): está provado
  // que nada saiu — quem chama pode tentar de novo mais tarde sem duplicar.
  return { ok: false, nadaSaiu: true };
};

// Contrato de sempre (o retorno não é usado por ninguém hoje, mas fica igual):
// `true` quando saiu; no Z-API, o que o envio devolveu.
const lembrete = async (...args) => {
  const r = await lembreteDetalhado(...args);
  return 'retorno' in r ? r.retorno : r.ok;
};

/**
 * Uma linha só com o que o Sora Grow rendeu no período, pro parâmetro extra
 * dos modelos `resumo_*_grow`.
 *
 * ⚠️ Devolve `''` (não `'—'`) quando a pessoa não usa nenhuma aba do Grow. É
 * o que faz `templateDoAviso` recusar o modelo `_grow` e cair no irmão sem
 * essa linha: parâmetro vazio derruba o envio inteiro na Meta, e inventar um
 * texto de enchimento seria pior do que não ter a linha.
 */
const linhaGrow = (grow, periodo) => {
  const { linhasGrow } = require('../services/resumoFinanceiro');
  return oneLine((linhasGrow(grow, periodo) || []).join(' · ')).replace(/\*/g, '');
};

// Formata valor em BRL pros params de template (ex.: "R$ 1.240,00").
// ⚠️ `moeda` é a do GRUPO (Fase 3 do plano da moeda base). Sem ela, real —
// que é o que todo grupo é hoje, e mantém o texto idêntico.
const brl = (v, moeda = null) => require('../services/moeda').formatar(v, moeda);

// Busca o telefone do dono de um grupo
async function phoneDono(grupoId) {
  const { data: grupo } = await supabase.from('grupos').select('dono_id').eq('id', grupoId).single();
  if (!grupo) return null;
  const { data: user } = await supabase.from('users').select('phone, plano, vitalicio').eq('id', grupo.dono_id).single();
  if (semAcesso(user)) return null;   // item sem autor: o `avisosLigados(null)` de quem chama não vê o plano
  return user?.phone || null;
}

// Telefone do dono de um item pessoal (hábito/agenda/manutenção). Cai pro dono
// do grupo se o item ainda não tiver user_id (linhas antigas pré-migration 039).
async function phoneDoUser(userId, grupoId) {
  if (userId) {
    const { data: u } = await supabase.from('users').select('phone').eq('id', userId).maybeSingle();
    if (u?.phone) return u.phone;
  }
  return grupoId ? phoneDono(grupoId) : null;
}

// ⚠️ TODOS OS MEMBROS DO GRUPO, não só o dono.
//
// BUG QUE ISTO CORRIGE: os avisos de dinheiro (conta fixa vencendo, dívida,
// fatura, limite estourado) saíam sempre pro `grupos.dono_id`. Em gestão
// compartilhada o parceiro tinha WhatsApp vinculado e NUNCA recebia nada —
// medido: 2 pessoas em produção nessa situação. O Grow já tinha sido corrigido
// (o lembrete vai pro `user_id` dono da linha); a parte financeira ficou pra trás.
//
// Devolve `{ id, phone, lembretes_dividas }` de quem tem WhatsApp. O dono entra
// mesmo sem linha em `grupo_membros` — os 130 grupos "Pessoal" criados pelo
// trigger não têm nenhuma.
//
// ⚠️ NÃO USAR EM AVISO QUE ESPERA RESPOSTA. Onde o cron cria um
// `transacoes_pendentes` (o rollover da fatura pergunta "quer rolar?"), mandar
// pros dois criaria duas conversas pendentes pro mesmo cartão e a resposta de
// um sobrescreveria a do outro. Lá continua só o dono, de propósito.
async function membrosDoGrupo(grupoId) {
  if (!grupoId) return [];
  const ids = new Set();
  const { data: g } = await supabase.from('grupos').select('dono_id').eq('id', grupoId).maybeSingle();
  if (g?.dono_id) ids.add(g.dono_id);
  const { data: ms } = await supabase.from('grupo_membros').select('user_id').eq('grupo_id', grupoId);
  (ms || []).forEach((m) => { if (m.user_id) ids.add(m.user_id); });
  if (!ids.size) return [];
  const { data: us } = await supabase.from('users')
    .select('id, phone, lembretes_dividas').in('id', [...ids]);
  return (us || []).filter((u) => u.phone);
}

/**
 * Manda uma cópia INFORMATIVA pros outros membros do grupo (todos menos
 * `exceto`), respeitando o kill-switch de cada um.
 *
 * ⚠️ É pra aviso que já foi entregue de forma ACIONÁVEL a uma pessoa. Serve
 * exatamente pro caso em que o aviso principal cria um pendente e por isso não
 * pode ser duplicado — o parceiro fica sabendo do fato sem receber a pergunta.
 */
async function avisarOutrosMembros(grupoId, exceto, texto, agente = {}) {
  for (const m of await membrosDoGrupo(grupoId)) {
    if (m.id === exceto) continue;
    if (!(await avisosLigados(m.id))) continue;
    await lembrete(m.phone, texto, null, { id: 'sardinha', ...agente });
  }
}

// Busca o dono do grupo (id + phone) — preciso do id pra criar pendentes.
async function donoDoGrupo(grupoId) {
  const { data: grupo } = await supabase.from('grupos').select('dono_id').eq('id', grupoId).single();
  if (!grupo) return null;
  const { data: user } = await supabase.from('users').select('id, phone').eq('id', grupo.dono_id).single();
  return user || null;
}

// Dono real de um item (cartão/recorrência) — {id, phone}. Cai pro dono do
// grupo se o item não tiver criado_por (linhas antigas / pré-migration).
async function donoDoItem(userId, grupoId) {
  if (userId) {
    const { data: u } = await supabase.from('users').select('id, phone').eq('id', userId).maybeSingle();
    if (u?.phone) return u;
  }
  return donoDoGrupo(grupoId);
}

// Envia o aviso de fatura (fechamento ou vencimento) e oferece o pagamento.
//
// Usa o MESMO caminho do "paguei a fatura" do WhatsApp (`oferecerDesconto` →
// pendente `descontar_destino`): lista as contas, debita a escolhida e registra
// em `pagamentos_fatura` com a competência certa. Antes criava um pendente
// `pagar_parcela_conta` que só marcava transações `pago=false` — que em cartão
// não existem, então respondia "Fatura paga! R$ 0,00".
async function avisarFatura({ titulo, ciclo, total, dono, cartao, competencia }) {
  const [, vm, vd] = ciclo.venc.split('-');
  // A fatura está NA MOEDA DO CARTÃO (migration 168).
  const { formatar: fmtMoedaJob, moedaBaseDoGrupo: baseJob } = require('../services/moeda');
  const fmtCartao = (v) => fmtMoedaJob(v, cartao.moeda || null);
  const detalhe = `\n💵 Total: ${fmtCartao(total)}`
    + `\n📅 Vence em ${vd}/${vm}`
    + (ciclo.porCiclo ? `\n🧾 Ciclo: ${ciclo.label}` : '');

  // ⚠️ CARTÃO EM OUTRA MOEDA QUE A DO GRUPO (migration 168): só AVISA, sem
  // perguntar de qual conta pagar — é a mesma trava do painel e do "pagar
  // fatura" do zap, e esta pergunta era uma terceira porta pro mesmo débito.
  // Grupo em real nunca cai aqui. `cartao.moeda` vem do select de processarFaturas.
  const { moedaBaseDoGrupo, cartaoForaDaBase } = require('../services/moeda');
  if (cartaoForaDaBase(cartao, await moedaBaseDoGrupo(cartao.grupo_id))) {
    await lembrete(dono.phone, `${titulo}${detalhe}`);
    return;
  }

  const { oferecerDesconto } = require('../services/descontoConta');
  const ofereceu = await oferecerDesconto({
    user: { id: dono.id }, phone: dono.phone, grupoId: cartao.grupo_id,
    valor: total,
    categoria: CATEGORIA_FATURA,
    observacao: `Fatura ${cartao.nome}`,
    extra: { cartao_id: cartao.id, competencia },
    permiteExterno: true,          // a fatura pode ter sido paga por outra pessoa
    expiresInMin: 3 * 24 * 60,     // 3 dias — oferta de fatura não expira em 15min
    intro: `${titulo}${detalhe}\n\nCom qual conta você quer pagar?`,
  });

  // Sem conta cadastrada o oferecerDesconto não pergunta nada — avisa mesmo assim.
  if (!ofereceu) {
    await lembrete(dono.phone,
      `${titulo}${detalhe}\n\n` +
      `Você ainda não tem conta bancária cadastrada pra eu debitar — quando cadastrar, eu pago pra você.`);
  }
}

// Processa fechamento e vencimento das faturas dos cartões de crédito.
//
// O período é o CICLO REAL (services/cicloFatura) e o valor vem do
// statusFatura (fatura do ciclo − o que já foi pago). Antes somava transações
// com `pago=false`, mas gasto em cartão nasce `pago=true` → o total dava 0 e o
// aviso praticamente NUNCA saía. Também não dava pra detectar o fechamento de
// um cartão que fecha dia 31 em fevereiro (comparava o dia cru).
async function processarFaturas() {
  const { competenciaAtual, cicloPorCompetencia, hojeSP } = require('../services/cicloFatura');
  const faturaRoll = require('../services/faturaRollover');
  const hojeStr = hojeSP();   // fuso SP — `hoje.getDate()` em UTC virava o dia à noite

  // Traz todos os cartões com ciclo definido e decide em JS (o helper clampa o
  // dia ao último do mês, então fech=31 fecha em 28/02).
  const { data: cartoes } = await supabase.from('wallets')
    .select('id, nome, grupo_id, criado_por, saldo, of_conta_id, dia_fechamento, dia_vencimento, ciclos_anteriores, fechamento_dia_proxima, ultimo_aviso_fechamento, ultimo_aviso_vencimento, moeda')
    .eq('tipo', 'Crédito')
    .not('dia_fechamento', 'is', null);

  for (const c of cartoes || []) {
    const competencia = competenciaAtual(c, hojeStr);
    const ciclo = cicloPorCompetencia(c, competencia);
    const fecha = ciclo.fim  === hojeStr && c.ultimo_aviso_fechamento !== hojeStr;
    const vence = ciclo.venc === hojeStr && c.ultimo_aviso_vencimento !== hojeStr;
    if (!fecha && !vence) continue;

    // Valor a pagar: OF vem do banco (−saldo); manual = fatura do ciclo − pago.
    let total;
    if (c.of_conta_id && typeof c.saldo === 'number') {
      total = Math.max(0, faturaRoll.cent(-(c.saldo)));
    } else {
      const st = await statusDoManual(c.grupo_id, c, competencia);
      total = st.restante;
    }
    if (total <= 0) continue;

    // Aviso/cobrança da fatura vai pro DONO do cartão (não pro dono do grupo).
    const dono = await donoDoItem(c.criado_por, c.grupo_id);
    if (!dono?.phone) continue;
    if (!(await avisosLigados(dono.id))) continue; // kill-switch de avisos

    // Fechamento tem prioridade se cair no mesmo dia do vencimento.
    if (fecha) {
      await avisarFatura({
        titulo: `💳 *Fatura do ${c.nome} fechou*`,
        ciclo, total, dono, cartao: c, competencia,
      });
      // ⚠️ CÓPIA INFORMATIVA PROS DEMAIS MEMBROS. O aviso acima é ACIONÁVEL —
      // o `avisarFatura` cria um pendente ("com qual conta quer pagar?"). Mandar
      // aquele pros dois abriria duas conversas pro mesmo cartão e a resposta de
      // um sobrescreveria a do outro. Então o dono do cartão recebe a pergunta e
      // o parceiro recebe só a notícia — que é o que faltava: numa gestão
      // compartilhada ele não sabia nem que a fatura tinha fechado.
      await avisarOutrosMembros(c.grupo_id, dono.id,
        `💳 *Fatura do ${c.nome} fechou*\n💵 Total: ${require('../services/moeda').formatar(total, c.moeda || null)}`
        + `\n📅 Vence em ${ciclo.venc.split('-').reverse().slice(0, 2).join('/')}`,
        { aviso: 'fatura', seed: c.id });
      await supabase.from('wallets').update({ ultimo_aviso_fechamento: hojeStr }).eq('id', c.id);
    } else if (vence) {
      // "Vence hoje" é responsabilidade do BRIEFING matinal (que lista o que
      // vence hoje). Se o usuário tem briefing ligado, não repetimos aqui; se
      // desligado, mandamos como fallback. Marca o dia dos dois jeitos pra não
      // reprocessar o cartão o dia todo.
      if (!(await briefingLigado(dono.id))) {
        await avisarFatura({
          titulo: `⏰ *Fatura do ${c.nome} vence hoje*`,
          ciclo, total, dono, cartao: c, competencia,
        });
      }
      await supabase.from('wallets').update({ ultimo_aviso_vencimento: hojeStr }).eq('id', c.id);
    }
  }
}

// ─────────────────────────────────────────────────────────────────
// JOB 1Z — Conta fixa de APORTE (migration 245): rede de segurança.
// O cron, o "Paguei", o PUT e o zap sincronizam na hora; este pega o que
// nenhum deles viu (cobrança do banco que assumiu a previsão, exclusão
// pelo WhatsApp). Idempotente: rodar de novo não soma nada em dobro.
// ─────────────────────────────────────────────────────────────────
cron.schedule('20 * * * *', async () => {
  try {
    const r = await require('../services/aporteContaFixa').conferirTudo();
    if (r && r.mexidos) console.log(`[JOB 1Z] aportes de conta fixa acertados: ${r.mexidos}`);
  } catch (e) { console.error('[JOB 1Z] falhou:', e.message); }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1 — A cada hora: recorrências, lembretes, parcelas, fatura
// ─────────────────────────────────────────────────────────────────
cron.schedule('0 * * * *', async () => {
  console.log('⏰ Processando tarefas agendadas...');
  const hoje      = new Date();
  const inicioHoje = new Date(hoje); inicioHoje.setHours(0,0,0,0);
  const fimHoje    = new Date(hoje); fimHoje.setHours(23,59,59,999);

  // ── 1A. RECORRÊNCIAS (contas/receitas fixas) — só de MANHÃ, no fuso SP ──
  // Antes rodava TODA hora e com data UTC: às 21h BR (já 00h UTC do dia seguinte)
  // disparava a VÉSPERA do dia agendado, e o previsto variável reavisava de hora
  // em hora (o "confirmar" tira o prefixo [Previsto] e quebrava o dedup antigo).
  // Agora: janela da manhã (8h–10h SP) + dia pelo fuso SP → cai na manhã do dia
  // certo; e o dedup do variável é por MÊS na própria recorrência (à prova de
  // confirmação/restart). Fixos e variáveis vão numa ÚNICA mensagem por telefone.
  const sp = agoraSP();                        // { dataStr:'YYYY-MM-DD', minutos }
  const horaSP = Math.floor(sp.minutos / 60);
  const ymSP   = sp.dataStr.slice(0, 7);       // 'YYYY-MM'

  /**
   * Insere a transacao AMARRADA a ocorrencia (migration 165).
   *
   * ⚠️ A CHAVE E recorrencia_id + competencia, nao a data. E o que permite,
   * depois, corrigir o dia/valor ou dizer "ainda nao paguei" sem que a
   * previsao daquele mes reapareca em dobro.
   *
   * ⚠️ FALLBACK OBRIGATORIO. Este cron cria as transacoes de TODOS os
   * usuarios todo dia. Se por qualquer motivo as colunas novas nao
   * estiverem la, insistir nelas faria as contas fixas pararem de ser
   * lancadas — em silencio, pra base inteira. Na falha, grava sem o
   * vinculo: o comportamento volta a ser o de antes, que funciona.
   */
  // ⚠️ OS GRUPOS QUE RECEBERAM LANÇAMENTO, pro alerta de limite rodar depois.
  //
  // O cron era a MAIOR fonte de gasto que nunca disparava alerta: `verificarLimite`
  // era chamado só pelo zap, pelo painel e pelo sync do OF — 3 dos 12 caminhos que
  // inserem em `transacoes`. Quem tem o orçamento dominado por conta fixa via a
  // meta estourar em silêncio (relato de 24/09/2026: 823% do teto, zero avisos).
  //
  // ⚠️ UMA verificação POR GRUPO, no fim — nunca por lançamento. O laço percorre
  // a base inteira, e chamar aqui dentro seria N consultas por rodada.
  const gruposComLancamento = new Set();
  async function inserirLancamento(linha, recId) {
    if (linha && linha.grupo_id && linha.tipo === 'Gasto') gruposComLancamento.add(linha.grupo_id);
    const comVinculo = { ...linha, recorrencia_id: recId, competencia: ymSP };
    const r = await supabase.from('transacoes').insert(comVinculo);
    if (r && r.error) await supabase.from('transacoes').insert(linha);
  }
  if (horaSP >= 8 && horaSP <= 10) {
    const [ySP, mSP] = sp.dataStr.split('-').map(Number);
    // ⚠️ A QUERY NÃO FILTRA MAIS POR DIA, e essa é a mudança que permitiu
    // frequência semanal e anual existirem: com `.in('dia_vencimento', …)` o
    // BANCO decidia quem vencia hoje, e nenhuma recorrência semanal seria
    // sequer carregada. Quem julga agora é `venceHoje`, em
    // `services/frequenciaRecorrencia.js`, com eval próprio comparando 11.315
    // combinações contra a regra antiga — zero divergências.
    //
    // O custo é trazer as ativas da base inteira uma vez por hora na janela da
    // manhã. Medido: 324 linhas. Se um dia isso pesar, o filtro volta pro
    // banco como um `or(...)` por frequência, não como o `in` de antes.
    const { data: todasRecorrencias } = await supabase
      .from('recorrencias').select('*').eq('ativa', true);

    // Duas perguntas diferentes no mesmo dia: quem VENCE hoje (lança/avisa) e
    // quem só precisa de AVISO ANTECIPADO (`lembrete_dias`).
    const recorrencias = (todasRecorrencias || []).filter((r) => venceHoje(r, sp.dataStr));
    const avisosAntecipados = (todasRecorrencias || []).filter(
      (r) => !venceHoje(r, sp.dataStr) && lembreteHoje(r, sp.dataStr),
    );

    // ── OCORRÊNCIA JÁ RESOLVIDA NESTE MÊS NÃO É LANÇADA DE NOVO ────────────
    //
    // ⚠️ O dedup de baixo ("já lançada HOJE, mesma categoria e valor") não
    // enxerga o que foi resolvido ANTES do vencimento. Quem recebeu o vale do
    // dia 20 no dia 18 e deu baixa pelo painel ("Já recebi", migration 165)
    // teria a receita lançada DE NOVO no dia 20 — saldo em dobro. E o "Pular"
    // ("só este mês") era ignorado: a conta pulada era lançada mesmo assim.
    // Medido em 18/09/2026: 2 ocorrências lançadas em dobro (data corrigida pra
    // 10/09 e relançada no dia 12) e 7 puladas, uma delas vencendo dia 20.
    //
    // A chave é a da quitação: recorrencia_id + competencia. Só vale pro que
    // VENCE HOJE (a competência é o mês corrente) — o aviso antecipado pode ser
    // de uma conta do mês seguinte, e aí a chave seria outra.
    // ⚠️ SEMANAL FICA DE FORA: tem várias ocorrências no mesmo mês, e a chave
    // mensal faria a 1ª semana bloquear as seguintes.
    // ⚠️ "movido" (adiada) NÃO entra aqui — segue como antes.
    // ⚠️ TOLERANTE: se a leitura falhar, o conjunto fica vazio e o cron se
    // comporta exatamente como antes (lança). Falhar calado pro lado de NÃO
    // lançar pararia as contas fixas da base inteira.
    //
    // ⚠️ A REGRA MORA EM `services/resolvidasNoMes.js` — ela também responde ao
    // card "Ainda vence este mês" do painel e ao "📌 Ainda neste mês" do resumo
    // do WhatsApp. Era cópia inline aqui, e as outras duas telas nunca souberam
    // dela: conta paga ANTES do vencimento seguia aparecendo nas duas
    // (relato de set/2026). Mexeu na regra, mexa lá — não volte a copiar.
    const resolvidasNoMes = await resolvidasDoMes(recorrencias, ymSP);

    // ── CONTA QUE CAI VÁRIAS VEZES NO MÊS (semanal, "a cada X dias") ────────
    // Fica FORA do `resolvidasNoMes` (chave por mês). Quem decide é o estado
    // da VEZ (services/vezesDoMes.js): paga adiantado, pulada ou já lançada →
    // nem lança nem avisa. ⚠️ Tolerante: se a leitura falhar, segue como antes.
    const { lerVezes } = require('../services/quitacao');
    const vezResolvida = async (rec, dia) => {
      try {
        if (!variasNoMes(rec)) return (await resolvidasDoMes([rec], dia.slice(0, 7))).has(rec.id);
        const lido = await lerVezes(rec.grupo_id, rec, dia.slice(0, 7));
        if (lido.erro) return false;
        const v = lido.vezes.find((x) => x.data === dia);
        return !!v && v.estado !== 'aberta';
      } catch { return false; }
    };

    // ── CONTA CONECTADA AO OPEN FINANCE (pedido do dono, 23/12/2026) ─────────
    // O banco traz a cobrança: a conta fixa nela é SÓ LEMBRETE, qualquer que
    // seja o modo gravado (services/contaConectada.modoEfetivo). Uma leitura só,
    // das carteiras conectadas da base inteira. ⚠️ Tolerante: se falhar, o mapa
    // fica vazio e o cron se comporta como antes.
    const conectadasPorGrupo = new Map();
    try {
      const { data: wsCon, error: eCon } = await supabase.from('wallets')
        .select('grupo_id, nome, of_conta_id').not('of_conta_id', 'is', null);
      if (eCon) console.warn('[cron contas fixas] carteiras conectadas:', eCon.message);
      for (const w of wsCon || []) {
        if (!conectadasPorGrupo.has(w.grupo_id)) conectadasPorGrupo.set(w.grupo_id, []);
        conectadasPorGrupo.get(w.grupo_id).push(w);
      }
    } catch (e) { console.warn('[cron contas fixas] carteiras conectadas:', e.message); }
    const { modoEfetivo } = require('../services/contaConectada');

    // Acumula por telefone → UMA mensagem. Um balde por MODO, porque o que a
    // Sora promete é diferente em cada um e prometer errado a faz parecer
    // quebrada:
    //   lancados   → 'lancar': ela lançou e o valor é aquele mesmo;
    //   aguardando → 'prever': lançou como previsão, o valor final vem do banco;
    //   soLembrete → 'nao_lancar': ela NÃO lançou nada, só está avisando;
    //   confirmar  → variável: precisa que o usuário responda o valor.
    //   antecipados→ `lembrete_dias`: ainda NÃO venceu, é aviso com antecedência.
    const porPhone = new Map();
    const bucket = (p) => {
      if (!porPhone.has(p)) {
        porPhone.set(p, { lancados: [], confirmar: [], aguardando: [], soLembrete: [], antecipados: [] });
      }
      return porPhone.get(p);
    };

    for (const rec of recorrencias || []) {
      // Já paga/recebida antes do vencimento, ou pulada: nem lança nem avisa.
      if (resolvidasNoMes.has(rec.id)) continue;
      if (variasNoMes(rec) && await vezResolvida(rec, sp.dataStr)) continue;

      // ── MODO DE LANÇAMENTO (migration 112) ────────────────────────────────
      // Escolha do usuário, por conta fixa. Sem a migration, `modo_lancamento`
      // vem undefined e tudo segue como antes ('lancar').
      const modo = modoEfetivo(rec, conectadasPorGrupo.get(rec.grupo_id) || []);
      const querLembrete = rec.lembrete === undefined || rec.lembrete === null ? true : !!rec.lembrete;

      // 'nao_lancar' → a Sora NÃO cria transação nenhuma (nem paga, nem
      // prevista). É o modo de quem tem Open Finance: o banco já traz a
      // cobrança real, e o card serve só pra somar o custo fixo. O lembrete
      // continua saindo, se ele quiser.
      if (modo === 'nao_lancar') {
        if (!querLembrete) continue;
        // ⚠️ BUG REAL: este modo não cria transação (é o design — "a Sora não
        // lança nada"), e o job roda de novo a cada hora dentro da janela
        // 8h–10h SP. Sem essa marca, o MESMO lembrete entrava no balde 3x
        // (08h, 09h, 10h) — não havia nada que se pudesse checar pra saber
        // "já avisei hoje". Mesmo padrão do `ultimo_previsto_ym` (sql/099):
        // dedup NA PRÓPRIA recorrência, por dia.
        if (rec.ultimo_lembrete_dia === sp.dataStr) continue;
        const phoneL = await phoneDoUser(rec.criado_por, rec.grupo_id);
        if (phoneL && await avisosLigados(rec.criado_por)) {
          bucket(phoneL).soLembrete.push({ descricao: rec.descricao, valor: rec.valor, tipo: rec.tipo, grupo_id: rec.grupo_id });
          try { await supabase.from('recorrencias').update({ ultimo_lembrete_dia: sp.dataStr }).eq('id', rec.id); } catch {}
        }
        continue;
      }

      // ── VARIÁVEL: valor muda (luz, água, vendas). Cria PREVISTO/pendente e pede
      // o valor real. Dedup por MÊS na recorrência (ultimo_previsto_ym) — imune ao
      // "confirmar" que remove o [Previsto].
      if (rec.valor_variavel) {
        // Várias vezes no mês: a marca é o DIA (a coluna é texto), senão só a
        // 1ª vez do mês ganharia previsão.
        const marcaPrev = variasNoMes(rec) ? sp.dataStr : ymSP;
        if (rec.ultimo_previsto_ym === marcaPrev) continue; // já previsto
        // Fallback pré-migration (coluna ausente): dedup pela observação do mês.
        if (rec.ultimo_previsto_ym === undefined) {
          const inicioMes = new Date(ySP, mSP - 1, 1).toISOString();
          const { data: jaP } = await supabase.from('transacoes').select('id')
            .eq('grupo_id', rec.grupo_id).eq('observacao', `[Previsto] ${rec.descricao}`)
            .gte('data', inicioMes).limit(1);
          if (jaP && jaP.length) continue;
        }
        // ⚠️ `recorrencias.carteira` é TEXTO e pode não corresponder a carteira
        // nenhuma — conta renomeada depois, ou o fallback 'Dinheiro' num grupo
        // que nunca teve essa carteira. Gravar o nome cru aqui criava transação
        // ÓRFÃ: a linha existe, mas não pertence a conta alguma, não mexe em
        // saldo e some do extrato da conta. Era a maior fonte das 20 órfãs
        // medidas na base em 02/09/2026. Saldo inicial 0 porque este lançamento
        // nasce `pago: false` — previsão não move saldo.
        const contaPrev = await garantirCarteira(rec.grupo_id, rec.carteira || 'Dinheiro', 0);
        await inserirLancamento({
          id_curto: gerarId(), grupo_id: rec.grupo_id, tipo: rec.tipo,
          categoria: rec.categoria || 'Outros', valor: rec.valor || 0,
          observacao: `[Previsto] ${rec.descricao}`,
          carteira_nome: contaPrev || rec.carteira || 'Dinheiro',
          pago: false, data: new Date().toISOString(),
        }, rec.id);
        try { await supabase.from('recorrencias').update({ ultimo_previsto_ym: marcaPrev }).eq('id', rec.id); } catch {}
        const phoneP = await phoneDoUser(rec.criado_por, rec.grupo_id);
        if (phoneP && querLembrete && await avisosLigados(rec.criado_por)) {
          bucket(phoneP).confirmar.push({ descricao: rec.descricao, valor: rec.valor, tipo: rec.tipo, grupo_id: rec.grupo_id });
        }
        continue;
      }

      // ── FIXO: lança automaticamente. Dedup por transação já lançada hoje.
      // ⚠️ Categoria pela CHAVE, não pelo texto: o "Moradia" lançado pelo zap é
      // o mesmo da conta fixa gravada como "🏠 Moradia", e o texto cru deixava
      // o cron lançar em dobro. Grafia diferente só vale se a linha ainda não é
      // de outra conta fixa.
      const { data: doDia } = await supabase.from('transacoes').select('id, categoria, recorrencia_id')
        .eq('grupo_id', rec.grupo_id).eq('valor', rec.valor)
        .gte('data', inicioHoje.toISOString()).lte('data', fimHoje.toISOString()).limit(50);
      if (jaLancadoHoje(doDia, rec)) continue;

      // ⚠️ Modo 'prever': o banco VAI mandar essa mesma cobrança. Lançar como
      // paga faria o gasto contar DUAS vezes (caso real: "Claude R$113,50 dia
      // 13" do cron × "ANTHROPIC* CLAUDE SUB R$113,85 em 14/07" do banco).
      // Então vira PREVISÃO: entra pendente, não debita saldo, e quando a
      // cobrança real chegar ela assume esta linha (reconciliarPrevisto).
      //
      // Antes isso era decidido SOZINHO, olhando se a carteira tinha
      // of_conta_id — o usuário não escolhia nem entendia por que apareceu uma
      // linha "[Previsto]". Agora é o modo dele que manda; a carteira conectada
      // só define o PADRÃO na criação (services/recorrencias.modoPadrao).
      const { data: wallet } = await supabase.from('wallets')
        .select('id, saldo, of_conta_id').eq('grupo_id', rec.grupo_id)
        .ilike('nome', rec.carteira || 'Dinheiro').maybeSingle();
      // ⚠️ "Desconta sozinho" em conta do BANCO vira previsão. Medido em
      // 17/10/2026: 11 contas fixas nesse modo em conta conectada (5 grupos),
      // 13 lançamentos em dobro em 60 dias — a Sora lançava PAGO e o banco
      // trazia a mesma cobrança. E ainda mexia no saldo, que numa conta
      // conectada vem SÓ do banco (regra de ouro). A intenção ("lança
      // sozinho") continua: a previsão nasce no dia e a cobrança real a assume
      // (reconciliarPrevisto). A tela da conta fixa diz isso.
      const contaConectada = modo === 'prever' || !!(wallet && wallet.of_conta_id);

      const idCurto = gerarId();
      // ⚠️ Mesma razão do bloco de previstos acima: sem garantir a carteira, o
      // nome cru vira transação órfã. Aqui a busca logo acima (`wallet`) já diz
      // se ela existe — só chamo o helper quando NÃO existe, pra não gastar uma
      // consulta a mais no caminho normal (isto roda pra toda recorrência de
      // todo grupo, todo dia).
      // (a busca do `wallet` acima pede só id/saldo/of_conta_id, não o nome —
      // por isso o nome usado quando ela existe continua sendo o da recorrência,
      // que é justamente o que casou no `ilike`.)
      const contaRec = wallet
        ? (rec.carteira || 'Dinheiro')
        : await garantirCarteira(rec.grupo_id, rec.carteira || 'Dinheiro', 0);
      await inserirLancamento({
        id_curto: idCurto, grupo_id: rec.grupo_id, tipo: rec.tipo,
        categoria: rec.categoria || 'Outros', valor: rec.valor,
        // Conta fixa em moeda estrangeira (migration 160): a transação nasce
        // com os MESMOS campos da recorrência — `valor` em BRL, nativo ao lado.
        ...(rec.moeda ? { moeda: rec.moeda, valor_moeda: rec.valor_moeda, taxa_brl: rec.taxa_brl } : {}),
        observacao: contaConectada ? `[Previsto] ${rec.descricao}` : `[Recorrente] ${rec.descricao}`,
        carteira_nome: contaRec || rec.carteira || 'Dinheiro',
        // `recorrente` marca a linha como PREVISÃO reconciliável — sem ela, a
        // cobrança do banco não encontra o que substituir e duplica de novo.
        recorrente: contaConectada || undefined,
        pago: !contaConectada,
        data: new Date().toISOString(),
      }, rec.id);

      // Saldo só se movimenta no que a Sora de fato lançou. Em conta conectada
      // o saldo é do banco — debitar aqui deixaria ele errado até o próximo sync.
      if (wallet && !contaConectada) {
        const mult = rec.tipo === 'Gasto' ? -1 : 1;
        // ⚠️ NATIVO: `wallets.saldo` está na moeda da conta e `rec.valor` em
        // BRL. Numa conta em coroa, somar o BRL aqui encolheria o saldo dela
        // a cada mês — o salário entraria como 11.000 em vez de 20.000.
        const passo = rec.valor_moeda ?? rec.valor;
        await supabase.from('wallets').update({ saldo: wallet.saldo + (passo * mult) }).eq('id', wallet.id);
      }
      // Conta fixa de aporte (245): o lançamento pago de hoje soma no
      // investimento/meta e sai dos gastos. Tolerante (loga e segue).
      if (rec.aporte_destino_id && !contaConectada) {
        await require('../services/aporteContaFixa').sincronizarRecorrencia(rec.grupo_id, rec.id, 2);
      }
      const phone = await phoneDoUser(rec.criado_por, rec.grupo_id);
      if (phone && querLembrete && await avisosLigados(rec.criado_por)) {
        bucket(phone)[contaConectada ? 'aguardando' : 'lancados']
          .push({ descricao: rec.descricao, valor: rec.valor, tipo: rec.tipo, idCurto, grupo_id: rec.grupo_id });
      }
    }

    // UMA mensagem por telefone: o que a Sora lançou + o que falta confirmar.
    const money = (v) => Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    // ── AVISO ANTECIPADO (`lembrete_dias`, migration 157) ──────────────────
    //
    // ⚠️ NÃO LANÇA NADA. A conta ainda não venceu — o ponto de avisar antes é
    // dar tempo de fazer algo (transferir, cancelar, negociar). Lançar aqui
    // debitaria o saldo dias antes de o dinheiro sair de verdade.
    //
    // Dedup pelo MESMO `ultimo_lembrete_dia` do modo "não lançar": os dois
    // nunca caem no mesmo dia (um é o vencimento, o outro é N dias antes),
    // então uma coluna só resolve — e o cron roda 3× na janela da manhã.
    for (const rec of avisosAntecipados) {
      if (rec.ultimo_lembrete_dia === sp.dataStr) continue;
      // A vez avisada já foi paga adiantado ou pulada: não há o que avisar.
      if (await vezResolvida(rec, somarDiasISO(sp.dataStr, Number(rec.lembrete_dias) || 0))) continue;
      const phoneA = await phoneDoUser(rec.criado_por, rec.grupo_id);
      if (!phoneA || !(await avisosLigados(rec.criado_por))) continue;
      bucket(phoneA).antecipados.push({
        descricao: rec.descricao, valor: rec.valor, tipo: rec.tipo,
        dias: Number(rec.lembrete_dias) || 0, grupo_id: rec.grupo_id,
      });
      try {
        await supabase.from('recorrencias').update({ ultimo_lembrete_dia: sp.dataStr }).eq('id', rec.id);
      } catch { /* tolerante: no pior caso o aviso repete na próxima hora */ }
    }

    for (const [phone, { lancados, confirmar, aguardando, soLembrete, antecipados }] of porPhone) {
      if (!lancados.length && !confirmar.length && !aguardando.length && !soLembrete.length && !antecipados.length) continue;
      // Dinheiro na moeda do GRUPO (Fase 3). Os itens deste telefone são do
      // grupo ativo dele; o primeiro que trouxer o id manda.
      const grupoDoAviso = [...lancados, ...aguardando, ...soLembrete, ...antecipados, ...confirmar]
        .map((it) => it.grupo_id).find(Boolean);
      const fmtAviso = await fmtDoGrupo(grupoDoAviso);
      const partes = [];
      if (lancados.length) {
        partes.push('✅ *Lancei automaticamente:*');
        for (const it of lancados) partes.push(`${it.tipo === 'Gasto' ? '🔴' : '🟢'} ${it.descricao} — ${fmtAviso(it.valor)}`);
      }
      // Modo 'prever': a Sora NÃO promete o valor — quem dá o número final é o
      // banco. Prometer "lancei R$ 113,50" e depois o extrato trazer 113,85
      // faria a Sora parecer errada.
      if (aguardando.length) {
        if (partes.length) partes.push('');
        partes.push('🔗 *Vence hoje* (o valor final vem do seu banco):');
        for (const it of aguardando) partes.push(`${it.tipo === 'Gasto' ? '🔴' : '🟢'} ${it.descricao} — cerca de ${fmtAviso(it.valor)}`);
      }
      // Modo 'nao_lancar': lembrete puro. A Sora não lançou NADA e precisa
      // deixar isso explícito — senão o usuário procura a transação no painel
      // e não acha, achando que sumiu.
      if (soLembrete.length) {
        if (partes.length) partes.push('');
        partes.push('🔔 *Vence hoje* (não lancei — só te lembrando):');
        for (const it of soLembrete) partes.push(`${it.tipo === 'Gasto' ? '🔴' : '🟢'} ${it.descricao} — ${fmtAviso(it.valor)}`);
      }
      if (antecipados.length) {
        // ⚠️ AGRUPADO POR PRAZO. Duas contas podem cair no mesmo aviso com
        // antecedências diferentes (uma "3 dias antes", outra "7 dias antes");
        // um cabeçalho só, tirado do primeiro item, dataria a segunda errado —
        // e prazo errado num aviso de conta é pior do que não avisar.
        const porPrazo = new Map();
        for (const it of antecipados) {
          if (!porPrazo.has(it.dias)) porPrazo.set(it.dias, []);
          porPrazo.get(it.dias).push(it);
        }
        for (const d of [...porPrazo.keys()].sort((a, b) => a - b)) {
          if (partes.length) partes.push('');
          partes.push(`⏳ *Vence em ${d} ${d === 1 ? 'dia' : 'dias'}* (pra você se organizar):`);
          for (const it of porPrazo.get(d)) partes.push(`${it.tipo === 'Gasto' ? '🔴' : '🟢'} ${it.descricao} — ${fmtAviso(it.valor)}`);
        }
      }
      if (confirmar.length) {
        if (partes.length) partes.push('');
        partes.push('💡 *A confirmar o valor* (responda *confirmar <nome> <valor>*):');
        for (const it of confirmar) partes.push(`• ${it.descricao} — estimei ${fmtAviso(it.valor)}`);
      }
      // Texto rico (Z-API / dentro da janela). Fora da janela vira o `core`
      // de uma linha só (template da Meta não aceita quebra de linha no param).
      if (confirmar.length) {
        const exC = confirmar[0];
        const exVal = exC.valor ? Number(exC.valor).toFixed(2).replace('.', ',') : '1890,54';
        partes.push('', `_Ex.: *confirmar ${exC.descricao.toLowerCase()} ${exVal}* — ou edite direto nas suas transações no painel._ 😉`);
      }
      const txt = `🔁 *Recorrências de hoje*\n\n${partes.join('\n')}`;

      // LISTA dos itens (SEM instrução) — vira o {{1}} do template dedicado
      // (a instrução de confirmar já está no CORPO FIXO do template).
      const listaSegs = [];
      if (lancados.length) listaSegs.push(`✅ Lancei: ${lancados.map(it => `${it.descricao} ${fmtAviso(it.valor)}`).join(', ')}`);
      if (aguardando.length) listaSegs.push(`🔗 Vence hoje (valor final vem do banco): ${aguardando.map(it => `${it.descricao} (cerca de ${fmtAviso(it.valor)})`).join(', ')}`);
      if (soLembrete.length) listaSegs.push(`🔔 Vence hoje (não lancei): ${soLembrete.map(it => `${it.descricao} ${fmtAviso(it.valor)}`).join(', ')}`);
      if (confirmar.length) listaSegs.push(`💡 A confirmar o valor: ${confirmar.map(it => `${it.descricao} (estimei ${fmtAviso(it.valor)})`).join(', ')}`);
      const listaParam = listaSegs.join('. ');

      // `core` (fallback lembretes_gerais, linha única) — lista + a instrução de
      // confirmar, porque esse template genérico não tem corpo fixo.
      let core = `🔁 Recorrências de hoje. ${listaParam}.`;
      if (confirmar.length) {
        const ex = confirmar[0];
        const exVal = ex.valor ? Number(ex.valor).toFixed(2).replace('.', ',') : '1890,54';
        core += ` Responda "confirmar <nome> <valor>" (ex: confirmar ${ex.descricao.toLowerCase()} ${exVal}) — ou edite nas suas transações no painel.`;
      }

      // Com algo a confirmar, tenta o template dedicado `recorrencias_hoje`
      // (texto fixo bonito + botão "Abrir transações"); {{1}} = só a LISTA. Se
      // ainda não foi aprovado na Meta, o envio falha e caímos no `lembretes_gerais`
      // (core). Assim dá pra subir antes da aprovação e ele "liga" ao aprovar.
      // Um item POR LINHA via `agente_lista_N`. O `recorrencias_hoje` saiu:
      // ele só existia porque o modelo genérico não tinha onde encaixar a
      // lista, e a instrução de confirmar valor cabe no próprio item.
      const itensRec = [
        ...lancados.map((it) => `✅ ${it.descricao} — ${fmtAviso(it.valor)} (já lancei)`),
        ...aguardando.map((it) => `🔗 ${it.descricao} — cerca de ${fmtAviso(it.valor)} (o banco confirma)`),
        ...soLembrete.map((it) => `🔔 ${it.descricao} — ${fmtAviso(it.valor)}`),
        ...confirmar.map((it) => `💡 ${it.descricao} — estimei ${fmtAviso(it.valor)}, responda "confirmar ${it.descricao.toLowerCase()} <valor>"`),
      ];
      await lembrete(phone, txt, core, {
        id: 'sardinha', aviso: 'recorrencias', seed: phone,
        lista: { assunto: 'Contas fixas de hoje', itens: itensRec },
      });
    }
  }

  // Alerta de limite pelos lançamentos que o cron acabou de fazer. Em background
  // e tolerante: aviso é efeito colateral e não pode derrubar o resto do cron.
  // A dedup do próprio serviço (`alerta_enviado`) garante um aviso por mês.
  for (const gid of gruposComLancamento) {
    try { require('../services/limites').verificarLimiteEmBackground(gid, null); }
    catch (e) { console.warn('[cron] alerta de limite:', e.message); }
  }

  // ── 1B. LEMBRETES ───────────────────────────────────────────────
  const { data: lembretes } = await supabase
    .from('lembretes')
    .select('*')
    .eq('ativo', true)
    .eq('enviado', false)
    .lte('data_vencimento', fimHoje.toISOString());

  for (const lem of lembretes || []) {
    const phone = await phoneDoUser(lem.criado_por, lem.grupo_id);
    const fmtLem = await fmtDoGrupo(lem.grupo_id);
    if (phone && await avisosLigados(lem.criado_por)) {
      const txt =
        `🔔 *LEMBRETE:*\n` +
        `${lem.tipo === 'pagar' ? '💸 Pagar' : '💰 Receber'} *${lem.descricao}*\n` +
        `Valor: ${fmtLem(lem.valor || 0)}\n` +
        `Vencimento: ${new Date(lem.data_vencimento).toLocaleDateString('pt-BR')}`;
      const core =
        `${lem.tipo === 'pagar' ? '💸 Pagar' : '💰 Receber'} *${lem.descricao}* — ${fmtLem(lem.valor || 0)}\n` +
        `Vencimento: ${new Date(lem.data_vencimento).toLocaleDateString('pt-BR')}`;
      await lembrete(phone, txt, core, {
        id: 'sardinha', aviso: 'lembretes', seed: lem.id,
        // {{1}} assunto · {{2}} abertura · {{3}} item · {{4}} valor · {{5}} prazo · {{6}} ação
        campos: [
          'Lembrete',
          aberturaDe('sardinha', 'lembretes', lem.id),
          `${lem.tipo === 'pagar' ? '💸 Pagar' : '💰 Receber'} — ${lem.descricao}`,
          fmtLem(lem.valor || 0),
          `Vence em ${new Date(lem.data_vencimento).toLocaleDateString('pt-BR')}`,
          'Você me pediu pra avisar disso.',
        ],
      });
    }
    await supabase.from('lembretes').update({ enviado: true }).eq('id', lem.id);
  }

  // ── 1C. PARCELAS VENCENDO ───────────────────────────────────────
  const { data: parcelas } = await supabase
    .from('parcelas')
    .select('*')
    .eq('ativa', true)
    .lte('data_proxima_vencimento', fimHoje.toISOString());

  for (const p of parcelas || []) {
    if (p.parcelas_pagas >= p.total_parcelas) continue;
    const phone = await phoneDoUser(p.criado_por, p.grupo_id);
    const fmtParc = await fmtDoGrupo(p.grupo_id);
    if (phone && await avisosLigados(p.criado_por)) {
      const txt =
        `🔔 *PARCELA VENCE HOJE:*\n` +
        `📦 ${p.descricao} — ${p.parcelas_pagas + 1}/${p.total_parcelas}\n` +
        `💵 ${fmtParc(p.valor_parcela)} no cartão *${p.carteira}*\n\n` +
        `Para pagar: "pagar parcela da ${p.descricao}"`;
      const core =
        `📦 *Parcela vence hoje:* ${p.descricao} — ${p.parcelas_pagas + 1}/${p.total_parcelas}\n` +
        `💵 ${fmtParc(p.valor_parcela)} no cartão *${p.carteira}*\n` +
        `Pra pagar, responda: "pagar parcela da ${p.descricao}"`;
      await lembrete(phone, txt, core, {
        id: 'sardinha', aviso: 'parcelas', seed: p.id || p.descricao,
        campos: [
          'Parcela vencendo',
          aberturaDe('sardinha', 'parcelas', p.id || p.descricao),
          `${p.descricao} — parcela ${p.parcelas_pagas + 1} de ${p.total_parcelas} · cartão ${p.carteira}`,
          fmtParc(p.valor_parcela),
          'Vence hoje',
          `Pra pagar, responda: pagar parcela da ${p.descricao}`,
        ],
      });
    }
  }

  // ── 1D. FATURA DOS CARTÕES (fechamento + vencimento) ────────────
  // Por cartão: avisa quando fecha e quando vence, oferecendo pagar
  // (debita a conta escolhida e libera o limite). Ver processarFaturas.
  try {
    await processarFaturas();
  } catch (e) {
    console.warn('[jobs] processarFaturas falhou:', e.message);
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1F — A cada 15 min: lembretes de MEDICAMENTOS
// Verifica horários cadastrados e envia WhatsApp.
// Dedup em memória (lembretesMedHoje) — reseta à meia-noite.
// ─────────────────────────────────────────────────────────────────
const lembretesMedHoje = new Set();
let diaResetMed = ''; // preenchido no 1º tick com a data de São Paulo

// A CADA MINUTO (não */15): remédio é horário-crítico, o usuário espera o aviso
// no minuto exato que cadastrou. Os outros lembretes (hábitos/briefing) toleram
// ±15 min; este não. Query leve (filtrada por ativo+lembrete_ativo) → ok rodar
// de minuto em minuto.
cron.schedule('* * * * *', async () => {
  // ⚠️ Fuso de São Paulo, NÃO o do servidor (Render roda em UTC). Usar
  // agora.getHours() disparava o remédio 3h adiantado — um remédio das 16:00
  // caía às 16:00 UTC = 13:00 em SP, e o usuário nunca recebia no horário.
  // Mesma correção já aplicada aos outros crons (hábitos, briefing, etc.).
  const sp = agoraSP();
  if (sp.dataStr !== diaResetMed) {
    lembretesMedHoje.clear();
    diaResetMed = sp.dataStr;
  }
  const diaSemana = sp.diaSemana;   // 1=seg ... 7=dom (fuso SP)
  const minutosAgora = sp.minutos;

  const { data: meds } = await supabase
    .from('medicamentos')
    .select('id, grupo_id, user_id, nome, dosagem, horarios, dias_semana, estoque_atual, estoque_alerta, lembrete_ativo, created_at')
    .eq('ativo', true)
    .eq('lembrete_ativo', true);

  for (const med of meds || []) {
    if (!med.dias_semana?.includes(diaSemana)) continue;
    if (!med.horarios?.length) continue;

    for (const h of med.horarios) {
      const [hh, mm] = String(h).split(':').map(Number);
      const minHorario = hh * 60 + mm;
      const diff = minutosAgora - minHorario;
      // Janela de 2 min: dispara no minuto EXATO do horário; o +1 é resiliência
      // se o tick do minuto certo tiver sido perdido (restart/carga). A dedup
      // (lembretesMedHoje) garante 1 envio só, então os 2 minutos não duplicam.
      if (diff < 0 || diff >= 2) continue;

      const key = `${med.id}|${h}|${sp.dataStr}`;
      if (lembretesMedHoje.has(key)) continue;

      const { data: user } = await supabase.from('users').select('phone').eq('id', med.user_id).single();
      if (!user?.phone) continue;
      if (!(await avisosLigados(med.user_id))) continue; // kill-switch

      const estoqueBaixo = med.estoque_atual != null && med.estoque_atual <= (med.estoque_alerta || 5);
      const estoqueAviso = estoqueBaixo ? `\n⚠️ Estoque baixo: ${med.estoque_atual} restantes` : '';

      // ⚠️ A SEMENTE PRECISA DO DIA. Ela era só `med.id` — constante — então
      // `hash(id) % 3` caía SEMPRE na mesma frase, e o lembrete chegava
      // idêntico todo santo dia. O comentário do sorteio dizia "evita repetir
      // no mesmo dia": era a intenção certa, faltava o dia na conta. Com a
      // data junto, varia entre dias e continua estável DENTRO do dia (os 2
      // minutos de janela não mudam o texto no meio).
      const semente = `${med.id}.${sp.dataStr}`;

      // ⚠️ DEPOIS DO PRIMEIRO DIA, A VOZ ENCURTA. Este é o único aviso da casa
      // que chega TODO dia no mesmo horário com o mesmo conteúdo: o texto que
      // apresenta o personagem na estreia vira parede de texto na terceira
      // semana, e parede de texto a pessoa desliga. Primeiro dia explica o
      // combinado; do segundo em diante é remédio, horário e um empurrão.
      //
      // Sai de `created_at` — sem coluna nova. Remédio cadastrado hoje ganha a
      // versão completa; o que já existe há meses já passou dessa fase.
      const criadoEm = String(med.created_at || '').slice(0, 10);
      const direto = !!criadoEm && criadoEm < sp.dataStr;

      const comoMarcar = med.estoque_atual != null
        ? `Assim que tomar, responda *tomei ${med.nome}* que eu marco no seu histórico e dou baixa no estoque.`
        : `Assim que tomar, responda *tomei ${med.nome}* que eu marco no seu histórico.`;

      const txt = direto
        ? `💊 *${med.nome}*${med.dosagem ? ` ${med.dosagem}` : ''}\n🕐 ${h}${estoqueAviso}\n\n${comoMarcar}`
        : `💊 *Hora de tomar ${med.nome}* ${med.dosagem || ''}\n${comoMarcar}${estoqueAviso}`;

      await lembrete(user.phone, txt,
        `💊 *${med.nome}* ${med.dosagem || ''} às ${h} — quando tomar, responda *tomei ${med.nome}*.${estoqueAviso}`,
        {
          id: 'dr-house', aviso: 'medicamentos', seed: semente, direto,
          // ⚠️ {{3}} carrega horário + estoque: o aviso de estoque é opcional
          // e não pode virar parâmetro próprio (vazio derruba o envio).
          campos: [
            aberturaDe('dr-house', 'medicamentos', semente, direto),
            `${med.nome}${med.dosagem ? ` ${med.dosagem}` : ''}`,
            `${h}${estoqueBaixo ? ` · ⚠️ estoque baixo: ${med.estoque_atual} restantes` : ''}`,
            `tomei ${med.nome}`,
          ],
        });
      lembretesMedHoje.add(key);
      console.log(`💊 Lembrete med enviado: ${med.nome} → ${user.phone}`);
    }
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1H — A cada 15 min: lembrete DIÁRIO de HÁBITOS (opt-in)
// Só lembra quem ativou no painel, no horário escolhido (fuso SP), e só
// se ainda houver hábitos pendentes hoje. Dedup persistido (à prova de
// restart) via users.habito_lembrete_ultimo.
// ─────────────────────────────────────────────────────────────────

// Hora/data/dia-da-semana atuais no fuso de São Paulo (o servidor pode
// estar em UTC; o horário escolhido pelo usuário é local).
function agoraSP() {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = (t) => partes.find((x) => x.type === t)?.value;
  const wd = { Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  let hh = parseInt(get('hour'), 10);
  if (hh === 24) hh = 0; // alguns ambientes retornam '24' à meia-noite
  const mm = parseInt(get('minute'), 10);
  return {
    diaSemana: wd[get('weekday')],
    dataStr: `${get('year')}-${get('month')}-${get('day')}`,
    minutos: hh * 60 + mm,
  };
}

cron.schedule('*/15 * * * *', async () => {
  const sp = agoraSP();

  const { data: usuarios } = await supabase.from('users')
    .select('id, phone, grupo_ativo, habito_lembrete_horario, habito_lembrete_ultimo')
    .eq('habito_lembrete_ativo', true)
    .not('habito_lembrete_horario', 'is', null);

  for (const u of usuarios || []) {
    if (!u.phone || !u.grupo_ativo) continue;
    if (u.habito_lembrete_ultimo === sp.dataStr) continue; // já processado hoje

    const [hh, mm] = String(u.habito_lembrete_horario).split(':').map(Number);
    if (isNaN(hh)) continue;
    if (sp.minutos < hh * 60 + mm) continue; // ainda não chegou o horário
    if (!(await avisosLigados(u.id))) continue; // kill-switch de avisos

    // Marca como processado ANTES de enviar — evita duplicar se reiniciar.
    await supabase.from('users').update({ habito_lembrete_ultimo: sp.dataStr }).eq('id', u.id);

    const { data: lista } = await supabase.from('habitos')
      .select('*').eq('user_id', u.id).eq('ativo', true);
    if (!lista?.length) continue;
    const { data: regs } = await supabase.from('registros_habito')
      .select('habito_id, concluido, data').eq('user_id', u.id).eq('data', sp.dataStr);
    // Uma falha ao ler o histórico pula só esta pessoa, não a fila inteira.
    const habitos = await hi.comHistorico(supabase, lista, sp.dataStr)
      .catch((e) => { console.error('[lembrete hábitos] histórico:', e.message); return []; });
    const doDia = habitos.filter((h) => hi.ehDoDia(h, hi.feitosDe(h, regs), sp.dataStr));
    if (!doDia.length) continue; // nada programado pra hoje

    const feitos = new Set((regs || []).filter(r => r.concluido).map(r => r.habito_id));
    const pendentes = doDia.filter(h => !feitos.has(h.id)).length;
    if (pendentes === 0) continue; // tudo feito — não precisa lembrar

    const txt =
      `🎯 *Lembrete de hábitos*\n\n` +
      `Você ainda tem *${pendentes}* hábito${pendentes === 1 ? '' : 's'} pra marcar hoje. Bora fechar o dia? 💪\n\n` +
      `Responda *fiz todos* que eu marco todos de uma vez — ou abra o painel:\n` +
      `🌐 https://www.forsora.com/grow/habitos`;
    // QUAIS faltam, não só quantos — o dado já estava na consulta e não era usado.
    const nomesPendentes = doDia.filter((h) => !feitos.has(h.id))
      .map((h) => h.nome).filter(Boolean).slice(0, 8).join(' · ');
    await lembrete(u.phone, txt,
      `🎯 Você ainda tem *${pendentes}* hábito${pendentes === 1 ? '' : 's'} pra marcar hoje. Bora fechar o dia? 💪 Responda *fiz todos* que eu marco tudo.`,
      {
        id: 'loki', aviso: 'habitos', seed: u.id,
        // {{1}} abertura · {{2}} quantidade · {{3}} quais são
        campos: [
          aberturaDe('loki', 'habitos', u.id),
          `${pendentes} hábito${pendentes === 1 ? '' : 's'}`,
          nomesPendentes || `${pendentes} pendente${pendentes === 1 ? '' : 's'}`,
        ],
      });
    console.log(`🎯 Lembrete de hábitos → ${u.phone} (${pendentes} pendentes)`);
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1Q — A cada 15 min: lembrete DIÁRIO de TAREFAS em aberto (opt-in)
//
// Pedido do cliente que relatou não receber avisos (01/10/2026): "duas
// condições seriam interessantes: uma com lembrete diário e outra quando o
// prazo estiver chegando" — e ele mesmo notou que a segunda já existe nos
// compromissos. Nenhum cron tocava a tabela `tarefas` até aqui.
//
// Cópia fiel do JOB 1H (hábitos): mesmo opt-in, mesmo horário em SP, mesma
// dedup persistida e o mesmo kill-switch. O que entra na lista e em que ordem
// mora em `services/lembreteTarefas.js`, com eval.
//
// ⚠️ TOLERANTE À MIGRATION 177. Sem as colunas, o `select` devolve erro e o
// job simplesmente não faz nada — nunca derruba os outros crons do mesmo
// processo. É a lição do `getUser` do Grow.
//
// ⚠️ NÃO SUPRIME NADA por causa do briefing matinal. Quem liga os dois pode
// ver uma tarefa de hoje duas vezes, em horários diferentes e com propósitos
// diferentes ("o que acontece hoje" × "o que está em aberto"). Suprimir sem
// conferir cobertura é exatamente o bug que acabamos de corrigir nos
// compromissos; repetir o padrão aqui seria criar o mesmo defeito de novo.
// ─────────────────────────────────────────────────────────────────
const { tarefasDoLembrete, textoDoLembrete, resumoCurto } = require('../services/lembreteTarefas');

cron.schedule('*/15 * * * *', async () => {
  const sp = agoraSP();

  let usuarios = null;
  try {
    const { data, error } = await supabase.from('users')
      .select('id, phone, grupo_ativo, tarefa_lembrete_horario, tarefa_lembrete_ultimo')
      .eq('tarefa_lembrete_ativo', true)
      .not('tarefa_lembrete_horario', 'is', null);
    if (error) return;      // migration 177 pendente — segue a vida
    usuarios = data;
  } catch { return; }

  for (const u of usuarios || []) {
    if (!u.phone) continue;
    if (u.tarefa_lembrete_ultimo === sp.dataStr) continue; // já processado hoje

    const [hh, mm] = String(u.tarefa_lembrete_horario).split(':').map(Number);
    if (isNaN(hh)) continue;
    if (sp.minutos < hh * 60 + mm) continue; // ainda não chegou o horário
    if (!(await avisosLigados(u.id))) continue; // kill-switch de avisos

    // Marca ANTES de enviar — evita duplicar se o processo reiniciar.
    await supabase.from('users').update({ tarefa_lembrete_ultimo: sp.dataStr }).eq('id', u.id);

    // ⚠️ `user_id`, nunca `grupo_id`: tarefa é privada mesmo em gestão
    // compartilhada (ver "Privacidade do Grow em grupos" no CLAUDE.md).
    const { data: tarefas } = await require('../services/tarefaHora').lerComHora(
      (colunas) => supabase.from('tarefas').select(colunas).eq('user_id', u.id).eq('concluida', false),
      'id, titulo, concluida, data_vencimento, prioridade, created_at');

    const resumo = tarefasDoLembrete({ tarefas: tarefas || [], hojeStr: sp.dataStr });
    if (resumo.total === 0) continue; // nada em aberto — não enche o saco

    // ⚠️ Literal, como o JOB 1H logo acima. `APP_URL_RESUMO` só é declarado
    // mais adiante no arquivo: usá-lo aqui compila, carrega e só estoura
    // (ReferenceError, zona morta do `const`) quando o cron de fato dispara —
    // ou seja, em produção, com o aviso de alguém sumindo.
    const url = 'https://www.forsora.com/grow/tarefas';
    await lembrete(u.phone, textoDoLembrete(resumo, url), resumoCurto(resumo), {
      id: 'loki', aviso: 'tarefas', seed: u.id,
      // Sem template dedicado pra `loki.tarefas`, a cadeia cai no
      // `lembretes_gerais` — que é o modelo que garante a entrega fora da
      // janela de 24h. Conferido: `templateDoAviso` devolve null e nada quebra.
      lista: { assunto: 'Suas tarefas em aberto', itens: resumo.itens.map((t) => `${t.titulo}${t.situacao ? ` — ${t.situacao}` : ''}`) },
    });
    console.log(`✅ Lembrete de tarefas → ${u.phone} (${resumo.total} em aberto)`);
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1R — Todo dia às 10:00 (SP): CONEXÃO DE BANCO ALÉM DO DIREITO
//
// Medido em 02/10/2026: 9 contas usando 16 conexões de Open Finance além do que
// o plano cobre — 5 delas VITALÍCIAS (franquia zero por decisão) e 4 `inativo`.
// Cada conexão é mensalidade nossa no agregador, sem receita do outro lado.
//
// ⚠️ A CAUSA É ESTRUTURAL: a franquia só era checada ao CONECTAR. Cancelar a
// assinatura da conexão avulsa zera `of_conexoes_pagas` e cair pra `inativo`
// zera a franquia — e as conexões seguiam vivas. Nada reavaliava.
//
// A regra (decisão do dono): AVISAR E DAR 2 DIAS. Este job faz os dois passos:
// no 1º passe grava o marco e avisa; a partir de 48h, desliga o excedente.
//
// ⚠️ A ARITMÉTICA NÃO MORA AQUI. Quem decide estado, prazo e QUAL conexão sai é
// `services/excedenteConexoes` (com eval + mutação). Desligar o banco de um
// cliente é irreversível na prática — reconectar cria consentimento novo, que a
// Polp cobra —, então a decisão não podia ficar solta num cron.
//
// ⚠️ KILL SWITCH: `OF_EXCEDENTE_CORTAR=0` mantém o aviso e NÃO desliga nada.
// Serve pra rodar uma leva de avisos e conferir a reação antes de cortar.
//
// ⚠️ TOLERANTE À MIGRATION 179. Sem as colunas o `select` erra e o job não faz
// nada — nunca derruba os outros crons do mesmo processo.
// ─────────────────────────────────────────────────────────────────
const { estadoExcedente, PRAZO_HORAS } = require('../services/excedenteConexoes');
const { acessoOpenFinance } = require('../config/openFinanceAccess');
const { desconectarConexao } = require('../services/desconectarConexao');

const CORTAR_EXCEDENTE = process.env.OF_EXCEDENTE_CORTAR !== '0';

cron.schedule('*/15 * * * *', async () => {
  const sp = agoraSP();
  if (sp.minutos < 10 * 60 || sp.minutos >= 10 * 60 + 15) return;   // ~10:00 em SP

  // ── ESTÁGIO 1: AVISO PRÉVIO (migration 183) ──────────────────────────────
  //
  // ⚠️ É O ÚNICO AVISO QUE CHEGA A TEMPO. Quem cancelou a assinatura da conexão
  // ainda tem o período pago correndo — e é só nesse intervalo que dá pra
  // reativar sem perder nada. Depois que o período acaba, a pessoa já está no
  // prazo de 72h e qualquer aviso soa como cobrança.
  //
  // ⚠️ TOLERANTE À 183: sem as colunas o select erra, o bloco sai, e o fluxo
  // cai direto no estágio 2 — que é o comportamento de antes desta mudança.
  try {
    const { data: aVencer, error: erroVencer } = await supabase.from('users')
      .select('id, email, phone, of_assinatura_fim, of_fim_avisado_em')
      .not('of_assinatura_fim', 'is', null);
    if (!erroVencer) {
      for (const u of aVencer || []) {
        if (!u.phone) continue;
        const fim = Date.parse(u.of_assinatura_fim);
        if (!Number.isFinite(fim)) continue;
        const diasPraAcabar = Math.ceil((fim - Date.now()) / 86400000);
        // A janela é de 1 a 3 dias: antes disso é cedo (ela pode reativar e o
        // aviso vira ruído), e depois o período já acabou — aí quem fala é o
        // estágio 2.
        if (diasPraAcabar > 3 || diasPraAcabar < 1) continue;
        if (String(u.of_fim_avisado_em || '').slice(0, 10) === sp.dataStr) continue;
        if (!(await avisosLigados(u.id, { mesmoSemPlano: true }))) continue;

        // ⚠️ SÓ QUEM VAI PERDER O BANCO. Quem não tem nenhum conectado, ou tem
        // todos cobertos pela franquia do plano (assinou o Premium e cancelou a
        // avulsa), receberia "a Sora para de buscar seus lançamentos" sem ser
        // verdade. Contagem que falhou não cala o aviso.
        const { count: bancos, error: erroBancos } = await supabase.from('of_conexoes')
          .select('id', { count: 'exact', head: true }).eq('user_id', u.id);
        if (!erroBancos && bancos <= ((await acessoOpenFinance(u.id)).franquia || 0)) continue;

        // Marca ANTES de enviar — à prova de restart, igual ao resto do job.
        await supabase.from('users')
          .update({ of_fim_avisado_em: new Date().toISOString() }).eq('id', u.id);

        const quando = diasPraAcabar === 1 ? 'amanhã' : `em ${diasPraAcabar} dias`;
        const texto = [
          'Oi! Um aviso sobre a conexão do seu banco na Sora.',
          '',
          `Sua assinatura da conexão de Open Finance termina ${quando}.`,
          '',
          'Quando ela acabar, a Sora para de buscar seus lançamentos e saldos automaticamente — mas nada se perde: todo o histórico já importado continua aí, e você segue lançando normalmente.',
          '',
          'Se quiser manter a atualização automática, é só reativar por R$ 6/mês:',
          'https://www.forsora.com/open-finance',
        ].join('\n');
        const core = `Sua conexão de banco na Sora termina ${quando}. Pra manter a atualização automática, reative em forsora.com/open-finance (R$ 6/mês).`;
        await lembrete(u.phone, texto, core);
        console.log(`📅 OF fim de assinatura avisado: ${u.email || u.id} — termina em ${diasPraAcabar}d`);
      }
    }
  } catch (e) {
    // Sem a 183 (ou falha de leitura) o aviso prévio simplesmente não acontece.
    console.warn('[of/aviso-previo]', e.message);
  }


  // Só quem TEM conexão. Varrer `users` inteiro custaria uma ida por usuário
  // sem necessidade — o custo do Supabase é número de requisição (CLAUDE.md).
  let conexoes = null;
  try {
    const { data, error } = await supabase.from('of_conexoes')
      .select('id, user_id, grupo_id, provider, external_id, instituicao, status, ultima_sync, created_at');
    if (error) return;
    conexoes = data;
  } catch { return; }
  if (!conexoes || !conexoes.length) return;

  // Agrupa por usuário — a franquia é do PLANO DA PESSOA, nunca do grupo (é a
  // mesma razão pela qual `POST /conectar` conta por user_id: com dois grupos
  // a franquia era ganha de novo em cada um).
  const porUsuario = new Map();
  for (const c of conexoes) {
    if (!c.user_id) continue;      // legado sem dono: não se mexe no que não se sabe de quem é
    if (!porUsuario.has(c.user_id)) porUsuario.set(c.user_id, []);
    porUsuario.get(c.user_id).push(c);
  }

  for (const [userId, lista] of porUsuario) {
    try {
      // `acessoOpenFinance` já resolve allowlist, vitalício (franquia 0) e as
      // conexões pagas. Reimplementar aqui criaria a 3ª cópia da franquia.
      const acesso = await acessoOpenFinance(userId);
      const limite = Number.isFinite(acesso?.limite) ? acesso.limite : null;

      // Marco + dedup do aviso em leitura SEPARADA e tolerante (migration 179).
      let marco = null, avisadoEm = null, perfil = null;
      try {
        const { data, error } = await supabase.from('users')
          .select('phone, email, of_excedente_desde, of_excedente_avisado, of_assinatura_id, of_conexoes_pagas')
          .eq('id', userId).maybeSingle();
        if (error) continue;       // sem a 179 o job não age — nunca desliga às cegas
        perfil = data;
        marco = data?.of_excedente_desde || null;
        avisadoEm = data?.of_excedente_avisado || null;
      } catch { continue; }

      const r = estadoExcedente({ limite, conexoes: lista, excedenteDesde: marco });

      // Estado indefinido = não deu pra ler o direito. Não toca em nada.
      if (r.estado === 'indefinido') continue;

      // ── REGULARIZOU (ou nunca excedeu): limpa o marco ───────────────────────
      if (r.estado === 'ok') {
        if (marco) {
          await supabase.from('users')
            .update({ of_excedente_desde: null, of_excedente_avisado: null })
            .eq('id', userId);
          console.log(`✅ OF excedente regularizado: ${perfil?.email || userId} (${r.usando}/${r.limite})`);
        }
        continue;
      }

      // ── 1º PASSE: grava o marco ANTES de avisar ────────────────────────────
      //
      // ⚠️ Antes, não depois. Se o envio falhar ou o processo reiniciar, o
      // relógio já está correndo a partir de hoje — e o prazo que a tela mostra
      // é o mesmo que o corte vai usar. Gravando depois, uma falha de rede
      // reiniciaria o prazo todo dia e o aviso nunca venceria.
      if (!marco) {
        await supabase.from('users')
          .update({ of_excedente_desde: new Date().toISOString() })
          .eq('id', userId);
      }

      // ── AVISO (1x por dia) ────────────────────────────────────────────────
      const hojeAvisado = String(avisadoEm || '').slice(0, 10) === sp.dataStr;
      if (!hojeAvisado && perfil?.phone && (await avisosLigados(userId, { mesmoSemPlano: true }))) {
        await supabase.from('users')
          .update({ of_excedente_avisado: new Date().toISOString() })
          .eq('id', userId);

        const horas = marco ? r.horasRestantes : PRAZO_HORAS;
        const quantas = r.excedente === 1 ? '1 banco conectado' : `${r.excedente} bancos conectados`;
        const quando = horas >= 24 ? `${Math.floor(horas / 24)} dia${horas >= 48 ? 's' : ''}` : `${horas}h`;
        // ⚠️ CARTÃO RECUSADO NÃO É "ALÉM DO PLANO" (thicoroe e Tatiane, 29/12/2026).
        // A renovação mensal da conexão extra falhou: o webhook zera
        // `of_conexoes_pagas`, mas a assinatura continua (`of_assinatura_id`) e o
        // Stripe ainda tenta de novo. O texto antigo mandava "contratar a conexão
        // extra" a quem JÁ contratou — e o que resolve é trocar o cartão. Mesmo
        // sinal que a aba Open Finance usa pra mostrar "Gerenciar cobrança".
        const pagamentoFalhou = !!perfil?.of_assinatura_id && !(Number(perfil?.of_conexoes_pagas) > 0);
        const desligada = r.excedente === 1 ? 'a conexão será desligada' : 'as conexões serão desligadas';
        const texto = pagamentoFalhou ? [
          `Oi! Um aviso sobre o Open Finance da sua conta.`,
          '',
          `O pagamento da sua conexão de banco não passou.`,
          '',
          `Atualize o cartão em "Gerenciar cobrança" pra não perder a conexão. O histórico já importado continua na Sora.`,
          '',
          `Se nada mudar, em ${quando} ${desligada}.`,
          '',
          'https://www.forsora.com/open-finance',
        ].join('\n') : [
          `Oi! Um aviso sobre o Open Finance da sua conta.`,
          '',
          `Você tem ${quantas} além do que o seu plano cobre` +
            (r.limite === 0 ? ' (o seu plano não inclui conexão de banco).' : ` (ele inclui ${r.limite}).`),
          '',
          `Pra manter tudo como está, dá pra contratar a conexão extra por R$ 6/mês. Se preferir, desconecte um banco — o histórico já importado continua na Sora.`,
          '',
          `Se nada mudar, em ${quando} ${r.excedente === 1 ? 'a conexão excedente será desligada' : 'as conexões excedentes serão desligadas'}.`,
          '',
          'https://www.forsora.com/open-finance',
        ].join('\n');
        const core = pagamentoFalhou
          ? `Open Finance: o pagamento da sua conexão de banco não passou. Atualize o cartão em até ${quando} em forsora.com/open-finance, senão ${desligada}.`
          : `Open Finance: ${quantas} além do seu plano. Regularize em ${quando} ou ${desligada}. forsora.com/open-finance`;
        await lembrete(perfil.phone, texto, core);
        console.log(`⚠️ OF excedente avisado${pagamentoFalhou ? ' (cartão recusado)' : ''}: ${perfil?.email || userId} — ${r.usando}/${r.limite}, prazo ${r.prazo}`);
      }

      // ── CORTE, só depois do prazo ─────────────────────────────────────────
      // ⚠️ `estado !== vencido` e redundante com `!aDesligar.length` (o servico so
      // popula a lista quando vence) — a mutacao que o remove SOBREVIVE, por ser
      // equivalente. Fica escrito porque e a afirmacao da regra, e porque quem
      // mexer no servico depois nao fica com o corte dependendo de um detalhe
      // interno dele.
      if (r.estado !== 'vencido' || !r.aDesligar.length) continue;
      if (!CORTAR_EXCEDENTE) {
        console.log(`⏸️ OF excedente VENCIDO mas o corte está desligado (OF_EXCEDENTE_CORTAR=0): ${perfil?.email || userId}`);
        continue;
      }

      for (const c of r.aDesligar) {
        // `exigirRevogacao`: só apaga a linha se a Polp confirmar a revogação.
        // Apagar sem revogar perderia o rastro e a cobrança continuaria — que é
        // justamente o que este corte existe pra parar.
        const res = await desconectarConexao({ conexao: c, motivo: 'excedente', exigirRevogacao: true });
        if (res.ok) {
          console.log(`🔌 OF excedente DESLIGADO: ${perfil?.email || userId} — ${c.instituicao || c.external_id}`);
        } else {
          console.warn(`[of/excedente] revogação falhou (tenta amanhã): ${c.external_id} — ${res.erro}`);
        }
      }
    } catch (e) {
      // Um usuário com problema não pode parar a varredura dos outros.
      console.warn('[of/excedente] erro no usuário', userId, e.message);
    }
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1G-B — Versículo do dia da BÍBLIA (opt-in por WhatsApp)
// ~07:00 (fuso SP). Só quem ativou (biblia_versiculo_ativo). Dedup por data
// (biblia_versiculo_em). Reusa o template lembretes_gerais (sem template novo).
// ─────────────────────────────────────────────────────────────────
const { versiculoDoDia } = require('../data/biblia');

cron.schedule('*/15 * * * *', async () => {
  const sp = agoraSP();
  if (sp.minutos < 7 * 60) return; // só a partir das 07:00 SP

  const { data: usuarios } = await supabase.from('users')
    .select('id, phone')
    .eq('biblia_versiculo_ativo', true);

  for (const u of usuarios || []) {
    if (!u.phone) continue;
    // dedup do dia — tolerante caso a coluna não exista (migration 081).
    try {
      const { data } = await supabase.from('users').select('biblia_versiculo_em').eq('id', u.id).maybeSingle();
      if (data?.biblia_versiculo_em === sp.dataStr) continue;
    } catch { /* sem coluna → segue */ }
    if (!(await avisosLigados(u.id))) continue;

    await supabase.from('users').update({ biblia_versiculo_em: sp.dataStr }).eq('id', u.id);

    const v = versiculoDoDia();
    const txt = `📖 *Versículo do dia*\n\n_"${v.texto}"_\n\n*${v.ref}*\n\nUm bom dia na Palavra! 🙏\n_(Pra parar: *desativar versículo diário*.)_`;
    await lembrete(u.phone, txt, `📖 Versículo do dia — "${v.texto}" (${v.ref}) 🙏`);
    console.log(`📖 Versículo do dia → ${u.phone}`);
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1I — Todo dia às 09:00: lembretes de MANUTENÇÕES da casa (opt-in)
// Avisa quando a manutenção vence (próxima = última + frequência). Re-cutuca
// no máximo 1x por semana enquanto continuar pendente. Dedup persistido.
// ─────────────────────────────────────────────────────────────────
cron.schedule('0 9 * * *', async () => {
  console.log('🔧 Processando lembretes de manutenções...');
  const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
  const hojeStr = hoje.toISOString().slice(0, 10);

  const { data: mans } = await supabase.from('manutencoes')
    .select('id, grupo_id, user_id, nome, icone, frequencia_dias, ultima_data, lembrete_ultimo')
    .eq('lembrete_ativo', true);

  for (const m of mans || []) {
    let proxima;
    if (m.ultima_data) {
      proxima = new Date(m.ultima_data + 'T12:00:00');
      proxima.setDate(proxima.getDate() + (m.frequencia_dias || 90));
    } else {
      proxima = new Date(hoje); // nunca feita → já está na hora
    }
    proxima.setHours(0, 0, 0, 0);
    if (proxima > hoje) continue; // ainda não venceu

    // re-cutuca no máximo 1x por semana
    if (m.lembrete_ultimo) {
      const ult = new Date(m.lembrete_ultimo + 'T12:00:00');
      if (Math.round((hoje - ult) / 86400000) < 7) continue;
    }

    const phone = await phoneDoUser(m.user_id, m.grupo_id);
    if (!phone) continue;
    if (!(await avisosLigados(m.user_id))) continue; // kill-switch

    const diasAtraso = Math.round((hoje - proxima) / 86400000);
    const quando = diasAtraso <= 0 ? 'hoje' : `há ${diasAtraso} dia${diasAtraso === 1 ? '' : 's'}`;
    const txt =
      `🔧 *Manutenção: ${m.icone || ''} ${m.nome}*\n\n` +
      `${m.ultima_data ? `Tá na hora — venceu ${quando}.` : 'Você ainda não registrou essa manutenção.'}\n\n` +
      `Quando fizer, responda *fiz a manutenção ${m.nome}* que eu marco e reprogramo a próxima.`;
    await lembrete(phone, txt,
      `🔧 *Manutenção: ${m.icone || ''} ${m.nome}* — ${m.ultima_data ? `venceu ${quando}` : 'ainda não registrada'}. Quando fizer, responda *fiz a manutenção ${m.nome}*.`,
      {
        id: 'loki', aviso: 'manutencoes', seed: m.id,
        // {{1}} abertura · {{2}} o que é · {{3}} situação · {{4}} comando
        campos: [
          aberturaDe('loki', 'manutencoes', m.id),
          m.nome,
          m.ultima_data ? `Venceu ${quando}` : 'Ainda não registrada',
          `fiz a manutenção ${m.nome}`,
        ],
      });
    await supabase.from('manutencoes').update({ lembrete_ultimo: hojeStr }).eq('id', m.id);
    console.log(`🔧 Lembrete manutenção → ${phone}: ${m.nome}`);
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1J — A CADA MINUTO: lembretes de COMPROMISSOS da agenda (opt-in)
// Dispara no minuto certo respeitando a antecedência (na hora / 10min /
// 1h / 1 dia antes). Eventos "dia todo" (sem hora) usam 09:00 como base.
// Regra de tempo em `services/lembreteCompromisso.js`.
//
// ⚠️ A CADA MINUTO, NÃO DE 15 EM 15 (nov/2026). De 15 em 15, "10 min antes"
// de um compromisso das 19:00 saía às 19:00 — na hora do compromisso — e o
// cliente abria chamado às 18:54 dizendo que o aviso não veio. E o node-cron
// 4 PULA a rodada quando o relógio dispara 1 segundo atrasado (só executa no
// segundo :00): de 15 em 15, uma rodada pulada custava 15 minutos; agora, 1.
// A consulta é uma só por minuto e só busca o que ainda não foi avisado.
//
// ⚠️ RESERVA ATÔMICA: só envia quem conseguir virar `lembrete_enviado` de
// false pra true (`.eq('lembrete_enviado', false)` no UPDATE). Rodadas que se
// sobrepõem, ou duas instâncias do servidor no ar durante um deploy, não
// mandam o mesmo aviso duas vezes.
//
// ⚠️ FALHA PROVADA NÃO ENGOLE O AVISO. A marca era gravada ANTES de enviar e
// nunca desfeita: se a Meta recusasse o modelo, o lembrete sumia em silêncio.
// Agora, quando a Meta PROVA que nada saiu (`nadaSaiu`), a reserva é desfeita
// e o próximo minuto tenta de novo — até `MAX_TENTATIVAS_LEMBRETE`. Falha
// AMBÍGUA (timeout, 5xx) segue sem repetir: a mensagem pode ter saído, e
// duas iguais são pior do que o risco.
// ─────────────────────────────────────────────────────────────────
const { decidirLembrete, quandoTexto } = require('../services/lembreteCompromisso');
const MAX_TENTATIVAS_LEMBRETE = 3;
const tentativasLembrete = new Map(); // id → envios recusados (memória do processo)
const { proximaOcorrencia, somarDias: somarDiasComp } = require('../services/compromissoPeriodo');

// A MARCA do aviso, que garante um envio só. Compromisso comum: `lembrete_enviado`.
// Compromisso que SE REPETE (migration 213): `lembrete_proximo`, que pula pra
// próxima data — a troca só vale pra quem ainda encontra a data que leu.
function marcaDoLembrete(c, sp) {
  if (!c.repeticao) {
    return {
      reservar: () => supabase.from('compromissos').update({ lembrete_enviado: true })
        .eq('id', c.id).eq('lembrete_enviado', false).select('id'),
      devolver: () => supabase.from('compromissos').update({ lembrete_enviado: false }).eq('id', c.id),
    };
  }
  // Nunca volta no tempo: servidor parado ou avisos desligados por semanas não
  // viram uma fila de avisos velhos.
  const seguinte = somarDiasComp(c.data, 1);
  const proxima = proximaOcorrencia(c.repeticao, seguinte > sp.dataStr ? seguinte : sp.dataStr);
  return {
    reservar: () => supabase.from('compromissos').update({ lembrete_proximo: proxima })
      .eq('id', c.id).eq('lembrete_proximo', c.data).select('id'),
    devolver: () => {
      const q = supabase.from('compromissos').update({ lembrete_proximo: c.data }).eq('id', c.id);
      return proxima ? q.eq('lembrete_proximo', proxima) : q.is('lembrete_proximo', null);
    },
  };
}

async function avisarCompromisso(c, sp) {
  const decisao = decidirLembrete(c, sp);
  if (decisao === 'esperar') return 'esperar';
  const marca = marcaDoLembrete(c, sp);

  if (decisao === 'expirado') {
    // Passou mais de 1h do início sem aviso — tarde demais pra servir. Fica
    // no log, porque é o rastro de um aviso que a pessoa NÃO recebeu.
    await marca.reservar();
    console.warn(`📅 Lembrete compromisso EXPIRADO sem envio (${c.id}, ${c.data} ${c.hora || 'dia todo'})`);
    return 'expirado';
  }

  const phone = await phoneDoUser(c.user_id, c.grupo_id);
  if (!phone) return 'sem-telefone';
  if (!(await avisosLigados(c.user_id))) return 'avisos-desligados'; // kill-switch (não marca: reativa depois)

  // ⚠️ "Hoje" é responsabilidade do BRIEFING MATINAL (JOB 1K) só no caso
  // em que ele de fato disse a mesma coisa: compromisso de DIA TODO que já
  // existia quando o briefing saiu. Compromisso com hora SEMPRE avisa — a
  // Sora prometeu "🔔 Te aviso 1h antes" na confirmação. Histórico das duas
  // correções (30/09 e 01/10) em `services/briefingCobre.js`.
  const ehHoje = String(c.data).slice(0, 10) === sp.dataStr;
  const suprimir = ehHoje && await briefingCobriuCompromisso(c.user_id, c.created_at, sp.dataStr, c.hora, c.lembrete_antecedencia);

  // Reserva atômica — quem não conseguiu virar a marca não envia.
  const { data: pego, error: errPego } = await marca.reservar();
  if (errPego || !pego || !pego.length) return 'ja-reservado';
  if (suprimir) return 'coberto-pelo-briefing';

  const quando = quandoTexto(c, sp.dataStr);
  // Sempre numa linha só: no template da Meta, quebra de linha derruba o aviso.
  const desc = require('../services/anexosAgenda').resumoDescricao(c.descricao);
  const txt =
    `📅 *Lembrete de compromisso*\n\n` +
    `*${c.titulo}*\n🕐 ${quando}${c.local ? `\n📍 ${c.local}` : ''}${desc ? `\n📝 ${desc}` : ''}\n\n` +
    `Ver agenda: 🌐 https://www.forsora.com/grow/agenda`;

  let r;
  try {
    r = await lembreteDetalhado(phone, txt,
      `📅 *${c.titulo}* — ${quando}${c.local ? ` · 📍 ${c.local}` : ''}${desc ? ` · ${desc}` : ''}`,
      {
        id: 'loki', aviso: 'compromissos', seed: c.id,
        // ⚠️ {{3}} junta QUANDO + ONDE de propósito: o local é opcional, e
        // parâmetro vazio faz a Meta recusar a mensagem inteira.
        campos: [
          aberturaDe('loki', 'compromissos', c.id),
          c.titulo,
          `${quando.charAt(0).toUpperCase()}${quando.slice(1)}${c.local ? ` · ${c.local}` : ''}${desc ? ` · ${desc}` : ''}`,
        ],
      });
  } catch (e) {
    // Erro antes de qualquer envio (o envio em si não lança: devolve falha).
    console.error(`📅 Lembrete compromisso: erro ao montar (${c.id}):`, e.message);
    r = { ok: false, nadaSaiu: true };
  }

  if (r.ok) {
    tentativasLembrete.delete(c.id);
    console.log(`📅 Lembrete compromisso → ${phone}: ${c.titulo}`);
    return 'enviado';
  }
  if (r.nadaSaiu) {
    const n = (tentativasLembrete.get(c.id) || 0) + 1;
    tentativasLembrete.set(c.id, n);
    if (n < MAX_TENTATIVAS_LEMBRETE) {
      await marca.devolver();
      console.warn(`📅 Lembrete compromisso RECUSADO pela Meta (${c.id}) — tento de novo (${n}/${MAX_TENTATIVAS_LEMBRETE})`);
      return 'tentar-de-novo';
    }
    tentativasLembrete.delete(c.id);
    console.error(`📅 Lembrete compromisso DESISTI após ${n} recusas da Meta (${c.id})`);
    return 'desistiu';
  }
  console.warn(`📅 Lembrete compromisso: falha ambígua (${c.id}) — não repito pra não duplicar`);
  return 'falha-ambigua';
}

cron.schedule('* * * * *', async () => {
  const sp = agoraSP();

  // Só os de ontem/hoje/amanhã/depois com lembrete pendente (janela que cobre
  // o "1 dia antes" e a virada do dia em UTC).
  const ontem   = new Date(); ontem.setDate(ontem.getDate() - 1);
  const amanha2 = new Date(); amanha2.setDate(amanha2.getDate() + 2);

  // Os que SE REPETEM (213) vêm à parte, pela próxima data a avisar. Sem piso
  // de data: um que ficou pra trás é pego, expira e anda pra próxima.
  const { data: repetidos, error: errRep } = await supabase.from('compromissos')
    .select('id, grupo_id, user_id, titulo, descricao, hora, local, data, data_fim, intervalo_dias, lembrete_proximo, lembrete_antecedencia, created_at')
    .eq('lembrete_ativo', true).not('intervalo_dias', 'is', null)
    .lte('lembrete_proximo', amanha2.toISOString().slice(0, 10));

  let comuns = supabase.from('compromissos')
    // `created_at` entra aqui pra responder se o briefing de hoje chegou a
    // mencionar este compromisso — ver `services/briefingCobre.js`.
    .select('id, grupo_id, user_id, titulo, descricao, hora, local, data, lembrete_antecedencia, created_at')
    .eq('lembrete_ativo', true).eq('lembrete_enviado', false)
    .gte('data', ontem.toISOString().slice(0, 10))
    .lte('data', amanha2.toISOString().slice(0, 10));
  // Cinto e suspensório contra aviso em dobro. Só com a coluna no banco: sem a
  // 213 a consulta de cima falha e esta fica exatamente como sempre foi.
  if (!errRep) comuns = comuns.is('intervalo_dias', null);
  const { data: comps } = await comuns;

  const fila = [
    ...(comps || []),
    ...(errRep ? [] : repetidos || []).map((r) => ({ ...r, data: String(r.lembrete_proximo).slice(0, 10), repeticao: r })),
  ];
  for (const c of fila) {
    // ⚠️ Um compromisso com dado estranho não pode derrubar o aviso dos outros
    // da mesma rodada.
    try { await avisarCompromisso(c, sp); }
    catch (e) { console.error(`📅 Lembrete compromisso: erro em ${c.id}:`, e.message); }
  }
}, { noOverlap: true });

// ─────────────────────────────────────────────────────────────────
// JOB 1K — A cada 15 min: BRIEFING MATINAL da agenda (opt-in)
// No horário escolhido, manda uma mensagem com TUDO de hoje, agregado de
// todos os módulos (compromissos, consultas, contas/faturas, manutenções).
// Só envia se houver algo hoje. Dedup persistido via agenda_briefing_ultimo.
// ─────────────────────────────────────────────────────────────────
const { montarFeed } = require('../services/agendaFeed');
const { growShareCfg } = require('../services/growShare');
// Compromisso de vários dias: "Dia de campo (dia 2 de 2)" — services/compromissoPeriodo.js.
const sufixoDoPeriodo = (e) => (e.periodo ? require('../services/compromissoPeriodo').sufixoDoDia(e.periodo.dia, e.periodo.total, e.periodo.intervalo) : '')
  + (e.anos ? ` (${e.anos})` : ''); // aniversário: "Aniversário: Ana (faz 30 anos)"
const EMOJI_AGENDA = { aniversario: '🎂', compromisso: '📌', consulta: '🩺', recorrencia: '💰', divida: '💳', fatura: '💳', fechamento: '🧾', manutencao: '🔧' };

cron.schedule('*/15 * * * *', async () => {
  const sp = agoraSP();

  const { data: usuarios } = await supabase.from('users')
    .select('id, name, phone, grupo_ativo, agenda_briefing_horario, agenda_briefing_ultimo')
    .eq('agenda_briefing_ativo', true)
    .not('agenda_briefing_horario', 'is', null);

  for (const u of usuarios || []) {
    if (!u.phone || !u.grupo_ativo) continue;
    if (u.agenda_briefing_ultimo === sp.dataStr) continue; // já enviou hoje

    const [hh, mm] = String(u.agenda_briefing_horario).split(':').map(Number);
    if (isNaN(hh)) continue;
    if (sp.minutos < hh * 60 + mm) continue; // ainda não chegou o horário
    if (!(await avisosLigados(u.id))) continue; // kill-switch de avisos

    // Marca ANTES de enviar — evita duplicar em restart
    await supabase.from('users').update({ agenda_briefing_ultimo: sp.dataStr }).eq('id', u.id);

    const cfg = await growShareCfg(u.grupo_ativo);
    const eventos = await montarFeed(u.grupo_ativo, sp.dataStr, sp.dataStr, { userId: u.id, casaCompartilhada: cfg.casa, veiculosCompartilhados: cfg.veiculos, paraBriefing: true });
    if (!eventos.length) continue; // nada hoje — não enche o saco
    // Os valores do feed já vêm na moeda do grupo (services/agendaFeed).
    const fmtBrief = await fmtDoGrupo(u.grupo_ativo);

    eventos.sort((a, b) => (a.hora || '99:99').localeCompare(b.hora || '99:99'));
    const linhas = eventos.map(e => {
      const h = e.hora ? `*${e.hora}*` : '•';
      const val = e.valor != null ? ` (${fmtBrief(e.valor)})` : '';
      return `${EMOJI_AGENDA[e.source] || '•'} ${h} ${e.titulo}${sufixoDoPeriodo(e)}${val}`;
    });
    const dataFmt = new Date(sp.dataStr + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
    const txt =
      `Sua agenda de hoje (${dataFmt}):\n\n${linhas.join('\n')}\n\n` +
      `Tenha um ótimo dia! 💜`;
    // ⚠️ O param {{2}} do template é UMA LINHA — a Meta rejeita quebra de
    // linha ali (era por isso que o briefing não chegava). Fora da janela de
    // 24h só existe template, então NÃO dá pra separar os itens nesse envio:
    // é limite da API, não escolha nossa. Dentro da janela vai o `txt` acima,
    // com um item por linha.
    //
    // ⚠️ A versão inline é montada À PARTE, não é o join da lista vertical.
    // Lá o marcador de item faz sentido; em linha corrida ele vira ruído — a
    // pessoa recebia "📌 • Ir na agência · 🧾 • Fecha fatura". Aqui o
    // marcador some e a hora entra só quando existe.
    const resumo = oneLine(eventos.map((e) => {
      const h = e.hora ? `${e.hora} ` : '';
      const val = e.valor != null ? ` (${fmtBrief(e.valor)})` : '';
      return `${EMOJI_AGENDA[e.source] || '•'} ${h}${e.titulo}${sufixoDoPeriodo(e)}${val}`;
    }).join('  ·  ')).slice(0, 900);
    // O BRIEFING É DO LOKI — ele é o dono da agenda (compromissos, hábitos,
    // manutenções já são a voz dele). `falar()` veste o texto rico e o `core`
    // (fora da janela de 24h) na personalidade dele; `templateAgente('loki', …)`
    // manda a CARA dele no cabeçalho. Mesmo padrão do resumo semanal/mensal
    // (`falar('sora', …)` + `templateAgente('sora', …)`): sem AGENTES_TEMPLATE
    // ligado, ou sem `core`, cai pro `briefing_matinal` de sempre — nunca fica
    // mudo.
    // Um item POR LINHA via `agente_lista_N`. A versão em linha corrida
    // (`resumo`) vira a reserva no `briefing_matinal`, e o `lembretes_gerais`
    // fecha a cadeia — ver o helper `lembrete`.
    const itensLista = eventos.map((e) => {
      const h = e.hora ? `${e.hora} ` : '';
      const val = e.valor != null ? ` (${fmtBrief(e.valor)})` : '';
      return `${EMOJI_AGENDA[e.source] || '•'} ${h}${e.titulo}${sufixoDoPeriodo(e)}${val}`;
    });
    await lembrete(u.phone, txt, resumo, {
      id: 'loki', aviso: 'briefing', seed: u.id,
      lista: { assunto: `Sua agenda de hoje (${dataFmt})`, itens: itensLista },
      tplReserva: {
        name: 'briefing_matinal',
        params: [(u.name || 'tudo bem').split(' ')[0], resumo],
        opts: { headerImage: CAPA },
      },
    });
    console.log(`☀️ Briefing (Loki) → ${u.phone} (${eventos.length} itens)`);
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1G — Todo dia às 09:00: lembretes de CONSULTAS (24h antes)
// E retornos médicos próximos (7 dias)
// ─────────────────────────────────────────────────────────────────
cron.schedule('0 9 * * *', async () => {
  console.log('🩺 Processando lembretes de consultas...');
  const hoje = new Date();
  const amanha = new Date(hoje); amanha.setDate(amanha.getDate() + 1);
  const amanhaStr = amanha.toISOString().slice(0, 10);
  const em7d = new Date(hoje); em7d.setDate(em7d.getDate() + 7);
  const em7dStr = em7d.toISOString().slice(0, 10);

  // Consultas de amanhã com lembrete ativo
  const { data: consultas } = await supabase
    .from('consultas').select('id, grupo_id, user_id, profissional, especialidade, data, hora, local')
    .eq('status', 'agendada').eq('lembrete_ativo', true).eq('data', amanhaStr);

  for (const c of consultas || []) {
    const { data: user } = await supabase.from('users').select('phone').eq('id', c.user_id).single();
    if (!user?.phone) continue;
    if (!(await avisosLigados(c.user_id))) continue; // kill-switch
    const partes = [
      `📅 *Lembrete: consulta amanhã*`,
      ``,
      `🩺 ${c.especialidade || c.profissional || 'Consulta'}`,
    ];
    if (c.profissional && c.especialidade) partes.push(`👨‍⚕️ ${c.profissional}`);
    if (c.hora) partes.push(`⏰ ${c.hora.slice(0,5)}`);
    if (c.local) partes.push(`📍 ${c.local}`);
    const txt = partes.join('\n');
    await lembrete(user.phone, txt,
      `📅 *Consulta amanhã:* ${c.especialidade || c.profissional || 'Consulta'}${c.hora ? ` às ${c.hora.slice(0,5)}` : ''}${c.local ? ` · 📍 ${c.local}` : ''}`,
      {
        id: 'dr-house', aviso: 'consultas', seed: c.id,
        campos: [
          'Consulta amanhã',
          aberturaDe('dr-house', 'consultas', c.id),
          [c.especialidade, c.profissional].filter(Boolean).join(' — ') || 'Consulta',
          `Amanhã${c.hora ? ` às ${c.hora.slice(0, 5)}` : ''}${c.local ? ` · ${c.local}` : ''}`,
        ],
      });
  }

  // Retornos médicos pra próximos 7 dias (avisa só uma vez quando faltar exatamente 7d)
  const { data: retornos } = await supabase
    .from('consultas').select('id, user_id, especialidade, profissional, retorno_data')
    .not('retorno_data', 'is', null).eq('retorno_data', em7dStr);

  for (const r of retornos || []) {
    const { data: user } = await supabase.from('users').select('phone').eq('id', r.user_id).single();
    if (!user?.phone) continue;
    if (!(await avisosLigados(r.user_id))) continue; // kill-switch
    const txt = `📆 *Retorno em 7 dias*\n\nSeu retorno com ${r.especialidade || r.profissional || 'profissional'} é em uma semana.\nQuer agendar pelo painel?`;
    await lembrete(user.phone, txt,
      `📆 *Retorno em 7 dias:* seu retorno com ${r.especialidade || r.profissional || 'profissional'} é em uma semana. Quer agendar?`,
      {
        id: 'dr-house', aviso: 'consultas', seed: r.id,
        campos: [
          'Retorno em 7 dias',
          aberturaDe('dr-house', 'consultas', r.id),
          [r.especialidade, r.profissional].filter(Boolean).join(' — ') || 'Retorno',
          'Em uma semana — quer agendar?',
        ],
      });
  }
  console.log('✅ Lembretes de consultas processados.');
});

// ─────────────────────────────────────────────────────────────────
// JOB 1E — Todo dia às 09:00: lembretes de dívidas
// Avisa 3 dias antes, no dia, e quando atrasado
// ─────────────────────────────────────────────────────────────────
cron.schedule('0 9 * * *', async () => {
  console.log('🔔 Processando lembretes de dívidas...');
  const {
    proximoVencimento, ultimoPagamentoPorDivida, hojeSP,
    ocorrencia: ocorrenciaVenc, diffDias: diffDiasVenc, vencidaNoMes, statusDeAtraso,
  } = require('../services/vencimentoDivida');
  // Data no fuso SP: o Render roda em UTC e `toISOString()` às 21h no BR já
  // devolve o dia seguinte — o lembrete saía no dia errado.
  const hojeStr = hojeSP();

  // Busca todas as dívidas ativas com lembrete ligado e dia_vencimento definido
  const { data: dividas } = await supabase
    .from('dividas')
    .select('id, grupo_id, titulo, credor, valor_parcela, parcelas_total, parcelas_pagas, dia_vencimento, data_inicio, ultimo_lembrete_em, status, of_id, proximo_vencimento')
    .in('status', ['ativa', 'em_atraso'])
    .eq('lembretes_ativos', true)
    .not('dia_vencimento', 'is', null);

  // Último pagamento de cada dívida — sem isto o cron avisa "vence em 3 dias"
  // de uma parcela que o usuário JÁ pagou (era o caso de 16 dívidas de um
  // cliente que quitou tudo no dia 07 e recebeu lembrete de todas).
  const ultimoPg = await ultimoPagamentoPorDivida((dividas || []).map((d) => d.id));

  for (const d of dividas || []) {
    // ── O SELO "EM ATRASO" ANDA NOS DOIS SENTIDOS ─────────────────────────
    // Antes o cron só MARCAVA (e só nos dias de aviso); nada desmarcava — a
    // dívida mudada do dia 15 pro 20 seguia "EM ATRASO". Agora o status é
    // recalculado a cada passada pela regra única (`vencidaNoMes`) e só é
    // gravado quando muda. ⚠️ Dívida do Open Finance fica de fora: o status
    // dela vem do BANCO (polpCelcoinSync), e o cron não pode desmentir o sync.
    if (!d.of_id) {
      const novo = statusDeAtraso({ ...d, ultimo_pagamento: ultimoPg[d.id] || null }, hojeStr);
      if (novo && novo !== d.status) {
        try {
          await supabase.from('dividas').update({ status: novo }).eq('id', d.id).in('status', ['ativa', 'em_atraso']);
          d.status = novo;
        } catch { /* tolerante: tenta de novo na próxima passada */ }
      }
    }

    // Não envia duas vezes no mesmo dia
    if (d.ultimo_lembrete_em === hojeStr) continue;

    // Próximo vencimento pela regra única (services/vencimentoDivida.js): já
    // pula a parcela paga neste ciclo.
    const prox = proximoVencimento({ ...d, ultimo_pagamento: ultimoPg[d.id] || null }, hojeStr);
    if (!prox) continue;
    const diffDias = prox.dias;

    // Janelas: 3 dias antes, no dia, ou atrasada (>=1 dia depois do venc do mês passado)
    let mensagem = null;
    let dividaVenceHoje = false;
    // Campos do template `baleone_divida` — montados no MESMO ramo da mensagem
    // pra assunto, prazo e ação nunca discordarem do texto rico.
    // {{1}} assunto · {{2}} abertura · {{3}} dívida · {{4}} parcela · {{5}} prazo · {{6}} ação
    let camposDivida = null;
    const tituloDivida = `${d.titulo}${d.credor ? ` (${d.credor})` : ''}`;
    const fmtDiv = await fmtDoGrupo(d.grupo_id);
    // ⚠️ Sem valor de parcela o parâmetro ficaria VAZIO e a Meta recusaria o
    // envio inteiro — por isso a frase de reserva, nunca string vazia.
    const parcelaDivida = d.valor_parcela ? fmtDiv(d.valor_parcela) : 'sem valor de parcela';
    const acaoDivida = `Pra pagar, responda: pagar divida ${d.titulo}${d.valor_parcela ? ` ${d.valor_parcela.toFixed(2)}` : ''}`;
    if (diffDias === 3) {
      mensagem = `🔔 *Lembrete de dívida*\n\n📌 *${d.titulo}*${d.credor ? ` (${d.credor})` : ''}\n💵 ${d.valor_parcela ? fmtDiv(d.valor_parcela) : ''}\n📅 Vence em *3 dias* (dia ${d.dia_vencimento})\n\nPara pagar: *pagar divida ${d.titulo} ${d.valor_parcela?.toFixed(2) || ''}*\nPra parar de receber: *cancelar lembrete divida ${d.titulo}*`;
      camposDivida = [
        'Dívida vence em 3 dias',
        aberturaDe('don-baleone', 'dividas', d.id),
        tituloDivida, parcelaDivida,
        `Vence dia ${d.dia_vencimento} — daqui a 3 dias`,
        acaoDivida,
      ];
    } else if (diffDias === 0) {
      dividaVenceHoje = true; // o "vence hoje" é do briefing; aqui só se briefing off (ver abaixo)
      mensagem = `🚨 *VENCE HOJE*\n\n📌 *${d.titulo}*${d.credor ? ` (${d.credor})` : ''}\n💵 ${d.valor_parcela ? fmtDiv(d.valor_parcela) : 'sem valor de parcela'}\n\nNão esqueça! Para pagar: *pagar divida ${d.titulo} ${d.valor_parcela?.toFixed(2) || ''}*`;
      camposDivida = [
        'Dívida vence hoje',
        aberturaDe('don-baleone', 'dividas', d.id),
        tituloDivida, parcelaDivida,
        `Vence hoje (dia ${d.dia_vencimento})`,
        acaoDivida,
      ];
    } else {
      // Atrasada: o vencimento DESTE mês já passou e não houve pagamento desde
      // então. Mesma aritmética do resto (clampa mês curto) e o pagamento sai
      // do mapa já carregado — antes era uma query por dívida.
      const { Y, M } = { Y: +hojeStr.slice(0, 4), M: +hojeStr.slice(5, 7) - 1 };
      const vencEsteMes = ocorrenciaVenc(Y, M, d.dia_vencimento);
      const diasAtraso = diffDiasVenc(vencEsteMes, hojeStr);
      if (diasAtraso > 0 && diasAtraso <= 30) {
        // ⚠️ Era `!pago || pago < vencEsteMes`: quem pagou ADIANTADO (dia 7 a
        // parcela do dia 10) levava "DÍVIDA EM ATRASO" no dia 11. A regra
        // única conta o pagamento pela parcela que ele quitou.
        if (vencidaNoMes({ ...d, ultimo_pagamento: ultimoPg[d.id] || null }, hojeStr)) {
          // Avisa só uma vez por semana
          if (diasAtraso === 1 || diasAtraso === 7 || diasAtraso === 15 || diasAtraso === 30) {
            mensagem = `⚠️ *DÍVIDA EM ATRASO*\n\n📌 *${d.titulo}*\n📅 Vencimento era dia ${d.dia_vencimento} (${diasAtraso} dia${diasAtraso > 1 ? 's' : ''} atrás)\n💵 ${d.valor_parcela ? fmtDiv(d.valor_parcela) : ''}\n\nO atraso costuma vir com juros — quanto antes melhor.`;
            camposDivida = [
              'Dívida em atraso',
              aberturaDe('don-baleone', 'dividas', d.id),
              tituloDivida, parcelaDivida,
              `Venceu dia ${d.dia_vencimento} — há ${diasAtraso} dia${diasAtraso > 1 ? 's' : ''}`,
              acaoDivida,
            ];
          }
        }
      }
    }

    if (!mensagem) continue;

    // ⚠️ TODOS OS MEMBROS, não só o dono — a dívida é do GRUPO, e o parceiro
    // também precisa saber que ela vence. Cada um decide por si: os toggles
    // (`lembretes_dividas`, kill-switch, briefing) são checados POR PESSOA,
    // então quem desligou continua sem receber.
    const membros = await membrosDoGrupo(d.grupo_id);
    let enviou = false;
    for (const m of membros) {
      if (m.lembretes_dividas === false) continue;
      if (!(await avisosLigados(m.id))) continue; // kill-switch
      // "Vence hoje" é do briefing matinal — se ligado, não duplica aqui (só
      // antecedência de 3 dias e atraso seguem no cron). Briefing off → manda.
      if (dividaVenceHoje && await briefingLigado(m.id)) continue;
      await lembrete(m.phone, mensagem, null, {
        id: 'don-baleone', aviso: 'dividas', seed: d.id,
        campos: camposDivida,
      });
      enviou = true;
    }
    // ⚠️ A marca de "já avisei hoje" é da DÍVIDA, não da pessoa: só grava se
    // alguém recebeu. Gravar mesmo sem envio (todos com aviso desligado)
    // queimaria o lembrete do dia pra quem ligasse o toggle depois.
    if (!enviou) continue;
    await supabase.from('dividas').update({ ultimo_lembrete_em: hojeStr }).eq('id', d.id);
  }
  console.log('✅ Lembretes de dívidas processados.');
});

// ─────────────────────────────────────────────────────────────────
// JOB 1L — Todo dia: AVISO de fatura ATRASADA do cartão MANUAL.
//
// ⚠️ NÃO ROLA MAIS NADA SOZINHO (nov/2026, decisão do dono). Antes, 24h depois
// do aviso o saldo era empurrado pra fatura seguinte automaticamente — e a
// fatura vencida sumia da tela como se tivesse sido paga (relato do Fábio,
// 16/11). Agora ela fica ATRASADA no painel até ser paga, e passar pra frente
// é escolha da pessoa: botão no card (com ou sem juros) ou "passar" aqui.
//
// ⚠️ E O JOB QUEBRAVA DESDE 10/08/2026: `notificarDono` lia `row`, que só
// existia dentro do laço → ReferenceError depois de gravar e antes de avisar.
// O laço abortava: um aviso NÃO enviado e um rollover SILENCIOSO por dia (100
// faturas em 3 meses). O `seed` agora é parâmetro, e cada cartão tem o seu
// try — um cartão com problema não derruba os outros.
//
// A linha `fatura_rollover` 'aguardando' é só a marca de "já avisei" (dedup).
// Só cartões MANUAIS (Open Finance traz a fatura do banco). Migration 096.
// ─────────────────────────────────────────────────────────────────
const faturaRoll = require('../services/faturaRollover');
const { textoAvisoAtraso, diasEntre: diasEntreAtraso } = require('../services/faturaAtrasada');
const { statusDoManual } = require('../services/faturaVista');
const { venceuComOBanco } = require('../services/soltarCarteira');
const DIAS_AVISO_ATRASO = 3;
cron.schedule('0 9 * * *', async () => {
  console.log('💳 Processando aviso de fatura atrasada...');
  const { competenciaAtual, cicloPorCompetencia, competenciaVizinha, hojeSP } = require('../services/cicloFatura');
  const hojeStr = hojeSP();

  // `core` = resumo em 1 linha pro {{1}} do template lembretes_gerais (fora da
  // janela de 24h). `texto` = versão rica usada dentro da janela.
  const notificarDono = async (grupoId, texto, pendenteCtx, core, seed) => {
    const { data: grupo } = await supabase.from('grupos').select('dono_id').eq('id', grupoId).maybeSingle();
    if (!grupo?.dono_id) return;
    const { data: user } = await supabase.from('users').select('phone').eq('id', grupo.dono_id).maybeSingle();
    if (!user?.phone) return;
    if (!(await avisosLigados(grupo.dono_id))) return;
    await lembrete(user.phone, texto, core, { id: 'sardinha', aviso: 'fatura', seed });
    if (pendenteCtx) {
      try { await criarPendente({ userId: grupo.dono_id, tipoPergunta: 'rolar_fatura', contexto: pendenteCtx, expiresInMin: 60 * 26 }); }
      catch { /* noop */ }
    }
  };

  let cartoes = [];
  try {
    const { data } = await supabase.from('wallets')
      .select('id, nome, grupo_id, dia_fechamento, dia_vencimento, ciclos_anteriores, fechamento_dia_proxima, of_conta_id, moeda, created_at')
      .eq('tipo', 'Crédito').not('dia_vencimento', 'is', null).is('of_conta_id', null);
    cartoes = data || [];
  } catch (e) { console.warn('[fatura atrasada] leitura dos cartões', e.message); return; }

  for (const c of cartoes) {
    try {
      // A fatura a avisar é a ANTERIOR à atual — a atual, por definição, ainda
      // não venceu (competenciaAtual = próximo vencimento ≥ hoje).
      const compVencida = competenciaVizinha(c, competenciaAtual(c, hojeStr), -1);
      const cicloVencido = cicloPorCompetencia(c, compVencida);
      if (cicloVencido.venc >= hojeStr) continue; // ainda não venceu
      // ⚠️ SÓ A QUE ACABOU DE VENCER. Com o job travado desde agosto, havia ~70
      // faturas vencidas há semanas sem aviso; consertar o job sem este corte
      // dispararia dezenas de WhatsApps de uma vez. O estoque antigo aparece
      // no painel como atrasada — o aviso é pra quem acabou de passar do dia.
      if (diasEntreAtraso(cicloVencido.venc, hojeStr) > DIAS_AVISO_ATRASO) continue;
      // ⚠️ FATURA QUE TERMINOU ANTES DE O CARTÃO EXISTIR NA SORA não é atraso:
      // é histórico que a pessoa lançou depois (relato do Antonio, 25/12/2026 —
      // cadastrou o cartão em 24/12 e recebeu "fatura vencida" da de 23/12).
      // A mesma parada de faturaAtrasada.faturasAtrasadas, que o painel usa.
      const criadoEm = c.created_at
        ? new Date(c.created_at).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }) : null;
      if (criadoEm && (cicloVencido.ultimo || cicloVencido.fim) < criadoEm) continue;

      // Já avisou (ou já foi passada pra frente)? Dedup pela unique.
      const { data: jaTem } = await supabase.from('fatura_rollover')
        .select('id').eq('cartao_id', c.id).eq('competencia', compVencida).maybeSingle();
      if (jaTem) continue;

      const st = await statusDoManual(c.grupo_id, c, compVencida);
      if (st.restante <= 0.01) continue;
      // Cartão solto do banco: o que venceu antes disso não é atraso. Lido à
      // parte (e só aqui) porque a coluna é da migration 229.
      const { data: corte } = await supabase.from('wallets').select('of_solto_em').eq('id', c.id).maybeSingle();
      if (venceuComOBanco(corte, cicloVencido.venc)) continue;

      const { data: grupo } = await supabase.from('grupos').select('dono_id').eq('id', c.grupo_id).maybeSingle();
      const { data: row, error } = await supabase.from('fatura_rollover').insert({
        grupo_id: c.grupo_id, user_id: grupo?.dono_id || null, cartao_id: c.id,
        competencia: compVencida, valor: st.restante, status: 'aguardando',
        avisado_em: new Date().toISOString(),
      }).select().single();
      if (error || !row) continue; // outra passada gravou primeiro — ela avisa

      const fmtRoll = (v) => brl(v, c.moeda || null);
      const { texto, core } = textoAvisoAtraso({
        cartaoNome: c.nome, competencia: compVencida, venc: cicloVencido.venc,
        pago: st.pago, restante: st.restante, fmt: fmtRoll,
      });
      await notificarDono(c.grupo_id, texto,
        { rollover_id: row.id, cartao_id: c.id, cartao_nome: c.nome, valor: st.restante },
        core, row.id);
    } catch (e) { console.warn(`[fatura atrasada] cartão ${c.id}:`, e.message); }
  }

  console.log('✅ Aviso de fatura atrasada processado.');
});

// ─────────────────────────────────────────────────────────────────
// JOB 2 — Todo dia 1º às 00:01: reseta alertas de limite
// ─────────────────────────────────────────────────────────────────
cron.schedule('1 0 1 * *', async () => {
  console.log('🔄 Resetando alertas de limite do mês anterior...');
  const mesAnterior = new Date();
  mesAnterior.setMonth(mesAnterior.getMonth() - 1);
  const mesRef = mesAnterior.toISOString().slice(0,7);

  await supabase.from('category_limits')
    .update({ alerta_enviado: false })
    .eq('mes_referencia', mesRef);

  console.log('✅ Alertas resetados.');
});

// ─────────────────────────────────────────────────────────────────
// JOB 3 — Todo dia às 03:00: atualiza preços via Yahoo Finance
// ─────────────────────────────────────────────────────────────────
cron.schedule('0 3 * * *', async () => {
  console.log('📈 Atualizando investimentos via Yahoo Finance...');

  const { data: invs } = await supabase
    .from('investimentos')
    .select('*')
    .not('ticker', 'is', null);

  let atualizados = 0;
  for (const inv of invs || []) {
    try {
      // validateResult:false → o Yahoo mudou campos e a lib rejeitava a
      // resposta por schema, derrubando a atualização de preços.
      // ⚠️ ESTE JOB ESTAVA 100% QUEBRADO — todo ticker, todo dia, falhando
      // ANTES de qualquer chamada de rede ("Call new YahooFinance() first").
      // Os preços de ações/FIIs dos clientes ficaram CONGELADOS o tempo
      // inteiro em que isso passou despercebido — nunca chegava no update.
      const { buscarCotacaoAcao, buscarDividendos, buscarCotacaoCripto } = require('../services/cotacoes');
      const { moedaBaseDoGrupo, taxasParaBase, fatorCotacaoParaBase } = require('../services/moeda');
      // ⚠️ CRIPTO TEM FONTE PRÓPRIA, e este cron não sabia disso: mandava
      // "bitcoin" pro `buscarCotacaoAcao`, que é bolsa. As 8 posições de cripto
      // da base só atualizavam quando alguém clicava no botão do painel (a ROTA
      // sempre teve o desvio; o cron, não).
      const cot = inv.tipo === 'Cripto'
        ? await buscarCotacaoCripto(String(inv.ticker).toLowerCase())
        : await buscarCotacaoAcao(inv.ticker);
      if (!cot || cot.precoAtual == null) throw new Error('cotação indisponível');
      // Moeda base do grupo (migration 168): a cotação, na moeda do ativo (a
      // Nasdaq cota em dólar), vira a moeda do grupo. Sem câmbio, não grava.
      const baseInv = await moedaBaseDoGrupo(inv.grupo_id);
      const fator = fatorCotacaoParaBase(cot.moeda, baseInv, await taxasParaBase([cot.moeda], baseInv));
      if (fator === null) throw new Error('câmbio para a moeda base indisponível');
      const precoAtual  = cot.precoAtual * fator;
      const novoValor   = precoAtual * inv.quantidade;

      // Busca dividendos desde a data de compra (por AÇÃO — multiplica pela
      // quantidade, igual o job fazia antes de quebrar).
      // ⚠️ COMEÇA DO QUE JÁ ESTÁ GRAVADO e só sobrescreve com leitura DE
      // VERDADE: `null` é "não consegui ler" (provedor fora), 0 é "não pagou".
      // Antes, `(porAcao || 0)` colapsava os dois e o provedor fora do ar
      // apagava o histórico de proventos. Cripto nem tem dividendo.
      let dividendos = inv.dividendos_acumulados || 0;
      if (inv.tipo !== 'Cripto') {
        try {
          const porAcao = await buscarDividendos(inv.ticker, inv.data_compra);
          if (porAcao != null) dividendos = porAcao * fator * inv.quantidade;
        } catch { /* mantém o que já estava */ }
      }

      const rentabilidade = inv.valor_aportado > 0
        ? ((novoValor + dividendos - inv.valor_aportado) / inv.valor_aportado)
        : 0;

      await supabase.from('investimentos').update({
        valor_atual:          novoValor,
        dividendos_acumulados: dividendos,
        rentabilidade,
        ultima_atualizacao:   new Date().toISOString()
      }).eq('id', inv.id);

      // Salva snapshot histórico
      await supabase.from('historico_investimentos').insert({
        grupo_id:        inv.grupo_id,
        investimento_id: inv.id,
        valor_atual:     novoValor
      });

      atualizados++;
      // Aguarda 1s entre requisições (rate limit do Yahoo)
      await new Promise(r => setTimeout(r, 1000));
    } catch (err) {
      console.error(`❌ Erro ao atualizar ${inv.ticker}:`, err.message);
    }
  }
  console.log(`✅ ${atualizados} investimentos atualizados.`);
});

// ─────────────────────────────────────────────────────────────────
// JOB 4a — 23:30 (UTC, 20:30 em SP): renda fixa manual a % do CDI/Selic rende
// pelas taxas do Banco Central (services/rendaFixaPosFixada.js). Antes da foto
// das 23:59, pra foto já sair com o valor do dia. O BC publica a taxa de um
// dia útil na manhã seguinte; o que faltar entra na próxima noite.
// ─────────────────────────────────────────────────────────────────
cron.schedule('30 23 * * *', async () => {
  try {
    const r = await require('../services/rendaFixaPosFixada').renderPosFixados({ supabase });
    console.log(`📈 Pós-fixados: ${r.atualizados} renderam, ${r.iniciados} começaram${r.falhas ? `, ${r.falhas} falharam` : ''}${r.pendente ? ' (migration 249 pendente)' : ''}.`);
  } catch (e) { console.error('[pos-fixado] job falhou:', e.message); }
});

// ─────────────────────────────────────────────────────────────────
// JOB 4 — Todo dia às 23:59: snapshot do patrimônio total
// ─────────────────────────────────────────────────────────────────
cron.schedule('59 23 * * *', async () => {
  console.log('💰 Salvando snapshot de patrimônio...');

  // ⚠️ NÃO É SÓ "BLACK". O filtro era `.eq('plano', 'black')` — e o Black foi
  // DESCONTINUADO em 2026, com todas as features anexadas ao Premium. Desde
  // então o snapshot só rodava pros pouquíssimos black legados, e todo mundo
  // que abre a aba Investimentos ficava com o gráfico de Evolução vazio pra
  // sempre. Medido antes de corrigir: 1 grupo entrava, 70 deveriam — 13 deles
  // com investimento de verdade.
  //
  // A lista espelha o `exigirPlano` da rota de investimentos: quem consegue
  // ABRIR a aba precisa ter histórico pra ver nela.
  const { data: users } = await supabase
    .from('users')
    .select('grupo_ativo')
    .in('plano', ['kit', 'premium', 'platinum'])
    .not('grupo_ativo', 'is', null);

  const { fotografar } = require('../services/patrimonio');
  const gruposVistos = new Set();
  for (const u of users || []) {
    if (gruposVistos.has(u.grupo_ativo)) continue;
    gruposVistos.add(u.grupo_ativo);

    // A regra (o que entra na soma, um ponto por dia) mora em services/patrimonio.js.
    // Um grupo com erro não pode levar os outros junto.
    try { await fotografar(u.grupo_ativo, { supabase }); }
    catch (e) { console.error('[patrimonio] foto falhou:', e.message); }
  }
  console.log('✅ Snapshots salvos.');
});

// ─────────────────────────────────────────────────────────────────
// JOB — Snapshot de DRE diário (00h05) para usuários com integrações ativas
// ─────────────────────────────────────────────────────────────────
const { gerarDre } = require('../handlers/negocios');
const { gerarInsights } = require('../handlers/insights-negocio');
cron.schedule('5 0 * * *', async () => {
  console.log('📊 Gerando snapshots de DRE + insights...');
  const periodoAtual    = new Date().toISOString().slice(0, 7) + '-01';
  const dAnterior = new Date(); dAnterior.setMonth(dAnterior.getMonth() - 1);
  const periodoAnterior = dAnterior.toISOString().slice(0, 7) + '-01';

  const { data: integ } = await supabase
    .from('integracoes').select('user_id, grupo_id').eq('status', 'ativa');

  const usersUnicos = Array.from(new Map((integ || []).map(i => [i.user_id, i])).values());
  let okSnap = 0, okIns = 0;
  for (const u of usersUnicos) {
    try {
      await supabase.from('dre_snapshots').delete().eq('user_id', u.user_id).eq('periodo', periodoAtual);
      await gerarDre(u.user_id, u.grupo_id, periodoAtual);
      await supabase.from('dre_snapshots').delete().eq('user_id', u.user_id).eq('periodo', periodoAnterior);
      await gerarDre(u.user_id, u.grupo_id, periodoAnterior);
      okSnap++;
      const ins = await gerarInsights(u.user_id, u.grupo_id);
      okIns += ins.length;
    } catch (e) {
      console.error('[dre/insights] erro user', u.user_id, e.message);
    }
  }
  console.log(`✅ DRE: ${okSnap} users · Insights: ${okIns} gerados.`);
});

// ─────────────────────────────────────────────────────────────────
// JOB 1L — Aviso do SORA WRAPPED (mensal). Nos primeiros 7 dias do mês,
// avisa quem já tem dados suficientes que o Wrapped do mês passado está
// pronto. Dedup persistido em users.wrapped_avisado (período YYYY-MM).
// ─────────────────────────────────────────────────────────────────
const W_MIN_DIAS = 30, W_MIN_LANC = 12, W_MIN_GROW = 15;
const W_MESES = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
cron.schedule('0 13 * * *', async () => {
  try {
    const sp = agoraSP();
    if (sp.getDate() > 7) return; // só no comecinho do mês

    const alvo = new Date(sp.getFullYear(), sp.getMonth() - 1, 1); // mês passado
    const ini = alvo.toISOString().slice(0, 10);
    const fim = new Date(alvo.getFullYear(), alvo.getMonth() + 1, 1).toISOString().slice(0, 10);
    const periodo = ini.slice(0, 7);
    const mesNome = W_MESES[alvo.getMonth()];
    console.log(`🎁 Wrapped: avaliando avisos de ${periodo}...`);

    const { data: users, error } = await supabase.from('users')
      .select('id, phone, grupo_ativo, created_at, wrapped_avisado')
      .not('grupo_ativo', 'is', null).not('phone', 'is', null);
    if (error) { console.log('🎁 Wrapped: rode a migration 037 (coluna wrapped_avisado).', error.message); return; }

    let avisados = 0;
    for (const u of users || []) {
      try {
        if (u.wrapped_avisado === periodo) continue;
        if (!u.created_at) continue;
        const diasUso = Math.floor((Date.now() - new Date(u.created_at).getTime()) / 86400000);
        if (diasUso < W_MIN_DIAS) continue;

        const { count: nTx } = await supabase.from('transacoes')
          .select('id', { count: 'exact', head: true })
          .eq('grupo_id', u.grupo_ativo).gte('data', ini).lt('data', fim);
        let elegivel = (nTx || 0) >= W_MIN_LANC;
        if (!elegivel) {
          const { count: nHab } = await supabase.from('registros_habito')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', u.id).eq('concluido', true).gte('data', ini).lt('data', fim);
          elegivel = (nHab || 0) >= W_MIN_GROW;
        }
        if (!elegivel) continue;

        // No Z-API manda o aviso rico; na Meta NÃO duplicamos — o fechamento
        // mensal (resumo_mensal) já convida pro Wrapped (evita mais 1 template).
        if ((process.env.WHATSAPP_PROVIDER || 'zapi').toLowerCase() !== 'meta') {
          await enviarTexto(u.phone,
            `🎁 *Seu Sora Wrapped de ${mesNome} tá pronto!*\n\n` +
            `Seus números viraram um resumo lindo — seu maior vilão de gastos, quanto você ` +
            `economizou, sua sequência... do jeitinho que dá vontade de postar no story. 🐳\n\n` +
            `👉 Ver meu Wrapped: ${APP_URL_RESUMO}/wrapped`);
        }
        await supabase.from('users').update({ wrapped_avisado: periodo }).eq('id', u.id);
        avisados++;
      } catch { /* tolerante por usuário */ }
    }
    console.log(`🎁 Wrapped: ${avisados} aviso(s) enviados.`);
  } catch (e) {
    console.log('🎁 Wrapped aviso falhou:', e.message);
  }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1M / 1N — RESUMOS proativos (semanal + fechamento mensal), opt-in.
// Independentes do Wrapped. Dedup persistido (resumo_*_em) à prova de
// restart. Só envia se houve movimento no período.
// ─────────────────────────────────────────────────────────────────
const {
  resumoPeriodo, gerarInsight, montarCorpoSemanal, montarCorpoMensal,
  TITULO_SEMANAL, TITULO_MENSAL, CTA, deltaGastos,
} = require('../services/resumoFinanceiro');
const { coletarGrow } = require('../services/coletoresGrow');
const APP_URL_RESUMO = process.env.NEXT_PUBLIC_APP_URL || 'https://forsora.com';
// Capa única (URL pública) usada nos resumos e na boas-vindas. Override via
// SORA_CAPA_URL no Render; default aponta pro /public do site.
const CAPA = process.env.SORA_CAPA_URL || `${APP_URL_RESUMO}/sora-capa.png`;

// ⚠️ A manchete personalizada (insight.titulo — "Semana mais calma" etc.) e as
// linhas do Grow não cabem no template `resumo_semanal`/`resumo_mensal`, que
// tem texto FIXO com só nome+valores. Fora da janela de 24h só o template sai,
// então esse conteúdo simplesmente não chegava.
//
// A saída NÃO foi criar `resumo_semanal_v2`/`resumo_mensal_v2`: o
// `agente_aviso` (fase 3) já é um template de recado LIVRE ({{2}}), com a cara
// do agente no cabeçalho. O resumo é do Sora, então ele passa por lá —
// cabe a manchete, a frase E o Grow, sem pedir mais nenhuma aprovação à Meta.
// Com a fase 3 desligada, cai no template aprovado de sempre.
//
// Este `core` é o que vira o {{2}}: UMA linha, com o que mais importa primeiro
// (manchete → frase → números), porque o parâmetro tem teto de tamanho e é o
// fim que é cortado.
function coreResumo(insight, atual, mesNome, moeda = null) {
  const cabeca = [insight?.titulo, insight?.frase].filter(Boolean).join('. ');
  const numeros = mesNome
    ? `${mesNome}: gastos ${brl(atual.gastos, moeda)}, receitas ${brl(atual.receitas, moeda)}, saldo ${brl(atual.saldo, moeda)}.`
    : `Gastos ${brl(atual.gastos, moeda)} e receitas ${brl(atual.receitas, moeda)}.`;
  return oneLine(`${cabeca ? `${cabeca} ` : ''}${numeros}`);
}

function addDiasISO(str, n) {
  const [Y, M, D] = str.split('-').map(Number);
  const d = new Date(Date.UTC(Y, M - 1, D, 12));
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// JOB 1M — Resumo SEMANAL: todo domingo a partir das 09:00 (SP).
cron.schedule('*/15 * * * *', async () => {
  try {
    const sp = agoraSP();
    if (sp.diaSemana !== 7) return;   // só domingo (agoraSP: Dom = 7)
    if (sp.minutos < 9 * 60) return;  // a partir das 09:00

    const { data: usuarios, error } = await supabase.from('users')
      .select('id, name, phone, grupo_ativo, resumo_semanal_em')
      .eq('resumo_semanal', true)
      .not('phone', 'is', null).not('grupo_ativo', 'is', null);
    if (error) { console.log('📅 Resumo semanal: rode a migration 044.', error.message); return; }

    const fim = sp.dataStr;                  // esta segunda (exclusivo)
    const ini = addDiasISO(sp.dataStr, -7);  // segunda passada
    const prevIni = addDiasISO(sp.dataStr, -14);

    let enviados = 0;
    for (const u of usuarios || []) {
      try {
        if (u.resumo_semanal_em === sp.dataStr) continue;                 // já enviou hoje
        if (!(await avisosLigados(u.id))) continue;                       // kill-switch
        await supabase.from('users').update({ resumo_semanal_em: sp.dataStr }).eq('id', u.id); // marca ANTES
        const atual = await resumoPeriodo(u.grupo_ativo, ini, fim);
        if (atual.count === 0) continue;                                  // semana sem movimento
        const anterior = await resumoPeriodo(u.grupo_ativo, prevIni, ini);
        // Grow (hábitos/tarefas/treino/estudos) — SEMPRE por user_id, nunca
        // grupo_id (privacidade do Grow). `{}` quando o usuário não usa nada
        // disso; os coletores mesmos filtram "usa de verdade" (ver o arquivo).
        const grow = await coletarGrow(u.id, ini, fim).catch(() => ({}));
        // O resumo fala a moeda do GRUPO (migration 168): no prompt do
        // insight, no corpo e nos parâmetros do template. `valor` já está na
        // base, então é só nomeá-la.
        const moedaG = await require('../services/moeda').moedaBaseDoGrupo(u.grupo_ativo);
        const insight = await gerarInsight({ periodo: 'semana', atual, anterior, grow, moeda: moedaG });
        const corpo = montarCorpoSemanal({ atual, anterior, insight, grow, moeda: moedaG });
        const vestida = falar('sora', 'resumo-semanal', {
          texto: `${corpo}\n\n👉 Ver no painel: ${APP_URL_RESUMO}/relatorios`,
          core: coreResumo(insight, atual, null, moedaG),
          seed: u.id,
        });
        const primeiroNome = (u.name || 'tudo bem').split(' ')[0];
        await enviarProativo(u.phone, {
          texto: vestida.texto,
          // O `agente_aviso` leva a MANCHETE inteira (que o template
          // `resumo_semanal` não tem onde encaixar) e a cara do Sora. Se a
          // fase 3 estiver desligada, cai no template aprovado de sempre.
          // {{1}} nome · {{2}} manchete · {{3}} frase · {{4}} gastos · {{5}} receitas
          // {{6}} saldo · {{7}} maior categoria · [{{8}} Grow, só no modelo _grow]
          template: (() => {
            const topo = atual.topCats && atual.topCats[0];
            const base = [
              primeiroNome,
              insight.titulo,
              insight.frase,
              brl(atual.gastos, moedaG) + deltaGastos(atual.gastos, anterior.gastos, 'vs semana passada'),
              brl(atual.receitas, moedaG),
              brl(atual.saldo, moedaG),
              // ⚠️ Semana só de receitas deixaria o parâmetro VAZIO e a Meta
              // recusaria a mensagem inteira.
              topo ? `${topo[0]} (${brl(topo[1], moedaG)})` : 'sem gastos no período',
            ];
            const gLinha = linhaGrow(grow, 'semana');
            return (gLinha && templateDoAviso('sora', 'resumo-semanal', [...base, gLinha], 'resumo_semanal_grow'))
              || templateDoAviso('sora', 'resumo-semanal', base)
              || { name: 'resumo_semanal', params: [primeiroNome, brl(atual.gastos, moedaG), brl(atual.receitas, moedaG)], opts: { headerImage: CAPA } };
          })(),
        });
        enviados++;
      } catch { /* tolerante por usuário */ }
    }
    if (enviados) console.log(`📅 Resumo semanal: ${enviados} enviado(s).`);
  } catch (e) { console.log('📅 Resumo semanal falhou:', e.message); }
});

// JOB 1N — Fechamento MENSAL: dia 1 a partir das 09:00 (SP), do mês anterior.
cron.schedule('*/15 * * * *', async () => {
  try {
    const sp = agoraSP();
    if (parseInt(sp.dataStr.slice(8, 10), 10) !== 1) return; // só no dia 1º
    if (sp.minutos < 9 * 60) return;                          // a partir das 09:00

    const mesCorrente = sp.dataStr.slice(0, 7); // 'YYYY-MM' — chave de dedup
    const { data: usuarios, error } = await supabase.from('users')
      .select('id, name, phone, grupo_ativo, meta_mensal, resumo_mensal_em')
      .eq('resumo_mensal', true)
      .not('phone', 'is', null).not('grupo_ativo', 'is', null);
    if (error) { console.log('🧾 Resumo mensal: rode a migration 044.', error.message); return; }

    const [Y, M] = sp.dataStr.split('-').map(Number);                         // M = mês corrente (dia 1)
    const ini = new Date(Date.UTC(Y, M - 2, 1, 12)).toISOString().slice(0, 10);   // 1º do mês passado
    const fim = new Date(Date.UTC(Y, M - 1, 1, 12)).toISOString().slice(0, 10);   // 1º do mês corrente
    const prevIni = new Date(Date.UTC(Y, M - 3, 1, 12)).toISOString().slice(0, 10); // 1º do mês retrasado
    const mesNome = W_MESES[(M - 2 + 12) % 12];

    let enviados = 0;
    for (const u of usuarios || []) {
      try {
        if (u.resumo_mensal_em === mesCorrente) continue;
        if (!(await avisosLigados(u.id))) continue;                       // kill-switch
        await supabase.from('users').update({ resumo_mensal_em: mesCorrente }).eq('id', u.id);
        const atual = await resumoPeriodo(u.grupo_ativo, ini, fim);
        if (atual.count === 0) continue;
        const anterior = await resumoPeriodo(u.grupo_ativo, prevIni, ini);
        // Grow (hábitos/tarefas/treino/estudos) — SEMPRE por user_id, igual ao semanal.
        const grow = await coletarGrow(u.id, ini, fim).catch(() => ({}));
        const moedaG = await require('../services/moeda').moedaBaseDoGrupo(u.grupo_ativo);
        const insight = await gerarInsight({ periodo: 'mes', atual, anterior, grow, moeda: moedaG });
        const corpo = montarCorpoMensal({ mesNome, atual, anterior, metaMensal: u.meta_mensal || 0, insight, grow, moeda: moedaG });
        const vestida = falar('sora', 'resumo-mensal', {
          texto: `${corpo}\n\n👉 Ver no painel: ${APP_URL_RESUMO}/relatorios`,
          core: coreResumo(insight, atual, mesNome, moedaG),
          seed: u.id,
        });
        const primeiroNome = (u.name || 'tudo bem').split(' ')[0];
        await enviarProativo(u.phone, {
          texto: vestida.texto,
          // {{1}} nome · {{2}} mês · {{3}} manchete · {{4}} frase · {{5}} gastos
          // {{6}} receitas · {{7}} saldo · {{8}} onde o dinheiro foi
          // [{{9}} Grow, só no modelo _grow]
          template: (() => {
            // ⚠️ O limite geral entra JUNTO das categorias, não como parâmetro
            // próprio: quem não configurou meta mandaria um campo vazio.
            const cats = (atual.topCats || []).slice(0, 3)
              .map(([nome, val]) => `${nome} ${brl(val, moedaG)}`).join(' · ');
            const meta = u.meta_mensal > 0
              ? `🎯 Limite: ${Math.round((atual.gastos / u.meta_mensal) * 100)}% usado` : '';
            const base = [
              primeiroNome, mesNome, insight.titulo, insight.frase,
              brl(atual.gastos, moedaG) + deltaGastos(atual.gastos, anterior.gastos, 'vs mês anterior'),
              brl(atual.receitas, moedaG), brl(atual.saldo, moedaG),
              [cats, meta].filter(Boolean).join(' · ') || 'sem gastos no período',
            ];
            const gLinha = linhaGrow(grow, 'mes');
            return (gLinha && templateDoAviso('sora', 'resumo-mensal', [...base, gLinha], 'resumo_mensal_grow'))
              || templateDoAviso('sora', 'resumo-mensal', base)
              || { name: 'resumo_mensal', params: [primeiroNome, mesNome, brl(atual.gastos, moedaG), brl(atual.receitas, moedaG), brl(atual.saldo, moedaG)], opts: { headerImage: CAPA } };
          })(),
        });
        enviados++;
      } catch { /* tolerante por usuário */ }
    }
    if (enviados) console.log(`🧾 Resumo mensal: ${enviados} enviado(s).`);
  } catch (e) { console.log('🧾 Resumo mensal falhou:', e.message); }
});

console.log('⏰ Cron jobs registrados:');
console.log('   • A cada hora  — recorrências, lembretes, parcelas, fatura');
console.log('   • A cada minuto — lembretes de medicamentos (horário exato)');
console.log('   • Todo dia 09h — lembretes de consultas (24h antes + retorno 7d)');
console.log('   • Todo dia 09h — lembretes de dívidas (3d antes / dia / atraso)');
console.log('   • Todo dia 1º  — reset de alertas de limite');
console.log('   • Todo dia 03h — atualização Yahoo Finance');
console.log('   • Todo dia 23h59 — snapshot de patrimônio');
console.log('   • Todo dia 00h05 — snapshot de DRE Negócios');

// ─────────────────────────────────────────────────────────────────
// JOB 1O — RECUPERAÇÃO de pagamento recusado. A cada 15 min, manda o
// WhatsApp de recuperação (login + cupom SORA15) pra quem o checkout
// falhou e ainda não pagou. Dedup à prova de restart (recuperacao_*_em).
// Migration 047. Tolerante caso a migration não tenha rodado.
// ─────────────────────────────────────────────────────────────────
const { processarRecuperacoes } = require('../services/recuperacaoPagamento');
cron.schedule('*/15 * * * *', async () => {
  // DESATIVADO por padrão (incidente de spam no WhatsApp). Religar: setar
  // RECUPERACAO_ATIVA=1 no Render → Environment. As respostas reativas (quando o
  // lead responde) continuam funcionando; só o disparo proativo fica pausado.
  if (process.env.RECUPERACAO_ATIVA !== '1') return;
  try { await processarRecuperacoes(); }
  catch (e) { console.log('💸 Recuperação de pagamento falhou:', e.message); }
});
console.log(`   • A cada 15min — recuperação de pagamento recusado ${process.env.RECUPERACAO_ATIVA === '1' ? '' : '(DESATIVADA)'}`);

// ─────────────────────────────────────────────────────────────────
// JOB 1Q — RENOVAÇÃO RECUSADA de quem já assina (migration 231).
//
// Não é a recuperação de lead acima: aqui a pessoa JÁ É cliente, o cartão
// recusou a renovação e o plano virou `inativo` na hora, enquanto o Stripe
// segue tentando 9× em 14 dias. Sem aviso ela só descobria ao abrir o app —
// 6 das assinaturas perdidas no 1º mês foram isso (medido 18/12/2026).
//
// O webhook do Stripe (frontend) marca `cobranca_pendente_em` na 1ª e na 5ª
// tentativa; aqui sai o aviso e a marca some. No máximo 2 avisos por recusa
// (`cobranca_avisos`, que o webhook zera quando o plano volta). O link é o
// botão "Abrir Painel" do `lembretes_gerais`: o paywall leva pra /planos,
// que mostra "Pagar com outro cartão" (a fatura pendente do Stripe).
// Desliga com AVISO_COBRANCA=0 no Render.
// ─────────────────────────────────────────────────────────────────
async function processarCobrancasRecusadas() {
  // 30 min de folga: quem trocou o cartão na hora não recebe aviso à toa.
  const limite = new Date(Date.now() - 30 * 60000).toISOString();
  const { data, error } = await supabase.from('users')
    .select('id, name, phone, plano, vitalicio, cobranca_avisos')
    .not('cobranca_pendente_em', 'is', null)
    .lt('cobranca_pendente_em', limite)
    .limit(50);
  if (error) {
    if (!/cobranca_/.test(error.message)) console.warn('[cobranca] consulta falhou:', error.message);
    return; // sem a migration 231 a coluna não existe: nada a fazer ainda
  }

  for (const u of data || []) {
    const avisos = u.cobranca_avisos || 0;
    // Pagou nesse meio-tempo, é vitalício, não tem WhatsApp ou já recebeu os
    // 2 avisos: só tira a marca.
    const avisar = u.plano === 'inativo' && !u.vitalicio && !!u.phone && avisos < 2;

    // MARCA ANTES DE ENVIAR, e só se ainda estiver marcado: duas instâncias ou
    // um restart no meio não mandam o mesmo aviso duas vezes.
    const { data: peguei, error: e } = await supabase.from('users')
      .update({ cobranca_pendente_em: null, cobranca_avisos: avisar ? avisos + 1 : avisos })
      .eq('id', u.id)
      .not('cobranca_pendente_em', 'is', null)
      .select('id');
    if (e) { console.warn('[cobranca] marcar falhou:', e.message); continue; }
    if (!peguei?.length || !avisar) continue;

    const nome = (u.name || '').trim().split(/\s+/)[0] || 'Oi';
    const recado = avisos === 0
      ? `${nome}, o cartão recusou a renovação do seu plano da Sora. Pra não perder o acesso, é só pagar com outro cartão em Planos: leva 1 minuto, seus dados continuam guardados e não precisa assinar de novo.`
      : `${nome}, a renovação do seu plano da Sora continua pendente porque o cartão segue recusando. Pague com outro cartão em Planos antes que a assinatura seja cancelada. Seus dados continuam guardados.`;
    try {
      const r = await lembreteDetalhado(u.phone, recado, recado);
      console.log(`💳 [cobranca] aviso ${avisos + 1} ${r.ok ? 'enviado' : 'NÃO saiu'} p/ ${u.id}`);
    } catch (err) {
      console.error('[cobranca] envio falhou p/', u.id, err.message);
    }
  }
}
cron.schedule('*/15 * * * *', async () => {
  if (process.env.AVISO_COBRANCA === '0') return;
  try { await processarCobrancasRecusadas(); }
  catch (e) { console.log('💳 Aviso de renovação recusada falhou:', e.message); }
});
console.log(`   • A cada 15min — aviso de renovação recusada ${process.env.AVISO_COBRANCA === '0' ? '(DESATIVADO)' : ''}`);

// ─────────────────────────────────────────────────────────────────
// JOB 1P — RECUPERAÇÃO de cadastro sem pagamento (abandono no paywall).
// A cada 30 min, manda WhatsApp (login + cupom SORA15) pra quem criou conta,
// nunca ativou plano e tem WhatsApp. Drena em lotes de 50. Migration 056.
// ─────────────────────────────────────────────────────────────────
const { processarRecuperacaoSignup, processarRecuperacaoSignup2 } = require('../services/recuperacaoSignup');
cron.schedule('*/30 * * * *', async () => {
  // DESATIVADO por padrão (incidente de spam no WhatsApp). Religar: RECUPERACAO_ATIVA=1.
  if (process.env.RECUPERACAO_ATIVA !== '1') return;
  try { await processarRecuperacaoSignup(50); }
  catch (e) { console.log('💸 Recuperação de cadastro (1º) falhou:', e.message); }
  try { await processarRecuperacaoSignup2(50); }
  catch (e) { console.log('💸 Recuperação de cadastro (2º) falhou:', e.message); }
});
console.log(`   • A cada 30min — recuperação de cadastro sem pagamento (1º + 2º lembrete) ${process.env.RECUPERACAO_ATIVA === '1' ? '' : '(DESATIVADA)'}`);

// ─────────────────────────────────────────────────────────────────
// JOB 1M — Todo dia às 05:00: AQUECE AS COTAÇÕES de câmbio
//
// ⚠️ É o que faz "câmbio indisponível" nunca aparecer. Sem linha guardada em
// `cotacoes_moeda` (migration 159), a única defesa contra as três fontes
// fora do ar é o cache de memória — que o plano free do Render apaga a cada
// hibernação. Aquecendo de madrugada, toda moeda do catálogo já tem valor
// gravado antes do primeiro usuário do dia.
//
// ⚠️ Roda ANTES do horário de uso (05:00 SP) e não manda mensagem nenhuma —
// é manutenção, não lembrete.
// ─────────────────────────────────────────────────────────────────
cron.schedule('0 5 * * *', async () => {
  try {
    const { aquecerCotacoes, atualizarRecorrenciasEstrangeiras } = require('../services/moeda');
    const r = await aquecerCotacoes();
    console.log(`💱 Cotações aquecidas: ${r.ok} ok${r.falhas.length ? ` · falharam: ${r.falhas.join(', ')}` : ''}`);
    // ⚠️ E ATUALIZA O BRL DAS CONTAS FIXAS EM MOEDA ESTRANGEIRA. Um salário
    // de kr 20.000 vale um real diferente a cada mês; sem isto a projeção dos
    // Previstos usaria pra sempre a cotação do dia do cadastro. É o único
    // lugar que mexe nesse campo — os 22 consumidores seguem só LENDO `valor`.
    const { atualizadas, erros } = await atualizarRecorrenciasEstrangeiras();
    if (atualizadas || erros) console.log(`💱 Contas fixas em moeda estrangeira: ${atualizadas} atualizadas${erros ? ` · ${erros} com erro` : ''}`);
  } catch (e) {
    console.log('💱 Aquecimento de cotações falhou:', e.message);
  }
});
console.log('   • Todo dia 05:00 — aquece as cotações de câmbio');

// ─────────────────────────────────────────────────────────────────
// JOB 1S — Todo dia às 04:30 (SP): DIAGNÓSTICO FINANCEIRO da base
//
// Acha o erro ANTES do cliente: fatura paga em aberto, previsto convivendo com
// a cobrança do banco, duplicata, conta-fantasma, transferência entre contas
// contando duas vezes… (services/diagnosticoFinanceiro.js). Só LÊ dado de
// cliente; grava um retrato em `diagnostico_financeiro` (migration 186) que o
// /admin mostra, com o que é NOVO desde a véspera.
// ⚠️ Madrugada de propósito: são ~5 min e ~2.000 idas ao banco — fora do
// horário de uso, e antes dos crons das 05:00.
// ─────────────────────────────────────────────────────────────────
cron.schedule('30 4 * * *', () => {
  try {
    require('../services/diagnosticoFinanceiroColeta').dispararDiagnostico('cron');
  } catch (e) {
    console.log('🩺 Diagnóstico financeiro não iniciou:', e.message);
  }
});
console.log('   • Todo dia 04:30 — diagnóstico financeiro da base');

// ─────────────────────────────────────────────────────────────────
// JOB 2V — Todo dia às 04:50 (UTC, 01:50 em SP): PLANO VENCIDO perde o acesso.
// Quem corta no dia a dia é o webhook (Stripe/Play/Apple); isto pega o que ele
// não pega: webhook que falhou e acesso dado por N dias no /admin, que não
// gera evento nenhum. Regra e travas em services/vencimentoPlano.js.
// ─────────────────────────────────────────────────────────────────
cron.schedule('50 4 * * *', async () => {
  try {
    const r = await require('../services/vencimentoPlano').encerrarVencidos();
    if (r.erro) console.error('⏳ Planos vencidos: não rodou —', r.erro);
    else if (r.encerrados) console.log(`⏳ Planos vencidos: ${r.encerrados} conta(s) sem acesso`);
  } catch (e) {
    console.error('⏳ Planos vencidos falharam:', e.message);
  }
});
console.log('   • Todo dia 04:50 UTC — plano vencido perde o acesso');

// ─────────────────────────────────────────────────────────────────
// JOB 1T — Todo dia às 05:15 (SP): CONTAS QUE SE REPETEM (Sora Negócios)
//
// Mantém o horizonte das séries andando (semanal ~13 semanas, mensal ~6 meses,
// anual ~13 meses à frente): é a projeção de caixa que o dono usa. Gera só
// DEPOIS da última ocorrência existente — a semana apagada à mão não volta.
// Regra em services/serieNegocio.js (eval:serie-negocio). Sem a migration 192
// a consulta falha e o job não faz nada.
// ─────────────────────────────────────────────────────────────────
cron.schedule('15 5 * * *', async () => {
  try {
    const r = await require('../services/serieNegocio').estenderSeries();
    if (r.erro) console.log('🔁 Séries do Negócios: não rodou —', r.erro);
    else if (r.criadas) console.log(`🔁 Séries do Negócios: ${r.criadas} ocorrência(s) em ${r.series} série(s)`);
  } catch (e) {
    console.log('🔁 Séries do Negócios falharam:', e.message);
  }
});
console.log('   • Todo dia 05:15 — contas que se repetem (Negócios)');

// ─────────────────────────────────────────────────────────────────
// JOB 2A — ARQUIVOS DA AGENDA: apaga os anexos 90 dias depois do compromisso,
// menos os guardados no Drive. Travas em services/anexosAgenda.js.
// ─────────────────────────────────────────────────────────────────
cron.schedule('40 5 * * *', async () => {
  try {
    const r = await require('../services/anexosAgenda').limparAnexos(supabase);
    if (r.arquivos) console.log(`📎 Anexos da Agenda: ${r.arquivos} arquivo(s) vencido(s) apagado(s)`);
  } catch (e) { console.log('📎 Anexos da Agenda: não rodou —', e.message); }
  // Os de tarefa e subtarefa: 90 dias depois de concluída (migration 223).
  try {
    const r = await require('../services/anexosTarefa').limpar(supabase);
    if (r.arquivos) console.log(`📎 Anexos de tarefas: ${r.arquivos} arquivo(s) vencido(s) apagado(s)`);
  } catch (e) { console.log('📎 Anexos de tarefas: não rodou —', e.message); }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1U — ANIVERSÁRIOS E DATAS COMEMORATIVAS (migration 205)
//
// Pedido de cliente (Tatiane, nov/2026): lembrete UMA SEMANA antes (dá tempo
// do presente) e NO DIA. A cada 30 min das 9h às 22h de SP: pega também a data
// cadastrada mais tarde no dia. Cada aviso sai uma vez por ano (marca
// reservada antes de enviar). "No dia" com o briefing ligado fica com o
// briefing, que já lista o aniversário. Regra em services/aniversarios.js
// (eval:aniversarios). Usa o modelo do lembrete de compromisso (já aprovado na
// Meta). Sem a migration 205 a consulta falha e o job não faz nada.
// ─────────────────────────────────────────────────────────────────
cron.schedule('*/30 * * * *', async () => {
  const sp = agoraSP();
  const { avisarAniversarios, HORA_AVISO } = require('../services/aniversarios');
  if (sp.minutos < HORA_AVISO * 60 || sp.minutos >= 22 * 60) return;
  try {
    const r = await avisarAniversarios({
      supabase, hoje: sp.dataStr, phoneDoUser, avisosLigados, briefingLigado,
      enviar: (phone, aviso, { seed }) => lembreteDetalhado(phone, aviso.texto, aviso.core,
        { id: 'loki', aviso: 'compromissos', seed, direto: true, campos: aviso.campos }),
    });
    if (r.enviados || r.falhas || r.tentarDeNovo) console.log('🎂 Aniversários:', JSON.stringify(r));
  } catch (e) {
    console.error('🎂 Aniversários: erro', e.message);
  }
}, { noOverlap: true });
console.log('   • A cada 30 min (9h–22h) — aniversários e datas comemorativas');

// ─────────────────────────────────────────────────────────────────
// JOB 1V — MEDIÇÃO da fatura em aberto (migration 207) — 23h30 de SP
//
// Só MEDE (nada na tela lê): por cartão do Open Finance com conexão viva,
// grava o valor que a tela mostra e o que a marcação de fatura do EMISSOR
// daria (services/medicaoFaturaAberta.js, eval:medicao-fatura). Quando o banco
// publica a fatura, /api/open-finance/diag-medicao compara os dois com o total
// publicado, por banco. Agendado a cada 30 min e filtrado pelo relógio de SP
// (o servidor roda em UTC); a 2ª passada no mesmo dia só regrava o retrato
// (unique cartão+competência+dia). Sem a 207 não grava nada.
// ─────────────────────────────────────────────────────────────────
cron.schedule('*/30 * * * *', async () => {
  const sp = agoraSP();
  if (sp.minutos < 23 * 60 + 30) return;
  try {
    const r = await require('../services/medicaoFaturaAberta').fotografar({
      supabase, hoje: sp.dataStr, faturasDoGrupo: require('../services/faturasDoGrupo').faturasDoGrupo,
    });
    console.log('📏 Medição da fatura em aberto:', JSON.stringify(r));
  } catch (e) {
    console.log('📏 Medição da fatura em aberto falhou:', e.message);
  }
}, { noOverlap: true });
console.log('   • Todo dia 23:30 — medição da fatura em aberto (Open Finance)');
// ─────────────────────────────────────────────────────────────────
// JOB 1W — A cada 15 min: CONTA FIXA DIVIDIDA (migration 212)
//
// Divide os lançamentos das contas fixas que têm divisão (services/divisaoFixa.js,
// eval: node evals/divisaoFixa.eval.js). ⚠️ SEPARADO DE PROPÓSITO do JOB 1, que
// lança as contas fixas da base inteira: nada aqui pode impedir um lançamento.
// Acha as linhas pelo vínculo (recorrencia_id + competencia) que TODOS os
// caminhos já gravam. Sem a 212 a 1ª consulta falha e o job não faz nada. Custo:
// uma consulta pequena por ciclo quando ninguém dividiu conta fixa.
// ─────────────────────────────────────────────────────────────────
cron.schedule('7,22,37,52 * * * *', async () => {
  try {
    const r = await require('../services/divisaoFixa').aplicarDivisoesFixas();
    if (r.erro && r.erro !== 'sem_migracao') console.log('➗ Conta fixa dividida: não rodou —', r.erro);
    else if (r.divididas || r.marcadas) console.log(`➗ Conta fixa dividida: ${r.divididas} dividido(s), ${r.marcadas} marcado(s)`);
  } catch (e) {
    console.log('➗ Conta fixa dividida falhou:', e.message);
  }
});
console.log('   • A cada 15 min — conta fixa dividida com outra pessoa');

// ─────────────────────────────────────────────────────────────────
// JOB 1Y — A cada 15 min (9h às 20h de SP): LEMBRETES DA SAÚDE (migration 216)
// Ciclo menstrual (opt-in, texto discreto) e cuidados periódicos. Regra e trava
// contra duplicar em services/saudeLembretes.js. Sem a 216 não faz nada.
// ─────────────────────────────────────────────────────────────────
let saudeRodando = false;
cron.schedule('*/15 * * * *', async () => {
  const sp = agoraSP();
  if (saudeRodando || sp.minutos < 9 * 60 || sp.minutos >= 20 * 60) return;
  saudeRodando = true;
  try {
    const r = await require('../services/saudeLembretes').processarSaude({
      supabase, hoje: sp.dataStr, avisosLigados, briefingLigado, enviar: lembreteDetalhado,
    });
    if (r.ciclo || r.cuidados) console.log(`🩺 Lembretes da Saúde: ${r.ciclo} de ciclo, ${r.cuidados} de cuidados`);
  } catch (e) { console.error('[saude] job:', e.message); } finally { saudeRodando = false; }
});

// ─────────────────────────────────────────────────────────────────
// JOB 1X — A cada minuto: GOOGLE AGENDA (migration 214), Sora → Google.
// Só quem conectou e teve mudança na agenda (gatilhos do banco). Sem as
// variáveis do Google ou sem a 214, não faz nada. Ver services/googleAgenda.js.
// ─────────────────────────────────────────────────────────────────
cron.schedule('* * * * *', async () => {
  try {
    const r = await require('../services/googleAgenda').sincronizarPendentes();
    if (r.operacoes || r.falhas) console.log('📆 Google Agenda:', JSON.stringify(r));
  } catch (e) {
    console.log('📆 Google Agenda falhou:', e.message);
  }
}, { noOverlap: true });
console.log('   • A cada minuto — Google Agenda de quem conectou');

// ─────────────────────────────────────────────────────────────────
// JOB 1Z — A cada minuto: AGENDA DO OUTLOOK (migration 240), Sora → Outlook.
// Mesma regra do 1X. Sem as variáveis da Microsoft ou sem a 240, não faz nada.
// Ver services/outlookAgenda.js.
// ─────────────────────────────────────────────────────────────────
cron.schedule('* * * * *', async () => {
  try {
    const r = await require('../services/outlookAgenda').sincronizarPendentes();
    if (r.operacoes || r.falhas) console.log('📆 Outlook:', JSON.stringify(r));
  } catch (e) {
    console.log('📆 Outlook falhou:', e.message);
  }
}, { noOverlap: true });
console.log('   • A cada minuto — agenda do Outlook de quem conectou');

// A linha que diz, no log do Render, se ESTE servidor manda lembrete. Na troca
// de região é por ela (e pelo `crons` do /health) que se confere qual dos dois
// está com os crons — nunca os dois.
if (CRONS_LIGADOS) {
  console.log(`⏰ Crons LIGADOS: ${cronsAgendados} agendamentos`);
} else {
  if (!valorReconhecido()) {
    console.warn(`⚠️ CRONS_ATIVOS="${process.env.CRONS_ATIVOS}" não reconhecido — tratado como DESLIGADO. Use 1 (liga) ou 0 (desliga).`);
  }
  console.log(`⏸️  Crons DESLIGADOS (CRONS_ATIVOS=${process.env.CRONS_ATIVOS}): ${cronsAgendados} agendamentos ignorados — este servidor não manda lembrete, aviso nem resumo`);
}

// Exportado SÓ pra teste (evals/lembreteFila.eval.js e evals/moedaBase.eval.js).
// O arquivo registra crons ao ser exigido, então o eval stuba `node-cron` antes
// de importar.
module.exports = { lembrete, avisarFatura };
