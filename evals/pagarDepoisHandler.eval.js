// eval:pagar-depois-handler — o WhatsApp grava "pago depois" como conta a
// pagar e NUNCA mexe no saldo por ela (Ademir, 29/12/2026).
// Banco, mensageiro e saldo simulados (mesmo molde de salvarDescricao.eval.js).
// Roda: node evals/pagarDepoisHandler.eval.js
const Module = require('module');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://falso';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'falso';
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-falso';

const falhas = [];
const eq = (a, b, m) => { if (a !== b) falhas.push(`${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`); };
const ok = (c, m) => { if (!c) falhas.push(m); };

const { vencimentoDoDia } = require('../src/services/pagarDepois');
const HOJE = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const WALLET = { id: 'w1', nome: 'Nubank', tipo: 'Corrente', saldo: 1000, of_conta_id: null, ativo: true };

/** Monta o ambiente simulado e roda `fn(require)`. */
async function rodar(fn, { wallets = [WALLET], txRows = [] } = {}) {
  const r = { enviadas: [], inserts: [], saldo: [], pendentes: [], removidos: 0, deletes: [], walletUpserts: [] };
  const fake = (nome) => {
    const q = {
      _insert: null, _patch: null, _del: false,
      select() { return q; }, eq() { return q; }, ilike() { return q; }, in() { return q; },
      order() { return q; }, limit() { return q; }, not() { return q; }, gte() { return q; },
      lte() { return q; }, lt() { return q; }, is() { return q; }, or() { return q; },
      insert(p) { q._insert = p; r.inserts.push({ t: nome, row: p }); return q; },
      upsert(p) { q._insert = p; if (nome === 'wallets') r.walletUpserts.push(p); return q; },
      update(p) { q._patch = p; return q; },
      delete() { q._del = true; r.deletes.push(nome); return q; },
      maybeSingle: () => {
        if (nome === 'wallets') return Promise.resolve({ data: wallets[0] || null, error: null });
        if (nome === 'grupos') return Promise.resolve({ data: { moeda_base: 'BRL' }, error: null });
        return Promise.resolve({ data: null, error: null });
      },
      single: () => {
        if (q._insert) return Promise.resolve({ data: { id: 'tx1', ...q._insert }, error: null });
        if (nome === 'wallets') return Promise.resolve({ data: wallets[0] || null, error: null });
        if (nome === 'transacoes') return Promise.resolve({ data: txRows[0] || null, error: null });
        return Promise.resolve({ data: null, error: null });
      },
      then(res) {
        if (q._insert || q._patch || q._del) return res({ data: null, error: null });
        if (nome === 'wallets') return res({ data: wallets, error: null });
        if (nome === 'transacoes') return res({ data: txRows, error: null });
        return res({ data: [], error: null });
      },
    };
    return q;
  };
  const origLoad = Module._load;
  try {
    for (const k of Object.keys(require.cache)) {
      if (/sora-backend[\\/]src[\\/]/.test(k)) delete require.cache[k];
    }
    Module._load = function (req, parent, isMain) {
      if (req.endsWith('db/supabase')) return { from: fake };
      if (req.endsWith('services/mensageiro')) {
        return new Proxy({}, { get: () => async (_p, texto) => { r.enviadas.push(typeof texto === 'string' ? texto : JSON.stringify(texto)); return true; } });
      }
      if (req.endsWith('services/limites')) return { verificarLimite: async () => { r.limite = true; } };
      if (req.endsWith('services/ia')) return { analisarGastos: async () => '' };
      if (req.endsWith('services/pendentes')) {
        return {
          criarPendente: async (p) => { r.pendentes.push(p); return { id: 'p1' }; },
          buscarPendente: async () => null,
          removerPendente: async () => { r.removidos++; },
        };
      }
      if (req.endsWith('services/saldoCarteira')) {
        const orig = origLoad.call(this, req, parent, isMain);
        return { ...orig, moverSaldo: async (_w, d) => { r.saldo.push(d); }, gravarSaldo: async () => {} };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    await fn(require);
  } finally {
    Module._load = origLoad;
  }
  r.tx = r.inserts.find((i) => i.t === 'transacoes')?.row || null;
  r.texto = r.enviadas.join('\n---\n');
  return r;
}

const CTX = { phone: '5511999', grupoId: 'g', user: { id: 'u1', wallet_padrao_id: 'w1' } };
const salvar = (data, mensagem, opts) => rodar(async (req) => {
  await req('../src/handlers/transacoes')(
    { acao: 'salvar', tipo: 'Gasto', valor: 100, categoria: 'Mercado', carteira_nome: 'Nubank', ...data },
    { ...CTX, mensagem });
}, opts);

(async () => {
  const dia10 = vencimentoDoDia(10, HOJE);

  console.log('-- 1. texto com dia: conta a pagar, saldo parado --');
  {
    const r = await salvar({ observacao: 'mercado', dataTx: '2026-12-10' }, 'gastei 100 no mercado, vence dia 10');
    eq(r.tx?.pago, false, '1 grava pago:false');
    eq(String(r.tx?.data).slice(0, 10), dia10, '1 data = vencimento (não o "dia 10" passado do parser)');
    eq(r.saldo.length, 0, '1 saldo não anda');
    eq(r.limite, undefined, '1 não dispara alerta de limite');
    ok(/Conta a pagar registrada/.test(r.texto), '1 confirmação diz conta a pagar');
    ok(/Vence:/.test(r.texto) && /Paguei/.test(r.texto), '1 mostra o vencimento e como dar baixa');
    eq(String(r.tx?.observacao).toLowerCase(), 'mercado', '1 descrição sem a frase de prazo');
  }
  console.log('  ok');

  console.log('-- 2. FOTO com legenda: a legenda manda, não a loja --');
  {
    const r = await salvar({ observacao: 'Supermercado Bom Preço', legendaPrazo: 'convenio, vence dia 10' }, 'Supermercado Bom Preço');
    eq(r.tx?.pago, false, '2 foto vira conta a pagar');
    eq(String(r.tx?.data).slice(0, 10), dia10, '2 vencimento da legenda');
    eq(r.tx?.observacao, 'Supermercado Bom Preço', '2 nome da loja intacto');
    eq(r.saldo.length, 0, '2 saldo não anda');
  }
  console.log('  ok');

  console.log('-- 3. sem dia: pergunta e NÃO grava --');
  let contexto;
  {
    const r = await salvar({ observacao: 'Supermercado Bom Preço', legendaPrazo: 'convenio' }, 'Supermercado Bom Preço');
    eq(r.tx, null, '3 não grava nada ainda');
    eq(r.saldo.length, 0, '3 saldo não anda');
    eq(r.pendentes[0]?.tipoPergunta, 'vencimento_pagar_depois', '3 cria a pergunta pendente');
    ok(/Qual dia vence/.test(r.texto) && /já paguei/.test(r.texto), '3 pergunta o dia e oferece "já paguei"');
    eq(r.pendentes[0]?.contexto?.data?.legendaPrazo, undefined, '3 o contexto guardado não leva a legenda (senão perguntaria de novo)');
    contexto = r.pendentes[0]?.contexto;
  }
  console.log('  ok');

  const responder = (texto) => rodar(async (req) => {
    const { resolverPendente } = req('../src/handlers/pendentes');
    r_ = await resolverPendente({ id: 'p1', tipo_pergunta: 'vencimento_pagar_depois', contexto }, texto, CTX);
  });
  let r_;

  console.log('-- 4. resposta "dia 10" grava como conta a pagar --');
  {
    const r = await responder('dia 10');
    eq(r_, true, '4 consumiu a mensagem');
    eq(r.removidos, 1, '4 apagou a pergunta');
    eq(r.tx?.pago, false, '4 pago:false');
    eq(String(r.tx?.data).slice(0, 10), dia10, '4 vencimento respondido');
    eq(r.saldo.length, 0, '4 saldo não anda');
    eq(r.pendentes.length, 0, '4 não pergunta de novo');
  }
  console.log('  ok');

  console.log('-- 5. "já paguei" grava gasto pago comum --');
  {
    const r = await responder('já paguei');
    eq(r_, true, '5 consumiu');
    eq(r.tx?.pago, true, '5 pago:true');
    eq(r.saldo.length, 1, '5 saldo anda uma vez');
    eq(r.saldo[0], -100, '5 desconta o valor');
  }
  console.log('  ok');

  console.log('-- 6. "cancela" não grava; outra frase segue o fluxo --');
  {
    const r = await responder('cancela');
    eq(r_, true, '6 consumiu');
    eq(r.tx, null, '6 nada gravado');
    const r2 = await responder('quanto gastei esse mês?');
    eq(r_, false, '6 pergunta qualquer não é resposta');
    eq(r2.removidos, 0, '6 e a pergunta fica (expira sozinha)');
  }
  console.log('  ok');

  console.log('-- 7. regressão: gasto comum continua pago e descontando --');
  {
    const r = await salvar({ observacao: 'mercado' }, 'gastei 100 no mercado');
    eq(r.tx?.pago, true, '7 pago:true');
    eq(r.saldo[0], -100, '7 desconta');
    ok(/Transação registrada/.test(r.texto), '7 confirmação de sempre');
    const r2 = await salvar({ observacao: 'mercado', dataTx: '2026-12-10' }, 'gastei 100 no mercado dia 10');
    eq(r2.tx?.pago, true, '7 data passada comum segue paga');
    eq(String(r2.tx?.data).slice(0, 10), '2026-12-10', '7 e com a data dita');
    const r3 = await salvar({ tipo: 'Recebimento', observacao: 'bolo', categoria: 'Vendas' }, 'vendi 100 de bolo fiado');
    eq(r3.tx?.pago, true, '7 recebimento "fiado" não vira conta a pagar');
    const r4 = await salvar({ observacao: 'convenio medico', categoria: 'Saúde' }, 'paguei o convênio médico 100');
    eq(r4.tx?.pago, true, '7 plano de saúde pago segue pago');
  }
  console.log('  ok');

  const TX_PEND = { id: 'tx9', id_curto: 'ABC123', tipo: 'Gasto', valor: 100, carteira_nome: 'Nubank', pago: false };
  console.log('-- 8. apagar uma conta a pagar não devolve saldo --');
  {
    const r = await rodar(async (req) => {
      await req('../src/handlers/transacoes')({ acao: 'apagar', idCurto: 'ABC123' }, { ...CTX, mensagem: 'excluir transação ABC123' });
    }, { txRows: [TX_PEND] });
    eq(r.saldo.length, 0, '8 saldo não anda');
    ok(/ainda não tinha sido paga/.test(r.texto), '8 explica por que o saldo não muda');
    const r2 = await rodar(async (req) => {
      await req('../src/handlers/transacoes')({ acao: 'apagar', idCurto: 'ABC123' }, { ...CTX, mensagem: 'excluir transação ABC123' });
    }, { txRows: [{ ...TX_PEND, pago: true }] });
    eq(r2.saldo[0], 100, '8 regressão: apagar gasto pago devolve o valor');
  }
  console.log('  ok');

  console.log('-- 9. trocar a conta de uma conta a pagar não mexe em saldo --');
  {
    const r = await rodar(async (req) => {
      await req('../src/handlers/pendentes').moverCarteira('tx9', 'Nubank', 'g');
    }, { txRows: [TX_PEND] });
    ok(r.saldo.every((d) => d === 0), '9 nenhum delta diferente de zero');
    const r2 = await rodar(async (req) => {
      await req('../src/handlers/pendentes').moverCarteira('tx9', 'Nubank', 'g');
    }, { txRows: [{ ...TX_PEND, pago: true }] });
    ok(r2.saldo.includes(100) && r2.saldo.includes(-100), '9 regressão: gasto pago sai de uma e entra na outra');
  }
  console.log('  ok');

  if (falhas.length) {
    console.log(`\n✗ pagarDepoisHandler: ${falhas.length} falha(s)\n - ${falhas.join('\n - ')}`);
    process.exit(1);
  }
  console.log('OK pagarDepoisHandler: grava conta a pagar, pergunta o dia, e o saldo só anda no que foi pago');
})().catch((e) => { console.error(e); process.exit(1); });
