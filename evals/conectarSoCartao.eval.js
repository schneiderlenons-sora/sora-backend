// =============================================================================
// EVAL — "Conectar só o cartão de crédito" + "trazer a partir de hoje"
// (escopoConexaoOF, pedido do Arisson em 10/12/2026).
//
// O que NÃO pode acontecer:
//   · quem não escolhe nada conectar diferente de antes;
//   · "só cartão" virar "tudo" escondido (no pedido novo, no reaproveitamento
//     de tentativa ou quando o banco recusa);
//   · a 1ª sincronização ignorar a data escolhida;
//   · conexão só de cartão quebrar o sync perguntando pelas contas.
//
// Roda a rota /conectar e o sync REAIS, com a rede e o banco falsos.
// Rodar:  npm run eval:conectar-so-cartao
// =============================================================================
process.env.SUPABASE_URL = 'http://falso.local';
process.env.SUPABASE_KEY = 'falso';
process.env.POLP_CELCOIN_CLIENT_ID = 'id';
process.env.POLP_CELCOIN_CLIENT_SECRET = 'segredo';
process.env.POLP_CELCOIN_API_URL = 'http://polp.falsa/api/v2';
process.env.OF_PROVIDER = 'polp-celcoin';

const path = require('path');

// ── Banco falso ─────────────────────────────────────────────────────────────
const escritas = [];
let CONEXAO = null;     // of_conexoes .maybeSingle()
let MORTAS = [];        // of_conexoes em lista (tentativaMorta)
let CONTAGEM = 0;       // conexões ocupando vaga
let ERRO_UPDATE = null; // erro devolvido a update de of_conexoes
function from(tabela) {
  let op = 'select', dado = null, unica = false, head = false;
  const q = new Proxy({}, {
    get(_, nome) {
      if (nome === 'then') {
        return (ok, ruim) => {
          if (op !== 'select') escritas.push({ tabela, op, dado });
          let data = unica ? null : [];
          if (tabela === 'of_conexoes' && op === 'select') data = unica ? CONEXAO : (head ? null : MORTAS);
          const error = (tabela === 'of_conexoes' && op === 'update' && ERRO_UPDATE && 'importar_desde' in (dado || {}))
            ? ERRO_UPDATE : null;
          return Promise.resolve({ data, error, count: CONTAGEM }).then(ok, ruim);
        };
      }
      return (arg, opts) => {
        if (['update', 'insert', 'upsert', 'delete'].includes(nome)) { op = nome; dado = arg ?? null; }
        if (nome === 'select' && opts && opts.head) head = true;
        if (nome === 'maybeSingle' || nome === 'single') unica = true;
        return q;
      };
    },
  });
  return q;
}
const alvoDb = require.resolve(path.join(__dirname, '../src/db/supabase'));
require.cache[alvoDb] = { id: alvoDb, filename: alvoDb, loaded: true, exports: { from, rpc: async () => ({ data: null, error: null }) } };

// ── Rede falsa ──────────────────────────────────────────────────────────────
const chamadas = [];   // { metodo, caminho, corpo }
let responder = () => ({ status: 200, corpo: { data: [] } });
global.fetch = async (url, opts = {}) => {
  const metodo = opts.method || 'GET';
  const caminho = String(url).replace('http://polp.falsa/api/v2', '').split('?')[0];
  let corpo = null;
  try { corpo = opts.body ? JSON.parse(opts.body) : null; } catch { corpo = opts.body; }
  chamadas.push({ metodo, caminho, corpo });
  const r = responder(metodo, caminho, corpo);
  return {
    ok: r.status < 400, status: r.status, statusText: String(r.status), headers: { get: () => '0.001' },
    text: async () => (r.corpo ? JSON.stringify(r.corpo) : ''),
    json: async () => r.corpo,
  };
};

const celcoin = require('../src/services/polpCelcoin');
celcoin.ESPERAS_INSTABILIDADE.splice(0, 2, 1, 1);
const esc = require('../src/services/escopoConexaoOF');
const { validarImportarDesde } = require('../src/services/importarDesde');
const { hojeSP } = require('../src/services/vencimentoDivida');
const { sincronizarConsentimento } = require('../src/services/polpCelcoinSync');

const falhas = [];
let total = 0;
const eq = (a, b, m) => { total++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m}\n      esperado ${JSON.stringify(b)}\n      veio     ${JSON.stringify(a)}`); };
const zerar = () => { chamadas.length = 0; escritas.length = 0; };
const posts = (fim) => chamadas.filter((c) => c.metodo === 'POST' && c.caminho.endsWith(fim));
const gets = (fim) => chamadas.filter((c) => c.metodo === 'GET' && c.caminho.endsWith(fim)).length;

(async () => {
  const HOJE = hojeSP();

  // ── §1 As regras puras ───────────────────────────────────────────────────
  eq(esc.lerEscopo(undefined), { ok: true, escopo: 'tudo' }, '§1 sem escolha = tudo (como sempre)');
  eq(esc.lerEscopo(''), { ok: true, escopo: 'tudo' }, '§1 vazio = tudo');
  eq(esc.lerEscopo('cartao'), { ok: true, escopo: 'cartao' }, '§1 cartao');
  eq(esc.lerEscopo(' CARTAO '), { ok: true, escopo: 'cartao' }, '§1 cartao com espaço/maiúscula');
  eq(esc.lerEscopo('tudo'), { ok: true, escopo: 'tudo' }, '§1 tudo');
  for (const ruim of ['conta', 'ACCOUNT', ['cartao'], 1]) {
    eq(esc.lerEscopo(ruim).ok, false, `§1 escopo inválido recusado: ${JSON.stringify(ruim)}`);
  }
  eq(esc.produtosDoEscopo('tudo'), undefined, '§1 tudo NÃO manda lista (a Polp escolhe)');
  eq(esc.produtosDoEscopo('cartao'), ['CREDIT_CARD_ACCOUNT'], '§1 cartao manda só o cartão');

  eq(esc.ehSoCartao(['CREDIT_CARD_ACCOUNT']), true, '§1 só cartão');
  eq(esc.ehSoCartao(['credit_card_account']), true, '§1 só cartão (minúsculo)');
  eq(esc.ehSoCartao(['ACCOUNT', 'CREDIT_CARD_ACCOUNT']), false, '§1 conta e cartão não é só cartão');
  eq(esc.ehSoCartao(['ACCOUNT']), false, '§1 só conta');
  // Banco que obriga a marcar a conta (Itaú, 11/12): vale provedor OU linha.
  eq(esc.conexaoSoCartao(['CREDIT_CARD_ACCOUNT'], null), true, '§1 provedor só cartão, linha sem coluna');
  eq(esc.conexaoSoCartao(['ACCOUNT', 'CREDIT_CARD_ACCOUNT'], ['CREDIT_CARD_ACCOUNT']), true,
    '§1 provedor com conta, mas a pessoa pediu só cartão: continua só cartão');
  eq(esc.conexaoSoCartao(undefined, ['CREDIT_CARD_ACCOUNT']), true, '§1 provedor ilegível, linha só cartão');
  eq(esc.conexaoSoCartao(['ACCOUNT', 'CREDIT_CARD_ACCOUNT'], ['ACCOUNT', 'CREDIT_CARD_ACCOUNT']), false, '§1 conta e cartão nos dois');
  eq(esc.conexaoSoCartao(undefined, undefined), false, '§1 nada conhecido: lê as contas');
  eq(esc.conexaoSoCartao(['ACCOUNT'], []), false, '§1 linha vazia não decide nada');
  for (const desconhecido of [null, undefined, [], 'CREDIT_CARD_ACCOUNT', [null], ['CREDIT_CARD_ACCOUNT', '']]) {
    eq(esc.ehSoCartao(desconhecido), false, `§1 na dúvida NÃO é só cartão: ${JSON.stringify(desconhecido)}`);
  }

  const desde = (v) => esc.lerDesdeAoConectar(v, { hoje: '2026-12-10', validar: validarImportarDesde });
  eq(desde('hoje'), { ok: true, desde: '2026-12-10' }, '§1 "hoje" = dia de São Paulo do servidor');
  eq(desde('HOJE'), { ok: true, desde: '2026-12-10' }, '§1 "HOJE"');
  eq(desde(undefined), { ok: true, desde: null }, '§1 sem data = sem corte');
  eq(desde('2026-11-01'), { ok: true, desde: '2026-11-01' }, '§1 data passada');
  eq(desde('2026-12-11').ok, false, '§1 data futura recusada');
  eq(desde('2026-02-30').ok, false, '§1 data impossível recusada');
  eq(desde('ontem').ok, false, '§1 texto qualquer recusado');

  // ── §2 A rota /conectar ──────────────────────────────────────────────────
  const router = require('../src/routes/openFinance');
  const camada = router.stack.find((l) => l.route && l.route.path === '/conectar' && l.route.methods.post);
  const handler = camada.route.stack[camada.route.stack.length - 1].handle;
  const CONSENT_NOVO = { status: 200, corpo: { data: { id: 'novo-1', status: 'AWAITING_AUTHORIZATION', products: [] } } };
  const conectar = async (body, { mortas = [], rede, contagem = 0 } = {}) => {
    zerar();
    CONTAGEM = contagem;
    MORTAS = mortas;
    responder = rede || (() => CONSENT_NOVO);
    let status = 200, corpo = null;
    const res = { status(s) { status = s; return this; }, json(j) { corpo = j; return this; } };
    await handler({
      body: { institution_id: 'inst-1', cpf: '12345678900', instituicao_nome: 'Itaú', provider: 'polp-celcoin', ...body },
      query: {}, userId: 'u1', grupoId: 'g1', ofAcesso: { limite: 3 },
    }, res, () => {});
    const upserts = escritas.filter((e) => e.tabela === 'of_conexoes' && e.op === 'upsert').map((e) => e.dado);
    const updates = escritas.filter((e) => e.tabela === 'of_conexoes' && e.op === 'update').map((e) => e.dado);
    return { status, corpo, upserts, updates };
  };

  // Sem escolha: exatamente como antes.
  let x = await conectar({});
  let criados = posts('/consents');
  eq([x.status, criados.length], [200, 1], '§2 sem escolha: conecta');
  eq('products' in (criados[0].corpo || {}), false, '§2 sem escolha: pedido SEM products (igual a antes)');
  eq(x.upserts.every((u) => !('importar_desde' in u)), true, '§2 sem escolha: linha sem corte');

  x = await conectar({ escopo: 'tudo' });
  eq('products' in (posts('/consents')[0].corpo || {}), false, '§2 "tudo" explícito: também sem products');

  // Só cartão.
  x = await conectar({ escopo: 'cartao' });
  criados = posts('/consents');
  eq([x.status, criados.length, criados[0].corpo.products], [200, 1, ['CREDIT_CARD_ACCOUNT']], '§2 só cartão: pede só o cartão');

  // Banco recusa a combinação: NÃO tenta de novo com mais produtos.
  x = await conectar({ escopo: 'cartao' }, {
    rede: (m, c) => (m === 'POST' && c === '/consents'
      ? { status: 422, corpo: { message: 'COMBINACAO_PERMISSOES_INCORRETA' } } : CONSENT_NOVO),
  });
  eq(posts('/consents').length, 1, '§2 recusa do "só cartão": uma tentativa só, nada mais amplo');
  eq([x.status, /só o cartão/.test(x.corpo.erro)], [422, true], '§2 recusa do "só cartão": diz o que fazer');
  eq(x.upserts.length, 0, '§2 recusa: nenhuma linha criada');

  // "Tudo" recusado segue a cascata de antes (omitir → essenciais → conta).
  x = await conectar({}, {
    rede: (m, c, corpo) => (m === 'POST' && c === '/consents' && !(corpo && corpo.products)
      ? { status: 422, corpo: { message: 'COMBINACAO_PERMISSOES_INCORRETA' } } : CONSENT_NOVO),
  });
  eq(posts('/consents').map((p) => p.corpo.products || null), [null, ['ACCOUNT', 'CREDIT_CARD_ACCOUNT']], '§2 "tudo" recusado: cascata de antes intacta');

  // Data de corte na 1ª linha (antes da 1ª sincronização).
  x = await conectar({ escopo: 'cartao', importar_desde: 'hoje' });
  eq(x.upserts.length >= 1 && x.upserts.every((u) => u.importar_desde === HOJE), true, '§2 "hoje": TODAS as tentativas do upsert levam o corte');
  eq(x.upserts[x.upserts.length - 1].importar_desde, HOJE, '§2 "hoje": inclusive a linha base (a 175 não rodou)');
  x = await conectar({ importar_desde: '2026-11-15' });
  eq(x.upserts[0].importar_desde, '2026-11-15', '§2 data escolhida vai pra linha');

  // Pedido inválido: nada chega ao provedor.
  for (const [body, nome] of [[{ escopo: 'conta' }, 'escopo'], [{ importar_desde: '2099-01-01' }, 'data futura'], [{ importar_desde: 'x' }, 'data ruim']]) {
    x = await conectar(body);
    eq([x.status, chamadas.length], [400, 0], `§2 ${nome} inválido: 400 sem chamar o provedor`);
  }

  // ── §3 Reaproveitar a tentativa que não foi concluída ───────────────────
  const MORTA = [{ external_id: 'velho-1', provider: 'polp-celcoin', status: 'expired', ultima_sync: null, instituicao: 'Itaú' }];
  const consentVelho = (products) => ({ status: 200, corpo: { data: { id: 'velho-1', status: 'EXPIRED', products } } });
  const RECRIADO = { status: 200, corpo: { data: { id: 'velho-1', status: 'AWAITING_AUTHORIZATION', url_to_authenticate: 'https://banco' } } };
  const redeVelha = (products) => (m, c) => {
    if (m === 'GET' && c === '/consents/velho-1') return consentVelho(products);
    if (m === 'POST' && c === '/consents/velho-1/recreate') return RECRIADO;
    return CONSENT_NOVO;
  };

  // ⚠️ /recreate mantém o CPF da tentativa antiga (doc da Polp): quem errou o
  // CPF e digitava o certo continuava recusado pelo banco (Banco do Brasil,
  // 14/12/2026). Conectar de novo manda SEMPRE os dados digitados agora.
  const apagou = () => chamadas.filter((c) => c.metodo === 'DELETE').map((c) => c.caminho);
  x = await conectar({ cpf: '529.982.247-25' }, { mortas: MORTA, rede: redeVelha(['ACCOUNT', 'CREDIT_CARD_ACCOUNT']) });
  eq([posts('/recreate').length, posts('/consents').length, posts('/consents')[0].corpo.cpf], [0, 1, '52998224725'], '§3 nova tentativa: pedido novo com o CPF digitado AGORA');
  eq([x.upserts.length, x.updates.length, x.updates[0].external_id], [0, 1, 'novo-1'], '§3 … na mesma linha (nenhuma vaga a mais)');
  eq([x.updates[0].importar_desde, x.updates[0].ultimo_erro, x.updates[0].empresarial], [null, null, false], '§3 … sem sobra de corte, erro nem empresa da antiga');
  eq(apagou(), ['/consents/velho-1'], '§3 … e o pedido antigo é cancelado (só ele)');
  eq(x.corpo.externalId, 'novo-1', '§3 … a tela recebe o id novo');

  x = await conectar({ escopo: 'cartao', importar_desde: 'hoje' }, { mortas: MORTA, rede: redeVelha(['ACCOUNT', 'CREDIT_CARD_ACCOUNT']) });
  eq(posts('/consents')[0].corpo.products, ['CREDIT_CARD_ACCOUNT'], '§3 só cartão: pede SÓ o cartão');
  eq(x.updates[0].importar_desde, HOJE, '§3 só cartão: o corte vai pra linha');

  x = await conectar({}, { mortas: MORTA, rede: redeVelha(['CREDIT_CARD_ACCOUNT']) });
  eq('products' in posts('/consents')[0].corpo, false, '§3 antiga era só cartão e agora quer tudo: pedido sem lista');
  eq(x.updates[0].produtos, null, '§3 … e a linha não guarda o "só cartão" antigo');

  // Vaga: a tentativa morta não prende quem está no limite do plano.
  x = await conectar({}, { mortas: MORTA, rede: redeVelha(['ACCOUNT']), contagem: 3 });
  eq([x.status, posts('/consents').length], [200, 1], '§3 no limite (3 de 3, uma morta): deixa tentar de novo');
  x = await conectar({}, { contagem: 3 });
  eq([x.status, x.corpo.erro, posts('/consents').length], [409, 'limite_conexoes', 0], '§3 no limite sem tentativa morta: barra como sempre');
  x = await conectar({}, { mortas: MORTA, rede: redeVelha(['ACCOUNT']), contagem: 4 });
  eq(x.status, 409, '§3 acima do limite mesmo sem a morta: barra');

  // O banco de dados diz "morta", o provedor diz autorizada ou não responde:
  // nada é substituído nem cancelado.
  const redeCom = (r) => (m, c) => (m === 'GET' && c === '/consents/velho-1' ? r : CONSENT_NOVO);
  x = await conectar({}, { mortas: MORTA, rede: redeCom({ status: 200, corpo: { data: { id: 'velho-1', status: 'AUTHORISED' } } }) });
  eq([apagou().length, x.updates.length], [0, 0], '§3 autorizada no provedor: não cancela nem troca');
  x = await conectar({}, { mortas: MORTA, rede: redeCom({ status: 500 }) });
  eq([apagou().length, x.updates.length], [0, 0], '§3 provedor instável: não cancela nem troca');

  // O banco recusa o pedido novo: a tentativa antiga fica como estava.
  x = await conectar({}, { mortas: MORTA, rede: (m, c) => (m === 'POST' ? { status: 422, corpo: { message: 'O campo cpf é inválido.' } } : redeVelha(['ACCOUNT'])(m, c)) });
  eq([x.status >= 400, apagou().length, x.updates.length], [true, 0, 0], '§3 pedido novo recusado: antiga intacta');

  // ── §4 A sincronização ───────────────────────────────────────────────────
  const ID = 'consent-1';
  const sync = async (products, extra = {}, produtosDaLinha) => {
    zerar();
    CONEXAO = { id: 'cx1', external_id: ID, grupo_id: 'g1', user_id: 'u1', instituicao: 'Itaú', status: 'updated', importar_desde: null,
      ...(produtosDaLinha ? { produtos: produtosDaLinha } : {}) };
    responder = (m, c) => {
      if (extra[c]) return extra[c];
      if (c === `/consents/${ID}`) return { status: 200, corpo: { data: { id: ID, status: 'AUTHORISED', products } } };
      return { status: 200, corpo: { data: [] } };
    };
    const r = await sincronizarConsentimento(ID, { dias: 90 });
    const upd = escritas.filter((e) => e.tabela === 'of_conexoes' && e.op === 'update' && !('recursos' in e.dado)).map((e) => e.dado);
    return { r, upd };
  };
  const NEGA_CONTAS = { [`/consents/${ID}/accounts`]: { status: 403, corpo: { message: 'sem permissão' } } };

  let s = await sync(['CREDIT_CARD_ACCOUNT'], NEGA_CONTAS);
  eq(gets(`/consents/${ID}/accounts`), 0, '§4 só cartão: nem pergunta pelas contas');
  eq(gets(`/consents/${ID}/credit-cards`), 1, '§4 só cartão: lê os cartões');
  eq([s.r.erro, s.upd[0].status, typeof s.upd[0].ultima_sync], [undefined, 'updated', 'string'], '§4 só cartão: sync completo, sem erro');

  s = await sync(['ACCOUNT', 'CREDIT_CARD_ACCOUNT']);
  eq([gets(`/consents/${ID}/accounts`), gets(`/consents/${ID}/credit-cards`)], [1, 1], '§4 conta e cartão: igual a antes');

  // Itaú obrigou a marcar a conta e o provedor passou a listá-la: a nossa
  // linha guardou "só cartão" ao conectar, e a conta continua de fora.
  s = await sync(['ACCOUNT', 'CREDIT_CARD_ACCOUNT'], {}, ['CREDIT_CARD_ACCOUNT']);
  eq([gets(`/consents/${ID}/accounts`), gets(`/consents/${ID}/credit-cards`)], [0, 1],
    '§4 banco obrigou a conta: a linha só cartão mantém a conta de fora');
  s = await sync(['ACCOUNT', 'CREDIT_CARD_ACCOUNT'], {}, ['ACCOUNT', 'CREDIT_CARD_ACCOUNT']);
  eq(gets(`/consents/${ID}/accounts`), 1, '§4 linha com conta e cartão: lê as contas');

  for (const desconhecido of [undefined, [], ['ACCOUNT']]) {
    s = await sync(desconhecido);
    eq(gets(`/consents/${ID}/accounts`), 1, `§4 produtos ${JSON.stringify(desconhecido)}: lê as contas como sempre`);
  }

  // Consentimento ilegível (provedor instável): na dúvida, lê as contas.
  s = await sync(['CREDIT_CARD_ACCOUNT'], { [`/consents/${ID}`]: { status: 500 } });
  eq(gets(`/consents/${ID}/accounts`), 1, '§4 sem conseguir ler o consentimento: lê as contas como sempre');

  // Antes desta mudança, conta negada derrubava o sync — e continua assim
  // quando o consentimento NÃO é só de cartão (não escondemos recusa real).
  s = await sync(['ACCOUNT', 'CREDIT_CARD_ACCOUNT'], NEGA_CONTAS);
  eq([!!s.r.erro, s.upd[0].status], [true, 'error'], '§4 recusa real nas contas segue sendo erro');

  // ── §5 Trava no texto da rota ────────────────────────────────────────────
  const fonte = require('fs').readFileSync(path.join(__dirname, '../src/routes/openFinance.js'), 'utf8');
  eq(/req\.body\.products/.test(fonte), false, '§5 a lista crua de products do corpo não é mais aceita');
  eq((fonte.match(/\.recriarConexao\(/g) || []).length, 1, '§5 só o botão "Autorizar" recria (conectar usa o CPF digitado)');

  console.log(`${total} verificações · ${falhas.length ? `${falhas.length} FALHAS` : 'todas ok'}`);
  if (falhas.length) { for (const f of falhas) console.log('  ✘ ' + f); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
