// =============================================================================
// Alerta de limite de gasto — geral (users.meta_mensal) e por categoria
// (category_limits).
//
// POR QUE VIROU SERVIÇO: a verificação morava dentro do handler do WhatsApp, e
// por isso só disparava pra gasto lançado PELO ZAP. Quem lança pelo painel ou
// importa pelo Open Finance — hoje a maioria — nunca recebia aviso nenhum. O
// limite existia e ficava mudo justamente pra quem mais gasta.
//
// Chamadores: handlers/transacoes (zap), routes/transacoes (painel) e o sync do
// Open Finance. Uma implementação só: se a regra mudar, muda pra todos.
//
// DEDUP: `category_limits.alerta_enviado` e `users.meta_mensal_alerta_enviado`
// garantem UM aviso por limite por mês. É o que segura o sync do Open Finance,
// que importa dezenas de transações de uma vez — sem isso o usuário levaria uma
// enxurrada de alertas do mesmo limite.
// =============================================================================
const supabase = require('../db/supabase');
const { semAcesso } = require('../config/planos');
const { enviarProativo } = require('../services/proativo');

// Nome de categoria pra comparação: sem emoji, sem acento, minúsculo.
//
// ⚠️ `Extended_Pictographic`, NUNCA `\p{Emoji}`: a classe `Emoji` inclui os
// dígitos 0-9, e com ela a categoria "99" (o app de corrida) vira string vazia
// e passa a colidir com toda transação sem categoria. O painel usava
// `\p{Emoji}` e tinha exatamente esse buraco.
// ⚠️ Os invisíveis (U+FE0F seletor de variação, U+200D ZWJ, U+20E3 keycap)
// entram na conta: `Extended_Pictographic` limpa o ↩ de "↩️ Reembolso" e DEIXA
// o U+FE0F, que `trim()` não tira por não ser espaço. A chave saía
// "️ reembolso" e nunca casava com a transação gravada como "Reembolso" —
// o gasto não subia pro pai e um limite nessa categoria ficava cego pra sempre.
// Hoje nenhum `nome` da taxonomia tem emoji colado (eles vivem em `icone`), mas
// `transacoes.categoria` é texto livre e já recebeu '💳 Fatura' assim.
// Achado pelo eval do porte TS, não por reclamação de cliente.
function limpaCat(s) {
  return (s || '').replace(/[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu, '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

/**
 * Nomes que entram na conta do limite de `categoria`: ela mesma + as filhas
 * diretas, já normalizados por `limpaCat`.
 *
 * ⚠️ FONTE ÚNICA. O painel espelha isto em sora-frontend/lib/limite-categoria.ts
 * e o eval de lá compara contra ESTA função. A regra vivia inline aqui dentro e
 * o painel tinha a própria versão, sem as filhas: o alerta do WhatsApp disparava
 * por um total que a tela jurava não existir (medido numa conta real: 88% do
 * gasto do mês invisível na aba Limites).
 *
 * ⚠️ UM NÍVEL SÓ — a taxonomia tem dois. E limite em SUBcategoria soma só ela:
 * quem põe teto em "Mercado Livre" quer o teto do Mercado Livre, não o de
 * Encomendas inteiro.
 */
function nomesDoLimite(categoria, cats) {
  const chave = limpaCat(categoria);
  const nomes = new Set([chave]);
  const cat = (cats || []).find((c) => limpaCat(c.nome) === chave);
  if (cat) {
    (cats || []).filter((c) => c.parent_id === cat.id)
      .forEach((c) => nomes.add(limpaCat(c.nome)));
  }
  return [...nomes];
}

// ── Template `limite_atingido` ───────────────────────────────────────────────
//
// Categoria UTILIDADE · pt_BR. Continua com 5 parâmetros, mas o corpo foi
// REESCRITO em ago/2026 pra voz do Don Baleone (cabeçalho com a foto dele,
// tratamento por "Chefe", campos um por linha):
//   {{1}} abertura do agente · {{2}} alvo do limite · {{3}} percentual
//   {{4}} gasto · {{5}} teto
//
// ⚠️ O {{1}} deixou de ser o primeiro nome. Mandar o nome ali agora o colocaria
// no lugar da fala do agente.
//
// Categoria UTILIDADE porque é aviso sobre a conta do próprio usuário, com os
// números dele, disparado por um gasto que ele registrou — não vende nada.
//
// ⚠️ Mexeu no modelo lá? Confira a QUANTIDADE de variáveis. Mandar 5 num corpo
// com 4 dá erro 132000 e o alerta some sem log de negócio.
// ⚠️ Nenhum parâmetro pode ter \n, tab ou 4+ espaços seguidos: a Cloud API
// recusa. As quebras estão no corpo FIXO do modelo.
const TPL_LIMITE_NOME = process.env.WHATSAPP_TPL_LIMITE || 'limite_atingido';

// O rótulo do limite geral precisa ler bem depois de "seu limite de ___":
// "de gasto geral" soa certo, "de geral" não.
const ALVO_GERAL = 'gasto geral';

// Com separador de milhar: "R$ 1.234,50". Sem ele, um teto de R$ 1234,50 lia
// como valor menor de relance — e o alerta existe pra dar o susto certo.
//
// ⚠️ O SÍMBOLO É CONCATENADO À MÃO, e continua sendo em `services/moeda.formatar`.
// Com `style: 'currency'` o Intl insere um espaço NÃO SEPARÁVEL (U+00A0) entre
// símbolo e número, e caractere invisível dentro de parâmetro de template é
// risco que só aparece em produção.
// ⚠️ `moeda` é a do GRUPO (Fase 3 do plano da moeda base). Sem ela, real.
const brlNa = (v, moeda) => require('./moeda').formatar(v, moeda);

function templateLimite(nome, alvo, pct, gasto, teto, seed, moedaDoGrupo = null) {
  const { aberturaDe, capaDe } = require('../agentes');
  return {
    name: TPL_LIMITE_NOME,
    params: [
      // ⚠️ {{1}} MUDOU na remodelagem de ago/2026: era o primeiro nome do
      // usuário e passou a ser a ABERTURA sorteada do Don Baleone. O corpo
      // aprovado agora trata por "Chefe", que é a voz dele — o nome sumiu do
      // modelo, então mandá-lo aqui apareceria no lugar da fala.
      aberturaDe('don-baleone', 'limite', seed),
      String(alvo || ALVO_GERAL).slice(0, 60),
      // `Math.round(NaN)` é NaN e sairia "NaN%" na cara do cliente — um teto
      // zerado ou um valor sujo bastam pra chegar aqui.
      `${Number.isFinite(Number(pct)) ? Math.round(Number(pct)) : 0}%`,
      brlNa(gasto, moedaDoGrupo),
      brlNa(teto, moedaDoGrupo),
    ],
    // O modelo passou a ter cabeçalho de IMAGEM (a foto do Don Baleone), e a
    // Meta EXIGE o parâmetro de header em todo envio quando ele existe — sem
    // isto o alerta é recusado e some sem log de negócio.
    opts: { headerImage: capaDe('don-baleone') },
  };
}

/**
 * Avisa TODOS os membros do grupo. Em gestão compartilhada o alerta não pode ir
 * só pra quem lançou — e quem NÃO lançou está fora da janela de 24h, onde texto
 * livre falha calado. Por isso vai template, com fallback de texto.
 */
async function avisarGrupo(grupoId, fallbackPhone, msg, template) {
  let membros = [];
  try {
    // Só membros com avisos ligados (kill-switch users.avisos_ativos).
    const { data } = await supabase.from('grupo_membros')
      .select('users(phone, name, avisos_ativos, plano, vitalicio)').eq('grupo_id', grupoId);
    membros = (data || [])
      .filter((m) => m.users?.phone && m.users.avisos_ativos !== false && !semAcesso(m.users))
      .map((m) => ({ phone: m.users.phone, nome: m.users.name }));
  } catch {
    // Pré-migration 055 (sem a coluna) → cai pro comportamento antigo.
    try {
      const { data } = await supabase.from('grupo_membros').select('users(phone, name)').eq('grupo_id', grupoId);
      membros = (data || []).filter((m) => m.users?.phone).map((m) => ({ phone: m.users.phone, nome: m.users.name }));
    } catch { /* tolerante */ }
  }

  const vistos = new Set();
  const destinos = membros.filter((m) => !vistos.has(m.phone) && vistos.add(m.phone));
  if (!destinos.length && fallbackPhone) {
    // Grupo sem membros listados (o "Pessoal" não tem): vale quem lançou, que
    // também pode estar sem plano (o banco segue importando por até 3 dias).
    const { data: quem } = await supabase.from('users')
      .select('plano, vitalicio').eq('phone', fallbackPhone).maybeSingle();
    if (!semAcesso(quem)) destinos.push({ phone: fallbackPhone, nome: null });
  }

  // Estourar o teto é o aviso mais característico do Don Baleone — o
  // "mafioso" que puxa a orelha. Com AGENTES_VOZ desligado, `falar` devolve o
  // texto original intacto (ver src/agentes).
  const { falar } = require('../agentes');

  // ⚠️ DEVOLVE SE ALGUÉM RECEBEU. O chamador marca `alerta_enviado` com base
  // nisto. Antes esta função não devolvia nada e a flag era gravada de
  // qualquer jeito: bastava a Meta recusar o template (imagem de cabeçalho
  // fora do ar, modelo em análise) pra o aviso do mês ser dado como entregue
  // e nunca mais ser tentado. O limite estourava em silêncio — que é
  // exatamente o que este serviço existe pra impedir.
  let algumEnviado = false;

  for (const d of destinos) {
    try {
      const vestida = falar('don-baleone', 'limite', { texto: msg, seed: d.phone });
      const r = await enviarProativo(d.phone, {
        texto: vestida.texto,
        template: typeof template === 'function' ? template(d.nome, d.phone) : template,
      });
      if (r !== false) algumEnviado = true;
    } catch { /* um destino que falha não pode parar os outros */ }
  }

  // "Pelo menos UM" e não "todos": se um membro recebeu, repetir o mês inteiro
  // ia encher a caixa dele até o outro destino voltar a funcionar.
  if (!algumEnviado) console.warn('[limites] nenhum destino recebeu o alerta — não vou marcar como avisado');
  return algumEnviado;
}

/**
 * Verifica os limites do grupo e dispara os alertas pendentes.
 *
 * @param {string} grupoId
 * @param {string} [phone]  fallback de destino (quando o grupo não tem membros)
 * @param {object} [user]   linha de users já carregada (evita uma query)
 */
async function verificarLimite(grupoId, phone, user) {
  if (!grupoId) return;
  // Alerta de limite fala a moeda do GRUPO (Fase 3 do plano da moeda base).
  const base = await require('./moeda').moedaBaseDoGrupo(grupoId);

  const mesRef = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
  // Primeiro dia do mês seguinte (limite exclusivo) — evita `${mes}-31`
  // inválido em meses de 30/28 dias.
  const [ano, mes] = mesRef.split('-').map(Number);
  const prox = new Date(ano, mes, 1);
  const fimMes = `${prox.getFullYear()}-${String(prox.getMonth() + 1).padStart(2, '0')}-01`;

  // Gastos do mês do grupo — usado pelos dois tipos de limite.
  //
  // ⚠️ `ignorar_em` é pedida de forma TOLERANTE: `ehTransferencia` a lê, mas
  // pedir coluna inexistente faz o SELECT INTEIRO falhar — e aí o alerta some
  // pra todo mundo. Mesmo cuidado do `calcularResumo`.
  let gastos = null;
  {
    const q = (campos) => supabase.from('transacoes').select(campos)
      .eq('grupo_id', grupoId).eq('tipo', 'Gasto')
      .gte('data', `${mesRef}-01`).lt('data', fimMes);
    let r = await q('valor, categoria, transferencia, ignorar_em');
    if (r.error) r = await q('valor, categoria, transferencia');
    gastos = r.data || [];
  }

  // ⚠️ A SOMA USA A MESMA REGRA DO PAINEL (`ehTransferencia`). Sem ela o alerta
  // contava pagamento de fatura, ajuste de saldo e "não considerar" — ou seja,
  // disparava por um total que a tela do cliente não mostra em lugar nenhum.
  // É a divergência "zap × painel" que este projeto já pagou caro pra fechar.
  const { ehTransferencia } = require('./resumoTransacoes');
  gastos = gastos.filter((g) => !ehTransferencia(g));

  // ── Limites POR CATEGORIA (subcategoria conta pro pai) ─────────────────────
  const { data: limites, error: erroLimites } = await buscarLimitesDoMes(grupoId, mesRef);
  if (erroLimites) console.warn('[limites] leitura dos tetos:', erroLimites.message);

  if (limites?.length) {
    const { data: cats } = await supabase
      .from('categorias').select('id, nome, parent_id').eq('grupo_id', grupoId);

    for (const limite of limites) {
      if (limite.ativo === false || !limite.limite_mensal || limite.alerta_enviado) continue;

      const nomes = new Set(nomesDoLimite(limite.categoria, cats));

      const total = (gastos || [])
        .filter((g) => nomes.has(limpaCat(g.categoria)))
        .reduce((s, g) => s + (g.valor || 0), 0);

      const pct = (total / limite.limite_mensal) * 100;
      if (pct >= (limite.percentual_alerta || 80)) {
        const alvo = String(limite.categoria || '').replace(/\p{Extended_Pictographic}/gu, '').trim();
        const enviado = await avisarGrupo(grupoId, phone,
          `⚠️ *Limite de ${limite.categoria}*: os gastos chegaram a *${pct.toFixed(0)}%* do teto do mês.\n` +
          `Teto: ${brlNa(limite.limite_mensal, base)} | Gasto atual: ${brlNa(total, base)}`,
          (nome, seed) => templateLimite(nome, alvo, pct, total, limite.limite_mensal, seed, base));

        // Só marca se saiu de verdade — senão o aviso do mês morre num envio
        // que falhou e o teto estoura calado. A próxima escrita tenta de novo.
        if (enviado) {
          const m = await marcarAlertaEnviado(limite);
          if (m.error) console.warn('[limites] flag alerta:', m.error.message);
        }
      }
    }
  }

  await verificarLimiteGeral(grupoId, phone, user, mesRef, gastos || []);

  // ⚠️ TOLERANTE E SEPARADO: um teto anual que falhe não pode derrubar o
  // alerta MENSAL, que é o que a base inteira usa hoje.
  try { await verificarLimiteAnual(grupoId, phone, user, mesRef.slice(0, 4)); }
  catch (e) { console.warn('[limites] pass anual:', e && e.message); }
  // Divisão da renda em potes (migration 234). Mesmo cuidado: separado e
  // tolerante — um pote que falhe não derruba os alertas de limite.
  try {
    await require('./divisaoRenda').verificarPotes({
      grupoId, phone, mesRef, moeda: base, avisarGrupo, templateLimite, brl: brlNa,
    });
  } catch (e) { console.warn('[limites] pass potes:', e && e.message); }
}


// ── LIMITES ANUAIS ───────────────────────────────────────────────────────────
//
// Pedido de cliente (set/2026): "limites mensais e anuais — o de vocês é
// somente mensal". Gasto sazonal (IPVA, seguro, viagem) estoura um mês e cabe
// no ano; sem teto anual não há como planejar isso.
//
// ⚠️ NÃO PRECISA DA COLUNA `periodo` PRA FUNCIONAR, e isso é de propósito. O
// teto anual mora na MESMA `category_limits`, com `mes_referencia` guardando
// só o ano ('2026'). Como os dois passes filtram por `mes_referencia`, eles se
// separam sozinhos — e se a migration 171 ainda não rodou, o pass anual
// simplesmente não acha linha nenhuma e sai. Pedir `periodo` no `select` aqui
// mataria o alerta MENSAL de todo mundo até a migration rodar (é a lição do
// `getUser` do Grow, registrada no CLAUDE.md).
const ALVO_GERAL_ANUAL = 'gasto geral do ano';

/**
 * Verifica os tetos ANUAIS do grupo (categoria + geral).
 *
 * ⚠️ SÓ LÊ AS TRANSAÇÕES DO ANO SE HOUVER ALGUM TETO ANUAL. A leitura do ano
 * inteiro é bem mais cara que a do mês, e a esmagadora maioria dos grupos não
 * usa teto anual — pagar essa consulta em todo lançamento de todo mundo pra
 * quase sempre não ter nada pra checar sairia caro no egress (o custo do
 * Supabase é o NÚMERO de idas, ver CLAUDE.md).
 */
async function verificarLimiteAnual(grupoId, phone, user, ano) {
  const { data: limitesAno } = await supabase.from('category_limits')
    .select('*').eq('grupo_id', grupoId).eq('mes_referencia', ano);

  const u = user && user.meta_anual !== undefined ? user : (await supabase.from('users')
    .select('meta_anual, meta_anual_ativo, meta_anual_alerta_ativo, meta_anual_alerta_pct, meta_anual_alerta_enviado, phone')
    .eq('grupo_ativo', grupoId).limit(1).maybeSingle()
    .then((r) => r.data, () => null));

  const metaAno = Number(u?.meta_anual) || 0;
  const metaValeAgora = metaAno
    && (u.meta_anual_ativo ?? true)
    && (u.meta_anual_alerta_ativo ?? true)
    && u.meta_anual_alerta_enviado !== ano;

  const temCategoria = (limitesAno || []).some(
    (l) => l.ativo !== false && l.limite_mensal && !l.alerta_enviado);

  if (!temCategoria && !metaValeAgora) return;   // nada a checar → nada a ler

  const base = await require('./moeda').moedaBaseDoGrupo(grupoId);

  // Mesma leitura tolerante e o mesmo `ehTransferencia` do pass mensal — se as
  // duas somas divergirem, o cliente recebe dois avisos que não fecham entre si.
  const q = (campos) => supabase.from('transacoes').select(campos)
    .eq('grupo_id', grupoId).eq('tipo', 'Gasto')
    .gte('data', `${ano}-01-01`).lt('data', `${Number(ano) + 1}-01-01`);
  let r = await q('valor, categoria, transferencia, ignorar_em');
  if (r.error) r = await q('valor, categoria, transferencia');
  const { ehTransferencia } = require('./resumoTransacoes');
  const gastosAno = (r.data || []).filter((g) => !ehTransferencia(g));

  // ── Teto anual POR CATEGORIA ───────────────────────────────────────────
  if (temCategoria) {
    const { data: cats } = await supabase
      .from('categorias').select('id, nome, parent_id').eq('grupo_id', grupoId);

    for (const limite of limitesAno) {
      if (limite.ativo === false || !limite.limite_mensal || limite.alerta_enviado) continue;
      const nomes = new Set(nomesDoLimite(limite.categoria, cats));
      const total = gastosAno
        .filter((g) => nomes.has(limpaCat(g.categoria)))
        .reduce((s, g) => s + (g.valor || 0), 0);

      const pct = (total / limite.limite_mensal) * 100;
      if (pct < (limite.percentual_alerta || 80)) continue;

      const nomeCat = String(limite.categoria || '').replace(/\p{Extended_Pictographic}/gu, '').trim();
      // "seu limite de Carro no ano" — o template encaixa o alvo depois de
      // "limite de", então o rótulo precisa ler natural nessa posição.
      const alvo = `${nomeCat} no ano`;
      const enviado = await avisarGrupo(grupoId, phone,
        `⚠️ *Limite anual de ${limite.categoria}*: os gastos do ano chegaram a *${pct.toFixed(0)}%* do teto.\n` +
        `Teto do ano: ${brlNa(limite.limite_mensal, base)} | Gasto no ano: ${brlNa(total, base)}`,
        (nome, seed) => templateLimite(nome, alvo, pct, total, limite.limite_mensal, seed, base));

      if (enviado) {
        await supabase.from('category_limits').update({ alerta_enviado: true }).eq('id', limite.id);
      }
    }
  }

  // ── Teto GERAL do ano ──────────────────────────────────────────────────
  if (!metaValeAgora) return;
  const totalAno = gastosAno.reduce((s, g) => s + (g.valor || 0), 0);
  const pctAno = (totalAno / metaAno) * 100;
  if (pctAno < (u.meta_anual_alerta_pct ?? 80)) return;

  const enviado = await avisarGrupo(grupoId, phone,
    `🚨 *Limite geral do ANO*: os gastos de ${ano} chegaram a *${pctAno.toFixed(0)}%* da meta anual.\n` +
    `Meta do ano: ${brlNa(metaAno, base)} | Gasto no ano: ${brlNa(totalAno, base)}`,
    (nome, seed) => templateLimite(nome, ALVO_GERAL_ANUAL, pctAno, totalAno, metaAno, seed, base));

  if (!enviado) return;   // não queima o aviso do ano num envio que falhou
  try {
    await supabase.from('users').update({ meta_anual_alerta_enviado: ano })
      .eq('phone', u.phone || String(phone || '').replace(/\D/g, ''));
  } catch (e) { console.warn('[limite anual] flag alerta:', e.message); }
}

/** Alerta quando o gasto TOTAL do mês atinge o % da meta mensal. */
async function verificarLimiteGeral(grupoId, phone, user, mesRef, gastos) {
  let u = user;
  if (!u || u.meta_mensal === undefined) {
    const { data } = await supabase.from('users')
      .select('meta_mensal, meta_mensal_ativo, meta_mensal_alerta_ativo, meta_mensal_alerta_pct, meta_mensal_alerta_enviado, phone')
      .eq('grupo_ativo', grupoId).limit(1).maybeSingle();
    u = data;
  }
  if (!u) return;

  const meta = u.meta_mensal || 0;
  const ativo = u.meta_mensal_ativo ?? true;
  const alertaAtivo = u.meta_mensal_alerta_ativo ?? true;
  const pctAlerta = u.meta_mensal_alerta_pct ?? 80;
  if (!meta || !ativo || !alertaAtivo) return;
  if (u.meta_mensal_alerta_enviado === mesRef) return; // já avisou este mês
  const base = await require('./moeda').moedaBaseDoGrupo(grupoId);

  const total = (gastos || []).reduce((s, g) => s + (g.valor || 0), 0);
  const pct = (total / meta) * 100;
  if (pct < pctAlerta) return;

  const enviado = await avisarGrupo(grupoId, phone,
    `🚨 *Limite geral do mês*: os gastos chegaram a *${pct.toFixed(0)}%* da meta.\n` +
    `Meta: ${brlNa(meta, base)} | Gasto total: ${brlNa(total, base)}`,
    (nome, seed) => templateLimite(nome, ALVO_GERAL, pct, total, meta, seed, base));

  if (!enviado) return; // não queima o aviso do mês num envio que falhou

  // Marca como avisado neste mês (defensivo: coluna pode não existir ainda).
  try {
    await supabase.from('users')
      .update({ meta_mensal_alerta_enviado: mesRef })
      .eq('phone', u.phone || String(phone || '').replace(/\D/g, ''));
  } catch (e) { console.warn('[limite geral] flag alerta:', e.message); }
}

/**
 * Versão à prova de erro pros caminhos de ESCRITA (painel e sync do Open
 * Finance): o alerta é um efeito colateral e nunca pode derrubar o lançamento
 * nem atrasar a resposta da API.
 */
function verificarLimiteEmBackground(grupoId, phone, user) {
  setImmediate(() => {
    verificarLimite(grupoId, phone, user)
      .catch((e) => console.error('[limites] alerta falhou:', e && e.message));
  });
}


// ── A CHAVE QUE SEPARA MENSAL DE ANUAL ───────────────────────────────────────
//
// Os dois tetos moram na MESMA tabela; quem os distingue e o mes_referencia:
// 4 caracteres (2026) = ano, 7 (2026-09) = mes. A unique do banco e por essa
// coluna, entao a separacao ja vem de graca e sem constraint nova.
//
// ⚠️ FONTE UNICA de proposito: a rota, o servico de alerta e o painel tem de
// concordar em qual linha e anual. Tres copias dessa comparacao seriam tres
// chances de um teto anual ser lido como mensal (ou sumir da tela).
const ehChaveAnual = (ref) => String(ref || '').trim().length === 4;

/** Chave de gravacao: ano quando o periodo e anual, mes caso contrario. */
function chaveDoPeriodo(periodo, ref, hojeISO) {
  const hoje = hojeISO || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  return periodo === 'anual'
    ? String(ref || hoje).slice(0, 4)
    : String(ref || hoje).slice(0, 7);
}

// ── HERANÇA: O LIMITE MENSAL CONTINUA VALENDO NOS MESES SEGUINTES ───────────
//
// Cada linha de `category_limits` mensal vale do mês dela em diante, até
// aparecer outra da MESMA categoria num mês posterior. Sem isso o teto sumia na
// virada do mês (chamado de 02/12/2026).
//
// ⚠️ APAGAR NÃO É `delete`: é gravar no mês uma linha com teto 0 (`ativo:false`).
// Um `delete` faria o teto do mês anterior reaparecer. Ver `removerLimite`.
//
// ⚠️ A herança começa em 2026-11. Antes disso cada mês nascia vazio e o apagado
// não deixava rastro: herdar de mais longe ressuscitaria limite excluído.
//
// ⚠️ O teto ANUAL não é herdado. O painel espelha esta régua em
// sora-frontend/lib/limite-heranca.ts (eval de lá compara contra esta).
const INICIO_HERANCA = '2026-11';

const ehRemovido = (l) => !(Number(l?.limite_mensal) > 0);

/** Os limites MENSAIS que valem em `mes` ('AAAA-MM'), a partir das linhas cruas. */
function limitesDoMes(linhas, mes) {
  const piso = mes < INICIO_HERANCA ? mes : INICIO_HERANCA;
  const porCategoria = new Map();
  for (const l of linhas || []) {
    const ref = String(l.mes_referencia || '');
    if (ehChaveAnual(ref) || ref < piso || ref > mes) continue;
    const chave = limpaCat(l.categoria);
    const atual = porCategoria.get(chave);
    if (!atual || ref > atual.ref) porCategoria.set(chave, { ref, linhas: [l] });
    else if (ref === atual.ref) atual.linhas.push(l);
  }
  return [...porCategoria.values()]
    .flatMap((g) => g.linhas)
    .filter((l) => !ehRemovido(l))
    // Linha herdada: o aviso é POR MÊS, então o `alerta_enviado` do mês de
    // origem não vale aqui.
    .map((l) => (l.mes_referencia === mes
      ? l
      : { ...l, mes_referencia: mes, alerta_enviado: false, herdado_de: l.mes_referencia }));
}

/** Lê do banco e resolve. Devolve `{ data, error }` como o Supabase. */
async function buscarLimitesDoMes(grupoId, mes) {
  const piso = mes < INICIO_HERANCA ? mes : INICIO_HERANCA;
  const { data, error } = await supabase.from('category_limits').select('*')
    .eq('grupo_id', grupoId).gte('mes_referencia', piso).lte('mes_referencia', mes);
  return { data: error ? null : limitesDoMes(data, mes), error };
}

/**
 * Cria ou altera um teto. O que não vier (`percentual_alerta`, `ativo`) é
 * mantido do limite que já valia no mês — inclusive o herdado.
 */
async function gravarLimite({ grupoId, categoria, valor, percentual, ativo, periodo, ref }) {
  const mesRef = chaveDoPeriodo(periodo, ref);
  const anual = periodo === 'anual';
  let vigentes;
  if (anual) {
    const r = await supabase.from('category_limits').select('*')
      .eq('grupo_id', grupoId).eq('mes_referencia', mesRef);
    if (r.error) return r;
    vigentes = (r.data || []).filter((l) => !ehRemovido(l));
  } else {
    const r = await buscarLimitesDoMes(grupoId, mesRef);
    if (r.error) return r;
    vigentes = r.data;
  }
  const antes = vigentes.find((l) => l.categoria === categoria)
    || vigentes.find((l) => limpaCat(l.categoria) === limpaCat(categoria));

  const payload = {
    grupo_id: grupoId,
    categoria: antes?.categoria || categoria,
    limite_mensal: valor,
    percentual_alerta: percentual || antes?.percentual_alerta || 80,
    mes_referencia: mesRef,
    ativo: typeof ativo === 'boolean' ? ativo : antes?.ativo !== false,
  };
  const grava = (p) => supabase.from('category_limits')
    .upsert(p, { onConflict: 'grupo_id,categoria,mes_referencia' }).select().single();
  // `periodo` é tolerante: sem a migration 171 a coluna não existe.
  const r = await grava({ ...payload, periodo: anual ? 'anual' : 'mensal' });
  return r.error ? grava(payload) : r;
}

/** Apaga um teto sem deixar o do mês anterior voltar. */
async function removerLimite(grupoId, id) {
  const { data: l, error } = await supabase.from('category_limits').select('*')
    .eq('id', id).eq('grupo_id', grupoId).maybeSingle();
  if (error || !l) return { error };

  const ref = String(l.mes_referencia || '');
  if (ehChaveAnual(ref) || ref < INICIO_HERANCA) {
    return supabase.from('category_limits').delete().eq('id', l.id);
  }
  // O mês de origem fica intacto (histórico); o marcador entra do mês atual em
  // diante.
  const hoje = chaveDoPeriodo('mensal');
  return supabase.from('category_limits').upsert({
    grupo_id: grupoId, categoria: l.categoria,
    mes_referencia: ref > hoje ? ref : hoje,
    limite_mensal: 0, ativo: false, alerta_enviado: false,
    percentual_alerta: l.percentual_alerta || 80,
  }, { onConflict: 'grupo_id,categoria,mes_referencia' });
}

/** Marca o aviso do mês. Limite herdado ganha aqui a linha do mês corrente. */
async function marcarAlertaEnviado(l) {
  if (!l.herdado_de) {
    return supabase.from('category_limits').update({ alerta_enviado: true }).eq('id', l.id);
  }
  const r = await supabase.from('category_limits').insert({
    grupo_id: l.grupo_id, categoria: l.categoria, mes_referencia: l.mes_referencia,
    limite_mensal: l.limite_mensal, percentual_alerta: l.percentual_alerta,
    ativo: l.ativo !== false, alerta_enviado: true,
  });
  if (!r.error) return r;
  // A linha do mês nasceu no meio do caminho: só a flag, sem pisar no valor.
  return supabase.from('category_limits').update({ alerta_enviado: true })
    .eq('grupo_id', l.grupo_id).eq('categoria', l.categoria).eq('mes_referencia', l.mes_referencia);
}

module.exports = {
  INICIO_HERANCA, ehRemovido, limitesDoMes, buscarLimitesDoMes,
  gravarLimite, removerLimite, marcarAlertaEnviado,
  verificarLimite, verificarLimiteEmBackground, verificarLimiteAnual, avisarGrupo,
  templateLimite, ALVO_GERAL, ALVO_GERAL_ANUAL, limpaCat, nomesDoLimite,
  ehChaveAnual, chaveDoPeriodo,
};
