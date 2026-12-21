// =============================================================================
// "VALE A PENA?" — a simulação de compra da aba do painel.
//
// Função PURA, com eval (evals/valeAPena.eval.js). Quem lê o banco é
// routes/valeAPena.js (reaproveitando o `lerFoto` do Oráculo).
//
// ⚠️ ESTE ARQUIVO NÃO TEM REGRA DE "PODE/NÃO PODE". O veredito é o do Oráculo
// (services/saudeCompra.avaliarCompra), o mesmo que responde no WhatsApp. Aqui
// só entra o que a aba mostra a mais: juros, quanto da renda fica
// comprometido, quantos meses de sobra a compra custa, o atraso das metas e o
// caminho de guardar e comprar à vista. Duas regras de veredito dariam duas
// respostas para a mesma compra, uma no painel e outra no WhatsApp.
//
// Tudo em CENTAVOS (inteiros). Meses em 'YYYY-MM'.
// =============================================================================
const { avaliarCompra, MAX_OCUPACAO_FOLGA, MIN_RAZAO_RENDA_SAIDA } = require('./saudeCompra');

// ⚠️ "Não sei se tem juros" = 3% ao mês. É o que loja e crediário costumam
// cobrar; supor ZERO aprovaria parcelamentos que custam 40% a mais. A tela
// diz que supôs, e quanto daria.
const TAXA_SUPOSTA = 0.03;
const MAX_PARCELAS = 48;
const MAX_PRECO = 1_000_000_00;         // R$ 1 milhão: acima disso é outro assunto
// Guardar pra comprar: além disso não é "compra planejada", é sonho de longo
// prazo — a tela diz isso em vez de prometer uma data de 2035.
const MAX_MESES_GUARDAR = 60;

const cent = (v) => Math.round(Number(v) || 0);

// ── Meses ────────────────────────────────────────────────────────────────────
function somarMeses(ym, n) {
  const [Y, M] = String(ym).slice(0, 7).split('-').map(Number);
  const d = new Date(Date.UTC(Y, M - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// ── Juros ────────────────────────────────────────────────────────────────────
/** Parcela da Tabela Price, sem arredondar (centavos fracionados). */
function parcelaExata(preco, n, i) {
  if (n <= 1) return preco;
  if (!(i > 0)) return preco / n;
  return (preco * i) / (1 - Math.pow(1 + i, -n));
}

/**
 * Parcela em centavos. ⚠️ Sem juros arredonda PRA CIMA: R$ 100 em 3x são
 * 3 × R$ 33,34 na maquininha, nunca R$ 33,33 — conferir a parcela menor que a
 * real aprovaria por um centavo o que não passa.
 */
function parcelaPrice(preco, n, i) {
  if (n <= 1) return cent(preco);
  if (!(i > 0)) return Math.ceil(preco / n);
  return Math.round(parcelaExata(preco, n, i));
}

/** Taxa ao mês que faz `parcela × n` pagar `preco` (bisseção). */
function taxaImplicita(preco, n, parcela) {
  if (n <= 1 || parcela * n <= preco) return 0;
  let lo = 0, hi = 2;
  for (let k = 0; k < 80; k++) {
    const mid = (lo + hi) / 2;
    if (parcelaExata(preco, n, mid) > parcela) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Normaliza o que a pessoa respondeu no passo a passo.
 *
 * @param {object} e { preco, forma: 'vista'|'parcelado', parcelas,
 *                     juros: 'nao'|'sim'|'nao_sei', parcelaInformada }
 * @returns {{ ok:true, compra } | { ok:false, erro }}
 */
function montarCompra(e) {
  const preco = cent(e && e.preco);
  if (!(preco > 0)) return { ok: false, erro: 'Diga quanto custa.' };
  if (preco > MAX_PRECO) return { ok: false, erro: 'Valor alto demais para simular aqui.' };

  if (e.forma !== 'parcelado') {
    return { ok: true, compra: { forma: 'vista', preco, parcelas: 1, parcela: preco, totalPago: preco, juros: 0, taxa: 0, taxaSuposta: false } };
  }

  const n = Math.round(Number(e.parcelas));
  if (!(n >= 2 && n <= MAX_PARCELAS)) return { ok: false, erro: `Parcelas entre 2 e ${MAX_PARCELAS}.` };

  let parcela, taxa = 0, taxaSuposta = false;
  const informada = cent(e.parcelaInformada);

  if (e.juros === 'nao') {
    parcela = parcelaPrice(preco, n, 0);
  } else if (e.juros === 'sim' && informada > 0) {
    // A pessoa sabe a parcela (é o que a loja mostra). Parcela que soma MENOS
    // que o preço não tem juros — é desconto, e conta como sem juros.
    parcela = informada;
    taxa = taxaImplicita(preco, n, informada);
  } else {
    // 'nao_sei', ou 'sim' sem a parcela: supõe a taxa comum de loja.
    taxa = TAXA_SUPOSTA;
    taxaSuposta = true;
    parcela = parcelaPrice(preco, n, taxa);
  }

  // Sem juros paga o PREÇO: o centavo que a maquininha arredonda pra cima
  // não é juros, e "R$ 0,02 de juros" na tela seria ruído.
  const totalPago = e.juros === 'nao' ? preco : Math.max(preco, parcela * n);
  return {
    ok: true,
    compra: { forma: 'parcelado', preco, parcelas: n, parcela, totalPago, juros: totalPago - preco, taxa, taxaSuposta },
  };
}

// ── O que a aba mostra além do veredito ─────────────────────────────────────

/** Quanto da renda já sai todo mês, antes e depois da parcela (0..∞). */
function comprometimento(renda, saida, parcelaMensal) {
  if (!(renda > 0)) return null;
  return { antes: saida / renda, depois: (saida + parcelaMensal) / renda };
}

/**
 * Quantos meses de sobra a compra consome. É o "preço em tempo": 1 mês = tudo
 * o que sobraria num mês inteiro. Sem sobra não existe resposta (null).
 */
function mesesDeSobra(totalPago, folga) {
  if (!(folga > 0)) return null;
  return totalPago / folga;
}

/**
 * O atraso das metas que ainda não chegaram lá.
 *
 * ⚠️ O MODELO É SIMPLES DE PROPÓSITO: metas andam com o que sobra no mês, e a
 * compra come `totalPago` dessa sobra — então cada meta anda o mesmo número
 * de meses para trás. É a leitura que a pessoa consegue conferir de cabeça
 * ("isso é quase um ano do que me sobra"); um rateio por prioridade pediria
 * regras que a Sora não sabe (qual meta vem primeiro, quanto vai em cada).
 *
 * @param {Array} metas [{ id, titulo, icone, valor_objetivo, valor_atual, data_alvo }] (centavos)
 */
function atrasoDasMetas(metas, meses) {
  if (!(meses > 0)) return [];
  const atraso = Math.ceil(meses - 1e-9);
  return (metas || [])
    .filter((m) => cent(m.valor_objetivo) > cent(m.valor_atual))
    .map((m) => {
      const antes = m.data_alvo ? String(m.data_alvo).slice(0, 7) : null;
      return {
        id: m.id || null,
        titulo: m.titulo,
        icone: m.icone || null,
        antes,
        depois: antes ? somarMeses(antes, atraso) : null,
        meses: atraso,
      };
    });
}

/**
 * Juntar e comprar à vista: quanto por mês e quando.
 *
 * Guarda o mesmo teto que o Oráculo aceita para uma parcela (30% da sobra):
 * se não é seguro pagar isso de parcela, também não é seguro tirar da sobra
 * todo mês para guardar.
 *
 * ⚠️ `jaTem` = o que está nas contas ACIMA da reserva de 1 mês. Sem isso,
 * quem tem R$ 35 mil guardados e quer uma compra de R$ 30 mil (que só fura a
 * reserva) ouvia "guarde R$ 613 por 49 meses" — falta R$ 2 mil, não R$ 30 mil.
 * É o mesmo dinheiro que o veredito à vista já considera seu.
 */
function planoDeGuardar(preco, folga, hojeYM, jaTem = 0) {
  if (!(folga > 0)) return null;
  const livre = Math.max(0, cent(jaTem));
  const falta = preco - livre;
  if (!(falta > 0)) return null;     // já dá à vista sem tocar na reserva
  // Teto arredondado para BAIXO na dezena de reais: o número que aparece
  // tem de caber no teto, nunca passar dele por arredondamento.
  const teto = Math.floor((folga * MAX_OCUPACAO_FOLGA) / 1000) * 1000;
  if (!(teto > 0)) return null;
  const meses = Math.max(1, Math.ceil(falta / teto));
  // Com o número de meses fechado, guarda só o necessário (em reais inteiros,
  // pra cima): 7.750 em 13 meses = 597/mês, não o teto inteiro.
  const porMes = Math.ceil(falta / meses / 100) * 100;
  return { porMes, meses, quando: somarMeses(hojeYM, meses), longe: meses > MAX_MESES_GUARDAR, jaTem: Math.min(livre, preco) };
}

/**
 * Até quanto cabe com folga, no mesmo jeito de pagar.
 *   parcelado → a parcela máxima (30% da sobra) trazida a valor presente;
 *   à vista   → o caixa que passa da reserva de 1 mês de despesa.
 * O cartão também limita: parcelado ocupa o limite inteiro.
 */
function ateQuantoCabe(compra, numeros) {
  if (compra.forma === 'parcelado') {
    if (!(numeros.folga > 0)) return 0;
    const pMax = Math.floor(numeros.folga * MAX_OCUPACAO_FOLGA);
    const n = compra.parcelas;
    const i = compra.taxa;
    let v = i > 0 ? (pMax * (1 - Math.pow(1 + i, -n))) / i : pMax * n;
    if (numeros.limiteDisponivel != null) v = Math.min(v, numeros.limiteDisponivel / (compra.totalPago / compra.preco));
    return Math.max(0, Math.floor(v / 1000) * 1000);
  }
  const livre = numeros.caixa - numeros.reservaAlvo;
  return Math.max(0, Math.floor(livre / 1000) * 1000);
}

// ── Onde cortar ─────────────────────────────────────────────────────────────
// Categorias de gasto que dá pra REDUZIR sem mexer no essencial. Nome-pai
// (todas as filhas entram, ex.: iFood → Delivery) ou nome solto (a filha
// sozinha: Restaurante sim, Supermercado não). Comparação sem acento e sem o
// emoji que as categorias antigas trazem no nome ("🛒 Supermercado").
// ⚠️ Fora de propósito: Outros, Pix enviado, Transferências, Moradia, Saúde,
// Educação, Financeiro — ou não se sabe o que é, ou não é corte, é escolha de vida.
const CORTAVEIS_PAI = ['delivery', 'lazer', 'compras', 'encomendas', 'autocuidado', 'assinaturas'];
const CORTAVEIS_SOLTA = ['restaurante', 'restaurantes', 'lanches', 'cafe', 'bar', 'bares', 'uber', '99', 'taxi'];
const MAX_CORTE = 0.30;          // reduzir, não zerar: 30% do que a pessoa gasta ali
const MIN_CATEGORIA = 50_00;     // abaixo de R$ 50/mês não vale a sugestão
const MAX_CORTES = 4;

const semEmoji = (s) => String(s || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
const chave = (s) => semEmoji(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * Média mensal das categorias cortáveis.
 *
 * @param {object} porCategoria { 'nome como está na transação': centavos no período }
 * @param {Array}  categorias   linhas de `categorias` do grupo { id, nome, parent_id }
 * @param {number} meses        quantos meses o período cobre
 * @returns {Array<{ nome, media }>} da maior pra menor
 */
function gastosCortaveis(porCategoria, categorias, meses) {
  if (!(meses > 0)) return [];
  const porId = new Map((categorias || []).map((c) => [c.id, c]));
  const paiDe = new Map();
  for (const c of categorias || []) {
    const pai = c.parent_id ? porId.get(c.parent_id) : null;
    if (!paiDe.has(chave(c.nome)) || pai) paiDe.set(chave(c.nome), pai ? semEmoji(pai.nome) : null);
  }
  const soma = new Map();
  for (const [nome, valor] of Object.entries(porCategoria || {})) {
    const k = chave(nome);
    const pai = paiDe.get(k);
    let grupo = null;
    if (pai && CORTAVEIS_PAI.includes(chave(pai))) grupo = pai;
    else if (CORTAVEIS_PAI.includes(k) || CORTAVEIS_SOLTA.includes(k)) grupo = semEmoji(nome);
    if (!grupo || !(valor > 0)) continue;
    soma.set(chave(grupo), { nome: soma.get(chave(grupo))?.nome || grupo, total: (soma.get(chave(grupo))?.total || 0) + valor });
  }
  return [...soma.values()]
    .map((g) => ({ nome: g.nome, media: Math.round(g.total / meses) }))
    .sort((a, b) => b.media - a.media);
}

/**
 * Quanto cortar, e onde, pra parcela caber na sobra (30%).
 *
 * ⚠️ SÓ VALE QUANDO A SAÍDA VEM DO HISTÓRICO. A saída é o maior entre as contas
 * fixas e o gasto mediano; se as contas fixas mandam, cortar o iFood não muda
 * a conta — e a Sora prometeria um "pode" que não vem. O corte também não
 * pode passar do que o histórico tem acima das fixas (`capacidade`).
 * Só no parcelado e só quando o que falha é a sobra: limite de cartão e
 * fatura vencida não se resolvem cortando delivery.
 *
 * @returns {null | { falta, cortes: [{ nome, media, corte }], total }}
 */
function ondeCortar(compra, r, saida, gastos) {
  if (!compra || compra.forma !== 'parcelado' || !r || r.tier !== 'veredito' || !r.regras) return null;
  if (r.regras.ocupacao || !r.regras.cartao) return null;
  const falta = Math.ceil(compra.parcela / MAX_OCUPACAO_FOLGA) - r.numeros.folga;
  if (!(falta > 0)) return null;
  const capacidade = saida && saida.fonte === 'historico'
    ? (saida.historico || 0) - (saida.compromissos || 0) : 0;
  if (capacidade < falta) return null;

  let resta = falta;
  const cortes = [];
  for (const g of (gastos || []).filter((x) => x.media >= MIN_CATEGORIA)) {
    if (resta <= 0 || cortes.length >= MAX_CORTES) break;
    const teto = Math.floor((g.media * MAX_CORTE) / 1000) * 1000;   // múltiplo de R$ 10
    if (teto <= 0) continue;
    const corte = Math.min(teto, Math.ceil(resta / 1000) * 1000);
    cortes.push({ nome: g.nome, media: g.media, corte });
    resta -= corte;
  }
  if (resta > 0) return null;          // cortar 30% não basta: o caminho é outro
  return { falta, cortes, total: cortes.reduce((s, c) => s + c.corte, 0) };
}

const PESO = { pode: 3, cuidado: 2, nao: 1 };

/**
 * A análise inteira de UM jeito de pagar.
 *
 * @param {object} compra   saída de montarCompra
 * @param {object} foto     { renda, saida, caixa, cartao, faturasEmDia } (lerFoto + cartão escolhido)
 * @param {object} extras   { metas, hojeYM, noCartao, vistaNoCartao, gastos }
 *   vistaNoCartao: à vista NO CRÉDITO (o WhatsApp sabe pela frase) — confere o
 *   limite e não sai do caixa. A aba pergunta Pix/débito, então não manda.
 *   gastos: gastosCortaveis(...) — o lerFoto já devolve.
 */
function analisarForma(compra, foto, extras) {
  const vistaNoCartao = compra.forma === 'vista' && extras.vistaNoCartao === true && !!foto.cartao;
  const noCartao = compra.forma === 'parcelado' ? extras.noCartao !== false && !!foto.cartao : vistaNoCartao;
  const r = avaliarCompra(
    {
      // ⚠️ No cartão, parcelado com juros trava o TOTAL financiado no limite.
      total: compra.forma === 'vista' ? compra.preco : compra.totalPago,
      parcela: compra.parcela,
      parcelas: compra.parcelas,
      noCartao,
      // À vista na aba é Pix/débito: sai do caixa, não da sobra do mês.
      doCaixa: compra.forma === 'vista' && !vistaNoCartao,
    },
    { ...foto, cartao: noCartao ? foto.cartao : null },
  );

  const n = r.numeros;
  const comVeredito = r.tier === 'veredito';
  const meses = comVeredito ? mesesDeSobra(compra.totalPago, n.folga) : null;

  return {
    compra,
    tier: r.tier,
    veredito: r.veredito,
    regras: r.regras || null,
    faltando: r.faltando,
    motivos: r.motivos,
    numeros: n,
    noCartao,
    comprometimento: comVeredito
      ? comprometimento(n.renda, n.saida, compra.forma === 'parcelado' ? compra.parcela : 0)
      : null,
    caixaDepois: compra.forma === 'vista' ? n.caixa - compra.preco : null,
    mesesDeSobra: meses,
    metas: comVeredito ? atrasoDasMetas(extras.metas, meses) : [],
    guardar: comVeredito && r.veredito !== 'pode'
      ? planoDeGuardar(compra.preco, n.folga, extras.hojeYM, n.caixa - n.reservaAlvo) : null,
    ateQuanto: comVeredito ? ateQuantoCabe(compra, n) : null,
    cortes: comVeredito ? ondeCortar(compra, r, foto.saida, extras.gastos) : null,
    // ⚠️ Parcelado que não passa, mas o dinheiro JÁ ESTÁ nas contas acima da
    // reserva: o caminho é pagar à vista hoje (e não "guarde por N meses",
    // que nem aparece — não falta nada pra guardar). Só com o mês fechando
    // positivo: gastar o guardado com o mês negativo é outro problema.
    vistaHoje: comVeredito && r.veredito !== 'pode' && compra.forma === 'parcelado'
      && n.folga > 0 && n.caixa - n.reservaAlvo >= compra.preco
      ? { economia: compra.juros, sobraAcimaDaReserva: n.caixa - n.reservaAlvo - compra.preco }
      : null,
  };
}

/**
 * Ponto de entrada.
 *
 * `forma: 'decidir'` analisa à vista E parcelado e escolhe o que pesa menos:
 *   1. o melhor veredito;
 *   2. empatou → à vista se o parcelado tem juros (sai mais barato);
 *      parcelado se é sem juros (o dinheiro fica na conta, de reserva).
 */
function analisar(entrada, foto, extras) {
  const decidir = entrada.forma === 'decidir';
  if (!decidir) {
    const m = montarCompra(entrada);
    if (!m.ok) return m;
    return { ok: true, principal: analisarForma(m.compra, foto, extras), alternativa: null, decidiu: false };
  }

  const v = montarCompra({ ...entrada, forma: 'vista' });
  if (!v.ok) return v;
  const p = montarCompra({ ...entrada, forma: 'parcelado' });
  if (!p.ok) return p;

  const a = analisarForma(v.compra, foto, extras);
  const b = analisarForma(p.compra, foto, extras);
  const pa = PESO[a.veredito] || 0;
  const pb = PESO[b.veredito] || 0;
  let vence;
  if (pa !== pb) vence = pa > pb ? 'vista' : 'parcelado';
  else vence = p.compra.juros > 0 ? 'vista' : 'parcelado';

  return vence === 'vista'
    ? { ok: true, principal: a, alternativa: b, decidiu: true }
    : { ok: true, principal: b, alternativa: a, decidiu: true };
}

/** A renda que a aba consegue usar: conhecida E coerente com a saída. */
function rendaConhecida(renda, saida) {
  if (!renda || renda.valor == null) return false;
  if (saida && saida.valor > 0 && renda.valor < saida.valor * MIN_RAZAO_RENDA_SAIDA) return false;
  return true;
}

module.exports = {
  analisar,
  analisarForma,
  montarCompra,
  parcelaPrice,
  taxaImplicita,
  comprometimento,
  mesesDeSobra,
  atrasoDasMetas,
  planoDeGuardar,
  ateQuantoCabe,
  rendaConhecida,
  somarMeses,
  gastosCortaveis,
  ondeCortar,
  TAXA_SUPOSTA,
  MAX_PARCELAS,
};
