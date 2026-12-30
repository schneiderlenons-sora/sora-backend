const supabase = require('../db/supabase');
const { enviarTexto, enviarMenu, enviarImagem, enviarBotaoLink } = require('../services/mensageiro');
// Alerta de limite: uma implementação só, compartilhada com o painel e com o
// sync do Open Finance. Vai por TEMPLATE porque, em grupo, quem não lançou está
// fora da janela de 24h e o texto livre falharia calado pra essa pessoa.
const { verificarLimite } = require('../services/limites');
const { resolvidasNoMes } = require('../services/resolvidasNoMes');
const { nomeConectado, MENSAGEM_CONTA_CONECTADA } = require('../services/contaConectada');
// Conta do Open Finance nunca tem saldo ajustado à mão (regra de ouro).
const { moverSaldo, gravarSaldo, avisoContaDoBanco } = require('../services/saldoCarteira');
const { analisarGastos } = require('../services/ia');
const APP_URL_TX = process.env.NEXT_PUBLIC_APP_URL || 'https://forsora.com';
const SORA_CAPA_TX = process.env.SORA_CAPA_URL || `${APP_URL_TX}/sora-capa.png`;
const { criarPendente, buscarPendente, removerPendente } = require('../services/pendentes');
// "Comprei agora, pago depois" (convênio/fiado/vence dia X): ver o SALVAR.
const { detectarPagarDepois, limparPrazo, fmtDiaMes } = require('../services/pagarDepois');
const { convenioDaMensagem, aceitaConvenio, falaConvenio } = require('../services/convenio');
const hojeSPtx = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const { categorizarDescricao } = require('../services/categorizar');
// Sugestões 002 e 003 de cliente (Fábio, 05/10/2026): a descrição aparece na
// confirmação, e com a grafia que a pessoa escreveu.
const { grafiaOriginal, linhaDescricao } = require('../services/descricaoTx');
// Conta em moeda estrangeira (migration 144) — o patrimônio soma na moeda BASE
// do grupo (migration 168).
const {
  normalizarMoeda: normalizarMoedaTx,
  taxasParaBase: taxasParaBaseTx,
  moedaBaseDoGrupo: moedaBaseTx,
  somarSaldos: somarSaldosTx,
  camposTransacao,
  formatar: fmtMoedaTx,
  MOEDAS: MOEDAS_TX,
} = require('../services/moeda');
const {
  aPagarCartoes,
  avisoParcial: avisoParcialCartoes,
} = require('../services/aPagarCartoes');
// Emoji e hierarquia das categorias vêm do BANCO (o mapa daqui é só fallback).
const { arvoreDoGrupo, emojiPara, familiaDe, limpar: limparCat } = require('../services/categoriasArvore');
// Regra canônica do que NÃO é consumo — a mesma do painel. Duplicar a regra aqui
// foi o que fez o zap somar fatura e transferência e divergir da tela.
const { ehTransferencia } = require('../services/resumoTransacoes');
const { blocoDividas, lerDividas } = require('../services/resumoDividas');

// Intervalo de datas de um período de consulta (resumo/busca), no fuso de São
// Paulo (UTC-3, sem horário de verão). fim=null → até agora. Retorna null quando
// não há período (a query fica sem filtro de data — mostra os recentes).
/**
 * @param {string|null} p          rótulo fixo ("mes", "hoje", …)
 * @param {{inicio:string,fim:string,label:string}} [explicito]
 *        Intervalo já resolvido pelo interpretador — "em setembro", "julho
 *        e agosto", "últimos 3 meses".
 *
 * ⚠️ O EXPLÍCITO VENCE. Esses períodos não cabem no enum daqui: um rótulo
 * por combinação de mês seria uma lista sem fim (e "julho e agosto" nem
 * rótulo tem). Quem sabe resolvê-los é o parser de linguagem, então ele
 * manda as DATAS prontas e este switch continua cuidando só do que é fixo.
 */
function intervaloPeriodo(p, explicito) {
  if (explicito?.inicio && explicito?.fim) {
    return {
      inicio: new Date(explicito.inicio),
      fim: new Date(explicito.fim),
      label: explicito.label || 'NO PERÍODO',
    };
  }
  if (!p) return null;
  const [Y, M, D] = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).split('-').map(Number);
  const spIni = (y, mo, d) => new Date(Date.UTC(y, mo - 1, d, 3, 0, 0)); // meia-noite SP em UTC
  const DIA = 864e5;
  const hoje0 = spIni(Y, M, D);
  const dow = new Date(Date.UTC(Y, M - 1, D)).getUTCDay();        // 0=dom … 6=sáb
  const segunda = new Date(hoje0.getTime() - ((dow === 0 ? 6 : dow - 1) * DIA));
  // Todo período BOUNDED tem teto (fim) — senão transações FUTURAS (ex.: 2ª/3ª
  // parcela de uma compra parcelada, datadas nos próximos meses) vazam pra dentro
  // do período atual e inflam os gastos. "mês" vai até o 1º do mês seguinte.
  switch (p) {
    case 'hoje':           return { inicio: hoje0, fim: new Date(hoje0.getTime() + DIA), label: 'DE HOJE' };
    case 'ontem':          return { inicio: new Date(hoje0.getTime() - DIA), fim: hoje0, label: 'DE ONTEM' };
    case 'semana':         return { inicio: segunda, fim: new Date(segunda.getTime() + 7 * DIA), label: 'DESTA SEMANA' };
    case 'semana_passada': return { inicio: new Date(segunda.getTime() - 7 * DIA), fim: segunda, label: 'DA SEMANA PASSADA' };
    case 'mes_passado':    return { inicio: spIni(M === 1 ? Y - 1 : Y, M === 1 ? 12 : M - 1, 1), fim: spIni(Y, M, 1), label: 'DO MÊS PASSADO' };
    case 'ano':            return { inicio: spIni(Y, 1, 1), fim: spIni(Y + 1, 1, 1), label: 'DESTE ANO' };
    case 'mes':            return { inicio: spIni(Y, M, 1), fim: spIni(Y, M + 1, 1), label: 'DO MÊS' };
    default:               return null;
  }
}

// Mapa de emoji por categoria/subcategoria (chave normalizada: sem emoji, sem acento, lowercase)
const EMOJIS_MAP = {
  // Categorias principais
  'mercado':'🛒', 'supermercado':'🛒',
  'transporte':'🚗',
  'alimentacao':'🍽️', 'alimentação':'🍽️', 'restaurante':'🍽️',
  'lazer e entretenimento':'🎬', 'lazer':'🎬',
  'saude':'💊', 'saúde':'💊',
  'aluguel':'🏠', 'moradia':'🏠',
  'educacao':'📚', 'educação':'📚',
  'casa':'🏠',
  'salario':'💰', 'salário':'💰',
  'recebimento':'💰',
  'transferencias':'🔄', 'transferências':'🔄',
  'internet':'🛜',
  'pet':'🐶',
  'padaria':'🥖',
  'assinaturas':'📺',
  'vestuario':'👕', 'vestuário':'👕',
  'academia':'💪',
  'impostos':'📉',
  'viagem':'✈️',
  'doacoes':'🏷️', 'doações':'🏷️',
  'outros':'📦',
  'ajuste':'🔧',   // reconciliação de saldo (ajustar saldo) — categoria própria
  'escola':'🏫',
  // Categorias/subcategorias da 072
  'autocuidado':'🧼',
  'medico':'🩺', 'médico':'🩺',
  'plano de saude':'❤️‍🩹', 'plano de saúde':'❤️‍🩹',
  'vendas':'💵',
  'presente':'🎁',
  'combustivel':'⛽', 'combustível':'⛽',
  'seguro':'🔒',
  'filhos':'👶',
  'financiamento':'🔖',
  'extras':'📥',
  'trabalho/negocio':'💼', 'trabalho/negócio':'💼', 'trabalho negocio':'💼',
  'encomendas':'🚚',
  // Subcategorias de transporte
  'uber':'🚗', '99':'🚗', 'cabify':'🚗',
  // Subcategorias de alimentação / delivery
  'ifood':'🍔', 'i food':'🍔',
  'rappi':'🛵',
  // Subcategorias de streaming / assinaturas
  'netflix':'🎬', 'spotify':'🎵', 'disney+':'🎬', 'disney plus':'🎬',
  'prime video':'📺', 'hbo max':'📺', 'hbo':'📺',
  'globo play':'📺', 'globoplay':'📺',
  'youtube premium':'▶️', 'youtube':'▶️',
  'deezer':'🎵', 'apple music':'🎵',
  // Subcategorias de vestuário/moda
  'nike':'👟', 'adidas':'👟', 'puma':'👟', 'new balance':'👟',
  'shein':'👗', 'zara':'👗', 'riachuelo':'👗', 'renner':'👗', 'cea':'👗',
  'reserva':'👔',
  // Subcategorias de encomendas / marketplaces
  'amazon':'📦', 'shopee':'📦', 'mercado livre':'📦',
  'aliexpress':'📦', 'tiktok shop':'📦', 'magalu':'📦',
  // Subcategorias de saúde
  'farmacia':'💊', 'farmácia':'💊', 'drogaria':'💊',
  // Subcategorias de educação
  'udemy':'💻', 'coursera':'💻', 'duolingo':'📱', 'alura':'💻',
  // Pagamentos
  'pix':'💸', 'ted':'💸', 'boleto':'💸',
};

// ⚠️ ESTE MAPA NÃO É MAIS A FONTE DA VERDADE.
//
// Ele foi escrito ANTES da taxonomia v3/v4 (migrations 084→087) e ficou pra
// trás: Dentista, Fatura, Lanches, Financeiro e Barbeiro caíam no 📌 mesmo
// tendo 🦷 💳 🌮 💰 💈 gravados na tabela `categorias`.
//
// Hoje o emoji vem de `services/categoriasArvore` (o banco). Isto aqui é só
// rede de segurança pra categoria livre que o usuário digitou e não existe
// cadastrada. Categoria nova: cadastre com ícone, NÃO acrescente linha aqui.
function emojiDaCat(nome) {
  const limpo = (nome || '').replace(/\p{Emoji}/gu, '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  if (!limpo) return '📌';
  // Match exato
  if (EMOJIS_MAP[limpo]) return EMOJIS_MAP[limpo];
  // Match parcial (ex: "Lazer e Entretenimento" contém "lazer")
  for (const [key, emoji] of Object.entries(EMOJIS_MAP)) {
    if (limpo.includes(key) || key.includes(limpo)) return emoji;
  }
  return '📌';
}

// Gera ID curto de 6 caracteres
function gerarId() {
  return Math.random().toString(36).substring(2,8).toUpperCase();
}

// Limpa nome de categoria pra comparação: sem emoji, sem acento, lowercase
function limpaCat(s) {
  return (s || '').replace(/\p{Emoji}/gu, '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}

// Alerta de limite (geral e por categoria) mora em services/limites.js — o
// painel e o sync do Open Finance chamam a MESMA função. Antes esta lógica
// vivia aqui, e por isso o alerta só existia pra gasto lançado pelo zap.

// Busca a wallet padrão do user (se definida)
async function buscarWalletPadrao(userId) {
  if (!userId) return null;
  const { data: u } = await supabase
    .from('users')
    .select('wallet_padrao_id, wallets!users_wallet_padrao_id_fkey(id, nome)')
    .eq('id', userId)
    .single();
  return u?.wallets?.nome || null;
}

// Normaliza texto pra match: lowercase, sem acento
function normTxt(s) {
  // ⚠️ O `replace(/\s+/g, ' ')` NÃO É COSMÉTICO. Carteira cadastrada com dois
  // espaços no nome ("INFINITEPAY␣␣AFIAÇÃO" — caso real de cliente) nunca batia
  // no match exato, porque o que a pessoa digita tem UM espaço. A conta existia,
  // o nome era idêntico aos olhos, e a Sora respondia "não encontrei a conta".
  return (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ').trim();
}

// Testa se `trecho` aparece como palavra inteira em `texto`
function temPalavra(texto, trecho) {
  const esc = trecho.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${esc}(\\s|$)`).test(texto);
}

// Palavras de meio de pagamento — não fazem parte da descrição nem devem
// influenciar a categoria (o usuário só disse COMO pagou).
const PALAVRAS_PAGAMENTO = new Set(['debito', 'credito', 'pix', 'dinheiro']);

// Remove de um texto o nome da conta resolvida (sem acento, tolerante) e as
// palavras de meio de pagamento. Usado pra (a) categorizar sem o nome da conta
// poluir — ex.: "mercado pago" fazia o gasto cair em "Mercado" — e (b) deixar a
// descrição limpa: "ifood itau credito" → "ifood".
function limparReferenciaConta(texto, contaNome) {
  const contaWords = new Set(
    (contaNome ? normTxt(contaNome).split(/\s+/) : []).filter((w) => w.length > 1)
  );
  const out = [];
  for (const w of String(texto || '').split(/\s+/)) {
    const n = normTxt(w.replace(/[.,;]+$/, ''));
    if (!n) continue;
    if (contaWords.has(n)) continue;      // parte do nome da conta
    if (PALAVRAS_PAGAMENTO.has(n)) continue; // débito/crédito/pix/dinheiro
    out.push(w);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

// Distância de edição (Levenshtein) — usada no fuzzy match de conta com typo
// (ex.: "nubanck" → "nubank"). Iterativo, O(m*n), sem dependências.
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[n];
}

// Similaridade 0..1 entre duas strings (1 = iguais). Baseada na distância de
// edição relativa ao tamanho da maior.
function similaridade(a, b) {
  const maxLen = Math.max(a.length, b.length);
  if (!maxLen) return 0;
  return 1 - levenshtein(a, b) / maxLen;
}

// Refina a categoria usando as categorias/subcategorias REAIS do grupo.
// Ex: usuário tem subcategoria "Shein" → "gastei 290 na shein" vira Shein.
// Prioriza subcategorias e nomes mais longos (mais específicos).
async function refinarCategoria(grupoId, texto) {
  const t = normTxt(texto);
  if (!t) return null;
  const { data: cats } = await supabase.from('categorias')
    .select('nome, parent_id').eq('grupo_id', grupoId);
  if (!cats?.length) return null;
  const ordenadas = [...cats].sort((a, b) => {
    const espec = (b.parent_id ? 1 : 0) - (a.parent_id ? 1 : 0);
    return espec !== 0 ? espec : b.nome.length - a.nome.length;
  });
  for (const c of ordenadas) {
    const nome = normTxt(c.nome);
    if (!nome || nome === 'outros') continue;
    if (temPalavra(t, nome)) return c.nome;
  }
  return null;
}

// Detecta se o usuário citou uma conta existente no texto da mensagem.
// Ex: "gastei 290 na shein nubank" → conta "Nubank" (mais longo primeiro
// pra "Nubank Crédito" ganhar de "Nubank" quando aplicável).
async function detectarContaNoTexto(grupoId, texto, contasInjetadas = null) {
  const t = normTxt(texto);
  if (!t) return null;
  const contas = contasInjetadas || await listarContasAtivas(grupoId);
  const ord = [...contas].sort((a, b) => b.nome.length - a.nome.length);
  for (const c of ord) {
    if (temPalavra(t, normTxt(c.nome))) return c.nome;
  }
  return null;
}

// Casa um nome de carteira vindo da IA/parser (ex.: "conta nubank", "cartão
// nubank") com uma carteira REAL do grupo. NUNCA deixamos o valor da IA virar
// carteira verbatim: se não bate com nenhuma conta real, retorna null e o fluxo
// cai pra detecção no texto / padrão / pergunta (evita carteira-fantasma tipo
// "conta nubank", que não existe e faz o saldo não ser ajustado). Retorna o
// nome CANÔNICO da carteira real.
async function resolverCarteiraReal(grupoId, nomeInformado, contasInjetadas = null) {
  const alvo = normTxt(nomeInformado);
  if (!alvo) return null;
  const contas = contasInjetadas || await listarContasAtivas(grupoId);
  if (!contas.length) return null;
  // 1) match exato normalizado
  const exato = contas.find(c => normTxt(c.nome) === alvo);
  if (exato) return exato.nome;
  // 2) tira ruído comum ("conta", "cartão", "banco", conectivos) e tenta exato
  const semRuido = alvo.replace(/\b(conta|carteira|cartao|banco|no|na|do|da|de|em)\b/g, '').replace(/\s+/g, ' ').trim();
  if (semRuido && semRuido !== alvo) {
    const hit = contas.find(c => normTxt(c.nome) === semRuido);
    if (hit) return hit.nome;
  }
  // 3) nome real aparece como palavra dentro do informado ("conta nubank" ⊃
  //    "nubank"); prefere o mais longo ("Nubank Crédito" antes de "Nubank").
  for (const c of [...contas].sort((a, b) => b.nome.length - a.nome.length)) {
    const nome = normTxt(c.nome);
    if (nome && (temPalavra(alvo, nome) || (semRuido && temPalavra(semRuido, nome)))) return c.nome;
  }
  // 3B) O INVERSO DO PASSO 3: o que a pessoa disse é parte do NOME DA CONTA.
  //
  //     ⚠️ ERA O BURACO. O passo 3 cobre "conta nubank" ⊃ "nubank"; faltava
  //     "nubank" ⊂ "Nubank Crédito", que é como as pessoas falam — ninguém diz
  //     o sufixo. Medido na conta de um cliente: "nubank", "vendas" e "afiacao"
  //     devolviam null com as contas "Nubank Crédito", "INFINITEPAY VENDAS" e
  //     "INFINITEPAY  AFIAÇÃO" cadastradas. É o "não encontrei a conta" do relato.
  //
  //     ⚠️ SÓ DECIDE SE FOR ÚNICO, e esta é a trava que torna o passo seguro.
  //     Com "Nubank" E "Nubank Crédito" na mesma conta, dizer "nubank" casaria
  //     com as duas — e escolher uma seria lançar no lugar errado em silêncio.
  //     Duas ou mais candidatas devolve null de propósito: quem chama PERGUNTA
  //     de qual conta foi, que é o comportamento seguro que já existe.
  //
  //     ⚠️ E o caso "Nubank" + "Nubank Crédito" com a pessoa dizendo "nubank"
  //     nem chega aqui: o passo 1 (exato) já resolveu. Este passo só roda
  //     quando NENHUM nome bate exatamente.
  //
  //     ⚠️ PALAVRA INTEIRA (`temPalavra`), nunca pedaço solto: sem isso "pay"
  //     casaria com PagBank, PicPay e InfinitePay ao mesmo tempo. E no mínimo 2
  //     caracteres — com 1, qualquer letra solta viraria candidata.
  const termo = semRuido || alvo;
  if (termo.length >= 2) {
    const dentro = contas.filter((c) => temPalavra(normTxt(c.nome), termo));
    if (dentro.length === 1) return dentro[0].nome;
    // ⚠️ Ambíguo NÃO cai no fuzzy abaixo: ele escolheria a de maior
    // similaridade entre contas que a pessoa não distinguiu, e um palpite aqui
    // é dinheiro lançado na conta errada.
    if (dentro.length > 1) return null;
  }

  // 4) fuzzy (typos): melhor similaridade acima de um limiar ALTO. Abaixo disso
  //    NÃO chuta (retorna null) — quem chama vai perguntar de qual conta foi.
  const base = semRuido || alvo;
  let melhor = null, melhorSim = 0;
  for (const c of contas) {
    const sim = similaridade(base, normTxt(c.nome));
    if (sim > melhorSim) { melhorSim = sim; melhor = c; }
  }
  if (melhor && melhorSim >= 0.8) return melhor.nome;
  return null;
}

// Lista as contas ATIVAS do grupo (pra perguntar de qual saiu a transação)
// Não filtra por `arquivada` na query (coluna pode não existir no schema) —
// filtra em JS de forma defensiva.
async function listarContasAtivas(grupoId) {
  if (!grupoId) return [];
  const { data, error } = await supabase
    .from('wallets')
    .select('id, nome, tipo, arquivada, of_conta_id')
    .eq('grupo_id', grupoId)
    .order('created_at', { ascending: true });
  if (error) {
    // Fallback: schema sem coluna arquivada → busca sem ela
    const { data: d2 } = await supabase
      .from('wallets')
      .select('id, nome, tipo, of_conta_id')
      .eq('grupo_id', grupoId)
      .order('created_at', { ascending: true });
    return d2 || [];
  }
  return (data || []).filter(w => !w.arquivada);
}

// Convênios ATIVOS do grupo (migration 253). select('*') de propósito: sem a
// 253 a coluna `convenio` não existe, o filtro falha e a lista sai vazia — o
// salvar segue idêntico ao de antes. Só é chamada quando a mensagem fala em
// convênio (ver falaConvenio), pra não custar uma ida ao banco por gasto.
async function listarConvenios(grupoId) {
  if (!grupoId) return [];
  const { data, error } = await supabase.from('wallets')
    .select('*').eq('grupo_id', grupoId).eq('convenio', true);
  if (error) return [];
  return (data || []).filter((w) => w.convenio === true && !w.arquivada && w.tipo === 'Crédito' && !w.of_conta_id);
}

// Grupo é compartilhado? Mesma convenção do painel: o grupo "Pessoal de X" é
// individual; qualquer outro nome é gestão compartilhada.
async function grupoCompartilhado(grupoId) {
  const { data } = await supabase.from('grupos').select('nome').eq('id', grupoId).maybeSingle();
  return !/pessoal/i.test(data?.nome || '');
}

// Primeiro nome de cada userId (pra mostrar "de quem" em grupo). Tolerante.
async function nomesPorId(ids) {
  const lista = [...new Set((ids || []).filter(Boolean))];
  if (!lista.length) return new Map();
  const { data } = await supabase.from('users').select('id, name').in('id', lista);
  return new Map((data || []).map(u => [u.id, (u.name || '').trim().split(' ')[0] || 'Membro']));
}

// ── HANDLER PRINCIPAL ─────────────────────────────────────────────
module.exports = async function handleTransacoes(data, ctx) {
  const { phone, grupoId, user, mensagem } = ctx;
  // Resumo, busca e saldo saem na moeda do GRUPO (Fase 3); o lançamento novo
  // fala a moeda da CONTA (ver `valorTxt` abaixo), que é a que a pessoa disse.
  const base = await moedaBaseTx(grupoId);
  const fmt = (v) => fmtMoedaTx(v, base);
  const simbolo = MOEDAS_TX[base].simbolo;

  // ── SALVAR ──────────────────────────────────────────────────────
  if (data.acao === 'salvar') {
    const valor = parseFloat(data.valor);
    const idCurto = gerarId();

    // Data da transação — pode ser anterior ("gastei 120 na adidas ontem").
    // dataTx (parser local) ou data (IA): 'YYYY-MM-DD'. Sem isso → hoje.
    // ── PAGAR DEPOIS (Ademir, 29/12/2026) ─────────────────────────────────
    // Convênio, fiado, a prazo, "vence dia 10": o gasto nasce como CONTA A
    // PAGAR (pago:false, data = vencimento) e o saldo não anda — a mesma
    // regra do painel pra data futura. Na FOTO a frase vem da legenda
    // (data.legendaPrazo, posto pelo webhook); no texto, da mensagem. Sem o
    // dia, pergunta (pendente 'vencimento_pagar_depois', handlers/pendentes).
    // Regra e gatilhos em services/pagarDepois.js (eval:pagar-depois).
    //
    // ── CONVÊNIO (migration 253, 30/12/2026) ──────────────────────────────
    // Com uma conta convênio cadastrada, "comprei 50 no convênio" vai pra ELA
    // (cartão manual: entra na conta única do mês). Aí o PAGAR DEPOIS não
    // roda — o vencimento é o do convênio. Sem convênio cadastrado, nada muda:
    // "no convênio" segue virando conta a pagar solta. Regra em
    // services/convenio.js (eval:convenio).
    const textoDoPrazo = data.legendaPrazo != null ? data.legendaPrazo : mensagem;
    const ehLegenda = data.legendaPrazo != null;
    let conveniosDoGrupo = [];
    let convenioNome = null;
    let convenioAmbiguo = null;
    if (data.tipo === 'Gasto' && !data.pagarDepois && falaConvenio(textoDoPrazo, data.carteira_nome)) {
      conveniosDoGrupo = await listarConvenios(grupoId);
      const r = convenioDaMensagem(textoDoPrazo, conveniosDoGrupo, { legenda: ehLegenda });
      if (r && r.nome) convenioNome = r.nome;
      else if (r && r.ambiguo) convenioAmbiguo = conveniosDoGrupo.filter((c) => r.ambiguo.includes(c.nome));
    }
    let prazo = null;
    if (data.tipo === 'Gasto' && !data.jaPago && !convenioNome && !convenioAmbiguo) {
      prazo = data.pagarDepois || detectarPagarDepois(textoDoPrazo, { hoje: hojeSPtx(), legenda: ehLegenda });
    }
    // O leitor local às vezes toma a frase do prazo por nome de conta
    // ("gastei 100 no mercado, vence dia 10" → conta "vence"). Sem isto a
    // Sora dizia "não encontrei a conta que você mencionou" e perguntava.
    if (prazo && data.carteira_nome && !limparPrazo(data.carteira_nome)) data.carteira_nome = null;
    if (prazo?.semDia && user?.id) {
      const { legendaPrazo: _l, pagarDepois: _p, ...semPrazo } = data;
      await criarPendente({
        userId: user.id,
        tipoPergunta: 'vencimento_pagar_depois',
        contexto: { data: semPrazo, mensagem },
        expiresInMin: 60,
      });
      await enviarTexto(phone,
        `🗓️ Vou anotar ${fmt(valor)}${data.categoria ? ` em ${data.categoria}` : ''} como *conta a pagar*, sem tirar do seu saldo agora.\n\n` +
        `*Qual dia vence?* Ex.: \`dia 10\`\n\n` +
        'Se já pagou, responda *já paguei*.');
      return;
    }
    const pendenteAte = prazo?.vencimento || null;
    if (pendenteAte && data.observacao) data.observacao = limparPrazo(data.observacao) || data.observacao;
    const dataIso = pendenteAte || data.dataTx || data.data || null;
    const dataTsISO = dataIso ? new Date(dataIso + 'T12:00:00.000Z').toISOString() : new Date().toISOString();
    const dataFmt = new Date(dataTsISO).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

    // ── Resolve a conta ANTES de categorizar ──────────────────────
    // A categorização e a descrição precisam do texto SEM o nome da conta:
    // "mercado pago" fazia o gasto cair em "Mercado" e "itau credito" grudava
    // na descrição. Estratégia de conta:
    //   1) cita banco no texto → usa esse
    //   2) user tem wallet_padrao → usa esse
    //   3) user só tem 1 conta → usa essa (e marca como padrão)
    //   4) user não tem contas → 'Dinheiro'
    //   5) múltiplas, sem padrão → PERGUNTA (menu, mais abaixo)
    let precisaPerguntar = false;
    let contasAtivas   = [];
    let receitaRedirecionada = false; // recebimento que ia pra cartão → mandado p/ conta

    // A IA/parser pode mandar um nome de conta (ex.: "conta nubank"). NUNCA
    // confiamos verbatim: casamos com uma carteira REAL do grupo (exato → sem
    // ruído → palavra → fuzzy p/ typos). Se não bater com nenhuma, vira null.
    let carteiraNome = data.carteira_nome
      ? await resolverCarteiraReal(grupoId, data.carteira_nome)
      : null;
    // Caso 1: conta citada solta no texto (ex: "...na shein nubank" → Nubank)
    if (!carteiraNome) carteiraNome = await detectarContaNoTexto(grupoId, ctx.mensagem);
    // Convênio (ver CONVÊNIO acima): citado do jeito certo, manda nele. Achado
    // só pela palavra ("paguei o convênio 300" com a conta "Convênio") é plano
    // de saúde: descarta e segue como se nenhuma conta tivesse sido citada.
    let convenioRecusado = false;
    if (convenioNome) carteiraNome = convenioNome;
    else if (carteiraNome && conveniosDoGrupo.length) {
      const conv = conveniosDoGrupo.find((c) => normTxt(c.nome) === normTxt(carteiraNome));
      if (conv && !aceitaConvenio(textoDoPrazo, conv.nome, { legenda: ehLegenda })) {
        carteiraNome = null;
        convenioRecusado = true;
      }
    }
    // O usuário TENTOU citar uma conta mas não casou com nenhuma real → NÃO
    // chutamos na padrão; PERGUNTAMOS de qual conta foi (mais abaixo).
    const contaCitadaNaoResolvida = !!data.carteira_nome && !carteiraNome && !convenioRecusado;
    // Dois convênios e a mensagem não disse qual: pergunta SÓ entre eles (o
    // menu de sempre, com a conta temporária 'Dinheiro' revertida na escolha).
    if (convenioAmbiguo && convenioAmbiguo.length > 1) {
      carteiraNome = 'Dinheiro';
      precisaPerguntar = true;
      contasAtivas = convenioAmbiguo;
    }

    // ── CONTA CONECTADA AO OPEN FINANCE (pedido do dono, 23/12/2026) ─────────
    // O banco traz o lançamento sozinho: anotar aqui deixava o gasto EM DOBRO
    // (e era o que o card "Já chegou do banco" vivia juntando). Conta conectada
    // citada → não grava e diz o porquê. A padrão conectada é ignorada e o menu
    // de "de qual conta saiu?" só oferece conta manual. Mesma regra do painel
    // (POST /transacoes responde 409 'conta_conectada').
    const contasDoGrupo = await listarContasAtivas(grupoId);
    const ehConectadaTx = (nome) => nomeConectado(contasDoGrupo, nome);
    if (carteiraNome && ehConectadaTx(carteiraNome)) {
      await enviarTexto(phone,
        `🏦 ${MENSAGEM_CONTA_CONECTADA(`*${carteiraNome}*`)} Não anotei, pra não ficar em dobro.\n\n` +
        `Se foi em dinheiro ou em outra conta, me manda de novo dizendo qual.\n` +
        'Ex: `gastei 50 no mercado em dinheiro`');
      return;
    }
    // "em dinheiro" / "em espécie" sem carteira com esse nome: é Dinheiro. Só
    // em grupo com conta conectada (é a saída que a mensagem acima oferece);
    // nos outros o fluxo segue idêntico ao de antes.
    const temConectada = contasDoGrupo.some((c) => c.of_conta_id);
    const falouDinheiro = /\b(em|no|de|com|pelo)\s+dinheiro\b|\bem\s+esp[eé]cie\b/i.test(ctx.mensagem || '');
    const citouSoDinheiro = !data.carteira_nome || /dinheiro|esp[eé]cie/i.test(data.carteira_nome);
    if (temConectada && !carteiraNome && falouDinheiro && citouSoDinheiro) {
      carteiraNome = 'Dinheiro';
      contasAtivas = contasDoGrupo;   // não cair no "você ainda não tem contas"
    }

    // Texto limpo (sem o nome da conta resolvida + "débito/crédito/pix/dinheiro")
    // usado pra categorizar E pra virar a descrição.
    const textoCat = limparReferenciaConta(
      (pendenteAte ? limparPrazo(ctx.mensagem || '') : ctx.mensagem) || data.observacao || '', carteiraNome);

    // Refina categoria pelas categorias/subcategorias reais do grupo
    // (ex: subcategoria "Shein"). Só sobrescreve se achar algo melhor que Outros.
    const catRefinada = await refinarCategoria(grupoId, textoCat);
    if (catRefinada) data.categoria = catRefinada;

    // Fallback local-first: se ainda ficou vazio/"Outros", tenta pelo motor de
    // descrição (mesmo do OFX/Pluggy) — ex.: "paguei a enel" → Contas.
    if (!data.categoria || /^outros$/i.test(limpaCat(data.categoria))) {
      const sugestao = categorizarDescricao(textoCat);
      if (sugestao) data.categoria = sugestao;
    }

    // Regra do estabelecimento (migration 104) tem a ÚLTIMA palavra: se o
    // usuário já corrigiu "FernandoPeixoto" pra Autocuidado no painel, dizer
    // "gastei 40 no fernandopeixoto" no zap cai na categoria certa.
    try {
      const { categoriaPorRegra } = require('../services/regrasCategoria');
      const daRegra = await categoriaPorRegra(grupoId, textoCat);
      if (daRegra) data.categoria = daRegra;
    } catch { /* migration 104 pendente */ }

    // Descrição limpa: tira o nome da conta + meio de pagamento
    // ("ifood itau credito" → "ifood", "cachorro quente débito" → "cachorro quente").
    if (data.observacao) {
      const limpa = limparReferenciaConta(data.observacao, carteiraNome);
      if (limpa) data.observacao = limpa;
    }

    // Caso 2: wallet padrão — só quando o user NÃO tentou especificar conta.
    if (!carteiraNome && !contaCitadaNaoResolvida) {
      carteiraNome = await buscarWalletPadrao(user?.id);
      // Padrão conectada não recebe lançamento (ver acima): escolhe abaixo.
      if (carteiraNome && ehConectadaTx(carteiraNome)) carteiraNome = null;
    }

    // REGRA: recebimento NÃO cai em cartão de crédito (não dá pra receber num
    // cartão). Se a carteira resolvida (informada/texto/padrão) for um cartão,
    // descarta pra escolher uma conta bancária abaixo.
    if (data.tipo === 'Recebimento' && carteiraNome) {
      contasAtivas = await listarContasAtivas(grupoId);
      const atual = contasAtivas.find(c => normTxt(c.nome) === normTxt(carteiraNome));
      if (atual?.tipo === 'Crédito') { carteiraNome = null; receitaRedirecionada = true; }
    }

    if (!carteiraNome) {
      if (!contasAtivas.length) contasAtivas = await listarContasAtivas(grupoId);
      // Recebimento só considera contas bancárias (exclui cartões de crédito).
      // Conta conectada NUNCA é elegível: o banco já traz o lançamento.
      const conectadas = contasAtivas.filter(c => c.of_conta_id);
      const manuais = contasAtivas.filter(c => !c.of_conta_id);
      const elegiveis = data.tipo === 'Recebimento'
        ? manuais.filter(c => c.tipo !== 'Crédito')
        : manuais;

      // Só tem conta conectada (ou nenhuma manual que sirva): não chuta.
      if (!elegiveis.length && conectadas.length) {
        const nomes = conectadas.slice(0, 3).map(c => `*${c.nome}*`).join(', ');
        await enviarTexto(phone,
          `🏦 Suas contas (${nomes}) estão conectadas ao banco: o que sai delas chega sozinho pelo Open Finance, então não anotei, pra não ficar em dobro.\n\n` +
          'Se foi em dinheiro, me manda de novo assim:\n' +
          'Ex: `gastei 50 no mercado em dinheiro`');
        return;
      }

      if (elegiveis.length === 1) {
        // Caso 3: auto-elege a única conta elegível
        carteiraNome = elegiveis[0].nome;
        // Não força conta padrão (de gastos) por causa de um recebimento.
        if (data.tipo !== 'Recebimento' && user?.id) {
          await supabase.from('users')
            .update({ wallet_padrao_id: elegiveis[0].id })
            .eq('id', user.id);
        }
      } else if (elegiveis.length === 0) {
        // Caso 4: sem conta elegível — registra em "Dinheiro" e orienta criar
        carteiraNome = 'Dinheiro';
      } else {
        // Caso 5: múltiplas — PERGUNTA depois de salvar (menu só com elegíveis)
        precisaPerguntar = true;
        carteiraNome = 'Dinheiro';
        contasAtivas = elegiveis;
      }
    }

    // ── Moeda da conta (migration 144) — ESPELHA `routes/transacoes.js` ─────
    //
    // ⚠️ O CAMINHO DO ZAP NÃO CONVERTIA. O painel já lia o valor na moeda da
    // CONTA desde a 144, mas aqui não: "gastei 200" numa conta em coroa
    // gravava R$ 200 em vez de 200 kr (~R$ 110). O mesmo valor significava
    // coisas diferentes conforme o canal, e errava pra MENOS — dinheiro
    // sumindo do gasto, calado.
    //
    // ⚠️ `transacoes.valor` é BRL e `wallets.saldo` é NATIVO. São grandezas
    // diferentes na mesma operação: a linha guarda o convertido, e o saldo
    // da conta anda pelo valor que a pessoa falou. Somar o BRL no saldo
    // nativo corromperia a conta dela.
    //
    // Em conta BRL devolve `{ valor, moeda:null, ... }` e tudo fica idêntico
    // ao de antes — nenhuma ida de rede, nenhum campo novo.
    const walletDaTx = (await supabase.from('wallets')
      .select('*').eq('grupo_id', grupoId).ilike('nome', carteiraNome).maybeSingle()).data;
    // ⚠️ Conta ainda inexistente ('Dinheiro' criado logo abaixo) está na BASE.
    const baseTx   = await moedaBaseTx(grupoId);
    const moedaTx  = walletDaTx ? normalizarMoedaTx(walletDaTx.moeda) : baseTx;
    const tabelaTx = await taxasParaBaseTx([moedaTx], baseTx);
    const campoMoeda = camposTransacao(valor, moedaTx, tabelaTx, baseTx);

    // ⚠️ A CONFIRMAÇÃO TEM DE FALAR A MOEDA QUE A PESSOA FALOU. Responder
    // "Anotei R$ 200,00" a quem disse 200 em conta de coroa faz o lançamento
    // CERTO parecer errado — e é o momento em que ela decide se confia. Mostra
    // o nativo e o equivalente em real ao lado, que é a conta que ela faria.
    const valorTxt = campoMoeda.moeda
      ? `${fmtMoedaTx(campoMoeda.valor_moeda, campoMoeda.moeda)} (≈ ${fmtMoedaTx(campoMoeda.valor, baseTx)})`
      : `${fmt(valor)}`;

    // Salva a transação (mesmo se precisaPerguntar, registramos pra ter id)
    const linhaTx = {
      id_curto:     idCurto,
      grupo_id:     grupoId,
      criado_por:   user?.id || null,   // quem lançou (avatar em grupos)
      tipo:         data.tipo,
      categoria:    data.categoria || 'Outros',
      valor: campoMoeda.valor,   // SEMPRE na base do grupo (congelado, ver moeda.js)
      // ⚠️ SUGESTÃO 003 — A GRAFIA É A QUE A PESSOA ESCREVEU.
      //
      // `interpretarRapido` começa com `message.toLowerCase()` (dezenas de
      // regexes dependem disso) e a descrição é uma fatia desse texto — então
      // "Gastei 25 com Corrida de Uber" gravava `corrida de uber`. O cliente
      // pediu "igual à forma que o usuário lançou", e capitalizar só a
      // inicial daria "Corrida de uber": o exemplo dele tem DUAS maiúsculas.
      //
      // `grafiaOriginal` reencontra o trecho na mensagem original e devolve a
      // fatia como veio; quando a descrição não saiu do texto (a IA resume
      // "50 no zé delivery" como "bebida"), sobra a inicial maiúscula.
      observacao:   grafiaOriginal(data.observacao, mensagem),
      carteira_nome: carteiraNome,
      pago:         !pendenteAte,   // conta a pagar não sai do saldo (ver PAGAR DEPOIS)
      data:         dataTsISO
    };
    // Só em conta estrangeira. Sem a 144 as colunas não existem, e o retry
    // logo abaixo salva a transação sem elas em vez de perder o lançamento.
    if (campoMoeda.moeda) {
      linhaTx.moeda       = campoMoeda.moeda;
      linhaTx.valor_moeda = campoMoeda.valor_moeda;
      linhaTx.taxa_brl    = campoMoeda.taxa_brl;
    }
    let { data: txCriada, error: erroTx } = await supabase.from('transacoes')
      .insert(linhaTx).select().single();
    if (erroTx && campoMoeda.moeda) {
      delete linhaTx.moeda; delete linhaTx.valor_moeda; delete linhaTx.taxa_brl;
      ({ data: txCriada } = await supabase.from('transacoes').insert(linhaTx).select().single());
    }

    // Atualiza saldo da carteira (mesmo a temporária)
    const mult = data.tipo === 'Gasto' ? -1 : 1;
    const { data: wallet } = await supabase
      .from('wallets')
      .select('id, saldo, of_conta_id')
      .eq('grupo_id', grupoId)
      .ilike('nome', carteiraNome)
      .single();
    // Conta do banco: o saldo não anda, e a resposta explica por quê.
    const contaDoBanco = !!(wallet && wallet.of_conta_id);

    if (wallet) {
      // ⚠️ NATIVO, não BRL: gastar 200 kr tira 200 do saldo da conta em
      // coroa, não os R$ 110 que isso vale hoje. Mesma regra da rota.
      // Conta a pagar (PAGAR DEPOIS) não mexe no saldo: só o "Paguei" mexe.
      if (!pendenteAte) await moverSaldo(wallet, (campoMoeda.valor_moeda ?? campoMoeda.valor) * mult);
    } else if (carteiraNome === 'Dinheiro') {
      await supabase.from('wallets').upsert({
        grupo_id: grupoId, nome: 'Dinheiro', tipo: 'Dinheiro',
        saldo: pendenteAte ? 0 : (campoMoeda.valor_moeda ?? campoMoeda.valor) * mult
      }, { onConflict: 'grupo_id,nome' });
    }

    // Verifica limites — por categoria (subcategoria conta pro pai) + geral
    if (data.tipo === 'Gasto' && !pendenteAte) {
      await verificarLimite(grupoId, phone, user);
    }
    const anoteiTxt = `✅ Anotei ${valorTxt} em ${data.categoria || 'Outros'}` +
      (pendenteAte ? ` como *conta a pagar* em ${fmtDiaMes(pendenteAte)} (não saiu do saldo)` : '') + '.';

    const emoji = emojiPara(data.categoria, await arvoreDoGrupo(grupoId), emojiDaCat);
    const tipo  = data.tipo === 'Gasto' ? '🟥 Despesa' : '🟩 Receita';

    // ── CASO 4: sem contas — orienta criar ────────────────────────
    if (carteiraNome === 'Dinheiro' && !precisaPerguntar && contasAtivas.length === 0) {
      const msg =
        `${anoteiTxt}\n\n` +
        `⚠️ Você ainda não tem contas cadastradas, então registrei em *Dinheiro*.\n\n` +
        `🏦 *Crie suas contas* pra eu organizar direito.\n` +
        `Recomendo criar pelo painel (botão abaixo), onde dá pra escolher o tipo (corrente, poupança, crédito).\n\n` +
        `Ou me manda aqui o nome + saldo:\n` +
        `Ex: \`nubank 1000\` → Nubank Corrente com ${simbolo} 1.000\n` +
        `Ex: \`nubank crédito 5000\` → Nubank Crédito com limite ${simbolo} 5.000`;
      await enviarBotaoLink(phone, {
        message: msg,
        label: 'Criar no painel',
        url: `${APP_URL_TX}/contas-bancarias`,
      });
      // Cria pendente pra próxima mensagem (se for "nubank 1000", o handler cria a conta)
      if (user?.id) {
        await criarPendente({
          userId: user.id,
          tipoPergunta: 'criar_conta',
          contexto: { transacao_id: txCriada?.id, id_curto: idCurto },
          transacaoId: txCriada?.id,
        });
      }
      return;
    }

    // ── CASO 5: múltiplas contas, sem padrão — PERGUNTA ─────────
    if (precisaPerguntar && contasAtivas.length > 1) {
      const opcoesTexto = contasAtivas
        .map((c, i) => `${i + 1}️⃣ ${c.nome}`)
        .join('\n');

      // Intro diferente quando o user CITOU uma conta que não bateu com nenhuma.
      const intro = contaCitadaNaoResolvida
        ? `${anoteiTxt}\n\n` +
          `🤔 Não encontrei a conta que você mencionou entre as suas.`
        : anoteiTxt;

      const msg =
        `${intro}\n\n` +
        `❓ *De qual conta saiu?*\n${opcoesTexto}\n\n` +
        `Responde com o número ou o nome.`;
      await enviarTexto(phone, msg);

      // Salva pendente pra próxima mensagem resolver
      if (user?.id) {
        await criarPendente({
          userId: user.id,
          tipoPergunta: 'escolher_conta',
          contexto: {
            transacao_id: txCriada?.id,
            id_curto: idCurto,
            valor,
            opcoes: contasAtivas.map((c) => ({ id: c.id, nome: c.nome })),
            carteira_temp: carteiraNome, // 'Dinheiro' — pra reverter saldo
          },
          transacaoId: txCriada?.id,
        });
      }
      return;
    }

    // ── CASO PADRÃO: tudo normal ──────────────────────────────────
    const notaReceita = receitaRedirecionada
      ? `\n\n💡 Recebimento não entra em cartão de crédito — registrei em *${carteiraNome}*.`
      : '';
    // ⚠️ SUGESTÃO 002 — A DESCRIÇÃO ENTRA NA CONFIRMAÇÃO.
    //
    // Ela só mostrava a CATEGORIA, e categoria é um balde: "Alimentação" não
    // diz se foi o almoço ou o mercado. Sem a descrição, conferir o
    // lançamento exigia abrir o painel — que é justamente o que a Sora existe
    // pra evitar.
    //
    // `linhaDescricao` devolve `null` quando a descrição REPETE a categoria
    // ("uber 18" → descrição "uber", categoria "Uber"): aí a linha não
    // informaria nada e só alongaria a mensagem.
    const linhaDesc = linhaDescricao(txCriada?.observacao, data.categoria);
    const msg =
      (pendenteAte ? `✅ *Conta a pagar registrada!*\n\n` : `✅ *Transação registrada!*\n\n`) +
      `🔑 ID: \`${idCurto}\`\n` +
      (linhaDesc ? `${linhaDesc}\n` : '') +
      `${emoji} Categoria: ${data.categoria}\n` +
      `💸 Valor: ${valorTxt}\n` +
      `🔄 Tipo: ${tipo}\n` +
      `🏦 Conta: ${carteiraNome}\n` +
      `📅 ${pendenteAte ? 'Vence' : 'Data'}: ${dataFmt}${notaReceita}` +
      (pendenteAte ? `\n\n💡 Não saiu do seu saldo. Quando pagar, toque em *Paguei* em *Previstos → Contas*, no painel.` : '') +
      (walletDaTx?.convenio && data.tipo === 'Gasto'
        ? `\n\n💡 Entra na conta do convênio${walletDaTx.dia_vencimento ? ` que vence todo dia ${walletDaTx.dia_vencimento}` : ''}. Não saiu do seu saldo.`
        : '') +
      (contaDoBanco ? `\n\n${avisoContaDoBanco(carteiraNome)}` : '') + `\n\n` +
      `❌ Para desfazer: *excluir transação ${idCurto}*\n` +
      // ⚠️ Ensina a CORRIGIR no mesmo formato do "excluir" (relato Fábio,
      // out/2026): o cliente editava por "${idCurto} descrição X" e a Sora
      // criava transação nova. Agora funciona — e a dica evita a confusão.
      `✏️ Para corrigir: *${idCurto} valor 50* ou *${idCurto} descrição ...*`;

    await enviarMenu(phone, msg);
    return;
  }

  // ── CORRIGIR ÚLTIMA CARTEIRA ────────────────────────────────────
  // Usado quando o usuário fala "não, foi do nubank" depois de criar
  // uma transação na conta padrão. Move a última transação (criada
  // pelo user nas últimas 24h) pra carteira correta e reajusta saldos.
  if (data.acao === 'corrigir_ultima_carteira') {
    // Casa com uma carteira REAL (mesmo tratamento do salvar) pra não mover a
    // transação pra um nome-fantasma. Só cai no texto cru se não achar match.
    const novaCarteira = (await resolverCarteiraReal(grupoId, data.carteira_nome)) || data.carteira_nome;
    if (!novaCarteira) {
      await enviarTexto(phone, '❌ Não entendi pra qual conta corrigir. Tenta: "última foi do nubank"');
      return;
    }

    // Última transação do user (criada nas últimas 24h)
    const limite24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: rows } = await supabase
      .from('transacoes')
      .select('*')
      .eq('grupo_id', grupoId)
      .gte('created_at', limite24h)
      .order('created_at', { ascending: false })
      .limit(1);
    const tx = rows?.[0];

    if (!tx) {
      await enviarTexto(phone, '❌ Não achei nenhuma transação recente pra corrigir.');
      return;
    }

    // Transferência mexe em duas contas: trocar uma ponta aqui erraria o saldo.
    if (tx.tipo === 'Transferência') {
      await enviarTexto(phone, `🔁 Sua última movimentação foi uma transferência (*${tx.observacao}*). Para corrigir, mande *excluir transação ${tx.id_curto}* e transfira de novo.`);
      return;
    }

    // Lançamento manual não vai pra conta conectada: o banco já traz o dele
    // (mesma regra do salvar). Ele fica onde está; quem decide é a pessoa.
    if (!tx.of_tx_id && !tx.pluggy_tx_id && nomeConectado(await listarContasAtivas(grupoId), novaCarteira)) {
      await enviarTexto(phone,
        `🏦 ${MENSAGEM_CONTA_CONECTADA(`*${novaCarteira}*`)} Se esse gasto já chegou de lá, é só apagar este: *excluir transação ${tx.id_curto}*.`);
      return;
    }

    // Se já está na carteira certa, só responde
    if ((tx.carteira_nome || '').toLowerCase() === novaCarteira.toLowerCase()) {
      await enviarTexto(phone, `ℹ️ Essa transação já está em *${tx.carteira_nome}*.`);
      return;
    }

    // Importado que não entrou no saldo (215) troca de conta sem mexer nele.
    const mult = tx.fora_do_saldo === true || tx.pago === false ? 0 : tx.tipo === 'Gasto' ? -1 : 1;

    // Reverte saldo da carteira antiga
    const { data: walletAntiga } = await supabase
      .from('wallets').select('id, saldo, of_conta_id')
      .eq('grupo_id', grupoId).ilike('nome', tx.carteira_nome).single();
    if (walletAntiga) {
      // ⚠️ NATIVO: `wallets.saldo` está na moeda da conta e `valor` em BRL.
      //    Numa conta em coroa, mexer no saldo com o BRL erra ~45%.
      await moverSaldo(walletAntiga, -((tx.valor_moeda ?? tx.valor) * mult));
    }

    // Aplica saldo na carteira nova
    const { data: walletNova } = await supabase
      .from('wallets').select('id, saldo, of_conta_id')
      .eq('grupo_id', grupoId).ilike('nome', novaCarteira).single();
    if (walletNova) {
      await moverSaldo(walletNova, (tx.valor_moeda ?? tx.valor) * mult);
    } else {
      // Carteira não existe — cria automaticamente
      const { error: eCria } = await supabase.from('wallets').upsert({
        grupo_id: grupoId,
        nome:     novaCarteira,
        tipo:     novaCarteira.toLowerCase().includes('crédito') ? 'Crédito' : 'Corrente',
        saldo:    tx.valor * mult,
      }, { onConflict: 'grupo_id,nome' });

      // ⚠️ O ERRO PRECISA SER LIDO. Sem isto, uma falha aqui passava batida e a
      // transação era renomeada logo abaixo pra uma carteira que NÃO EXISTE —
      // conta-fantasma: a linha fica no banco sem pertencer a conta nenhuma,
      // então não mexe em saldo, não aparece no extrato da conta e some de
      // qualquer filtro por conta. Pro usuário é "o lançamento sumiu".
      //
      // Mesma família dos bugs já registrados no CLAUDE.md (investimentos da
      // migration 121, meta↔investimento): `await` sem checar `error` responde
      // sucesso por cima de uma gravação que não aconteceu.
      if (eCria) {
        console.error('[atualizar conta] falhei ao criar a carteira de destino:', eCria.message);
        // Desfaz o estorno feito na carteira antiga: a transação vai FICAR nela.
        if (walletAntiga) await gravarSaldo(walletAntiga, walletAntiga.saldo);
        await enviarTexto(phone,
          `❌ Não consegui mover pra *${novaCarteira}* — a conta não existe e não deu pra criar.\n` +
          `A transação continua em *${tx.carteira_nome}*. Cria a conta pelo painel e tenta de novo.`
        );
        return;
      }
    }

    // Atualiza a transação
    await supabase.from('transacoes')
      .update({ carteira_nome: novaCarteira })
      .eq('id', tx.id);

    await enviarTexto(phone,
      `✅ Atualizei! Última transação (*${tx.id_curto}*) agora está em *${novaCarteira}*.\n` +
      `💸 ${fmt(tx.valor)} — ${tx.observacao || tx.categoria}` +
      (walletNova && walletNova.of_conta_id ? `\n\n${avisoContaDoBanco(novaCarteira)}` : '')
    );
    return;
  }

  // ── APAGAR ──────────────────────────────────────────────────────
  if (data.acao === 'apagar') {
    let query = supabase.from('transacoes').select('*').eq('grupo_id', grupoId);

    if (data.idCurto) {
      query = query.eq('id_curto', data.idCurto);
    } else {
      query = query.order('created_at', { ascending: false }).limit(1);
    }

    const { data: rows } = await query;
    const tx = rows?.[0];

    if (!tx) {
      await enviarTexto(phone, '❌ Transação não encontrada.');
      return;
    }

    // Reverte o saldo da carteira (transferência: das DUAS contas)
    const ehTransf = tx.tipo === 'Transferência';
    if (ehTransf) await require('../services/transferenciaConta').aplicarNosSaldos(grupoId, tx, null);
    const mult = tx.tipo === 'Gasto' ? 1 : -1;
    const { data: wallet } = ehTransf || tx.fora_do_saldo === true || tx.pago === false ? { data: null } : await supabase
      .from('wallets').select('id, saldo, of_conta_id')
      .eq('grupo_id', grupoId).ilike('nome', tx.carteira_nome).single();

    if (wallet) {
      // ⚠️ NATIVO: `wallets.saldo` está na moeda da conta e `valor` em BRL.
      //    Numa conta em coroa, mexer no saldo com o BRL erra ~45%.
      await moverSaldo(wallet, (tx.valor_moeda ?? tx.valor) * mult);
    }

    await supabase.from('transacoes').delete().eq('id', tx.id);

    // Se a transação apagada deixou uma pergunta aberta ("de qual conta saiu?"),
    // limpa o pendente — senão a próxima mensagem vira resposta de pergunta morta.
    if (user?.id) {
      try {
        const p = await buscarPendente(user.id);
        if (p) await removerPendente(p.id);
      } catch { /* tolerante */ }
    }

    await enviarTexto(phone, `🗑️ Transação *${tx.id_curto}* removida.${tx.fora_do_saldo === true ? ' O saldo não muda: ela veio de uma importação que não tinha somado nele.' : tx.pago === false ? ' O saldo não muda: ela ainda não tinha sido paga.' : ' Saldo ajustado.'}`);
    return;
  }

  // ── BUSCAR (opcionalmente por período) ──────────────────────────
  if (data.acao === 'buscar') {
    const intervalo = intervaloPeriodo(data.periodo, data.intervalo); // null = sem filtro de data
    const sufPeriodo = intervalo ? ` ${intervalo.label.toLowerCase()}` : '';
    const arvore = await arvoreDoGrupo(grupoId);

    let query = supabase.from('transacoes')
      .select('*').eq('grupo_id', grupoId)
      .eq('tipo', 'Gasto').order('data', { ascending: false })
      .limit(intervalo ? 200 : 30);

    // Perguntar pelo PAI tem de somar os filhos: "quanto gastei com
    // alimentação" precisa trazer iFood e Lanches, cujos nomes não contêm a
    // palavra. Perguntar pela filha ("ifood") traz só ela.
    let familia = null;
    if (data.termo && data.termo !== 'TUDO') {
      familia = familiaDe(data.termo, arvore);
      if (familia?.length > 1) {
        // ilike por nome cobre a categoria salva com o emoji colado.
        const ors = familia.map(n => `categoria.ilike.%${n}%`).join(',');
        query = query.or(`${ors},observacao.ilike.%${data.termo}%`);
      } else {
        query = query.or(`categoria.ilike.%${data.termo}%,observacao.ilike.%${data.termo}%`);
      }
    }
    if (intervalo) {
      query = query.gte('data', intervalo.inicio.toISOString());
      if (intervalo.fim) query = query.lt('data', intervalo.fim.toISOString());
    }

    let { data: rows } = await query;

    // "Quanto gastei com X" é consumo: pagar fatura e mover dinheiro entre
    // contas não entram (mesma regra do resumo e do painel). Sem isto, buscar
    // "mercado" trazia a linha "Fatura Mercado Pago" como se fosse compra.
    rows = (rows || []).filter(r => !ehTransferencia(r));

    // ⚠️ O `ilike` do Postgres casa por PEDAÇO: buscando a família de
    // Alimentação, "%Mercado%" trazia "Mercado Livre" (encomendas) e o total de
    // comida dava R$ 232 em vez de R$ 55. Quando o termo É uma categoria, o que
    // vale é o nome EXATO (sem emoji/acento) — a busca por observação continua
    // valendo só pra texto livre, que é quando ela ajuda de verdade.
    if (familia?.length && rows.length) {
      const alvo = new Set(familia.map(limparCat));
      rows = rows.filter(r => alvo.has(limparCat(r.categoria)));
    }

    if (!rows?.length) {
      await enviarTexto(phone, `🔍 Nenhum gasto encontrado para *"${data.termo}"*${sufPeriodo}.`);
      return;
    }

    // Em grupo compartilhado, mostra de quem foi cada lançamento.
    const ehGrupo = await grupoCompartilhado(grupoId);
    const nomes = ehGrupo ? await nomesPorId(rows.map(r => r.criado_por)) : new Map();

    let total = 0;
    const porSub = {};
    const lista = rows.map(r => {
      total += r.valor;
      porSub[r.categoria] = (porSub[r.categoria] || 0) + r.valor;
      const dt = new Date(r.data).toLocaleDateString('pt-BR', { day:'2-digit', month:'2-digit' });
      const emoji = emojiPara(r.categoria, arvore, emojiDaCat);
      const autor = ehGrupo && r.criado_por && nomes.get(r.criado_por)
        ? ` · ${nomes.get(r.criado_por)}` : '';
      return `${emoji} ${dt} - ${fmt(r.valor)} (${r.categoria})${autor}`;
    }).join('\n');

    // Buscando por uma categoria PAI, o total sozinho esconde de onde veio.
    // A quebra por subcategoria é o que responde "gastei com o quê?".
    let quebra = '';
    if (familia?.length > 1 && Object.keys(porSub).length > 1) {
      const linhas = Object.entries(porSub).sort((a, b) => b[1] - a[1])
        .map(([c, v]) => `${emojiPara(c, arvore, emojiDaCat)} ${c.replace(/\p{Extended_Pictographic}/gu, '').trim()}: ${fmt(v)}`)
        .join('\n');
      quebra = `\n\n*Por subcategoria:*\n${linhas}`;
    }

    await enviarTexto(phone,
      `🔍 *Busca: ${data.termo}${sufPeriodo}*\n\n${lista}${quebra}\n\n💰 *Total: ${fmt(total)}*`
    );
    return;
  }

  // ── RESUMO (por período) ────────────────────────────────────────
  if (data.acao === 'resumo') {
    const ehMes = !data.periodo || data.periodo === 'mes';
    const { inicio, fim, label } = intervaloPeriodo(data.periodo) || intervaloPeriodo('mes');

    let queryResumo = supabase
      .from('transacoes').select('tipo, categoria, valor, criado_por, carteira_nome, transferencia')
      .eq('grupo_id', grupoId)
      .gte('data', inicio.toISOString());
    if (fim) queryResumo = queryResumo.lt('data', fim.toISOString());
    const { data: rows } = await queryResumo;

    const arvore = await arvoreDoGrupo(grupoId);

    let gastos = 0, receitas = 0, movimentado = 0;
    const cats = {};
    const porMembro = {};
    const porCarteira = {};
    (rows || []).forEach(r => {
      // ⚠️ MESMA REGRA DO PAINEL (services/resumoTransacoes.ehTransferencia).
      // Pagar a fatura e mover dinheiro entre contas NÃO é consumo: a compra no
      // cartão já entrou como gasto no dia em que foi feita. Contar os dois
      // inflava o total do zap — e ele passava a divergir do painel, que sempre
      // excluiu. Some no rodapé como "movimentado", pra não sumir sem explicação.
      // Só o lado que SAI entra no "movimentado" — somar os dois sentidos
      // (mandei 100 e recebi 100) mostraria 200 de movimento onde houve 100.
      if (ehTransferencia(r)) { if (r.tipo === 'Gasto') movimentado += r.valor; return; }
      if (r.tipo === 'Gasto') {
        gastos += r.valor;
        cats[r.categoria] = (cats[r.categoria] || 0) + r.valor;
        if (r.criado_por) porMembro[r.criado_por] = (porMembro[r.criado_por] || 0) + r.valor;
        if (r.carteira_nome) porCarteira[r.carteira_nome] = (porCarteira[r.carteira_nome] || 0) + r.valor;
      } else {
        receitas += r.valor;
      }
    });

    const catOrdenadas = Object.entries(cats)
      .sort((a,b) => b[1]-a[1])
      .map(([cat, val]) => {
        const nome = cat.replace(/\p{Extended_Pictographic}/gu, '').trim();
        return `${emojiPara(cat, arvore, emojiDaCat)} *${nome}:* ${fmt(val)}`;
      })
      .join('\n') || 'Sem gastos ainda.';

    const saldo = receitas - gastos;
    const metaMensal = user.meta_mensal || 0;
    // Limite geral (users.meta_mensal) é mensal → só no resumo do mês.
    const statusMeta = (ehMes && metaMensal > 0)
      ? `\n🎯 Limite Geral: ${fmt(metaMensal)} (${((gastos/metaMensal)*100).toFixed(0)}% usado)`
      : '';

    // Em grupo compartilhado, mostra o gasto de cada membro.
    let blocoMembros = '';
    if (await grupoCompartilhado(grupoId) && Object.keys(porMembro).length) {
      const nomes = await nomesPorId(Object.keys(porMembro));
      const linhas = Object.entries(porMembro)
        .sort((a, b) => b[1] - a[1])
        .map(([id, val]) => `👤 *${nomes.get(id) || 'Membro'}:* ${fmt(val)}`)
        .join('\n');
      if (linhas) blocoMembros = `\n\n*Por membro:*\n${linhas}`;
    }

    // Carteiras do grupo (uma leitura só) — usada no "por conta/cartão" E no
    // saldo real (patrimônio). Só busca quando vai usar.
    let ws = [];
    if (ehMes || Object.keys(porCarteira).length >= 2) {
      const { data } = await supabase.from('wallets').select('id, nome, tipo, saldo').eq('grupo_id', grupoId);
      ws = data || [];
    }
    const tipoDe = new Map(ws.map(w => [w.nome.toLowerCase(), w.tipo]));

    // Quanto saiu de cada cartão/conta no período (só quando há ≥2 carteiras —
    // com uma só, é redundante com o total de gastos). Ícone pelo tipo da wallet.
    let blocoCarteiras = '';
    if (Object.keys(porCarteira).length >= 2) {
      const linhas = Object.entries(porCarteira)
        .sort((a, b) => b[1] - a[1])
        .map(([nome, val]) => {
          const emoji = ({ 'Crédito': '💳', 'Poupança': '🐷', 'Dinheiro': '💵' })[tipoDe.get(nome.toLowerCase())] || '🏦';
          return `${emoji} *${nome}:* ${fmt(val)}`;
        })
        .join('\n');
      if (linhas) blocoCarteiras = `\n\n*Por conta/cartão:*\n${linhas}`;
    }

    // Saldo REAL (patrimônio) = saldo das contas − o que falta pagar no cartão.
    // Diferente do "saldo do mês" (fluxo: receitas − gastos). Só no resumo do mês.
    let blocoPatrimonio = '';
    if (ehMes && ws.length) {
      // Conta em moeda estrangeira (migration 144): converte antes de somar.
      // Sem conta estrangeira, `tabela` fica vazia, não há ida de rede e o
      // comportamento é idêntico ao de antes.
      const basePat = await moedaBaseTx(grupoId);
      const temEstrangeira = ws.some(w => normalizarMoedaTx(w.moeda) !== basePat);
      const tabela = temEstrangeira ? await taxasParaBaseTx(ws.map(w => w.moeda), basePat) : {};
      // Conta "só da empresa" (Sora Negócios) não é dinheiro da pessoa.
      const { marcarDaEmpresa, doPessoal } = require('../services/contaDaEmpresa');
      const contasPessoais = doPessoal(await marcarDaEmpresa(ws)).filter(w => w.tipo !== 'Crédito');
      const rc = somarSaldosTx(contasPessoais, tabela, basePat);
      const emContas = rc.total;

      // ⚠️ O CARTÃO NÃO SAI DE `−saldo`. Isso somava a fatura BRUTA, sem
      // descontar `pagamentos_fatura`, e no cartão manual somava o saldo
      // ACUMULADO em vez da fatura do CICLO. Medido numa conta real: o zap
      // dizia "a pagar R$ 3.663,42 · saldo real −R$ 2.286,49" enquanto o
      // painel mostrava R$ 1.041,05 de fatura, no mesmo minuto — havia
      // R$ 2.854,70 já pagos ainda pesando como dívida.
      // A conta certa mora em services/aPagarCartoes.js, que é a MESMA que o
      // painel e o Oráculo usam (faturaVista).
      const rk = await aPagarCartoes(grupoId, ws, tabela, { base: basePat });
      const aPagar = rk.total;

      // ⚠️ Total parcial tem de se declarar parcial — mesmo aviso de wallets.js.
      const aviso = avisoParcialCartoes({
        semCambio: rc.semCambio + rk.semCambio,
        semFatura: rk.semFatura,
      });
      blocoPatrimonio = (aPagar > 0
        ? `\n\n🏦 Em contas: ${fmt(emContas)}\n💳 A pagar no cartão: ${fmt(aPagar)}\n💰 *Saldo real: ${fmt((emContas - aPagar))}*`
        : `\n\n🏦 *Saldo em contas: ${fmt(emContas)}*`) + aviso;
    }

    // 📌 Ainda neste mês: gastos fixos (recorrências) que ainda vão vencer no mês.
    let blocoPendentes = '';
    if (ehMes) {
      const diaHoje = parseInt(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(8, 10), 10);
      let recs = [];
      try {
        const { data: r } = await supabase.from('recorrencias')
          .select('id, descricao, valor, dia_vencimento, valor_variavel, frequencia')
          .eq('grupo_id', grupoId).eq('ativa', true).eq('tipo', 'Gasto')
          .gte('dia_vencimento', diaHoje).order('dia_vencimento');
        recs = r || [];
        // ⚠️ CONTA JÁ PAGA NÃO É "AINDA NESTE MÊS". Relato de set/2026: o
        // cliente pagou luz, gás e internet no dia 21 — ANTES do vencimento
        // (25, 26 e 28) — e as três seguiram listadas aqui. A query só olhava
        // `dia_vencimento >= hoje` e nunca perguntava se já tinham sido pagas,
        // embora as transações estivessem no banco com `recorrencia_id` +
        // `competencia`. Mesma regra do cron e do card do painel.
        const ymSP = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
        const resolvidas = await resolvidasNoMes(recs, ymSP);
        if (resolvidas.size) recs = recs.filter((x) => !resolvidas.has(x.id));
      } catch { recs = []; }
      let totalAVencer = 0;
      const linhasP = recs.map(r => {
        if (r.valor_variavel) return `• ${r.descricao} — a confirmar · dia ${r.dia_vencimento}`;
        totalAVencer += (r.valor || 0);
        return `• ${r.descricao} — ${fmt((r.valor || 0))} · dia ${r.dia_vencimento}`;
      });
      if (linhasP.length) {
        blocoPendentes = `\n\n*📌 Ainda neste mês:*\n${linhasP.join('\n')}`
          + (totalAVencer > 0 ? `\n_A vencer: ${fmt(totalAVencer)}_` : '');
      }
    }

    // 📋 Dívidas em aberto — pedido do dono (set/2026). Só no resumo do MÊS,
    // como o patrimônio e as pendências: dívida é estado, não movimento do
    // período. ⚠️ Tolerante: se a leitura falhar, o resumo sai como antes.
    let blocoDiv = '';
    if (ehMes) {
      try { blocoDiv = blocoDividas(await lerDividas(grupoId), fmt); } catch { blocoDiv = ''; }
    }

    const labelSaldo = ehMes ? 'Saldo do mês' : 'Saldo';
    // Painel vai num BOTÃO (cta_url) em vez de link cru — evita o preview de
    // imagem bugado do link em cima da mensagem. "resumo" é in-window (o usuário
    // acabou de mandar), então a mensagem interativa é permitida.
    // Transferido/fatura fica fora do gasto, mas dizer isso em uma linha evita
    // a pergunta "cadê os R$ 246 da fatura?" — sumir sem explicação é pior que
    // aparecer no lugar errado.
    const blocoMovimentado = movimentado > 0
      ? `\n🔄 _Movimentado (fatura/transferência): ${fmt(movimentado)} — não conta como gasto_`
      : '';

    // ── MONTAGEM, EM TRÊS BLOCOS SEPARADOS POR LINHA ──────────────────────
    //
    // ⚠️ O resumo virou uma parede: categorias, contas, totais, patrimônio e
    // pendentes emendados, sem nada dizendo onde uma coisa acaba e a outra
    // começa. No WhatsApp não há negrito de seção nem tabela — o que separa é
    // linha em branco e régua. Os três blocos respondem perguntas diferentes:
    //
    //   ONDE foi   → por categoria e por conta
    //   QUANTO deu → gastos, receitas, saldo, patrimônio
    //   O QUE VEM  → o que ainda vence no mês
    //   O QUE DEVO → as dívidas em aberto (só no resumo do mês)
    //
    // ⚠️ A régua só entra ENTRE blocos que existem. Resumo de quem não tem
    // conta fixa cadastrada terminaria com um traço solto no fim da mensagem.
    const REGUA = '────────────────────';

    // "Por categoria:" só quando há categoria — cabeçalho sem lista embaixo
    // é pior que lista sem cabeçalho.
    const blocoCategorias = catOrdenadas ? `*Por categoria:*\n${catOrdenadas}` : '';

    const blocoOnde = `${blocoCategorias}${blocoCarteiras}${blocoMembros}`.trim();

    const blocoQuanto =
      `🔴 Gastos: ${fmt(gastos)}\n` +
      `🟢 Receitas: ${fmt(receitas)}\n` +
      `💰 *${labelSaldo}: ${fmt(saldo)}*${statusMeta}${blocoMovimentado}` +
      `${blocoPatrimonio}`;

    const partesResumo = [blocoOnde, blocoQuanto, blocoPendentes.trim(), blocoDiv]
      .map((b) => b.trim())
      .filter(Boolean);

    await enviarBotaoLink(phone, {
      message: `📊 *RESUMO ${label}*\n\n` + partesResumo.join(`\n\n${REGUA}\n\n`),
      label: 'Ver no painel',
      url: `${APP_URL_TX}/dashboard`,
    });
    return;
  }

  // ── ANALISAR ────────────────────────────────────────────────────
  if (data.acao === 'analisar') {
    const semanaAtras = new Date();
    semanaAtras.setDate(semanaAtras.getDate() - 7);

    const { data: rows } = await supabase
      .from('transacoes').select('categoria, valor')
      .eq('grupo_id', grupoId).eq('tipo', 'Gasto')
      .gte('data', semanaAtras.toISOString());

    if (!rows?.length) {
      await enviarTexto(phone, '📭 Sem gastos na última semana para analisar.');
      return;
    }

    const resumo = rows.map(r => `${r.categoria}: ${fmt(r.valor)}`).join(', ');
    const analise = await analisarGastos(resumo);
    await enviarTexto(phone, `🧠 *Análise da semana:*\n\n${analise}`);
    return;
  }
};
// ─────────────────────────────────────────────────────────────────────────────
// Expostos SÓ pra teste (aditivo — `module.exports` continua sendo o handler).
//
// ⚠️ EXISTE PRA TRAVAR A REGRA "mercado" ≠ "Mercado Pago" EM EVAL.
//
// A distinção é do usuário e é fina: dizer "no mercado" é o SUPERMERCADO; a
// conta Mercado Pago só entra quando ele diz "mercado pago" por extenso. O
// comportamento já era esse, e agora tem teste — antes dependia de ninguém
// afrouxar o `temPalavra` (que exige o nome INTEIRO da carteira) nem o limiar do
// fuzzy (0.8; "mercado" x "mercado pago" dá 0.58, e é isso que os separa).
//
// Mesmo padrão dos detectores expostos em `handlers/grow.js`.
// ─────────────────────────────────────────────────────────────────────────────
module.exports.resolverCarteiraReal   = resolverCarteiraReal;
module.exports.detectarContaNoTexto   = detectarContaNoTexto;
module.exports.listarContasAtivas     = listarContasAtivas;
