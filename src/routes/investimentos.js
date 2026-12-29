const express  = require('express');
// ⚠️ Regra CANÔNICA do que conta como gasto — a mesma do resumo do mês e do
// SSR. Reimplementar aqui faria a reserva divergir do resto do painel.
const { ehTransferencia } = require('../services/resumoTransacoes');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');
const { exigirPlano } = require('../middlewares/plano');
const { exigirPermissao } = require('../middlewares/permissao');
const {
  buscarCotacaoAcao, buscarDividendos, buscarTickers,
  buscarCotacaoCripto, buscarCriptos, listarCriptos, taxaParaBRL,
} = require('../services/cotacoes');
// Moeda base do grupo (migration 168): cotação em real vira a moeda do grupo.
const { moedaBaseDoGrupo, taxasParaBase, taxaEntre, fatorCotacaoParaBase } = require('../services/moeda');
const { debitarConta } = require('../services/contaDebito');
const MI = require('../services/editarAporteInvestimento');
const { moverSaldo } = require('../services/saldoCarteira');
const { custoMensalDividas } = require('../services/custoMensalDividas');

const norm = p => p?.replace(/\D/g, '');

async function getGrupoId(req) {
  const { data, error } = await supabase.from('users')
    .select('grupo_ativo').eq('id', req.authUser?.id || '__none__').single();
  // Falha de leitura NÃO é "usuário sem grupo": vira 500 (o catch da rota), não
  // 404 — o 404 fazia a falha parecer conta sem investimento.
  if (error && error.code !== 'PGRST116') throw error;   // PGRST116 = nenhuma linha
  return data?.grupo_ativo || null;
}

// A aritmética do aporte e a trava de Open Finance moram no service — puras e
// cobertas por `npm run eval:aporte`. A rota só orquestra.
const { aplicarAporte, recusaSeDoBanco, dataDoMovimento, instanteDoDia, candidatasAVazia, marcarVazias } = require('../services/aporteInvestimento');
const hojeSaoPaulo = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const { planoDeAtualizarValor } = require('../services/valorInvestimento');
const PF = require('../services/rendaFixaPosFixada');
const RM = require('../services/rentabilidadeMedia');
const EI = require('../services/excluirInvestimento');

/**
 * As linhas de `aportes` do grupo, por investimento (média desde a compra e
 * evolução de antes do cadastro). null se não deu pra ler: quem chama segue
 * sem a média em vez de falhar a tela.
 */
async function movimentosDoGrupo(grupoId) {
  const ler = (campos) => supabase.from('aportes').select(campos).eq('grupo_id', grupoId);
  let { data, error } = await ler('investimento_id, tipo, valor, data, custo');
  if (error && /custo/i.test(error.message || '')) ({ data, error } = await ler('investimento_id, tipo, valor, data'));
  if (error) { console.warn('[investimentos] aportes não lidos:', error.message); return null; }
  const por = new Map();
  for (const m of data || []) {
    if (!por.has(m.investimento_id)) por.set(m.investimento_id, []);
    por.get(m.investimento_id).push(m);
  }
  return por;
}

// ── BUSCAS PÚBLICAS DE COTAÇÃO ───────────────────────────────────

/**
 * GET /api/investimentos/diag-cotacao?key=<API_SECRET_TOKEN>
 *
 * ⚠️ EXISTE PORQUE "FUNCIONA NA MINHA MÁQUINA" NÃO É MEDIÇÃO. Um cliente
 * relatou que a cotação não vem; aqui, local, o fluxo inteiro responde (busca →
 * escolhe → preço, R$ 54,33). A diferença que sobra é o AMBIENTE: o Yahoo
 * costuma limitar ou bloquear IP de nuvem, e o Render é nuvem.
 *
 * Esta rota roda DE DENTRO do Render e devolve o erro CRU — que é o único jeito
 * de saber se o problema é rede, bloqueio, timeout ou outra coisa. Sem ela, o
 * `catch` engole tudo e a tela diz sempre a mesma frase.
 *
 * Aberta por CHAVE (mesmo padrão do /webhook/meta/diag): o diagnóstico precisa
 * funcionar sem sessão de usuário, que é o que se está tentando descartar.
 */
router.get('/diag-cotacao', async (req, res) => {
  if (req.query.key !== process.env.API_SECRET_TOKEN) return res.sendStatus(403);

  // ── SONDA DE CRIPTO: ?cripto=bitcoin,ethereum ─────────────────────────────
  //
  // Cripto não passa nem pelo Yahoo nem pela brapi — é CoinGecko. Medido na
  // base: 7 posições com dinheiro de verdade e valor visivelmente errado (ETH
  // a R$ 0,45 com R$ 452 aportados). Esta sonda diz se a CoinGecko responde
  // DAQUI, e compara com a cripto da brapi, que já temos token.
  if (req.query.cripto) {
    const moedas = String(req.query.cripto).split(',').map((m) => m.trim()).filter(Boolean);
    const saida = [];
    for (const m of moedas) {
      const linha = { moeda: m };

      const t1 = Date.now();
      try {
        const c = await buscarCotacaoCripto(m.toLowerCase());
        linha.pelaSora = { ms: Date.now() - t1, preco: c?.precoAtual ?? null };
      } catch (e) { linha.pelaSora = { erro: e?.message || String(e) }; }

      const t2 = Date.now();
      try {
        const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(m.toLowerCase())}&vs_currencies=brl`);
        const txt = await r.text();
        linha.coingeckoCru = { status: r.status, ms: Date.now() - t2, trecho: txt.slice(0, 160) };
      } catch (e) { linha.coingeckoCru = { erro: e?.message || String(e) }; }

      const t3 = Date.now();
      try {
        const h = {};
        if (process.env.BRAPI_TOKEN) h.Authorization = `Bearer ${process.env.BRAPI_TOKEN}`;
        const sigla = { bitcoin: 'BTC', ethereum: 'ETH', pepe: 'PEPE', solana: 'SOL' }[m.toLowerCase()] || m.toUpperCase();
        const r = await fetch(`https://brapi.dev/api/v2/crypto/quote?coin=${sigla}&currency=BRL`, { headers: h });
        const txt = await r.text();
        linha.brapiCripto = { sigla, status: r.status, ms: Date.now() - t3, trecho: txt.slice(0, 200) };
      } catch (e) { linha.brapiCripto = { erro: e?.message || String(e) }; }

      // ── CANDIDATAS GRATUITAS, medidas DAQUI ──────────────────────────────
      // Nao adianta escolher fonte pela reputacao: a CoinGecko e a melhor API
      // de cripto que existe e nos recusa. O que decide e quem responde 200
      // deste IP.
      const SIGLA = { bitcoin: 'BTC', ethereum: 'ETH', pepe: 'PEPE', solana: 'SOL', btc: 'BTC', eth: 'ETH' };
      const sg = SIGLA[m.toLowerCase()] || m.toUpperCase();
      const candidatas = [
        ['binance_brl',  `https://api.binance.com/api/v3/ticker/24hr?symbol=${sg}BRL`],
        ['binance_usdt', `https://api.binance.com/api/v3/ticker/24hr?symbol=${sg}USDT`],
        ['coincap',      `https://api.coincap.io/v2/assets?search=${encodeURIComponent(m)}`],
        ['mercadobitcoin', `https://www.mercadobitcoin.net/api/${sg}/ticker/`],
        ['cryptocompare', `https://min-api.cryptocompare.com/data/price?fsym=${sg}&tsyms=BRL`],
      ];
      linha.candidatas = {};
      for (const [nome, url] of candidatas) {
        const t4 = Date.now();
        try {
          const r = await fetch(url);
          const txt = await r.text();
          linha.candidatas[nome] = { status: r.status, ms: Date.now() - t4, trecho: txt.slice(0, 130) };
        } catch (e) { linha.candidatas[nome] = { erro: String(e?.message || e).slice(0, 80) }; }
      }

      saida.push(linha);
    }
    return res.json({ ambiente: process.env.RENDER ? 'render' : 'local', cripto: saida });
  }

  // ── MODO SIMULAÇÃO: ?simular=<email> ──────────────────────────────────────
  //
  // ⚠️ POR QUE SIMULAR EM VEZ DE CLICAR NO BOTÃO. Pra provar que "Atualizar
  // cotações" funciona eu precisaria de um JWT de usuário — ou seja, entrar na
  // conta de um cliente. Não se faz isso pra testar. Aqui a MESMA cadeia roda
  // (lê os investimentos do grupo → cotação → câmbio → calcula o valor), e o
  // resultado volta como número **sem gravar uma linha**.
  //
  // É o que distingue "a função responde" de "o recurso funciona": o diag
  // anterior provava só a primeira coisa, e foi assim que o recurso ficou morto
  // em produção passando em todo teste.
  if (req.query.simular) {
    const t0 = Date.now();
    const { data: u } = await supabase.from('users')
      .select('id, email, grupo_ativo').eq('email', String(req.query.simular)).maybeSingle();
    if (!u) return res.status(404).json({ erro: 'email não encontrado' });

    const { data: invs } = await supabase.from('investimentos')
      .select('id, nome, ticker, tipo, quantidade, valor_aportado, valor_atual')
      .eq('grupo_id', u.grupo_ativo);

    const base = await moedaBaseDoGrupo(u.grupo_ativo);
    const linhas = [];
    for (const inv of invs || []) {
      if (!inv.ticker) { linhas.push({ ticker: null, nome: inv.nome, pulado: 'sem ticker' }); continue; }
      if (!['Ações', 'FIIs', 'ETFs', 'Cripto'].includes(inv.tipo)) {
        linhas.push({ ticker: inv.ticker, pulado: `tipo "${inv.tipo}" fora da lista` }); continue;
      }
      const c = inv.tipo === 'Cripto'
        ? await buscarCotacaoCripto(inv.ticker.toLowerCase())
        : await buscarCotacaoAcao(inv.ticker);
      if (!c || c.precoAtual == null) {
        // ⚠️ CRIPTO NAO PASSA PELO buscarCotacaoAcao, então o `ultimoErro` dele
        // estaria SUJO da iteração anterior. Ler o motivo errado foi o que me
        // fez ver "bloqueio_ip" em cripto e quase diagnosticar o Yahoo por um
        // problema da CoinGecko.
        linhas.push({
          ticker: inv.ticker, tipo: inv.tipo,
          falhou: inv.tipo === 'Cripto' ? 'cripto_sem_preco' : (buscarCotacaoAcao.ultimoErro || 'sem_cotacao'),
        });
        continue;
      }
      const fator = fatorCotacaoParaBase(c.moeda, base, await taxasParaBase([c.moeda], base));
      if (fator === null) { linhas.push({ ticker: inv.ticker, falhou: `sem câmbio ${c.moeda}→${base}` }); continue; }
      const novo = c.precoAtual * fator * (inv.quantidade || 0);
      linhas.push({
        ticker: inv.ticker, tipo: inv.tipo, preco: c.precoAtual, moeda: c.moeda,
        qtd: inv.quantidade, atualHoje: inv.valor_atual, ficaria: Number(novo.toFixed(2)),
        rent: inv.valor_aportado > 0 ? `${(((novo - inv.valor_aportado) / inv.valor_aportado) * 100).toFixed(1)}%` : null,
      });
    }
    const cotou = linhas.filter((l) => l.ficaria != null).length;
    const falhou = linhas.filter((l) => l.falhou).length;
    return res.json({
      email: u.email, moedaBase: base, ms: Date.now() - t0,
      resumo: `${cotou} cotaram, ${falhou} falharam, ${linhas.length - cotou - falhou} puladas`,
      gravaria: false, linhas,
    });
  }

  const YahooFinance = require('yahoo-finance2').default;
  const yf = new YahooFinance();
  try { yf.suppressNotices(['yahooSurvey']); } catch {}

  const tickers = String(req.query.ticker || 'PETR4.SA,VALE3.SA').split(',').map((t) => t.trim()).filter(Boolean);
  const saida = [];
  for (const t of tickers) {
    const t0 = Date.now();
    try {
      const q = await yf.quote(t, {}, { validateResult: false });
      saida.push({
        ticker: t, ok: true, ms: Date.now() - t0,
        preco: q?.regularMarketPrice ?? null, moeda: q?.currency || null,
      });
    } catch (e) {
      // O ERRO CRU, inclusive o status HTTP quando existe — é o que distingue
      // 429 (limite), 403 (bloqueio de IP), timeout e DNS.
      saida.push({
        ticker: t, ok: false, ms: Date.now() - t0,
        erro: e?.message || String(e),
        nome: e?.name || null,
        status: e?.response?.status ?? e?.status ?? null,
        corpo: typeof e?.response?.body === 'string' ? e.response.body.slice(0, 300) : null,
      });
    }
  }
  // Uma chamada crua, sem a lib, pra separar "a lib" de "a rede".
  let direto = null;
  try {
    const t0 = Date.now();
    const r = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/PETR4.SA?interval=1d&range=1d');
    direto = { status: r.status, ms: Date.now() - t0, trecho: (await r.text()).slice(0, 200) };
  } catch (e) { direto = { erro: e?.message || String(e) }; }

  // ⚠️ A CANDIDATA, MEDIDA DO MESMO LUGAR. Nao adianta a brapi responder na
  // minha maquina: o que derrubou o Yahoo foi bloqueio de IP de NUVEM, entao a
  // substituta tem de ser testada de dentro do Render antes de ser escolhida.
  let brapi = null;
  try {
    const t0 = Date.now();
    const h = process.env.BRAPI_TOKEN ? { Authorization: `Bearer ${process.env.BRAPI_TOKEN}` } : {};
    const r = await fetch('https://brapi.dev/api/v2/stocks/quote?symbols=PETR4,VALE3', { headers: h });
    const txt = await r.text();
    let preco = null;
    try { preco = JSON.parse(txt)?.results?.[0]?.data?.regularMarketPrice ?? null; } catch {}
    brapi = { status: r.status, ms: Date.now() - t0, comToken: !!process.env.BRAPI_TOKEN, preco, trecho: txt.slice(0, 180) };
  } catch (e) { brapi = { erro: e?.message || String(e) }; }

  // A BUSCA de ticker vai pelo mesmo caminho e sofre do mesmo 429 — sem ela o
  // cliente não acha o papel pra cadastrar. Medir as duas numa chamada só.
  let busca = null;
  try {
    const { buscarTickers } = require('../services/cotacoes');
    const t0 = Date.now();
    const r = await buscarTickers(String(req.query.q || 'petr'));
    busca = { ms: Date.now() - t0, quantos: r.length, primeiro: r[0] || null };
  } catch (e) { busca = { erro: e?.message || String(e) }; }

  // O que o fluxo REAL devolve hoje — é o número que o cliente vê na tela.
  let fluxoReal = null;
  try {
    const { buscarCotacaoAcao } = require('../services/cotacoes');
    const t0 = Date.now();
    const c = await buscarCotacaoAcao(tickers[0] || 'PETR4.SA');
    fluxoReal = { ticker: tickers[0] || 'PETR4.SA', ms: Date.now() - t0, preco: c?.precoAtual ?? null, nome: c?.nomeCompleto || null, motivo: buscarCotacaoAcao.ultimoErro ?? null };
  } catch (e) { fluxoReal = { erro: e?.message || String(e) }; }

  res.json({ ambiente: process.env.RENDER ? 'render' : 'local', node: process.version, fluxoReal, busca, brapi, yahooPelaLib: saida, yahooDireto: direto });
});

// GET /api/investimentos/buscar-ticker?q=PETR
router.get('/buscar-ticker', auth, async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  if (q.length < 2) return res.json([]);
  const r = await buscarTickers(q);
  res.json(r);
});

// GET /api/investimentos/buscar-cripto?q=bit
router.get('/buscar-cripto', auth, async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  if (q.length < 2) return res.json([]);
  res.json(await buscarCriptos(q));
});

// GET /api/investimentos/cotacao?ticker=AAPL&tipo=acao|cripto
// Retorna o preço atual JÁ em reais (converte moeda estrangeira via câmbio) e,
// desde a migration 168, também NA MOEDA BASE do grupo (`precoBase`/`moedaBase`/
// `taxaBase`). Num grupo em real, `precoBase` é o próprio `precoBRL`.
router.get('/cotacao', auth, async (req, res) => {
  try {
    const ticker = (req.query.ticker || '').toString().trim();
    const tipo   = (req.query.tipo || '').toString().toLowerCase();
    if (!ticker) return res.json({});

    const base = await moedaBaseDoGrupo(req.authUser?.grupoAtivo || await getGrupoId(req));
    // Preço em real → base. Sem câmbio da base, os campos na base não vêm (a
    // tela pede o preço à mão em vez de preencher real como se fosse dólar).
    const naBase = async (precoBRL, taxaParaBRLDoAtivo) => {
      if (base === 'BRL') return { precoBase: precoBRL, moedaBase: base, ...(taxaParaBRLDoAtivo ? { taxaBase: taxaParaBRLDoAtivo } : {}) };
      const t = taxaEntre('BRL', base, await taxasParaBase(['BRL'], base));
      if (t === null) return {};
      return { precoBase: precoBRL * t, moedaBase: base, ...(taxaParaBRLDoAtivo ? { taxaBase: taxaParaBRLDoAtivo * t } : {}) };
    };

    if (tipo === 'cripto') {
      const c = await buscarCotacaoCripto(ticker.toLowerCase());
      if (c?.precoAtual == null) return res.json({});
      return res.json({ precoBRL: c.precoAtual, moeda: 'BRL', variacaoDia: c.variacaoDia ?? 0, ...(await naBase(c.precoAtual)) });
    }

    const c = await buscarCotacaoAcao(ticker);
    if (c?.precoAtual == null) {
      // ⚠️ DIZ POR QUE NÃO VEIO. A tela mostrava a mesma frase para "este papel
      // não tem cotação" e para "a chamada falhou agora" — e o cliente do
      // relato leu a segunda como se fosse a primeira, concluindo que a Sora
      // "não consegue ler a cotação". Com o motivo, a tela pode oferecer
      // "tentar de novo" em vez de mandar preencher à mão.
      // ⚠️ 'bloqueio_ip' ENTRA AQUI JUNTO COM A FALHA DE REDE. Ele não é 'este
      // papel não tem cotação' — o papel tem; quem nos recusou foi o provedor.
      // Dizer 'não tem cotação' seria mentir sobre o ativo e mandar o cliente
      // preencher à mão para sempre.
      const falhou = buscarCotacaoAcao.ultimoErro === 'falha_rede'
                  || buscarCotacaoAcao.ultimoErro === 'bloqueio_ip';
      const motivo = falhou ? 'falha_temporaria' : 'sem_cotacao';
      return res.json({ motivo });
    }
    const moeda = c.moeda || 'BRL';
    if (moeda === 'BRL') {
      return res.json({ precoBRL: c.precoAtual, moeda: 'BRL', variacaoDia: c.variacaoDia ?? 0, ...(await naBase(c.precoAtual)) });
    }
    // Ativo cotado JÁ na moeda base do grupo: nada a converter.
    const jaNaBase = moeda === base ? { precoBase: c.precoAtual, moedaBase: base } : {};
    // Moeda estrangeira → converte pra real.
    const taxa = await taxaParaBRL(moeda);
    if (!taxa) return res.json({ precoOriginal: c.precoAtual, moeda, ...jaNaBase }); // sem câmbio
    return res.json({
      precoBRL: c.precoAtual * taxa, moeda: 'BRL',
      precoOriginal: c.precoAtual, moedaOriginal: moeda, taxa,
      variacaoDia: c.variacaoDia ?? 0,
      ...(moeda === base ? jaNaBase : await naBase(c.precoAtual * taxa, taxa)),
    });
  } catch (err) {
    // ⚠️ ERA MUDO. Qualquer falha aqui virava `{}` e, na tela, "não achei a
    // cotação" — sem nenhum rastro de qual foi o problema. Quando um cliente
    // relatou exatamente isso, não havia log nenhum pra consultar.
    console.error('[investimentos/cotacao]', req.query?.ticker, '—', err.message);
    res.json({ motivo: 'falha_temporaria' });
  }
});

// ── INVESTIMENTOS ────────────────────────────────────────────────

// GET /api/investimentos/:phone
router.get('/:phone', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const { data: linhas, error } = await supabase.from('investimentos')
      .select('*').eq('grupo_id', grupoId).order('created_at');
    // ⚠️ LER O ERRO. Sem isto, falha de leitura respondia 200 com `[]` e a tela
    // mostrava "Nenhum investimento" — pra quem tinha 77 cadastrados, "sumiram"
    // (relato Fabricio, 15/10/2026). Erro tem de chegar como erro.
    if (error) throw error;
    // Rentabilidade média desde a compra (Cesar, dez/2026): só pros manuais com
    // data de compra. Sem os aportes lidos, a lista sai sem ela — nunca falha.
    let data = linhas || [];
    if (data.some((i) => RM.diaDaCompra(i) && !i.of_id && i.origem !== 'of')) {
      const movs = await movimentosDoGrupo(grupoId);
      if (movs) {
        const hoje = hojeSaoPaulo();
        data = data.map((i) => {
          try { return { ...i, media: RM.mediaDoInvestimento(i, movs.get(i.id) || [], hoje) }; }
          catch { return i; }
        });
      }
    }
    // Caixinha criada vazia não pode sumir como "resgatada" (ver marcarVazias).
    // Só as manuais zeradas consultam o histórico; se a leitura falhar, nenhuma
    // vira vazia — fica como sempre foi.
    const candidatas = candidatasAVazia(data);
    if (!candidatas.length) return res.json(data || []);
    const { data: resg, error: eR } = await supabase.from('aportes').select('investimento_id')
      .eq('tipo', 'resgate').in('investimento_id', candidatas.map((i) => i.id));
    if (eR) { console.warn('[investimentos] histórico de resgate não lido:', eR.message); return res.json(data || []); }
    res.json(marcarVazias(data, new Set((resg || []).map((r) => r.investimento_id))));
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/investimentos/:phone/movimentos?limite=300
//
// Aportes, resgates e proventos que o Open Finance devolve por investimento
// (migration 139). Alimenta a aba Aportes e o card de dividendos, que viviam
// vazios porque essa fonte nunca era chamada.
router.get('/:phone/movimentos', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const limite = Math.min(parseInt(req.query.limite, 10) || 300, 1000);

    const { data, error } = await supabase.from('investimento_movimentos')
      .select('*, investimentos(nome, ticker, tipo, instituicao)')
      .eq('grupo_id', grupoId)
      .order('data', { ascending: false })
      .limit(limite);

    // ⚠️ Migration 139 pendente devolve LISTA VAZIA, não 500. A aba depende
    // desta rota, e derrubá-la por causa de uma tabela que ainda não existe
    // levaria junto os aportes lançados à mão.
    if (error) return res.json({ movimentos: [], totais: null, pendente: true });

    // Totais por classe — é o que a tela mostra acima da lista.
    // ⚠️ `neutro` fica de FORA: transferência de custódia não é dinheiro
    // entrando nem saindo (ver CLASSE_MOVIMENTO no sync).
    const totais = { aporte: 0, resgate: 0, provento: 0, imposto: 0 };
    for (const m of data || []) {
      if (totais[m.classe] !== undefined) totais[m.classe] += Number(m.valor) || 0;
    }
    res.json({ movimentos: data || [], totais });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/investimentos/:phone/distribuicao
router.get('/:phone/distribuicao', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const { data: invs } = await supabase.from('investimentos')
      .select('tipo, valor_atual').eq('grupo_id', grupoId);

    const agrupado = {};
    let total = 0;
    (invs || []).forEach(i => {
      agrupado[i.tipo] = (agrupado[i.tipo] || 0) + i.valor_atual;
      total += i.valor_atual;
    });

    const distribuicao = Object.entries(agrupado).map(([tipo, valor]) => ({
      tipo, valor, percentual: total > 0 ? (valor / total) * 100 : 0
    })).sort((a,b) => b.valor - a.valor);

    res.json({ distribuicao, total });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/investimentos
//
// ⚠️ O `error` do insert É LIDO. Antes a rota fazia `const { data } = await
// ...insert()` e respondia `res.json(data)`: quando o insert falhava, `data`
// vinha null e o painel recebia **200 OK com null** — achava que salvou, fechava
// o modal e recarregava a lista vazia. Era o relato "não está salvando" SEM
// nenhuma mensagem de erro. A causa por trás era a CHECK constraint de `tipo`
// (migration 121), mas qualquer falha futura teria sumido do mesmo jeito.
router.post('/', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const {
      tipo, nome, ticker, quantidade, preco_unitario, valor_aportado, data_compra,
      is_reserva_emergencia, taxa_anual, data_vencimento, indexador, percentual_indexador,
    } = req.body;
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });

    if (!tipo || !nome) return res.status(400).json({ erro: 'Informe o tipo e o nome do investimento.' });

    const qtd   = parseFloat(quantidade) || 1;
    const preco = parseFloat(preco_unitario) || parseFloat(valor_aportado);
    const aporte = parseFloat(valor_aportado);
    if (!Number.isFinite(aporte)) return res.status(400).json({ erro: 'Informe o valor investido.' });
    // Zero vale (Melissa, dez/2026): banco que cria a caixinha vazia e o
    // aporte vem depois. Negativo, nunca.
    if (aporte < 0) return res.status(400).json({ erro: 'O valor investido não pode ser negativo.' });

    // "De qual conta saiu o dinheiro" (opcional). A data da saída é a da
    // compra; validada ANTES de gravar qualquer coisa.
    const walletOrigem = aporte > 0 && req.body.wallet_id ? req.body.wallet_id : null;
    const dataSaida = walletOrigem ? dataDoMovimento(data_compra, hojeSaoPaulo()) : { ok: true, dia: null };
    if (!dataSaida.ok) return res.status(400).json({ erro: dataSaida.erro });

    const base = {
      grupo_id: grupoId, tipo, nome,
      ticker: ticker || null,
      quantidade: qtd, preco_unitario: preco,
      valor_aportado: aporte,
      valor_atual: qtd * preco,
      data_compra: data_compra || new Date().toISOString(),
    };
    const linha = { ...base };
    // Campos que o modal JÁ enviava e a rota descartava em silêncio — inclusive
    // `is_reserva_emergencia`, que é o que faz o tipo "Reserva" contar na aba
    // Reserva de emergência.
    const extras = {
      is_reserva_emergencia: is_reserva_emergencia === true || undefined,
      taxa_anual: taxa_anual != null ? parseFloat(taxa_anual) : undefined,
      data_vencimento: data_vencimento || undefined,
      indexador: indexador || undefined,
      percentual_indexador: percentual_indexador != null ? parseFloat(percentual_indexador) : undefined,
    };
    for (const [k, v] of Object.entries(extras)) if (v !== undefined) linha[k] = v;
    // CDI/Selic rende sozinho (services/rendaFixaPosFixada.js). Compra antiga
    // com o valor ainda igual ao aplicado rende desde a compra.
    const inicioRend = PF.inicioDoRendimento(linha, hojeSaoPaulo());
    if (inicioRend) linha.rendimento_ate = inicioRend;

    let { data, error } = await supabase.from('investimentos').insert(linha).select().single();
    // Migration 249 ainda não rodou: grava sem o começo do rendimento, mas com
    // o indexador (o fallback de baixo jogaria fora o indexador junto).
    if (error && PF.faltaColuna(error)) {
      delete linha.rendimento_ate;
      ({ data, error } = await supabase.from('investimentos').insert(linha).select().single());
    }

    // Coluna nova ainda sem migration → regrava só com o essencial, em vez de
    // perder o investimento inteiro (lição do CLAUDE.md).
    if (error && Object.keys(extras).some((k) => (error.message || '').includes(k))) {
      ({ data, error } = await supabase.from('investimentos').insert(base).select().single());
    }

    if (error) {
      // O CHECK de `tipo` era exatamente este caso: mensagem crua do Postgres
      // não ajuda ninguém, então traduz.
      const constraintTipo = /investimentos_tipo_check/i.test(error.message || '');
      console.error('[investimentos] insert falhou:', error.message);
      return res.status(constraintTipo ? 400 : 500).json({
        erro: constraintTipo
          ? `O tipo "${tipo}" ainda não está liberado no banco. Rode a migration sql/121_investimentos_tipo_check.sql.`
          : `Não consegui salvar: ${error.message}`,
      });
    }

    // Débito da conta escolhida, igual ao do aporte. Se falhar, o investimento
    // fica (já está salvo) e a tela avisa: refazer duplicaria o cadastro.
    let debito = null;
    if (walletOrigem) {
      try {
        debito = await debitarConta({
          grupoId, walletId: walletOrigem, valor: aporte,
          categoria: 'Investimentos', observacao: `Aporte: ${nome}`,
          userId: req.userId, data: dataSaida.dia || undefined,
          movimentacao: true, // aporte não é gasto (ver debitoEhTransferencia)
        });
      } catch (e) { debito = { erro: e.message }; }
      // Lembra QUAL lançamento tirou o dinheiro, pra excluir poder devolver
      // (Antonio, 29/12/2026). Sem a 251 só avisa no log: a exclusão ainda
      // acha o lançamento pelo nome e pela hora.
      if (debito && debito.tx && debito.tx.id) {
        const { error: eLiga } = await supabase.from('investimentos').update({ conta_tx_id: debito.tx.id })
          .eq('id', data.id).eq('grupo_id', grupoId);
        if (eLiga && !/conta_tx_id/i.test(eLiga.message || '')) console.warn('[investimentos] vínculo com a conta falhou:', eLiga.message);
      }
    }

    // Rende já o que for devido desde a compra, pra lista que a tela recarrega
    // já mostrar o valor de hoje. BC fora do ar não falha o cadastro: o job da
    // noite recupera.
    if (PF.rendeSozinho(data) && data.rendimento_ate) {
      try { await PF.renderPosFixados({ id: data.id, grupoId, timeoutMs: 8000 }); }
      catch (e) { console.warn('[pos-fixado] rendimento do cadastro fica pra noite:', e.message); }
    }

    res.json(walletOrigem ? { ...data, debito } : data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

/**
 * PUT /api/investimentos/:id/valor — "meu CDB rendeu, o valor hoje é X".
 *
 * ⚠️ EXISTE SEPARADA DO PUT GENÉRICO DE PROPÓSITO. Aqui o `valor_aportado` não
 * é nem lido do corpo: ele é quanto a pessoa colocou do bolso, e mexer nele
 * apagaria o lucro em vez de registrá-lo. O PUT genérico aceita os dois campos
 * porque serve a outros usos (correção de cadastro); esta rota não dá essa
 * chance a um payload malformado.
 *
 * ⚠️ Renda fixa (CDB, LCI, Tesouro) não tem cotação pública, então era o ÚNICO
 * tipo sem caminho nenhum: ficava parado no valor de cadastro para sempre.
 */
router.put('/:id/valor', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { data: inv, error: erroLer } = await supabase.from('investimentos')
      .select('id, nome, ticker, valor_aportado, valor_atual, of_id, origem, indexador, percentual_indexador')
      .eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
    // ⚠️ Falha de LEITURA não vira "não encontrado": responder 404 faria a tela
    // dizer que o investimento sumiu por causa de um soluço de rede.
    if (erroLer) return res.status(500).json({ erro: `Não consegui ler o investimento: ${erroLer.message}` });
    if (!inv) return res.status(404).json({ erro: 'Investimento não encontrado.' });

    const recusa = recusaSeDoBanco(inv, 'ajuste de valor');
    if (recusa) return res.status(409).json(recusa);

    const plano = planoDeAtualizarValor(inv, req.body?.valor_atual);
    if (plano.erro) return res.status(400).json({ erro: plano.erro, motivo: plano.motivo });
    // CDI/Selic: o valor digitado é o de hoje (já com o rendimento até ontem);
    // o automático continua DALI, sem render de novo o que ela já contou.
    const patch = PF.rendeSozinho(inv) ? { ...plano.patch, rendimento_ate: PF.somarDias(hojeSaoPaulo(), -1) } : plano.patch;

    // ⚠️ O erro do update é LIDO. Descartá-lo responderia 200 com null e a tela
    // fecharia dizendo que salvou — o defeito das migrations 121 e 147.
    const gravar = (p) => supabase.from('investimentos')
      .update(p).eq('id', inv.id).eq('grupo_id', req.grupoId).select().single();
    let { data, error } = await gravar(patch);
    if (error && PF.faltaColuna(error)) ({ data, error } = await gravar(plano.patch));
    if (error) return res.status(500).json({ erro: `Não consegui atualizar: ${error.message}` });

    res.json({ ok: true, investimento: data, temporario: plano.temporario });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// PUT /api/investimentos/:id
// Mesmo problema do POST: o `error` era descartado e a edição "sumia" sem aviso.
router.put('/:id', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    // ⚠️ `is_reserva_emergencia` FALTAVA AQUI, e era metade do bug: a aba
    // Reserva dizia 'Edite um CDB de liquidez diária' e a edição descartava o
    // campo em silêncio — sem outro campo junto, a rota ainda respondia 400
    // 'Nada para atualizar'. Cliente premium ficou com a reserva zerada tendo
    // R$ 79.836,29 num fundo DI.
    const campos = ['nome','ticker','quantidade','preco_unitario','valor_atual','valor_aportado','is_reserva_emergencia','meta_id'];
    const update = {};
    campos.forEach(c => { if (req.body[c] !== undefined) update[c] = req.body[c]; });
    // Como o papel rende (Cesar, dez/2026): sem isto, um Tesouro Selic salvo com
    // "taxa 0" só se corrigia excluindo e cadastrando de novo.
    const numOuNulo = (v) => (v === null || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : undefined));
    if (req.body.indexador !== undefined) update.indexador = req.body.indexador ? String(req.body.indexador).trim().slice(0, 30) : null;
    for (const c of ['percentual_indexador', 'taxa_anual']) {
      if (req.body[c] === undefined) continue;
      const n = numOuNulo(req.body[c]);
      if (n === undefined) return res.status(400).json({ erro: `Valor inválido em ${c === 'taxa_anual' ? 'taxa' : 'percentual'}.` });
      update[c] = n;
    }
    if (req.body.data_vencimento !== undefined) update.data_vencimento = req.body.data_vencimento || null;
    if (!Object.keys(update).length) return res.status(400).json({ erro: 'Nada para atualizar.' });
    const mexeNoRendimento = ['indexador', 'percentual_indexador', 'ticker'].some((c) => c in update);

    // ⚠️ A TRAVA DO OPEN FINANCE FALTAVA AQUI. Aporte e resgate já a tinham;
    // o PUT não — e `upsertInvestimento` regrava quantidade, preço e valores a
    // cada sync, então a edição sumiria sozinha no dia seguinte. Medido: 632
    // dos 700 investimentos da base vêm do OF, ou seja, era quase todo mundo.
    //
    // ⚠️ `is_reserva_emergencia` e `meta_id` CONTINUAM LIBERADOS: são marcações
    // NOSSAS, o sync não as toca, e barrá-las quebraria a aba Reserva — que só
    // funciona porque a pessoa marca um investimento do banco como reserva
    // (migrations 147 e seguintes).
    const soNossas = Object.keys(update).every((c) => c === 'is_reserva_emergencia' || c === 'meta_id');
    if (!soNossas) {
      const { data: alvo } = await supabase.from('investimentos')
        .select('id, of_id, origem, ticker, indexador, percentual_indexador').eq('id', req.params.id).eq('grupo_id', req.grupoId).maybeSingle();
      const recusa = recusaSeDoBanco(alvo, 'ajuste');
      if (recusa) return res.status(409).json(recusa);
      // Mudou como rende: o valor de agora vale como o de hoje e o automático
      // recomeça daqui (sem retroativo); deixou de ser CDI/Selic, para.
      if (alvo && mexeNoRendimento) {
        update.rendimento_ate = PF.rendeSozinho({ ...alvo, ...update }) ? PF.somarDias(hojeSaoPaulo(), -1) : null;
      }
    }

    const gravar = (u) => supabase.from('investimentos')
      .update(u).eq('id', req.params.id).eq('grupo_id', req.grupoId).select().single();
    let { data, error } = await gravar(update);
    if (error && PF.faltaColuna(error)) {
      delete update.rendimento_ate;
      ({ data, error } = await gravar(update));
    }
    if (error) {
      console.error('[investimentos] update falhou:', error.message);
      return res.status(500).json({ erro: `Não consegui atualizar: ${error.message}` });
    }
    // `single()` sem linha = id de outro grupo (ou apagado). 404 explícito em vez
    // de 200 com null.
    if (!data) return res.status(404).json({ erro: 'Investimento não encontrado.' });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// DELETE /api/investimentos/:id
/**
 * Os lançamentos da conta que o investimento fez (valor inicial + aportes e
 * resgates com vínculo). Regra pura em services/excluirInvestimento.js.
 */
async function devolucaoDoInvestimento(grupoId, inv) {
  const { data: movs, error: eMov } = await supabase.from('aportes')
    .select('id, conta_tx_id').eq('grupo_id', grupoId).eq('investimento_id', inv.id)
    .not('conta_tx_id', 'is', null);
  // Sem a 248 não há vínculo de aporte: segue só com o valor inicial.
  if (eMov && !/conta_tx_id/i.test(eMov.message || '')) throw new Error(`Não consegui ler os aportes: ${eMov.message}`);
  const idsMov = (movs || []).map((m) => m.conta_tx_id);
  let txs = [];
  if (idsMov.length) {
    const { data, error } = await supabase.from('transacoes').select('*')
      .eq('grupo_id', grupoId).in('id', idsMov);
    if (error) throw new Error(`Não consegui ler os lançamentos: ${error.message}`);
    txs = data || [];
  }
  const porId = new Map(txs.map((t) => [t.id, t]));
  const movimentos = (movs || []).map((m) => ({ aporteId: m.id, tx: porId.get(m.conta_tx_id) }));

  let inicial = inv.conta_tx_id ? await lancamentoDaConta(grupoId, inv.conta_tx_id) : null;
  const jan = EI.janelaDoDebitoInicial(inv);
  if (!inicial && !inv.conta_tx_id && jan && inv.nome) {
    const { data, error } = await supabase.from('transacoes').select('*')
      .eq('grupo_id', grupoId).eq('tipo', 'Gasto').eq('observacao', `Aporte: ${inv.nome}`)
      .gte('created_at', jan.de).lte('created_at', jan.ate).limit(5);
    if (error) throw new Error(`Não consegui ler os lançamentos: ${error.message}`);
    inicial = EI.debitoInicialPorNome(inv, data || [], idsMov);
  }
  return EI.planoDeDevolucao({ inicial, movimentos });
}

/** As contas citadas, com a marca de banco conectado (saldo vem do banco). */
async function contasDaDevolucao(grupoId, porConta) {
  const out = [];
  for (const c of porConta) {
    const w = await contaPorNome(grupoId, c.conta);
    out.push({ conta: c.conta, delta: c.delta, banco: !!(w && w.of_conta_id), existe: !!w });
  }
  return out;
}

async function lerInvestimento(grupoId, id) {
  const { data, error } = await supabase.from('investimentos').select('*')
    .eq('id', id).eq('grupo_id', grupoId).maybeSingle();
  if (error) throw new Error(`Não consegui ler o investimento: ${error.message}`);
  return data || null;
}

// GET /api/investimentos/:id/exclusao — o que "excluir e devolver" mexe nas
// contas, pra tela perguntar antes (Antonio, 29/12/2026).
router.get('/:id/exclusao', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = req.grupoId || await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const inv = await lerInvestimento(grupoId, req.params.id);
    if (!inv) return res.status(404).json({ erro: 'Investimento não encontrado.' });
    const plano = await devolucaoDoInvestimento(grupoId, inv);
    res.json({
      lancamentos: plano.itens.length,
      contas: await contasDaDevolucao(grupoId, plano.porConta),
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// DELETE /api/investimentos/:id[?devolver=1]
// Com devolver: apaga também os lançamentos que o investimento fez na conta e
// o saldo volta (mesma regra do DELETE de aporte; conta do banco não tem saldo
// mexido). Sem: só o investimento sai, como sempre foi.
router.delete('/:id', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = req.grupoId || await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const devolver = req.query.devolver === '1' || req.body?.devolver === true;

    // O plano é lido ANTES de apagar: depois, aportes.investimento_id vira nulo.
    let plano = null;
    if (devolver) {
      const inv = await lerInvestimento(grupoId, req.params.id);
      if (!inv) return res.status(404).json({ erro: 'Investimento não encontrado.' });
      plano = await devolucaoDoInvestimento(grupoId, inv);
    }

    // ⚠️ LER O `error`. O client do Supabase NÃO lança em falha — devolve
    // `{ error }`. Sem esta checagem a rota respondia `{ ok: true }` mesmo sem
    // apagar nada, e o painel fechava o modal como se tivesse dado certo. É o
    // mesmo defeito que o POST/PUT tinham (corrigido em ago/2026 junto da 121).
    const { data, error } = await supabase.from('investimentos')
      .delete().eq('id', req.params.id).eq('grupo_id', grupoId).select('id');
    if (error) {
      console.error('[investimentos DELETE]', error.message);
      return res.status(500).json({ erro: error.message });
    }
    // Zero linhas = id inexistente ou de OUTRO grupo. Responder 200 aqui faria
    // o item sumir da tela e voltar no próximo carregamento.
    if (!data || !data.length) {
      return res.status(404).json({ erro: 'Investimento não encontrado.' });
    }

    // Só desfaz depois que o investimento de fato saiu: dois toques seguidos
    // não devolvem duas vezes (o segundo dá 404 acima). Cada lançamento só
    // move o saldo se a linha dele saiu mesmo.
    const devolvido = [];
    const avisos = [];
    for (const item of (plano ? plano.itens : [])) {
      const { tx } = item;
      const { data: foi, error: eTx } = await supabase.from('transacoes').delete()
        .eq('id', tx.id).eq('grupo_id', grupoId).select('id');
      if (eTx || !foi || !foi.length) {
        avisos.push(`O lançamento "${tx.observacao || 'Aporte'}" da conta ${tx.carteira_nome} não foi apagado: apague em Transações.`);
        continue;
      }
      const voltou = item.delta ? await moverSaldo(await contaPorNome(grupoId, tx.carteira_nome), item.delta) : false;
      devolvido.push({ conta: tx.carteira_nome, delta: item.delta, saldo_voltou: !!voltou });
      if (item.aporteId) {
        await supabase.from('aportes').delete().eq('id', item.aporteId).eq('grupo_id', grupoId);
      }
    }
    res.json({ ok: true, devolvido, avisos });
  } catch (err) {
    console.error('[investimentos DELETE] exceção:', err.message);
    res.status(500).json({ erro: err.message });
  }
});

// ── APORTES ──────────────────────────────────────────────────────

// GET /api/investimentos/:phone/aportes
router.get('/:phone/aportes', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    // ⚠️ TODOS os aportes, em lotes de 1000 (o teto do Supabase por leitura).
    // Era .limit(50): quem tinha mais de 50 não via nem editava os antigos, e
    // os totais da aba (mês, ano) saíam a menor (Cesar, 103 aportes, 28/12/2026).
    // A tela pagina; a ordem tem desempate por id pra o lote não repetir linha.
    const LOTE = 1000, TETO = 20000;
    const data = [];
    for (let de = 0; de < TETO; de += LOTE) {
      const { data: lote, error } = await supabase.from('aportes')
        .select('*, investimentos(id, nome, ticker, quantidade, of_id, origem)').eq('grupo_id', grupoId)
        .order('data', { ascending: false }).order('id', { ascending: false })
        .range(de, de + LOTE - 1);
      if (error) throw error;   // erro não é "nenhum aporte" (ver GET /:phone)
      data.push(...(lote || []));
      if (!lote || lote.length < LOTE) break;
    }
    // `pode` = editar/excluir e, quando não pode, a frase que a tela mostra
    // (services/editarAporteInvestimento.js, a mesma regra das rotas abaixo).
    res.json((data || []).map((a) => ({ ...a, pode: MI.oQuePode(a, a.investimentos), cotas: MI.cotasDaLinha(a) })));
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/investimentos/aportes
router.post('/aportes', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { phone, valor, investimento_id, descricao, quantidade } = req.body;
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    // Data escolhida (opcional; hoje = agora). Validada antes de qualquer escrita.
    const quando = dataDoMovimento(req.body.data, hojeSaoPaulo());
    if (!quando.ok) return res.status(400).json({ erro: quando.erro });

    // ⚠️ LÊ O INVESTIMENTO ANTES DE GRAVAR QUALQUER COISA. É ele que diz se o
    // aporte pode acontecer (Open Finance) e qual é a posição de hoje — que é o
    // que o preço médio precisa. Antes a leitura vinha DEPOIS do insert, então
    // um investimento recusado já teria deixado linha no extrato.
    let inv = null;
    if (investimento_id) {
      const { data, error: eLer } = await supabase.from('investimentos')
        .select('id, nome, valor_aportado, valor_atual, quantidade, ticker, of_id, origem')
        .eq('id', investimento_id).eq('grupo_id', grupoId).maybeSingle();
      if (eLer) return res.status(500).json({ erro: `Não consegui ler o investimento: ${eLer.message}` });
      if (!data) return res.status(404).json({ erro: 'Investimento não encontrado.' });
      inv = data;
      const recusa = recusaSeDoBanco(inv, 'aporte');
      if (recusa) return res.status(409).json(recusa);
    }

    // Aritmética canônica (services/aporteInvestimento, `npm run eval:aporte`).
    // ⚠️ É AQUI QUE A QUANTIDADE ENTRA. Sem ela o aporte só somava dinheiro, e
    // em ativo com ticker o `atualizar-precos` (cotação × quantidade) apagava a
    // compra no refresh seguinte — virava prejuízo na tela.
    const calc = aplicarAporte(inv || {}, { valor, quantidade });
    if (!calc.ok) return res.status(400).json({ erro: calc.erro });
    const v = calc.aportado;

    const qtdInformada = calc.patch.quantidade !== undefined ? Number(quantidade) : null;
    const descricaoFinal = descricao || (qtdInformada
      ? `Aporte: ${qtdInformada} ${qtdInformada === 1 ? 'cota' : 'cotas'}${inv?.ticker ? ` de ${inv.ticker}` : ''}`
      : 'Aporte manual');

    // `tipo` NÃO é enviado de propósito: a coluna tem default 'aporte'
    // (migration 122), então isto continua funcionando antes de ela rodar.
    // ⚠️ O `error` É LIDO — esta rota tinha o mesmo defeito do POST de
    // investimento: `const { data } = insert()` e `res.json(data)` devolviam
    // 200 com null quando falhava, e o painel achava que tinha salvado.
    const linhaAporte = {
      grupo_id: grupoId, valor: v,
      investimento_id: investimento_id || null,
      descricao: descricaoFinal,
      ...(quando.dia ? { data: instanteDoDia(quando.dia) } : {}),
    };
    // `quantidade` (248) é o que deixa EXCLUIR o aporte desfazer as cotas.
    let { data: aporte, error: eAp } = await supabase.from('aportes')
      .insert(qtdInformada ? { ...linhaAporte, quantidade: qtdInformada } : linhaAporte).select().single();
    if (eAp && qtdInformada && /quantidade/i.test(eAp.message || '')) {
      // 248 pendente: grava como antes (excluir só não desfaz as cotas).
      ({ data: aporte, error: eAp } = await supabase.from('aportes').insert(linhaAporte).select().single());
    }
    if (eAp) {
      console.error('[aportes] insert falhou:', eAp.message);
      return res.status(500).json({ erro: `Não consegui registrar o aporte: ${eAp.message}` });
    }

    // Atualiza o investimento vinculado
    let nomeInv = null;
    if (inv) {
      nomeInv = inv.nome;
      const { error: eUp } = await supabase.from('investimentos')
        .update({ ...calc.patch, ultima_atualizacao: new Date().toISOString() })
        .eq('id', investimento_id).eq('grupo_id', grupoId);
      if (eUp) {
        // Desfaz o extrato: aporte registrado sem efeito na posição é pior que
        // aporte nenhum — o extrato para de bater com a carteira e ninguém vê.
        await supabase.from('aportes').delete().eq('id', aporte.id);
        return res.status(500).json({ erro: `Não consegui atualizar o investimento: ${eUp.message}` });
      }
    }

    // Opcional: desconta de uma conta e registra a saída nas transações.
    let debito = null;
    if (req.body.wallet_id) {
      try {
        debito = await debitarConta({
          grupoId, walletId: req.body.wallet_id, valor: parseFloat(valor),
          categoria: 'Investimentos', observacao: `Aporte: ${nomeInv || descricao || 'investimento'}`,
          userId: req.userId, data: quando.dia || undefined,
          movimentacao: true, // aporte não é gasto (ver debitoEhTransferencia)
        });
      } catch (e) { debito = { erro: e.message }; }
    }
    await ligarLancamento(grupoId, aporte.id, debito);

    res.json({ ...aporte, debito });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/investimentos/resgates — tira dinheiro de um investimento.
//
// Relato de usuário: "não achei a opção de resgate de investimentos". Não
// achou porque não existia — só METAS tinham resgate.
//
// ⚠️ O abatimento é PROPORCIONAL (services/resgateInvestimento.js): mexer só
// no valor atual e deixar o aportado intacto faria um saque parcial virar
// "prejuízo" na tela. Travado em `npm run eval:resgate`.
router.post('/resgates', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { valor, investimento_id, descricao, wallet_id } = req.body;
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    if (!investimento_id) return res.status(400).json({ erro: 'Escolha de qual investimento é o resgate.' });
    const quando = dataDoMovimento(req.body.data, hojeSaoPaulo());
    if (!quando.ok) return res.status(400).json({ erro: quando.erro });

    const { data: inv, error: eInv } = await supabase.from('investimentos')
      .select('id, nome, valor_aportado, valor_atual, quantidade, of_id, origem')
      .eq('id', investimento_id).eq('grupo_id', grupoId).maybeSingle();
    if (eInv) return res.status(500).json({ erro: `Não consegui ler o investimento: ${eInv.message}` });
    if (!inv) return res.status(404).json({ erro: 'Investimento não encontrado.' });
    // Mesma regra do aporte: o sync do banco reescreveria isto no dia seguinte.
    const recusaResgate = recusaSeDoBanco(inv, 'resgate');
    if (recusaResgate) return res.status(409).json(recusaResgate);

    const { aplicarResgate } = require('../services/resgateInvestimento');
    const calc = aplicarResgate(inv, valor);
    if (!calc.ok) return res.status(400).json({ erro: calc.erro });

    // Extrato primeiro: se a linha do resgate falhar, nada foi alterado ainda.
    const linha = {
      grupo_id: grupoId, valor: calc.resgatado,
      investimento_id, tipo: 'resgate',
      descricao: descricao || `Resgate: ${inv.nome}`,
      ...(quando.dia ? { data: instanteDoDia(quando.dia) } : {}),
    };
    // O que o resgate TIROU (248): sem isto excluir o resgate não teria como
    // devolver o aportado, que sai proporcional (resgateInvestimento.js).
    const aportadoAntes = Number(inv.valor_aportado) || 0;
    const qtdTirada = calc.patch.quantidade !== undefined
      ? Math.round(((Number(inv.quantidade) || 0) - calc.patch.quantidade) * 1e8) / 1e8 : 0;
    const desfazer = {
      custo: calc.patch.valor_aportado !== undefined
        ? Math.round((aportadoAntes - calc.patch.valor_aportado) * 100) / 100 : 0,
      quantidade: qtdTirada > 0 ? qtdTirada : null,
    };
    let { data: mov, error: eMov } = await supabase.from('aportes').insert({ ...linha, ...desfazer }).select().single();
    if (eMov && /custo|quantidade/i.test(eMov.message || '')) {
      // 248 pendente: grava como antes (esse resgate só não poderá ser excluído).
      ({ data: mov, error: eMov } = await supabase.from('aportes').insert(linha).select().single());
    }
    // Migration 122 pendente (sem a coluna `tipo`) → o resgate NÃO pode entrar
    // como se fosse aporte, senão o extrato mente. Melhor recusar com instrução.
    if (eMov && /tipo/i.test(eMov.message || '')) {
      return res.status(400).json({
        erro: 'Resgate ainda não liberado no banco. Rode a migration sql/122_aportes_resgate.sql.',
      });
    }
    if (eMov) return res.status(500).json({ erro: `Não consegui registrar o resgate: ${eMov.message}` });

    const { error: eUp } = await supabase.from('investimentos')
      .update({ ...calc.patch, ultima_atualizacao: new Date().toISOString() })
      .eq('id', investimento_id).eq('grupo_id', grupoId);
    if (eUp) {
      // Desfaz o extrato pra não sobrar resgate registrado sem efeito nenhum.
      await supabase.from('aportes').delete().eq('id', mov.id);
      return res.status(500).json({ erro: `Não consegui atualizar o investimento: ${eUp.message}` });
    }

    // Opcional: o dinheiro volta pra uma conta (entrada marcada como
    // transferência — resgate não é renda nova, ver creditarConta).
    let credito = null;
    if (wallet_id) {
      try {
        const { creditarConta } = require('../services/contaDebito');
        credito = await creditarConta({
          grupoId, walletId: wallet_id, valor: calc.resgatado,
          categoria: 'Investimentos', observacao: `Resgate: ${inv.nome}`,
          userId: req.userId, data: quando.dia || undefined,
        });
      } catch (e) { credito = { erro: e.message }; }
    }
    await ligarLancamento(grupoId, mov.id, credito);

    res.json({ ...mov, zerou: calc.zerou, credito });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── EDITAR / EXCLUIR APORTE OU RESGATE (Cesar, 25/12/2026) ─────────
// Regra pura e motivos em services/editarAporteInvestimento.js
// (`npm run eval:editar-aporte`).

/** Liga o aporte/resgate ao lançamento que mexeu na conta (`conta_tx_id`, 248). */
async function ligarLancamento(grupoId, movId, resultado) {
  const txId = resultado && resultado.tx && resultado.tx.id;
  if (!movId || !txId) return;
  const { error } = await supabase.from('aportes').update({ conta_tx_id: txId })
    .eq('id', movId).eq('grupo_id', grupoId);
  if (error && !/conta_tx_id/i.test(error.message || '')) console.warn('[aportes] vínculo com a conta falhou:', error.message);
}

async function lerMovimento(grupoId, id) {
  const { data: mov, error } = await supabase.from('aportes')
    .select('*').eq('id', id).eq('grupo_id', grupoId).maybeSingle();
  if (error) throw new Error(`Não consegui ler a movimentação: ${error.message}`);
  if (!mov) return { mov: null, inv: null };
  let inv = null;
  if (mov.investimento_id) {
    const { data, error: eInv } = await supabase.from('investimentos')
      .select('id, nome, ticker, valor_aportado, valor_atual, quantidade, of_id, origem')
      .eq('id', mov.investimento_id).eq('grupo_id', grupoId).maybeSingle();
    if (eInv) throw new Error(`Não consegui ler o investimento: ${eInv.message}`);
    inv = data || null;
  }
  return { mov, inv };
}

async function lancamentoDaConta(grupoId, txId) {
  if (!txId) return null;
  const { data } = await supabase.from('transacoes').select('*')
    .eq('id', txId).eq('grupo_id', grupoId).maybeSingle();
  return data || null;
}

async function contaPorNome(grupoId, nome) {
  if (!nome) return null;
  const { data } = await supabase.from('wallets').select('id, nome, saldo, of_conta_id')
    .eq('grupo_id', grupoId).ilike('nome', nome).maybeSingle();
  return data || null;
}

const diaSP = (iso) => (iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }) : null);

// PUT /api/investimentos/aportes/:id  { valor, quantidade?, data?, descricao? }
router.put('/aportes/:id', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const { mov, inv } = await lerMovimento(grupoId, req.params.id);
    if (!mov) return res.status(404).json({ erro: 'Movimentação não encontrada.' });
    const pode = MI.oQuePode(mov, inv);
    if (!pode.editar) return res.status(409).json({ erro: pode.motivo || 'Esta movimentação não pode ser editada.' });

    // Data: só muda quando a pessoa trocou o dia (manter a hora de quem não mexeu).
    const diaAntigo = diaSP(mov.data);
    const diaPedido = req.body.data ? String(req.body.data).slice(0, 10) : diaAntigo;
    const mudouDia = !!diaPedido && diaPedido !== diaAntigo;
    if (mudouDia) {
      const quando = dataDoMovimento(diaPedido, hojeSaoPaulo());
      if (!quando.ok) return res.status(400).json({ erro: quando.erro });
    }

    const cotasAntigas = MI.cotasDaLinha(mov);
    let calc;
    if (MI.mexeNaPosicao(inv)) {
      calc = MI.editarAporte(inv, mov, { valor: req.body.valor, quantidade: req.body.quantidade });
    } else {
      const a = aplicarAporte({}, { valor: req.body.valor });   // só valida o valor
      calc = a.ok ? { ok: true, patch: null, aportado: a.aportado, quantidade: null } : a;
    }
    if (!calc.ok) return res.status(400).json({ erro: calc.erro });

    const descricao = String(req.body.descricao ?? mov.descricao ?? '').trim().slice(0, 200) || 'Aporte manual';
    const nova = {
      valor: calc.aportado, descricao,
      ...(mudouDia ? { data: instanteDoDia(diaPedido) } : {}),
      // Cotas só quando a linha já guardava (coluna existe e a regra as refez).
      ...(cotasAntigas !== null ? { quantidade: calc.quantidade } : {}),
    };
    const antiga = {
      valor: mov.valor, descricao: mov.descricao, data: mov.data,
      ...(cotasAntigas !== null ? { quantidade: mov.quantidade } : {}),
    };

    const { error: eLinha } = await supabase.from('aportes').update(nova).eq('id', mov.id).eq('grupo_id', grupoId);
    if (eLinha) return res.status(500).json({ erro: `Não consegui salvar o aporte: ${eLinha.message}` });

    if (calc.patch) {
      const { error: eUp } = await supabase.from('investimentos')
        .update({ ...calc.patch, ultima_atualizacao: new Date().toISOString() })
        .eq('id', inv.id).eq('grupo_id', grupoId);
      if (eUp) {
        await supabase.from('aportes').update(antiga).eq('id', mov.id).eq('grupo_id', grupoId);
        return res.status(500).json({ erro: `Não consegui atualizar o investimento: ${eUp.message}` });
      }
    }

    // O lançamento que descontou a conta acompanha valor e data.
    let conta = null;
    const tx = await lancamentoDaConta(grupoId, mov.conta_tx_id);
    if (tx) {
      const patchTx = {};
      let delta = 0;
      let aviso = null;
      if (Math.round((Number(tx.valor) || 0) * 100) !== Math.round(calc.aportado * 100)) {
        if (tx.valor_moeda !== null && tx.valor_moeda !== undefined) {
          aviso = 'O lançamento da conta está em outra moeda: ajuste o valor dele em Transações.';
        } else {
          patchTx.valor = calc.aportado;
          delta = MI.deltaNoSaldo(tx, calc.aportado);
        }
      }
      if (mudouDia) patchTx.data = diaPedido;
      if (Object.keys(patchTx).length) {
        const { error: eTx } = await supabase.from('transacoes').update(patchTx).eq('id', tx.id).eq('grupo_id', grupoId);
        if (eTx) aviso = 'O lançamento da conta não foi atualizado: ajuste em Transações.';
        else if (delta) await moverSaldo(await contaPorNome(grupoId, tx.carteira_nome), delta);
      }
      conta = { nome: tx.carteira_nome, aviso };
    }

    res.json({ ok: true, conta });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// DELETE /api/investimentos/aportes/:id
router.delete('/aportes/:id', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const { mov, inv } = await lerMovimento(grupoId, req.params.id);
    if (!mov) return res.status(404).json({ erro: 'Movimentação não encontrada.' });
    const pode = MI.oQuePode(mov, inv);
    if (!pode.excluir) return res.status(409).json({ erro: pode.motivo || 'Esta movimentação não pode ser excluída.' });

    let patch = null;
    let avisoCotas = false;
    if (MI.mexeNaPosicao(inv)) {
      if (mov.tipo === 'resgate') {
        const r = MI.desfazerResgate(inv, mov);
        if (!r.ok) return res.status(409).json({ erro: r.erro });
        patch = r.patch;
      } else {
        const r = MI.desfazerAporte(inv, mov);
        patch = r.patch;
        avisoCotas = r.avisoCotas;
      }
    }

    // Apaga a linha PRIMEIRO e só desfaz se ela de fato saiu: dois toques
    // seguidos não descontam duas vezes.
    const { data: apagadas, error: eDel } = await supabase.from('aportes').delete()
      .eq('id', mov.id).eq('grupo_id', grupoId).select('id');
    if (eDel) return res.status(500).json({ erro: `Não consegui excluir: ${eDel.message}` });
    if (!apagadas || !apagadas.length) return res.status(404).json({ erro: 'Esta movimentação já foi excluída.' });

    if (patch) {
      const { error: eUp } = await supabase.from('investimentos')
        .update({ ...patch, ultima_atualizacao: new Date().toISOString() })
        .eq('id', inv.id).eq('grupo_id', grupoId);
      if (eUp) {
        await supabase.from('aportes').insert(mov);   // volta como estava
        return res.status(500).json({ erro: `Não consegui atualizar o investimento: ${eUp.message}` });
      }
    }

    // O lançamento da conta sai junto e o saldo volta (mesma regra do DELETE
    // de transação; conta do banco não tem saldo mexido).
    let conta = null;
    const tx = await lancamentoDaConta(grupoId, mov.conta_tx_id);
    if (tx) {
      const { data: foi, error: eTx } = await supabase.from('transacoes').delete()
        .eq('id', tx.id).eq('grupo_id', grupoId).select('id');
      if (eTx || !foi || !foi.length) {
        conta = { nome: tx.carteira_nome, aviso: 'O lançamento da conta não foi apagado: apague em Transações.' };
      } else {
        const delta = MI.estornoNoSaldo(tx);
        const voltou = delta ? await moverSaldo(await contaPorNome(grupoId, tx.carteira_nome), delta) : false;
        conta = { nome: tx.carteira_nome, apagado: true, saldo_voltou: voltou };
      }
    }

    res.json({ ok: true, conta, aviso_cotas: avisoCotas, sem_vinculo: !mov.conta_tx_id });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── METAS ────────────────────────────────────────────────────────

// GET /api/investimentos/:phone/metas
router.get('/:phone/metas', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const { data } = await supabase.from('metas')
      .select('*').eq('grupo_id', grupoId);
    res.json(data || []);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/investimentos/metas
// ⚠️ ROTA LEGADA E MORTA — respondia 200 com null.
//
// Ela insere `nome`, `prazo_anos`, `taxa_anual`, `aporte_mensal_sugerido` e
// `investimento_id`: CINCO colunas que não existem em `metas`. Como o insert era
// `const { data } = await ...` sem ler o `error`, a falha virava `data = null` e
// a resposta saía 200 — mesma família do bug corrigido na migration 121.
//
// As metas de verdade são as de `routes/metas.js` (/api/metas), com titulo /
// valor_objetivo / valor_atual + aportes. O vínculo com investimento agora vive
// em `investimentos.meta_id` (migration 147), gravado pelo PUT acima.
//
// Fica respondendo 410 em vez de sumir: se algo ainda chamar, queremos ver o
// erro no lugar de um sucesso falso.
router.post('/metas', auth, async (_req, res) => res.status(410).json({
  erro: 'Rota descontinuada. Use POST /api/metas para criar a meta e PUT /api/investimentos/:id com meta_id para atrelar um investimento.',
}));

router.post('/metas-legado-desativado', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { phone, nome, valor_objetivo, prazo_anos, taxa_anual, investimento_id } = req.body;
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });

    const taxa = parseFloat(taxa_anual) || 10;
    const n    = parseFloat(prazo_anos) * 12;
    const jm   = Math.pow(1 + taxa/100, 1/12) - 1;
    let aporte = (parseFloat(valor_objetivo) * jm) / (Math.pow(1+jm,n) - 1);
    if (!isFinite(aporte)) aporte = parseFloat(valor_objetivo) / n;

    const { data } = await supabase.from('metas').insert({
      grupo_id: grupoId, nome,
      valor_objetivo: parseFloat(valor_objetivo),
      prazo_anos: parseFloat(prazo_anos),
      taxa_anual: taxa,
      aporte_mensal_sugerido: parseFloat(aporte.toFixed(2)),
      investimento_id: investimento_id || null
    }).select().single();

    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// DELETE /api/investimentos/metas/:id
router.delete('/metas/:id', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    await supabase.from('metas').delete().eq('id', req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ── COTAÇÕES + RESERVA DE EMERGÊNCIA ─────────────────────────────

// POST /api/investimentos/atualizar-precos/:phone
router.post('/atualizar-precos/:phone', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Grupo não encontrado.' });

    const { data: invs } = await supabase.from('investimentos').select('*').eq('grupo_id', grupoId);
    let atualizados = 0;
    // Moeda base do grupo (migration 168): a cotação, na moeda do ativo, vira a
    // moeda do grupo. Ativo cotado na base não faz ida de rede.
    const base = await moedaBaseDoGrupo(grupoId);

    for (const inv of invs || []) {
      if (!inv.ticker) continue;
      let cotacao = null;
      if (inv.tipo === 'Cripto') {
        cotacao = await buscarCotacaoCripto(inv.ticker.toLowerCase());
      } else if (['Ações', 'FIIs', 'ETFs'].includes(inv.tipo)) {
        cotacao = await buscarCotacaoAcao(inv.ticker);
      }
      if (!cotacao || cotacao.precoAtual == null) continue;
      // ⚠️ Sem câmbio pra base, NÃO grava: preço em outra moeda gravado como se
      //    fosse a base é número plausível e errado.
      const fator = fatorCotacaoParaBase(cotacao.moeda, base, await taxasParaBase([cotacao.moeda], base));
      if (fator === null) continue;

      const valorAtual = cotacao.precoAtual * fator * (inv.quantidade || 0);
      // ⚠️ `null` do dividendo = "não consegui ler" (o provedor está fora).
      // MANTÉM o que já estava gravado em vez de zerar — provedor fora do ar não
      // apaga provento que o cliente recebeu. Só 0 de verdade significa
      // "não pagou".
      // ⚠️ CRIPTO DEVOLVE `null` (= "não li"), NÃO 0. Cripto não paga provento,
      // então consultar seria ida de rede jogada no lixo — mas gravar 0 é
      // ESCREVER o que não se leu, e o cron (que pula cripto) MANTÉM o valor.
      // Os dois caminhos discordando no mesmo campo é a classe de bug que este
      // projeto já pagou caro; um eval da rota pegou a divergência.
      const porAcao = ['Ações', 'FIIs', 'ETFs'].includes(inv.tipo)
        ? await buscarDividendos(inv.ticker, inv.data_compra)
        : null;
      const divsTotal = porAcao == null
        ? (inv.dividendos_acumulados || 0)
        : porAcao * fator * (inv.quantidade || 0);
      const valorTotal = valorAtual + divsTotal;
      const rent = inv.valor_aportado > 0 ? (valorTotal - inv.valor_aportado) / inv.valor_aportado : 0;

      await supabase.from('investimentos').update({
        valor_atual:           valorAtual,
        variacao_dia:          cotacao.variacaoDia ?? 0,
        rentabilidade:         rent,
        dividendos_acumulados: divsTotal,
        ultima_atualizacao:    new Date().toISOString(),
      }).eq('id', inv.id);

      atualizados++;
      await new Promise(r => setTimeout(r, 600)); // rate limit
    }

    res.json({ atualizados, total: invs?.length || 0 });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/investimentos/caixinhas/:phone
// Caixinhas / cofrinhos vindos do Open Finance (saldos reservados).
//
// ⚠️ Esse dinheiro NÃO está no saldo da conta — a doc da Celcoin diz que
// `balance.available_amount` "não inclui (…) reservas de saldo". Por isso a
// aba mostra o total separado: somar junto ao saldo seria inventar, e não
// mostrar era esconder dinheiro do cliente.
//
// Leitura TOLERANTE: a tabela existe desde a 069, mas as colunas de remuneração
// são da 120. Se a migration não rodou, devolve o básico em vez de estourar
// (lição da casa: coluna nova em select de caminho crítico derruba a aba toda).
router.get('/caixinhas/:phone', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Grupo não encontrado.' });

    const COMPLETO = 'id,nome,tipo,saldo,moeda,atualizado_em,indexador,indexador_pct,taxa_pre,periodicidade,of_conta_id';
    let { data, error } = await supabase.from('of_caixinhas')
      .select(COMPLETO).eq('grupo_id', grupoId).order('saldo', { ascending: false });

    if (error) {
      const r2 = await supabase.from('of_caixinhas')
        .select('id,nome,tipo,saldo,moeda,atualizado_em').eq('grupo_id', grupoId)
        .order('saldo', { ascending: false });
      // Tabela ausente (069 pendente) → lista vazia, a aba só não mostra a seção.
      if (r2.error) return res.json({ caixinhas: [], total: 0, empresa: [] });
      data = r2.data;
    }

    // ⚠️ Reserva de conta "só da empresa" NÃO é da pessoa: sai da lista e do
    // total pessoal e vai em `empresa`, com `reservas_no_pessoal` dizendo se o
    // dono pediu pra vê-la aqui também (services/contaDaEmpresa.js). Sem
    // `of_conta_id` (fallback acima) ou com leitura que falha, tudo segue
    // pessoal, como antes.
    const { separarCaixinhasDoGrupo } = require('../services/contaDaEmpresa');
    const { pessoais, daEmpresa } = await separarCaixinhasDoGrupo(data || [], grupoId);
    const soma = (l) => Math.round(l.reduce((s, c) => s + (Number(c.saldo) || 0), 0) * 100) / 100;
    res.json({ caixinhas: pessoais, total: soma(pessoais), empresa: daEmpresa });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/investimentos/reserva/:phone
router.get('/reserva/:phone', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Grupo não encontrado.' });

    const { data: config } = await supabase.from('reserva_emergencia_config')
      .select('*').eq('grupo_id', grupoId).maybeSingle();

    const { data: invs } = await supabase.from('investimentos')
      .select('valor_atual').eq('grupo_id', grupoId).eq('is_reserva_emergencia', true);
    const valorAtual = (invs || []).reduce((s, i) => s + (i.valor_atual || 0), 0);

    const seisMesesAtras = new Date();
    seisMesesAtras.setMonth(seisMesesAtras.getMonth() - 6);
    // ⚠️ TRANSFERÊNCIA NÃO É GASTO — e aqui ela estava entrando.
    // A rota somava todo `tipo='Gasto'` cru, sem a regra canônica do painel
    // (`ehTransferencia`, em services/resumoTransacoes.js). Pagamento de fatura
    // é gravado como Gasto + transferencia, então o dinheiro contava DUAS
    // vezes: a compra no cartão e a quitação da fatura.
    //
    // Medido num cliente: R$ 30.451,33 em 4 linhas inflavam o gasto médio de
    // R$ 27.198,80 para R$ 32.274,02 — e a meta de reserva de 12 meses de
    // R$ 326.385,58 para R$ 387.288,24. Sessenta mil reais de objetivo que não
    // existiam, num card que já diz 'CRÍTICO' em vermelho.
    const { data: gastos } = await supabase.from('transacoes')
      // `categoria` e `ignorar_em` (146) são lidas por ehTransferencia.
      .select('valor, transferencia, categoria, ignorar_em')
      .eq('grupo_id', grupoId).eq('tipo', 'Gasto')
      .gte('data', seisMesesAtras.toISOString().slice(0, 10));

    const semTransferencia = (gastos || []).filter((g) => !ehTransferencia(g));
    const totalGastos = semTransferencia.reduce((s, g) => s + (g.valor || 0), 0);
    const gastoTransacoes = totalGastos / 6;

    // ── PARCELAS DE DÍVIDA QUE NÃO VIRARAM TRANSAÇÃO ─────────────────────────
    //
    // Relato de cliente (26/09/2026): "na parte de conta de reserva ele não
    // está considerando o que tem em dívidas e parcelas". Na conta dele havia
    // R$ 6.296,91/mês de financiamento — mais que todo o resto do custo de
    // vida — sem um único pagamento lançado. Ver `services/custoMensalDividas`
    // pra por que a regra é estreita (contar em dobro é pior que o bug).
    //
    // ⚠️ Leitura TOLERANTE: se falhar, a reserva volta a ser exatamente o que
    // era. Uma consulta acessória não pode derrubar o card inteiro.
    let extraDividas = { parcelaMensal: 0, consideradas: [], jaNosGastos: [] };
    const incluirDividas = config?.incluir_dividas !== false; // default: sim
    if (incluirDividas) {
      try {
        const { data: divs } = await supabase.from('dividas')
          .select('id, titulo, credor, tipo, origem, status, valor_parcela, parcelas_pagas, parcelas_total')
          .eq('grupo_id', grupoId);
        extraDividas = custoMensalDividas({ dividas: divs || [], transacoes: semTransferencia });
      } catch { /* mantém zerado */ }
    }

    const gastoMedio  = gastoTransacoes + extraDividas.parcelaMensal;
    const mesesObj    = config?.meses_objetivo || 6;
    const objetivo    = gastoMedio * mesesObj;
    const pct         = objetivo > 0 ? Math.min((valorAtual / objetivo) * 100, 100) : 0;
    const mesesCob    = gastoMedio > 0 ? valorAtual / gastoMedio : 0;

    res.json({
      valorAtual,
      gastoMedioMensal: gastoMedio,
      mesesObjetivo:    mesesObj,
      valorObjetivo:    objetivo,
      percentual:       pct,
      mesesCobertos:    mesesCob,
      // Composição — é o que permite à tela EXPLICAR o número em vez de só
      // exibi-lo. Sem isso o cliente veria a meta subir sem saber por quê.
      gastoTransacoes,
      incluirDividas,
      parcelasDividas:  extraDividas.parcelaMensal,
      dividasNoCusto:   extraDividas.consideradas,
      dividasJaNosGastos: extraDividas.jaNosGastos.length,
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// POST /api/investimentos/reserva/:phone
router.post('/reserva/:phone', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita'), async (req, res) => {
  try {
    const { meses_objetivo, incluir_dividas } = req.body;
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Grupo não encontrado.' });

    // ⚠️ `meses_objetivo` só entra no patch quando VEIO no corpo. O toggle de
    // dívidas manda só o próprio campo, e um `|| 6` cego devolveria a meta de
    // quem escolheu 12 meses para 6 sem ninguém pedir.
    const patch = { grupo_id: grupoId, updated_at: new Date().toISOString() };
    if (meses_objetivo !== undefined) patch.meses_objetivo = parseInt(meses_objetivo, 10) || 6;
    if (incluir_dividas !== undefined) patch.incluir_dividas = incluir_dividas === true;

    const { error } = await supabase.from('reserva_emergencia_config')
      .upsert(patch, { onConflict: 'grupo_id' });

    // ⚠️ O ERRO É LIDO. `incluir_dividas` vem da migration 176; sem ela o
    // upsert falha e responder `ok` deixaria a tela dizendo que salvou com o
    // toggle voltando sozinho no próximo carregamento — a família de bug das
    // migrations 121/147.
    if (error) {
      if (/incluir_dividas/.test(error.message || '')) {
        return res.status(500).json({ erro: 'Rode a migration 176 (incluir_dividas).' });
      }
      return res.status(500).json({ erro: error.message });
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/investimentos/:phone/patrimonio — evolução histórica
router.get('/:phone/patrimonio', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    // ⚠️ DO MAIS NOVO: em ordem crescente, o limite entregava os 365 pontos mais
    // ANTIGOS, e o gráfico pararia no tempo quando alguém passasse disso.
    const { data, error } = await supabase.from('patrimonio_historico')
      .select('*').eq('grupo_id', grupoId)
      .order('data', { ascending: false }).limit(365);
    if (error) throw error;   // erro não é "histórico vazio" (ver GET /:phone)
    res.json((data || []).reverse());
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/investimentos/:phone/patrimonio-total — contas + caixinhas +
// investimentos de AGORA e um ponto por dia (services/patrimonio.js).
router.get('/:phone/patrimonio-total', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    const P = require('../services/patrimonio');
    const dia = P.diaSP(new Date());
    const [hoje, fotos, invs, movs] = await Promise.all([
      P.lerPatrimonio(grupoId), P.lerHistorico(grupoId),
      supabase.from('investimentos')
        .select('id, created_at, data_compra, valor_atual, valor_aportado, is_reserva_emergencia, of_id, origem')
        .eq('grupo_id', grupoId),
      movimentosDoGrupo(grupoId),
    ]);
    // Cesar: a evolução começava no dia do CADASTRO, não da compra. Os dias
    // entre a compra e o cadastro ganham uma estimativa marcada `estimado`.
    // Qualquer falha aqui devolve só as fotos, como antes.
    let historico = fotos;
    if (!invs.error && movs) {
      try { historico = RM.completarHistorico({ historico: fotos, investimentos: invs.data || [], movsPorInv: movs, hoje: dia }); }
      catch (e) { console.warn('[patrimonio] estimativa de antes do cadastro falhou:', e.message); }
    }
    res.json({ hoje, historico, dia });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// GET /api/investimentos/:phone/exportar — tudo o que vai na planilha de
// investimentos: posição (inclusive o que já foi resgatado), movimentações do
// banco, aportes à mão, caixinhas e a evolução.
router.get('/:phone/exportar', auth, exigirPlano('kit', 'premium', 'platinum'), exigirPermissao('admin', 'escrita', 'leitura'), async (req, res) => {
  try {
    const grupoId = await getGrupoId(req);
    if (!grupoId) return res.status(404).json({ erro: 'Não encontrado' });
    // ⚠️ Em páginas: o banco devolve no máximo 1.000 linhas por consulta, e
    // parar na primeira entregaria o arquivo incompleto sem avisar.
    const tudo = async (tabela, campos) => {
      const linhas = [];
      for (let de = 0; ; de += 1000) {
        const { data, error } = await supabase.from(tabela).select(campos)
          .eq('grupo_id', grupoId).order('id').range(de, de + 999);
        if (error) throw error; // nunca entregar o arquivo pela metade em silêncio
        linhas.push(...(data || []));
        if ((data || []).length < 1000) return linhas;
      }
    };
    const P = require('../services/patrimonio');
    const { separarCaixinhasDoGrupo } = require('../services/contaDaEmpresa');
    const [investimentos, movimentos, aportes, caixinhas, historico] = await Promise.all([
      tudo('investimentos', '*'),
      tudo('investimento_movimentos', '*, investimentos(nome, ticker, tipo, instituicao)'),
      tudo('aportes', '*, investimentos(nome)'),
      tudo('of_caixinhas', '*'),
      P.lerHistorico(grupoId),
    ]);
    const { pessoais } = await separarCaixinhasDoGrupo(caixinhas, grupoId);
    res.json({ investimentos, movimentos, aportes, caixinhas: pessoais, historico });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

module.exports = router;