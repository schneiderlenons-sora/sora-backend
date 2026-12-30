// eval:convenio — conta convênio pelo WhatsApp (migration 253, 30/12/2026).
// Parte 1: regra pura (services/convenio.js). Parte 2: o handler de salvar com
// banco, mensageiro e saldo simulados (molde de pagarDepoisHandler.eval.js,
// mas o banco respeita o NOME pedido em .ilike/.eq).
// Roda: node evals/convenio.eval.js
const Module = require('module');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-falso';

const falhas = [];
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`); };
const ok = (c, m) => { if (!c) falhas.push(m); };

const { convenioDaMensagem: cm, aceitaConvenio } = require('../src/services/convenio');

// ── PARTE 1: regra pura ─────────────────────────────────────────────────────
const UM = [{ nome: 'Convênio Farmácia' }];
const DOIS = [{ nome: 'Convênio Farmácia' }, { nome: 'Posto Shell' }];
eq(cm('comprei 50 no convênio', UM), { nome: 'Convênio Farmácia' }, '§1 "no convênio" com um só convênio');
eq(cm('gastei 30 de remédio pelo convenio', UM), { nome: 'Convênio Farmácia' }, '§1 "pelo convenio" sem acento');
eq(cm('paguei o convênio 300', UM), null, '§1 "paguei o convênio" é plano de saúde');
eq(cm('gastei 300 no convênio médico', UM), null, '§1 "convênio médico" é plano de saúde');
eq(cm('gastei 300 no convênio odontológico', UM), null, '§1 odontológico');
eq(cm('comprei 50 no mercado', UM), null, '§1 sem convênio na frase');
eq(cm('comprei 50 no convênio', []), null, '§1 sem convênio cadastrado: nada (o pagar depois cuida)');
eq(cm('convênio', UM, { legenda: true }), { nome: 'Convênio Farmácia' }, '§1 legenda só "convênio"');
eq(cm('convênio', UM), null, '§1 a palavra solta no TEXTO não vale');
eq(cm('comprei 50 no convênio', DOIS), { ambiguo: ['Convênio Farmácia', 'Posto Shell'] }, '§1 dois convênios sem dizer qual: pergunta');
eq(cm('comprei 50 no convênio do posto', DOIS), { nome: 'Posto Shell' }, '§1 a marca do nome decide entre dois');
eq(cm('comprei 50 no convênio da farmacia', DOIS), { nome: 'Convênio Farmácia' }, '§1 marca sem acento');
eq(aceitaConvenio('paguei o convênio 300', 'Convênio'), false, '§1 conta "Convênio" achada só pela palavra: recusa');
eq(aceitaConvenio('paguei o convênio da farmácia 300', 'Convênio Farmácia'), true, '§1 marca própria citada: aceita');
eq(aceitaConvenio('gastei 40 no convênio', 'Convênio'), true, '§1 "no convênio": aceita');

// ── PARTE 2: handler ────────────────────────────────────────────────────────
const NUBANK = { id: 'w1', nome: 'Nubank', tipo: 'Corrente', saldo: 1000, of_conta_id: null };
const CONV = { id: 'w2', nome: 'Convênio Farmácia', tipo: 'Crédito', saldo: 0, of_conta_id: null, convenio: true, dia_vencimento: 10, dia_fechamento: 9 };
const POSTO = { id: 'w3', nome: 'Posto Shell', tipo: 'Crédito', saldo: 0, of_conta_id: null, convenio: true, dia_vencimento: 5 };
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

async function rodar(fn, { wallets }) {
  const r = { enviadas: [], inserts: [], saldo: [], pendentes: [] };
  const fake = (tabela) => {
    const filtros = [];
    const lista = () => (tabela === 'wallets' ? wallets : []).filter((w) => filtros.every((f) => f(w)));
    const q = {
      _insert: null, _patch: null, _del: false,
      select() { return q; },
      eq(c, v) { if (tabela === 'wallets' && c !== 'grupo_id') filtros.push((w) => w[c] === v); return q; },
      ilike(c, v) { if (tabela === 'wallets') filtros.push((w) => norm(w[c]) === norm(v)); return q; },
      in() { return q; }, order() { return q; }, limit() { return q; }, not() { return q; }, gte() { return q; },
      lte() { return q; }, lt() { return q; }, is() { return q; }, or() { return q; }, neq() { return q; },
      insert(p) { q._insert = p; r.inserts.push({ t: tabela, row: p }); return q; },
      upsert(p) { q._insert = p; return q; },
      update(p) { q._patch = p; return q; },
      delete() { q._del = true; return q; },
      maybeSingle: () => {
        if (tabela === 'wallets') return Promise.resolve({ data: lista()[0] || null, error: null });
        if (tabela === 'grupos') return Promise.resolve({ data: { moeda_base: 'BRL', nome: 'Pessoal de A' }, error: null });
        return Promise.resolve({ data: null, error: null });
      },
      single: () => {
        if (q._insert) return Promise.resolve({ data: { id: 'tx1', ...q._insert }, error: null });
        if (tabela === 'wallets') return Promise.resolve({ data: lista()[0] || null, error: null });
        if (tabela === 'users') return Promise.resolve({ data: { wallet_padrao_id: 'w1', wallets: { id: 'w1', nome: 'Nubank' } }, error: null });
        return Promise.resolve({ data: null, error: null });
      },
      then(res) {
        if (q._insert || q._patch || q._del) return res({ data: null, error: null });
        if (tabela === 'wallets') return res({ data: lista(), error: null });
        return res({ data: [], error: null });
      },
    };
    return q;
  };
  const origLoad = Module._load;
  try {
    for (const k of Object.keys(require.cache)) if (/sora-backend[\\/]src[\\/]/.test(k)) delete require.cache[k];
    Module._load = function (req, parent, isMain) {
      if (req.endsWith('db/supabase')) return { from: fake };
      if (req.endsWith('services/mensageiro')) {
        return new Proxy({}, { get: () => async (_p, texto) => { r.enviadas.push(typeof texto === 'string' ? texto : JSON.stringify(texto)); return true; } });
      }
      if (req.endsWith('services/limites')) return { verificarLimite: async () => {} };
      if (req.endsWith('services/ia')) return { analisarGastos: async () => '' };
      if (req.endsWith('services/pendentes')) {
        return { criarPendente: async (p) => { r.pendentes.push(p); return { id: 'p1' }; }, buscarPendente: async () => null, removerPendente: async () => {} };
      }
      if (req.endsWith('services/saldoCarteira')) {
        const orig = origLoad.call(this, req, parent, isMain);
        return { ...orig, moverSaldo: async (w, d) => { r.saldo.push({ conta: w?.id, d }); }, gravarSaldo: async () => {} };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    await fn(require);
  } finally { Module._load = origLoad; }
  r.tx = r.inserts.find((i) => i.t === 'transacoes')?.row || null;
  r.texto = r.enviadas.join('\n---\n');
  return r;
}
const CTX = { phone: '5511999', grupoId: 'g', user: { id: 'u1', wallet_padrao_id: 'w1' } };
const salvar = (data, mensagem, wallets) => rodar(async (req) => {
  await req('../src/handlers/transacoes')(
    { acao: 'salvar', tipo: 'Gasto', valor: 50, categoria: 'Saúde', ...data }, { ...CTX, mensagem });
}, { wallets });

(async () => {
  console.log('-- 2.1 "no convênio" com convênio cadastrado: vai pro convênio, não vira conta solta --');
  {
    const r = await salvar({ observacao: 'remédio' }, 'comprei 50 de remédio no convênio', [NUBANK, CONV]);
    eq(r.tx?.carteira_nome, 'Convênio Farmácia', '2.1 lança no convênio');
    eq(r.tx?.pago, true, '2.1 não é conta a pagar solta (o convênio é que vence)');
    eq(r.pendentes.length, 0, '2.1 não pergunta o dia');
    ok(r.saldo.every((s) => s.conta !== 'w1'), '2.1 o Nubank não anda');
    ok(/vence todo dia 10/.test(r.texto), '2.1 a resposta diz que entra na conta do dia 10');
  }
  console.log('-- 2.2 "no convênio, vence dia 20": o dia do convênio manda --');
  {
    const r = await salvar({ observacao: 'remédio' }, 'comprei 50 no convênio vence dia 20', [NUBANK, CONV]);
    eq(r.tx?.carteira_nome, 'Convênio Farmácia', '2.2 lança no convênio');
    eq(r.tx?.pago, true, '2.2 sem conta a pagar solta');
  }
  console.log('-- 2.3 sem convênio cadastrado: tudo como ontem (pergunta o dia) --');
  {
    const r = await salvar({ observacao: 'remédio' }, 'comprei 50 de remédio no convênio', [NUBANK]);
    eq(r.tx, null, '2.3 não grava ainda');
    eq(r.pendentes[0]?.tipoPergunta, 'vencimento_pagar_depois', '2.3 pergunta o dia');
  }
  console.log('-- 2.4 "paguei o convênio 300" com a conta "Convênio": plano de saúde, vai pra padrão --');
  {
    const CONV2 = { ...CONV, nome: 'Convênio' };
    const r = await salvar({ valor: 300, carteira_nome: 'convênio', observacao: 'convênio' }, 'paguei o convênio 300', [NUBANK, CONV2]);
    eq(r.tx?.carteira_nome, 'Nubank', '2.4 cai na conta padrão, não no convênio');
    ok(!/Não encontrei a conta/.test(r.texto), '2.4 não diz "não encontrei a conta"');
  }
  console.log('-- 2.5 dois convênios sem dizer qual: pergunta SÓ entre eles --');
  {
    const r = await salvar({ observacao: 'remédio' }, 'comprei 50 no convênio', [NUBANK, CONV, POSTO]);
    eq(r.pendentes[0]?.tipoPergunta, 'escolher_conta', '2.5 cria a pergunta de conta');
    eq((r.pendentes[0]?.contexto?.opcoes || []).map((o) => o.nome), ['Convênio Farmácia', 'Posto Shell'], '2.5 só os convênios no menu');
    ok(/De qual conta saiu/.test(r.texto), '2.5 pergunta');
  }
  console.log('-- 2.6 dois convênios e a marca citada: decide --');
  {
    const r = await salvar({ observacao: 'gasolina' }, 'abasteci 50 no convênio do posto', [NUBANK, CONV, POSTO]);
    eq(r.tx?.carteira_nome, 'Posto Shell', '2.6 lança no Posto Shell');
  }
  console.log('-- 2.7 "vence dia 10" sem convênio: conta a pagar, e "vence" não vira nome de conta --');
  {
    const r = await salvar({ observacao: 'mercado', carteira_nome: 'vence', categoria: 'Mercado' }, 'gastei 50 no mercado, vence dia 10', [NUBANK, CONV]);
    eq(r.tx?.pago, false, '2.7 conta a pagar');
    eq(r.tx?.carteira_nome, 'Nubank', '2.7 conta padrão');
    ok(!/Não encontrei a conta/.test(r.texto), '2.7 não diz "não encontrei a conta"');
  }
  console.log('-- 2.8 FOTO com legenda "convênio": vai pro convênio --');
  {
    const r = await salvar({ observacao: 'Drogaria Real', legendaPrazo: 'convênio' }, 'Drogaria Real', [NUBANK, CONV]);
    eq(r.tx?.carteira_nome, 'Convênio Farmácia', '2.8 foto no convênio');
    eq(r.pendentes.length, 0, '2.8 não pergunta o dia');
  }
  console.log('-- 2.9 convênio de outro nome, citado pelo nome: segue como cartão --');
  {
    const r = await salvar({ observacao: 'gasolina', carteira_nome: 'posto shell' }, 'gastei 50 no posto shell', [NUBANK, POSTO]);
    eq(r.tx?.carteira_nome, 'Posto Shell', '2.9 lança no convênio pelo nome');
    ok(/vence todo dia 5/.test(r.texto), '2.9 resposta com o dia do convênio');
  }

  if (falhas.length) { console.log('\nFALHAS:\n- ' + falhas.join('\n- ')); process.exit(1); }
  console.log('\nOK convenio: regra pura + handler (convênio, saúde, ambíguo, foto, sem convênio)');
})();
