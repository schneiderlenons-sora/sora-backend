// =============================================================================
// EVAL — "Paguei" nos Previstos (POST /api/previstos/quitar) × saldo da conta.
//
// Caso real (set/2026): plano de saúde de R$ 1.700 numa conta manual. A baixa
// gravava a transação paga SEM debitar o saldo; o "Ainda não paguei" (PUT)
// devolvia os R$ 1.700 — dinheiro que nunca existiu. E a ocorrência 06/11 foi
// marcada como paga em setembro, com data no futuro.
//
// O que este eval trava, passando pelas ROTAS DE VERDADE (previstos /quitar,
// transacoes PUT e DELETE) com um Supabase falso em memória:
//   1. "Paguei" debita a conta manual; "Ainda não paguei" devolve; o saldo
//      volta EXATAMENTE ao de partida (ida e volta = zero).
//   2. Ocorrência pendente volta a ser paga (antes respondia "já quitada").
//   3. Dois toques, em série ou simultâneos: uma linha, um débito.
//   4. Data no futuro é recusada (400) sem escrever nada.
//   5. Open Finance: nem a baixa nem o DELETE tocam o saldo (regra de ouro).
//   6. Moeda estrangeira, conta inexistente e transferência não debitam.
//   7. Apagar a baixa estorna o que ela debitou (e só isso).
//   8. "Dar baixa" pela sugestão do banco AMARRA a cobrança existente: nenhuma
//      linha nova, nenhum débito (antes criava a duplicata).
//
// Rodar:  npm run eval:quitacao
// =============================================================================
const path = require('path');
const { hojeSP } = require('../src/services/cicloFatura');

// ── Supabase falso ───────────────────────────────────────────────────────────
function criarBanco(inicial) {
  const tabelas = {
    users: [], wallets: [], recorrencias: [], transacoes: [], previsao_ajustes: [], of_tx_ignoradas: [],
    ...JSON.parse(JSON.stringify(inicial)),
  };
  let seq = 0;

  function from(nome) {
    const filtros = [];
    const ordens = [];
    let modo = 'select', payload = null, retornar = false, unica = null, limite = null, conflito = null;
    const api = {
      select() { if (modo !== 'select') retornar = true; return api; },
      insert(p) { modo = 'insert'; payload = p; return api; },
      update(p) { modo = 'update'; payload = p; return api; },
      upsert(p, o) { modo = 'upsert'; payload = p; conflito = o?.onConflict || null; return api; },
      delete() { modo = 'delete'; return api; },
      eq(c, v) { filtros.push((r) => r[c] === v); return api; },
      ilike(c, v) {
        // '%' é coringa (ex.: '[Previsto]%'); sem ele, igualdade sem caixa.
        const pad = String(v ?? '');
        if (!pad.includes('%')) { filtros.push((r) => String(r[c] ?? '').toLowerCase() === pad.toLowerCase()); return api; }
        const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, (m) => '\\' + m);
        const re = new RegExp('^' + pad.split('%').map(esc).join('.*') + '$', 'i');
        filtros.push((r) => re.test(String(r[c] ?? ''))); return api;
      },
      is(c, v) { filtros.push((r) => (r[c] ?? null) === v); return api; },
      like(c, v) { const pre = String(v).replace(/%$/, ''); filtros.push((r) => String(r[c] ?? '').startsWith(pre)); return api; },
      not(c, op, v) { filtros.push((r) => (r[c] ?? null) !== v); return api; },
      gte(c, v) { filtros.push((r) => r[c] >= v); return api; },
      lte(c, v) { filtros.push((r) => r[c] <= v); return api; },
      in(c, arr) { const s = new Set(arr); filtros.push((r) => s.has(r[c])); return api; },
      order(c, o) { ordens.push([c, o?.ascending !== false]); return api; },
      limit(n) { limite = n; return api; },
      single() { unica = 'single'; return api; },
      maybeSingle() { unica = 'maybe'; return api; },
      then(ok, erro) {
        return Promise.resolve().then(() => executar()).then(ok, erro);
      },
    };
    function responder(linhas) {
      if (unica === 'single') {
        return linhas.length === 1 ? { data: { ...linhas[0] }, error: null } : { data: null, error: { message: `single: ${linhas.length} linhas` } };
      }
      if (unica === 'maybe') {
        if (linhas.length > 1) return { data: null, error: { message: 'multiple rows' } };
        return { data: linhas[0] ? { ...linhas[0] } : null, error: null };
      }
      return { data: linhas.map((r) => ({ ...r })), error: null };
    }
    function executar() {
      const t = tabelas[nome] || (tabelas[nome] = []);
      if (modo === 'insert') {
        const novas = (Array.isArray(payload) ? payload : [payload]).map((p) => ({
          id: `${nome}-${++seq}`, created_at: String(seq).padStart(6, '0'), ...p,
        }));
        t.push(...novas);
        return responder(novas);
      }
      if (modo === 'upsert') {
        // CHECK da 241 ausente: o banco recusa o status novo.
        if (nome === 'previsao_ajustes' && tabelas.__semMigration241) {
          return { data: null, error: { message: 'new row violates check constraint "previsao_ajustes_status_check"' } };
        }
        const cols = String(conflito || '').split(',').map((c) => c.trim()).filter(Boolean);
        for (const p of Array.isArray(payload) ? payload : [payload]) {
          const achou = cols.length && t.find((x) => cols.every((c) => x[c] === p[c]));
          if (achou) Object.assign(achou, p); else t.push({ id: `${nome}-${++seq}`, ...p });
        }
        return { data: null, error: null };
      }
      let alvo = t.filter((r) => filtros.every((f) => f(r)));
      if (modo === 'update') {
        alvo.forEach((r) => Object.assign(r, payload));
        return retornar || unica ? responder(alvo) : { data: null, error: null };
      }
      if (modo === 'delete') {
        tabelas[nome] = t.filter((r) => !alvo.includes(r));
        return retornar ? responder(alvo) : { data: null, error: null };
      }
      for (const [c, asc] of [...ordens].reverse()) {
        alvo = [...alvo].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (asc ? 1 : -1));
      }
      if (limite != null) alvo = alvo.slice(0, limite);
      return responder(alvo);
    }
    return api;
  }
  return { client: { from }, tabelas };
}

// Carrega as rotas reais com o banco falso e os middlewares liberados.
function carregarRotas(banco) {
  const raiz = path.resolve(__dirname, '../src');
  const fixar = (rel, exports) => {
    const f = path.join(raiz, rel);
    require.cache[f] = { id: f, filename: f, loaded: true, exports };
  };
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(raiz) && !k.endsWith('cicloFatura.js')) delete require.cache[k];
  }
  fixar('db/supabase.js', banco.client);
  fixar('middlewares/auth.js', (req, res, next) => next());
  fixar('middlewares/permissao.js', { exigirPermissao: () => (req, res, next) => next() });
  const handler = (router, metodo, rota) => {
    const layer = router.stack.find((l) => l.route && l.route.path === rota && l.route.methods[metodo]);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const previstos = require(path.join(raiz, 'routes/previstos.js'));
  const transacoes = require(path.join(raiz, 'routes/transacoes.js'));
  const chamar = async (h, req) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await h({ params: {}, query: {}, body: {}, authUser: { id: 'u1' }, grupoId: 'g1', userId: 'u1', ...req }, res);
    return res;
  };
  return {
    fundir: (body) => chamar(handler(transacoes, 'post', '/fundir'), { body }),
    quitar: (body) => chamar(handler(previstos, 'post', '/quitar'), { body }),
    ocorrencias: (query = {}) => chamar(handler(previstos, 'get', '/ocorrencias/:phone'), { query }),
    removerAjuste: (body) => chamar(handler(previstos, 'delete', '/ajuste'), { body }),
    ajuste: (body) => chamar(handler(previstos, 'post', '/ajuste'), { body }),
    criarTx: (body) => chamar(handler(transacoes, 'post', '/'), { body }),
    parcelado: (body) => chamar(handler(transacoes, 'post', '/parcelado'), { body }),
    editar: (id, body) => chamar(handler(transacoes, 'put', '/:id'), { params: { id }, body }),
    apagar: (id) => chamar(handler(transacoes, 'delete', '/:id'), { params: { id } }),
  };
}

// ── Cenário ──────────────────────────────────────────────────────────────────
const HOJE = hojeSP();
const COMP = HOJE.slice(0, 7);
function cenario() {
  return {
    users: [{ id: 'u1', grupo_ativo: 'g1' }],
    wallets: [
      { id: 'w-inter', grupo_id: 'g1', nome: 'Inter PJ', tipo: 'Conta', saldo: 5217.71, moeda: 'BRL', of_conta_id: null },
      { id: 'w-of', grupo_id: 'g1', nome: 'Nubank', tipo: 'Conta', saldo: 900, moeda: 'BRL', of_conta_id: 'acc-1' },
      { id: 'w-eur', grupo_id: 'g1', nome: 'Wise EUR', tipo: 'Conta', saldo: 300, moeda: 'EUR', of_conta_id: null },
      { id: 'w-velha', grupo_id: 'g1', nome: 'Carteira', tipo: 'Conta', saldo: 100, of_conta_id: null }, // sem coluna moeda (pré-144)
    ],
    recorrencias: [
      { id: 'r-saude', grupo_id: 'g1', tipo: 'Gasto', valor: 1700, categoria: 'Saúde', descricao: 'Plano de Saúde', carteira: 'Inter PJ' },
      { id: 'r-cliente', grupo_id: 'g1', tipo: 'Recebimento', valor: 800, categoria: 'Serviços', descricao: 'Cliente X', carteira: 'Inter PJ' },
      { id: 'r-of', grupo_id: 'g1', tipo: 'Gasto', valor: 120, categoria: 'Casa', descricao: 'Internet', carteira: 'Nubank' },
      { id: 'r-eur', grupo_id: 'g1', tipo: 'Gasto', valor: 50, categoria: 'Assinaturas', descricao: 'Spotify', carteira: 'Wise EUR' },
      { id: 'r-transf', grupo_id: 'g1', tipo: 'Gasto', valor: 400, categoria: 'Transferências', descricao: 'Reserva', carteira: 'Inter PJ' },
      { id: 'r-velha', grupo_id: 'g1', tipo: 'Gasto', valor: 30, categoria: 'Casa', descricao: 'Gás', carteira: 'Carteira' },
      { id: 'r-fantasma', grupo_id: 'g1', tipo: 'Gasto', valor: 60, categoria: 'Casa', descricao: 'Água', carteira: 'Conta Apagada' },
    ],
  };
}

const falhas = [];
const eq = (a, b, m) => { if (a !== b) falhas.push(`${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`); };
const saldo = (banco, id) => Math.round(banco.tabelas.wallets.find((w) => w.id === id).saldo * 100) / 100;
const linhas = (banco, rec) => banco.tabelas.transacoes.filter((t) => t.recorrencia_id === rec);

(async () => {
  console.log('── 1. Paguei → Ainda não paguei → Paguei → apagar: o saldo fecha ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    const q1 = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, valor: 1700, carteira_nome: 'Inter PJ' });
    eq(q1.statusCode, 200, 'baixa responde 200');
    eq(saldo(b, 'w-inter'), 3517.71, '⚠️ "Paguei" DEBITA a conta manual (antes ficava 5217,71)');
    eq(linhas(b, 'r-saude').length, 1, 'uma linha criada');
    eq(linhas(b, 'r-saude')[0].pago, true, 'linha nasce paga');

    const id = linhas(b, 'r-saude')[0].id;
    await r.editar(id, { pago: false });
    eq(saldo(b, 'w-inter'), 5217.71, '⚠️ "Ainda não paguei" devolve e o saldo volta AO DE PARTIDA (antes subia pra 6917,71)');

    const q2 = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, valor: 1700, carteira_nome: 'Inter PJ' });
    eq(q2.body.jaQuitada, undefined, '⚠️ ocorrência pendente VOLTA a ser paga (antes: "já quitada" e nada)');
    eq(q2.body.id, id, 'reusa a mesma linha');
    eq(linhas(b, 'r-saude').length, 1, 'continua uma linha só');
    eq(linhas(b, 'r-saude')[0].pago, true, 'linha paga de novo');
    eq(saldo(b, 'w-inter'), 3517.71, 'debitada uma vez');

    const q3 = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, valor: 1700, carteira_nome: 'Inter PJ' });
    eq(q3.body.jaQuitada, true, 'terceiro toque: já quitada');
    eq(saldo(b, 'w-inter'), 3517.71, '⚠️ sem débito em dobro');

    await r.apagar(id);
    eq(saldo(b, 'w-inter'), 5217.71, 'apagar a baixa estorna exatamente o que ela debitou');
    eq(linhas(b, 'r-saude').length, 0, 'linha apagada');
  }
  console.log('  ok');

  console.log('── 2. dois toques SIMULTÂNEOS: uma linha, um débito ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    const corpo = { recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, valor: 1700, carteira_nome: 'Inter PJ' };
    const [a, c] = await Promise.all([r.quitar(corpo), r.quitar(corpo)]);
    eq(a.statusCode, 200, 'toque A 200');
    eq(c.statusCode, 200, 'toque B 200');
    eq(linhas(b, 'r-saude').length, 1, '⚠️ sobra UMA linha');
    eq(saldo(b, 'w-inter'), 3517.71, '⚠️ debitado UMA vez');
    eq(a.body.id, c.body.id, 'os dois toques devolvem a mesma linha');
  }
  console.log('  ok');

  console.log('── 3. data no futuro é recusada ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    const q = await r.quitar({ recorrencia_id: 'r-saude', competencia: '2099-11', data: '2099-11-06', valor: 1700, carteira_nome: 'Inter PJ' });
    eq(q.statusCode, 400, '⚠️ pagamento com data futura → 400');
    eq(q.body.erro, 'data_futura', 'erro nomeado');
    eq(linhas(b, 'r-saude').length, 0, 'nada gravado');
    eq(saldo(b, 'w-inter'), 5217.71, 'saldo intacto');
    const hojeOk = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, carteira_nome: 'Inter PJ' });
    eq(hojeOk.statusCode, 200, 'hoje é aceito (o limite é inclusivo)');
    const semData = criarBanco(cenario()); const r2 = carregarRotas(semData);
    await r2.quitar({ recorrencia_id: 'r-saude', competencia: COMP });
    eq(linhas(semData, 'r-saude')[0].data, HOJE, 'sem data na chamada vale hoje (SP)');
    eq(saldo(semData, 'w-inter'), 3517.71, 'sem carteira na chamada usa a da conta fixa e debita');
  }
  console.log('  ok');

  console.log('── 4. receita soma ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    await r.quitar({ recorrencia_id: 'r-cliente', competencia: COMP, data: HOJE, valor: 850, carteira_nome: 'Inter PJ' });
    eq(saldo(b, 'w-inter'), 6067.71, 'recebimento soma o valor informado');
    await r.editar(linhas(b, 'r-cliente')[0].id, { pago: false });
    eq(saldo(b, 'w-inter'), 5217.71, 'e "ainda não recebi" tira de volta');
  }
  console.log('  ok');

  console.log('── 5. ⚠️ Open Finance: saldo do banco não é tocado ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    // Linha antiga (de antes da 241) numa conta OF: PUT e DELETE seguem sem
    // tocar o saldo. A baixa NOVA nessa conta não cria linha (§14).
    b.tabelas.transacoes.push({ id: 'tx-of-velha', grupo_id: 'g1', tipo: 'Gasto', valor: 120, categoria: 'Casa', carteira_nome: 'Nubank',
      data: HOJE, pago: true, of_tx_id: null, recorrencia_id: 'r-of', competencia: '2020-01' });
    await r.editar('tx-of-velha', { pago: false });
    eq(saldo(b, 'w-of'), 900, 'PUT não mexe (já era assim)');
    await r.editar('tx-of-velha', { pago: true });
    await r.apagar('tx-of-velha');
    eq(saldo(b, 'w-of'), 900, '⚠️ DELETE de linha paga em conta OF não estorna (antes somava 120)');
  }
  console.log('  ok');

  console.log('── 6. o que NÃO debita ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    await r.quitar({ recorrencia_id: 'r-eur', competencia: COMP, data: HOJE, carteira_nome: 'Wise EUR' });
    eq(saldo(b, 'w-eur'), 300, 'moeda estrangeira: fica como estava (sem valor nativo na conta fixa)');
    await r.quitar({ recorrencia_id: 'r-transf', competencia: COMP, data: HOJE, carteira_nome: 'Inter PJ' });
    eq(saldo(b, 'w-inter'), 5217.71, 'transferência não debita (mesmo "especial" do PUT)');
    await r.editar(linhas(b, 'r-transf')[0].id, { pago: false });
    eq(saldo(b, 'w-inter'), 5217.71, 'e o PUT também não devolve — segue simétrico');
    const f = await r.quitar({ recorrencia_id: 'r-fantasma', competencia: COMP, data: HOJE });
    eq(f.statusCode, 200, 'conta inexistente não quebra a baixa');
    eq(linhas(b, 'r-fantasma').length, 1, 'e a linha é gravada');
    await r.quitar({ recorrencia_id: 'r-velha', competencia: COMP, data: HOJE, carteira_nome: 'carteira' });
    eq(saldo(b, 'w-velha'), 70, 'carteira sem coluna moeda é BRL; nome casa sem diferenciar caixa (igual ao ilike)');
  }
  console.log('  ok');

  console.log('── 7. pendente de conta variável mantém o PRÓPRIO valor ──');
  {
    const base = cenario();
    base.transacoes = [{
      id: 'tx-luz', grupo_id: 'g1', tipo: 'Gasto', valor: 243.5, categoria: 'Casa', carteira_nome: 'Inter PJ',
      data: HOJE, pago: false, recorrencia_id: 'r-saude', competencia: COMP, created_at: '000000',
    }];
    const b = criarBanco(base); const r = carregarRotas(b);
    const q = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE });
    eq(q.body.reaberta, true, 'pendente reaberto');
    eq(b.tabelas.transacoes[0].valor, 243.5, 'sem valor na chamada vale o da linha, não os 1.700 da conta fixa');
    eq(saldo(b, 'w-inter'), 4974.21, 'debita o valor da linha');
    eq(linhas(b, 'r-saude').length, 1, 'sem linha nova');
  }
  console.log('  ok');

  console.log('── 8. ⚠️ "Dar baixa" da sugestão do banco AMARRA, não cria ──');
  {
    const base = cenario();
    base.transacoes = [
      { id: 'tx-banco', grupo_id: 'g1', tipo: 'Gasto', valor: 1700, categoria: 'Saúde', carteira_nome: 'Nubank',
        data: HOJE, pago: true, of_tx_id: 'of-1', recorrencia_id: null, competencia: null, created_at: '000000' },
      { id: 'tx-outra', grupo_id: 'g1', tipo: 'Gasto', valor: 99, categoria: 'Casa', carteira_nome: 'Nubank',
        data: HOJE, pago: true, of_tx_id: 'of-2', recorrencia_id: 'r-of', competencia: COMP, created_at: '000001' },
    ];
    const b = criarBanco(base); const r = carregarRotas(b);
    // A conta fixa é da conta MANUAL; a cobrança caiu no Nubank (OF).
    const q = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, valor: 1700, carteira_nome: 'Inter PJ', transacao_id: 'tx-banco' });
    eq(q.statusCode, 200, 'baixa pela sugestão responde 200');
    eq(q.body.vinculada, true, 'amarrou');
    eq(b.tabelas.transacoes.length, 2, '⚠️ NENHUMA linha nova (antes criava a duplicata da cobrança)');
    eq(b.tabelas.transacoes[0].recorrencia_id, 'r-saude', 'a cobrança do banco ganha o vínculo');
    eq(b.tabelas.transacoes[0].competencia, COMP, 'na competência certa');
    eq(saldo(b, 'w-inter'), 5217.71, '⚠️ a conta manual NÃO é debitada por um pagamento que saiu do Nubank');
    eq(saldo(b, 'w-of'), 900, 'e a do banco segue a do banco');
    const de2 = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, transacao_id: 'tx-banco' });
    eq(de2.body.jaQuitada, true, 'segundo toque: já quitada');
    const presa = await r.quitar({ recorrencia_id: 'r-cliente', competencia: COMP, transacao_id: 'tx-outra' });
    eq(presa.statusCode, 409, 'transação já amarrada a outra conta fixa não é roubada');
    eq(b.tabelas.transacoes[1].recorrencia_id, 'r-of', 'vínculo original intacto');
    const alheia = await r.quitar({ recorrencia_id: 'r-cliente', competencia: COMP, transacao_id: 'tx-de-outro-grupo' });
    eq(alheia.statusCode, 404, 'transação que não é do grupo → 404');
    // Ocorrência já resolvida por outra linha: não amarra a segunda.
    const b2 = criarBanco({ ...base, transacoes: [
      { ...base.transacoes[0] },
      { id: 'tx-manual', grupo_id: 'g1', tipo: 'Gasto', valor: 1700, carteira_nome: 'Inter PJ', data: HOJE, pago: true,
        recorrencia_id: 'r-saude', competencia: COMP, created_at: '000002' },
    ] });
    const r2 = carregarRotas(b2);
    const dup = await r2.quitar({ recorrencia_id: 'r-saude', competencia: COMP, transacao_id: 'tx-banco' });
    eq(dup.body.jaQuitada, true, 'ocorrência já quitada por outra linha');
    eq(b2.tabelas.transacoes[0].recorrencia_id, null, 'a cobrança do banco não vira segundo pagamento da mesma ocorrência');
  }
  console.log('  ok');

  console.log('── 9. validação de entrada segue igual ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    eq((await r.quitar({ recorrencia_id: 'r-saude', competencia: '2026/09' })).statusCode, 400, 'competência inválida');
    eq((await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: '06/11/2026' })).statusCode, 400, 'data inválida');
    eq((await r.quitar({ recorrencia_id: 'r-outra', competencia: COMP })).statusCode, 404, 'conta fixa de outro grupo');
    eq(b.tabelas.transacoes.length, 0, 'nada gravado');
  }
  console.log('  ok');

  // ── 10. Amarrar a cobrança do MÊS ANTERIOR como pagamento deste mês ──────
  // Relato (Vander, 16/10/2026): a cobrança da Funerária de 16/09 (a de
  // SETEMBRO) estava amarrada como pagamento de OUTUBRO (vence 15/10) — o card
  // dizia "pago" sem ele ter pago outubro.
  console.log('── 10. pagamento de outro mês ──');
  {
    const { pagamentoDeOutroMes } = require('../src/services/quitacao');
    const fun = { dia_vencimento: 15, frequencia: null };
    eq(pagamentoDeOutroMes(fun, '2026-10', '2026-09-16T10:32:00Z'), true, '§10 o caso real: cobrança de 16/09 pra outubro → recusa');
    eq(pagamentoDeOutroMes(fun, '2026-10', '2026-10-16'), false, '§10 a cobrança de outubro (1 dia depois) vale');
    eq(pagamentoDeOutroMes(fun, '2026-10', '2026-09-25'), false, '§10 adiantado 20 dias ainda vale');
    eq(pagamentoDeOutroMes(fun, '2026-10', '2026-09-24'), true, '§10 21 dias antes já é de outro mês');
    // ⚠️ ATRASADO vale sempre — é o "outubro quita setembro" da tela de pendências
    eq(pagamentoDeOutroMes(fun, '2026-09', '2026-10-16'), false, '§10 atrasado (pago em outubro, setembro) vale');
    eq(pagamentoDeOutroMes({ dia_vencimento: 24 }, '2026-09', '2026-10-05'), false, '§10 o BANCO PAN (setembro pago em 05/10) vale');
    // ⚠️ MESMO MÊS vale, mesmo bem antes do vencimento (medido: "Previdência"
    // que vence dia 30, paga em 02/10 pra outubro — legítimo)
    eq(pagamentoDeOutroMes({ dia_vencimento: 30 }, '2026-10', '2026-10-02'), false, '§10 mesmo mês, 28 dias antes: vale');
    eq(pagamentoDeOutroMes({ dia_vencimento: 31 }, '2026-02', '2026-02-01'), false, '§10 31 → 28/02, dia 01 do mesmo mês: vale');
    // fevereiro: vencimento 31 vira 28/02 (mês anterior)
    eq(pagamentoDeOutroMes({ dia_vencimento: 31 }, '2026-03', '2026-03-01'), false, '§10 31/03 pago em 01/03: mesmo mês, vale');
    eq(pagamentoDeOutroMes({ dia_vencimento: 5 }, '2026-03', '2026-02-12'), true, '§10 vence 05/03, pago 12/02 (21 dias, mês anterior): recusa');
    eq(pagamentoDeOutroMes({ dia_vencimento: 5 }, '2026-03', '2026-02-13'), false, '§10 vence 05/03, pago 13/02 (20 dias): vale');
    // o caso medido da Internet do Vander: cobrança de 18/09 amarrada a outubro (vence 20/10)
    eq(pagamentoDeOutroMes({ dia_vencimento: 20 }, '2026-10', '2026-09-18'), true, '§10 Internet 18/09 pra outubro: recusa');
    // fora do escopo: semanal/anual e dados incompletos não travam nada
    eq(pagamentoDeOutroMes({ dia_vencimento: 15, frequencia: 'semanal' }, '2026-10', '2026-09-01'), false, '§10 semanal não trava');
    eq(pagamentoDeOutroMes({ dia_vencimento: null }, '2026-10', '2026-09-01'), false, '§10 sem dia de vencimento não trava');
    eq(pagamentoDeOutroMes(fun, '2026/10', '2026-09-01'), false, '§10 competência inválida não trava (a rota já recusa)');
    eq(pagamentoDeOutroMes(fun, '2026-10', null), false, '§10 sem data não trava');
  }
  console.log('  ok');

  // ── 11. "Marcar pago" SEM descontar de conta, e de OUTRA conta ───────────
  // Pedido do dono (nov/2026): quem não tem Open Finance não conseguia dizer
  // "paguei" sem a Sora descontar da conta cadastrada na conta fixa.
  console.log('── 11. pago sem conta / em outra conta ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    const q = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, valor: 1700, sem_conta: true });
    eq(q.statusCode, 200, '§11 sem conta responde 200');
    eq(saldo(b, 'w-inter'), 5217.71, '⚠️ §11 sem conta NÃO mexe no saldo da conta da conta fixa');
    eq(linhas(b, 'r-saude').length, 1, '§11 o pagamento é registrado (uma linha)');
    eq(linhas(b, 'r-saude')[0].carteira_nome, null, '§11 a linha fica sem conta');
    eq(linhas(b, 'r-saude')[0].pago, true, '§11 a linha nasce paga');
    await r.editar(linhas(b, 'r-saude')[0].id, { pago: false });
    eq(saldo(b, 'w-inter'), 5217.71, '§11 "ainda não paguei" sem conta também não mexe no saldo');
    await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, sem_conta: true });
    eq(saldo(b, 'w-inter'), 5217.71, '⚠️ §11 reabrir sem conta não desconta');
    eq(linhas(b, 'r-saude').length, 1, '§11 continua uma linha');
    await r.apagar(linhas(b, 'r-saude')[0].id);
    eq(saldo(b, 'w-inter'), 5217.71, '§11 apagar a baixa sem conta não mexe no saldo');
  }
  {
    // pendente (cron em "só prever") criado NA conta da conta fixa, pago "sem conta"
    const c = cenario();
    c.transacoes = [{ id: 'tx-p', grupo_id: 'g1', tipo: 'Gasto', valor: 1700, recorrencia_id: 'r-saude', competencia: COMP, pago: false, carteira_nome: 'Inter PJ', data: HOJE, created_at: '000001' }];
    const b = criarBanco(c); const r = carregarRotas(b);
    await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, sem_conta: true });
    eq(b.tabelas.transacoes[0].pago, true, '§11 o pendente vira pago');
    eq(b.tabelas.transacoes[0].carteira_nome, null, '⚠️ §11 e sai da conta (senão o débito leria a conta da linha)');
    eq(saldo(b, 'w-inter'), 5217.71, '⚠️ §11 pendente pago sem conta não desconta');
  }
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    const q = await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, valor: 30, carteira_nome: 'carteira' });
    eq(q.statusCode, 200, '§11 outra conta responde 200');
    eq(saldo(b, 'w-velha'), 70, '§11 desconta da conta ESCOLHIDA (caixa diferente vale)');
    eq(saldo(b, 'w-inter'), 5217.71, '§11 e não da conta da conta fixa');
    const inexistente = criarBanco(cenario()); const r2 = carregarRotas(inexistente);
    const q2 = await r2.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, carteira_nome: 'Conta Que Nao Existe' });
    eq(q2.statusCode, 400, '⚠️ §11 conta escolhida que não existe → 400 (nada de conta-fantasma)');
    eq(q2.body.erro, 'conta_inexistente', '§11 erro nomeado');
    eq(linhas(inexistente, 'r-saude').length, 0, '§11 nada gravado');
    const f = criarBanco(cenario()); const r3 = carregarRotas(f);
    const q3 = await r3.quitar({ recorrencia_id: 'r-fantasma', competencia: COMP, data: HOJE, carteira_nome: 'Conta Apagada' });
    eq(q3.statusCode, 200, '§11 a conta da própria conta fixa não é barrada (comportamento antigo)');
  }
  console.log('  ok');

  // Conta fixa "Claude" (110) que vence hoje, na conta do banco, e a cobrança de
  // 113,85 que o banco já trouxe. Caso do dono, 15/12/2026.
  const dia = Number(HOJE.slice(8, 10));
  const comCobranca = (extra = []) => {
    const base = cenario();
    base.recorrencias.push({ id: 'r-claude', grupo_id: 'g1', tipo: 'Gasto', valor: 110, categoria: 'Assinaturas', descricao: 'Claude', carteira: 'Nubank', dia_vencimento: dia });
    base.transacoes = [
      { id: 'tx-claude', grupo_id: 'g1', tipo: 'Gasto', valor: 113.85, categoria: 'Assinaturas', observacao: 'Claude', carteira_nome: 'Nubank',
        data: HOJE, pago: true, of_tx_id: 'of-9', recorrencia_id: null, competencia: null, created_at: '000000' }, ...extra];
    return base;
  };
  const corpoClaude = { recorrencia_id: 'r-claude', competencia: COMP, data: HOJE, valor: 110, carteira_nome: 'Nubank' };

  console.log('── 12. "marcar como paga" com a cobrança já no extrato ──');
  {
    const b = criarBanco(comCobranca()); const r = carregarRotas(b);
    // Conta conectada (241): não pergunta mais, só marca o mês.
    const q = await r.quitar({ ...corpoClaude, conferir: true });
    eq(q.statusCode, 200, '⚠️ conta conectada: não pergunta'); eq(q.body.semLancamento, true, 'marca sem lançamento');
    eq(linhas(b, 'r-claude').length, 0, '⚠️ sem gravar NADA em transações'); eq(b.tabelas.transacoes.length, 1, 'só a cobrança do banco');
    b.tabelas.previsao_ajustes = [];
    // "Foi esta" (vínculo explícito) continua amarrando.
    const v = await r.quitar({ ...corpoClaude, transacao_id: 'tx-claude' });
    eq(v.body.vinculada, true, '"foi esta" amarra'); eq(b.tabelas.transacoes.length, 1, '⚠️ um gasto só');
    eq(b.tabelas.transacoes[0].valor, 113.85, 'com o valor do banco');
    const de2 = await r.quitar({ ...corpoClaude, conferir: true });
    eq(de2.body.jaQuitada, true, 'já paga: não pergunta, responde já quitada');
  }
  {
    const b = criarBanco(comCobranca()); const r = carregarRotas(b);
    const q = await r.quitar(corpoClaude);
    eq(q.statusCode, 200, 'sem conferir, conta conectada: 200'); eq(linhas(b, 'r-claude').length, 0, '⚠️ nenhuma linha criada');
    const toque2 = await r.quitar({ ...corpoClaude, conferir: true });
    eq(toque2.statusCode, 200, 'segundo toque: 200'); eq(b.tabelas.previsao_ajustes.length, 1, '⚠️ um ajuste só (upsert)');
    const b2 = criarBanco(comCobranca()); b2.tabelas.transacoes = []; const r2 = carregarRotas(b2);
    eq((await r2.quitar({ ...corpoClaude, conferir: true })).statusCode, 200, 'sem cobrança parecida: nem pergunta');
    const semBanco = comCobranca(); semBanco.wallets.forEach((w) => { w.of_conta_id = null; });
    const b3 = criarBanco(semBanco); const r3 = carregarRotas(b3);
    eq((await r3.quitar({ ...corpoClaude, conferir: true })).statusCode, 200, 'grupo sem banco conectado: igual a antes');
    const b4 = criarBanco(comCobranca()); const r4 = carregarRotas(b4);
    // Conta MANUAL ("Saiu de"): a pergunta vem antes do débito.
    const q4 = await r4.quitar({ ...corpoClaude, carteira_nome: 'Inter PJ', conferir: true });
    eq(q4.statusCode, 409, 'pela conta manual também pergunta'); eq(saldo(b4, 'w-inter'), 5217.71, '⚠️ e não debita antes da resposta');
    eq((await r4.quitar({ ...corpoClaude, data: '2099-01-01', conferir: true })).statusCode, 400, 'data futura continua recusada primeiro');
    const b5 = criarBanco(comCobranca()); const de = b5.client.from; const r5 = (b5.client.from = (t) => { const q0 = de(t); const g = q0.gte; q0.gte = (...a) => { if (t === 'transacoes') throw new Error('caiu'); return g(...a); }; return q0; }, carregarRotas(b5));
    eq((await r5.quitar({ ...corpoClaude, conferir: true })).statusCode, 200, '⚠️ a consulta falhou: a baixa segue, não trava');
  }
  console.log('  ok');

  console.log('── 13. ⚠️ a previsão PENDENTE não impede o vínculo ──');
  {
    const pend = (o = {}) => ({ id: 'tx-prev', grupo_id: 'g1', tipo: 'Gasto', valor: 110, categoria: 'Assinaturas', observacao: 'Claude', carteira_nome: 'Nubank',
      data: HOJE, pago: false, of_tx_id: null, recorrencia_id: 'r-claude', competencia: COMP, created_at: '000001', ...o });
    const b0 = criarBanco(comCobranca([pend()])); const r0 = carregarRotas(b0);
    const p = await r0.quitar({ ...corpoClaude, conferir: true });
    eq(p.statusCode, 200, 'com a previsão pendente: marca sem lançamento');
    eq(b0.tabelas.transacoes.map((t) => t.id).join(), 'tx-claude', '⚠️ a previsão pendente sai, a cobrança fica');
    eq(b0.tabelas.previsao_ajustes[0]?.status, 'pago', 'mês marcado como pago');
    const b = criarBanco(comCobranca([pend()])); const r = carregarRotas(b);
    const v = await r.quitar({ ...corpoClaude, transacao_id: 'tx-claude' });
    eq(v.body.vinculada, true, '⚠️ amarra (antes respondia "já quitada" sem fazer nada)');
    eq(b.tabelas.transacoes.map((t) => t.id).join(), 'tx-claude', '⚠️ a previsão sai e sobra a cobrança');
    eq(saldo(b, 'w-of'), 900, 'saldo do banco intacto'); eq(saldo(b, 'w-inter'), 5217.71, 'e o da conta manual');
    const casos = [['paga', { pago: true }], ['do banco', { of_tx_id: 'of-x' }], ['dividida', { dividida_com: 'Ana' }]];
    for (const [nome, o] of casos) {
      const b2 = criarBanco(comCobranca([pend(o)])); const r2 = carregarRotas(b2);
      const q = await r2.quitar({ ...corpoClaude, transacao_id: 'tx-claude' });
      eq(q.body.jaQuitada, true, `${nome}: segue "já quitada"`); eq(b2.tabelas.transacoes.length, 2, `⚠️ ${nome}: nada apagado`);
    }
    const outroMes = criarBanco(comCobranca([pend({ id: 'tx-mes', competencia: '2020-01' })])); const r3 = carregarRotas(outroMes);
    await r3.quitar({ ...corpoClaude, transacao_id: 'tx-claude' });
    eq(outroMes.tabelas.transacoes.length, 2, '⚠️ a previsão de OUTRO mês não é tocada');
  }
  console.log('  ok');

  console.log('── 14. juntar a baixa com a cobrança que chegou depois (/fundir) ──');
  {
    const baixa = (o = {}) => ({ id: 'tx-mao', grupo_id: 'g1', tipo: 'Gasto', valor: 110, categoria: 'Assinaturas', observacao: 'Claude IA', carteira_nome: 'Nubank',
      data: HOJE, pago: true, of_tx_id: null, recorrencia_id: 'r-claude', competencia: COMP, created_at: '000001', ...o });
    for (const conta of ['Nubank', null]) for (const herdar of [true, false]) {
      const b = criarBanco(comCobranca([baixa({ carteira_nome: conta })])); const r = carregarRotas(b);
      const f = await r.fundir({ manter_id: 'tx-claude', descartar_id: 'tx-mao', herdar_rotulo: herdar });
      eq(f.statusCode, 200, `junta (${conta || 'sem conta'}, nome ${herdar})`);
      const t = b.tabelas.transacoes;
      eq(t.map((x) => x.id).join(), 'tx-claude', '⚠️ fica a linha do banco'); eq(t[0].valor, 113.85, 'com o valor do banco');
      eq(t[0].recorrencia_id + t[0].competencia, 'r-claude' + COMP, '⚠️ e a conta fixa continua paga');
      eq(t[0].observacao, herdar ? 'Claude IA' : 'Claude', 'nome conforme o pedido'); eq(saldo(b, 'w-of'), 900, 'saldo intacto');
    }
    const recusa = async (o, banco, msg) => {
      const base = comCobranca([baixa(o)]); Object.assign(base.transacoes[0], banco);
      const b = criarBanco(base); const r = carregarRotas(b);
      eq((await r.fundir({ manter_id: 'tx-claude', descartar_id: 'tx-mao', herdar_rotulo: true })).statusCode, 409, msg);
      eq(b.tabelas.transacoes.length, 2, `${msg}: nada apagado`);
    };
    await recusa({ carteira_nome: 'Inter PJ' }, {}, '⚠️ conta manual (já debitou)');
    await recusa({ recorrencia_id: null, competencia: null }, {}, '⚠️ gasto comum com valor diferente');
    await recusa({ recorrencia_id: null, competencia: null, carteira_nome: null }, { valor: 110 }, 'gasto comum sem conta');
    await recusa({}, { valor: 300 }, 'valor longe demais');
    await recusa({}, { observacao: 'Padaria', categoria: 'Padaria' }, 'outra coisa');
    await recusa({ dividida_com: 'Ana' }, {}, 'gasto dividido');
  }
  console.log('  ok');

  console.log('── 15. ⚠️ conta CONECTADA: "marcar como paga" não cria lançamento (241) ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    const q = await r.quitar({ recorrencia_id: 'r-of', competencia: COMP, data: HOJE, valor: 120 });
    eq(q.statusCode, 200, 'sem conta escolhida, vale a da conta fixa (Nubank, conectada)');
    eq(q.body.semLancamento, true, 'responde semLancamento');
    eq(b.tabelas.transacoes.length, 0, '⚠️ NENHUMA transação criada');
    eq(saldo(b, 'w-of'), 900, 'saldo do banco intacto');
    const aj = b.tabelas.previsao_ajustes;
    eq(aj.length, 1, 'um ajuste'); eq(aj[0].status, 'pago', 'status pago');
    eq(aj[0].novo_valor, 120, 'guarda o valor'); eq(aj[0].nova_data, HOJE, 'e a data');

    const o = await r.ocorrencias({ de: COMP, ate: COMP });
    const sint = (o.body.quitacoes || []).find((x) => x.recorrenciaId === 'r-of');
    eq(!!sint, true, '/ocorrencias devolve o mês como quitação');
    eq(sint?.pago, true, 'paga'); eq(sint?.transacaoId, null, 'sem transação'); eq(sint?.semLancamento, true, 'marcada semLancamento');
    eq((o.body.ajustes || []).some((x) => x.status === 'pago'), false, '⚠️ o "pago" NÃO vai na lista de ajustes (as telas o leriam como pulado/movido)');

    // Desfazer = apagar o ajuste.
    await r.removerAjuste({ recorrencia_id: 'r-of', competencia: COMP });
    eq(b.tabelas.previsao_ajustes.length, 0, '"Ainda não paguei" apaga o ajuste');
  }
  {
    // Conta fixa de conta MANUAL, paga escolhendo a conectada: também sem linha.
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    await r.quitar({ recorrencia_id: 'r-saude', competencia: COMP, data: HOJE, valor: 1700, carteira_nome: 'nubank' });
    eq(b.tabelas.transacoes.length, 0, '⚠️ escolheu a conectada (grafia diferente): sem linha');
    eq(saldo(b, 'w-inter'), 5217.71, 'e a manual não é debitada');
    // Conta fixa da conectada, paga escolhendo a MANUAL: cria e debita (como sempre).
    await r.quitar({ recorrencia_id: 'r-of', competencia: COMP, data: HOJE, valor: 120, carteira_nome: 'Inter PJ' });
    eq(linhas(b, 'r-of').length, 1, 'saiu da manual: linha criada'); eq(saldo(b, 'w-inter'), 5097.71, 'e debitada');
    // "Sem conta" numa conta fixa da conectada: segue o caminho antigo (linha sem conta).
    const b2 = criarBanco(cenario()); const r2 = carregarRotas(b2);
    await r2.quitar({ recorrencia_id: 'r-of', competencia: COMP, data: HOJE, valor: 120, sem_conta: true });
    eq(linhas(b2, 'r-of').length, 1, '"sem conta" registra como antes'); eq(saldo(b2, 'w-of'), 900, 'sem tocar no banco');
  }
  {
    // Sem a 241: recusa, e NADA some (a previsão pendente fica).
    const base = cenario();
    base.transacoes = [{ id: 'tx-prev-of', grupo_id: 'g1', tipo: 'Gasto', valor: 120, categoria: 'Casa', carteira_nome: 'Nubank',
      data: HOJE, pago: false, of_tx_id: null, recorrencia_id: 'r-of', competencia: COMP }];
    const b = criarBanco(base); b.tabelas.__semMigration241 = true; const r = carregarRotas(b);
    const q = await r.quitar({ recorrencia_id: 'r-of', competencia: COMP, data: HOJE, valor: 120 });
    eq(q.statusCode, 409, '⚠️ sem a 241: 409'); eq(q.body.codigo, 'migration_241', 'com o código');
    eq(b.tabelas.transacoes.length, 1, '⚠️ a previsão pendente NÃO foi apagada'); eq(b.tabelas.transacoes[0].pago, false, 'nem paga');
    // Com a 241: a previsão pendente sai.
    const b2 = criarBanco(base); const r2 = carregarRotas(b2);
    await r2.quitar({ recorrencia_id: 'r-of', competencia: COMP, data: HOJE, valor: 120 });
    eq(b2.tabelas.transacoes.length, 0, 'com a 241: a previsão pendente sai (nunca mexeu em saldo)');
    eq(saldo(b2, 'w-of'), 900, 'saldo intacto');
    // Mês já resolvido por linha do banco amarrada: não grava ajuste.
    const b3 = criarBanco({ ...base, transacoes: [{ ...base.transacoes[0], pago: true, of_tx_id: 'of-1' }] }); const r3 = carregarRotas(b3);
    const q3 = await r3.quitar({ recorrencia_id: 'r-of', competencia: COMP, data: HOJE, valor: 120 });
    eq(q3.body.jaQuitada, true, 'cobrança já amarrada: já quitada'); eq(b3.tabelas.previsao_ajustes.length, 0, 'sem ajuste');
  }
  console.log('  ok');

  console.log('── 16. ⚠️ lançamento manual em conta conectada é recusado no painel ──');
  {
    const b = criarBanco(cenario()); const r = carregarRotas(b);
    const ontem = new Date(Date.now() - 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const t1 = await r.criarTx({ tipo: 'Gasto', valor: 50, categoria: 'Mercado', carteira_nome: 'Nubank', data: ontem });
    eq(t1.statusCode, 409, '⚠️ gasto pago na conectada: 409'); eq(t1.body.codigo, 'conta_conectada', 'com o código');
    eq(b.tabelas.transacoes.length, 0, 'nada gravado'); eq(saldo(b, 'w-of'), 900, 'saldo intacto');
    const t2 = await r.criarTx({ tipo: 'Recebimento', valor: 50, categoria: 'Outros', carteira_nome: 'NUBANK', data: ontem });
    eq(t2.statusCode, 409, 'receita também (grafia diferente)');
    const t3 = await r.criarTx({ tipo: 'Gasto', valor: 50, categoria: 'Mercado', carteira_nome: 'Nubank', data: ontem, pago: false });
    eq(t3.statusCode === 409, false, 'pendente (previsão) passa');
    const t4 = await r.criarTx({ tipo: 'Gasto', valor: 50, categoria: 'Mercado', carteira_nome: 'Inter PJ', data: ontem });
    eq(t4.statusCode === 409, false, 'conta manual passa');
    b.tabelas.wallets.push({ id: 'w-card', grupo_id: 'g1', nome: 'Nubank Crédito', tipo: 'Crédito', saldo: 0, of_conta_id: 'acc-2' });
    const p = await r.parcelado({ carteira_nome: 'Nubank Crédito', valor_parcela: 100, num_parcelas: 3, data: ontem });
    eq(p.statusCode, 409, '⚠️ parcelado no cartão conectado: 409');
  }
  console.log('  ok');

  console.log('── 17. ⚠️ "confirmar internet 130" (zap) em conta conectada ──');
  {
    const prev = (o = {}) => ({ id: 'tx-prev', id_curto: 'ABC123', grupo_id: 'g1', tipo: 'Gasto', valor: 120, observacao: '[Previsto] Internet',
      carteira_nome: 'Nubank', data: HOJE, pago: false, of_tx_id: null, recorrencia_id: 'r-of', competencia: COMP, ...o });
    const rodar = async (linha) => {
      const base = cenario(); base.transacoes = [linha];
      const b = criarBanco(base); carregarRotas(b);
      const raiz = path.resolve(__dirname, '../src');
      const msgs = []; const mf = path.join(raiz, 'services/mensageiro.js');
      require.cache[mf] = { id: mf, filename: mf, loaded: true,
        exports: { enviarTexto: async (p, t) => { msgs.push(t); }, enviarMenu: async () => {}, enviarBotaoLink: async () => {}, enviarImagem: async () => {} } };
      delete require.cache[path.join(raiz, 'handlers/recorrencias.js')];
      await require(path.join(raiz, 'handlers/recorrencias.js'))({ acao: 'confirmar_previsto', termo: 'internet', valor: '130' }, { phone: 'x', grupoId: 'g1', user: { id: 'u1' } });
      return { b, msgs };
    };
    const { b, msgs } = await rodar(prev());
    eq(b.tabelas.transacoes.length, 0, '⚠️ a previsão sai e NENHUM gasto pago é criado');
    eq(b.tabelas.previsao_ajustes[0]?.status, 'pago', 'o mês fica pago (ajuste)');
    eq(b.tabelas.previsao_ajustes[0]?.novo_valor, 130, 'com o valor confirmado');
    eq(saldo(b, 'w-of'), 900, 'saldo do banco intacto');
    eq(/conectada ao seu banco/.test(msgs.join(' ')), true, 'e a resposta explica');
    const solta = await rodar(prev({ recorrencia_id: null, competencia: null }));
    eq(solta.b.tabelas.transacoes.length, 0, 'previsão solta (sem conta fixa): só sai');
    const manual = await rodar(prev({ carteira_nome: 'Inter PJ' }));
    eq(manual.b.tabelas.transacoes[0]?.pago, true, 'conta manual: confirma como sempre (vira paga)');
    eq(saldo(manual.b, 'w-inter'), 5087.71, 'e debita');
  }
  console.log('  ok');

  // ── 18. Conta que cai VÁRIAS vezes no mês: "Paguei" e "Pular" por VEZ ────
  // Pedido do dono (23/12/2026): barbeiro quinzenal de R$ 40 = R$ 80 no mês;
  // "Paguei" deixa R$ 40 de 80, e "pular" não deixa a Sora lançar nada.
  console.log('── 18. Paguei/Pular por vez (a cada X dias) ──');
  {
    const D1 = `${COMP}-01`, D21 = `${COMP}-21`;
    const barbeiro = (o = {}) => ({ id: 'r-barb', grupo_id: 'g1', tipo: 'Gasto', valor: 40, categoria: 'Beleza', descricao: 'Barbeiro',
      carteira: 'Inter PJ', frequencia: 'dias', intervalo_dias: 20, data_inicio: D1, modo: 'nao_lancar', ...o });
    const montar = (extra = {}) => {
      const base = cenario(); base.recorrencias.push(barbeiro(extra.rec)); base.transacoes = extra.transacoes || []; base.previsao_ajustes = extra.ajustes || [];
      const b = criarBanco(base); return { b, r: carregarRotas(b) };
    };
    const pend = (o = {}) => ({ id: 'tx-p1', grupo_id: 'g1', tipo: 'Gasto', valor: 40, carteira_nome: 'Inter PJ', data: D1, pago: false,
      recorrencia_id: 'r-barb', competencia: COMP, created_at: '000001', of_tx_id: null, ...o });

    // a) Paguei sem dizer qual: a vez mais antiga; o 2º toque, a seguinte; o 3º, nada.
    {
      const { b, r } = montar();
      const q1 = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D1, valor: 40, carteira_nome: 'Inter PJ' });
      eq(q1.statusCode, 200, '18a 1º Paguei responde 200');
      eq(q1.body.ocorrencia, D1, '18a 1º Paguei quita a vez do dia 01');
      eq(saldo(b, 'w-inter'), 5177.71, '18a debita só R$ 40 (não o mês todo)');
      const q2 = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D21, valor: 40, carteira_nome: 'Inter PJ' });
      eq(q2.body.ocorrencia, D21, '⚠️ 18a 2º Paguei quita a do dia 21 (antes: "já quitada" o mês todo)');
      eq(linhas(b, 'r-barb').length, 2, '18a duas linhas, uma por vez');
      eq(saldo(b, 'w-inter'), 5137.71, '18a R$ 80 debitados ao todo');
      const q3 = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D21, valor: 40, carteira_nome: 'Inter PJ' });
      eq(q3.body.jaQuitada, true, '18a 3º Paguei: tudo pago, nada muda');
      eq(saldo(b, 'w-inter'), 5137.71, '18a saldo intacto no 3º toque');
      // A mesma vez pedida duas vezes (toque duplo): resolve uma só.
      const { b: b2, r: r2 } = montar();
      await r2.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D1, valor: 40, carteira_nome: 'Inter PJ', ocorrencia: D1 });
      const dup = await r2.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D1, valor: 40, carteira_nome: 'Inter PJ', ocorrencia: D1 });
      eq(dup.body.jaQuitada, true, '18a toque duplo na mesma vez: "já quitada"');
      eq(linhas(b2, 'r-barb').length, 1, '18a toque duplo: uma linha só');
      const fora = await r2.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D1, valor: 40, carteira_nome: 'Inter PJ', ocorrencia: '1999-01-01' });
      eq(fora.statusCode, 400, '18a ocorrência de outro mês: 400');
    }

    // b) Pular UMA vez: o Paguei seguinte vai pra próxima; pagar a pulada é recusado.
    {
      const { b, r } = montar();
      const p = await r.ajuste({ recorrencia_id: 'r-barb', competencia: D1, status: 'pulado' });
      eq(p.statusCode, 200, '18b pular a vez do dia 01 responde 200');
      const q = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D21, valor: 40, carteira_nome: 'Inter PJ' });
      eq(q.body.ocorrencia, D21, '18b o Paguei vai pra vez do dia 21');
      const q2 = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D1, valor: 40, carteira_nome: 'Inter PJ', ocorrencia: D1 });
      eq(q2.statusCode, 409, '18b pagar a vez pulada: 409');
      const des = await r.removerAjuste({ recorrencia_id: 'r-barb', competencia: D1 });
      eq(des.statusCode, 200, '18b desfazer o pulo de um dia responde 200');
      eq(b.tabelas.previsao_ajustes.length, 0, '18b o pulo saiu');
      const naoCai = await r.ajuste({ recorrencia_id: 'r-barb', competencia: `${COMP}-02`, status: 'pulado' });
      eq(naoCai.statusCode, 400, '18b dia em que a conta não cai: 400');
    }

    // c) ⚠️ Pular a vez que o cron JÁ previu: a previsão pendente sai (a Sora não lança nada).
    {
      const { b, r } = montar({ transacoes: [pend()] });
      const p = await r.ajuste({ recorrencia_id: 'r-barb', competencia: D1, status: 'pulado' });
      eq(p.body.previsoesRemovidas, 1, '⚠️ 18c a previsão pendente da vez pulada sai');
      eq(linhas(b, 'r-barb').length, 0, '18c nenhuma linha fica');
      eq(saldo(b, 'w-inter'), 5217.71, '18c saldo intacto');
      // A cobrança que veio do banco nunca é apagada.
      const banco = montar({ transacoes: [pend({ of_tx_id: 'of-1' })] });
      await banco.r.ajuste({ recorrencia_id: 'r-barb', competencia: D1, status: 'pulado' });
      eq(linhas(banco.b, 'r-barb').length, 1, '18c linha do banco fica');
      // Vez já paga não pode ser pulada.
      const paga = montar({ transacoes: [pend({ pago: true })] });
      const pp = await paga.r.ajuste({ recorrencia_id: 'r-barb', competencia: D1, status: 'pulado' });
      eq(pp.statusCode, 409, '18c pular vez paga: 409');
    }

    // d) Paguei com previsão pendente: vira paga (mesma linha) e debita.
    {
      const { b, r } = montar({ transacoes: [pend()] });
      const q = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D1, valor: 40, carteira_nome: 'Inter PJ' });
      eq(q.body.id, 'tx-p1', '18d reusa a previsão pendente');
      eq(linhas(b, 'r-barb').length, 1, '18d uma linha só');
      eq(linhas(b, 'r-barb')[0].pago, true, '18d virou paga');
      eq(saldo(b, 'w-inter'), 5177.71, '18d debitou R$ 40');
    }

    // e) Pular o MÊS numa conta de várias vezes: as pendentes saem, a paga fica.
    {
      const { b, r } = montar({ transacoes: [pend({ id: 'tx-pago', pago: true }), pend({ id: 'tx-p2', data: D21, created_at: '000002' })] });
      const p = await r.ajuste({ recorrencia_id: 'r-barb', competencia: COMP, status: 'pulado' });
      eq(p.statusCode, 200, '18e pular o mês responde 200');
      eq(p.body.previsoesRemovidas, 1, '18e a pendente do dia 21 sai');
      eq(linhas(b, 'r-barb').map((x) => x.id).join(), 'tx-pago', '18e a paga fica');
      const q = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D21, valor: 40, carteira_nome: 'Inter PJ' });
      eq(q.body.jaQuitada, true, '18e com o mês pulado não há vez a pagar');
    }

    // f) Conta conectada: Paguei grava o pago da VEZ (dia), sem lançamento.
    {
      const { b, r } = montar({ rec: { carteira: 'Nubank' }, transacoes: [pend({ carteira_nome: 'Nubank' })] });
      const q = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D1, valor: 40, carteira_nome: 'Nubank' });
      eq(q.statusCode, 200, '18f conectada responde 200');
      eq(linhas(b, 'r-barb').length, 0, '18f a previsão sai, nenhum gasto criado');
      eq(b.tabelas.previsao_ajustes.map((a) => `${a.competencia}:${a.status}`).join(), `${D1}:pago`, '18f ajuste pago no DIA');
      eq(saldo(b, 'w-of'), 900, '18f saldo do banco intacto');
      const q2 = await r.quitar({ recorrencia_id: 'r-barb', competencia: COMP, data: D21, valor: 40, carteira_nome: 'Nubank' });
      eq(q2.body.ocorrencia, D21, '18f o 2º Paguei vai pra do dia 21');
      const o = await r.ocorrencias({ de: COMP, ate: COMP });
      eq((o.body.quitacoes || []).some((x) => x.semLancamento), false, '18f o pago de UMA vez não vira quitação do mês');
      eq((o.body.ajustes || []).filter((x) => x.status === 'pago').length, 2, '18f vem cru nos ajustes (as duas vezes)');
    }

    // g) Mensal: pular com pendente apaga a previsão; pular mês pago é recusado.
    {
      const base = cenario(); base.transacoes = [{ id: 'tx-m', grupo_id: 'g1', tipo: 'Gasto', valor: 1700, carteira_nome: 'Inter PJ', data: HOJE,
        pago: false, recorrencia_id: 'r-saude', competencia: COMP, of_tx_id: null }];
      const b = criarBanco(base); const r = carregarRotas(b);
      const p = await r.ajuste({ recorrencia_id: 'r-saude', competencia: COMP, status: 'pulado' });
      eq(p.body.previsoesRemovidas, 1, '⚠️ 18g mensal: pular apaga a previsão pendente do mês');
      eq(linhas(b, 'r-saude').length, 0, '18g nada fica');
      const dia = await r.ajuste({ recorrencia_id: 'r-saude', competencia: `${COMP}-05`, status: 'pulado' });
      eq(dia.statusCode, 400, '18g mensal com competência de dia: 400');
      const base2 = cenario(); base2.transacoes = [{ ...base.transacoes[0], pago: true }];
      const b2 = criarBanco(base2); const r2 = carregarRotas(b2);
      const p2 = await r2.ajuste({ recorrencia_id: 'r-saude', competencia: COMP, status: 'pulado' });
      eq(p2.statusCode, 409, '18g pular mês já pago: 409');
      eq(b2.tabelas.previsao_ajustes.length, 0, '18g e nada gravado');
    }

    // h) /ocorrencias traz os ajustes de DIA (antes o filtro 'lte' do mês os cortava).
    {
      const { r } = montar({ ajustes: [{ id: 'aj1', grupo_id: 'g1', recorrencia_id: 'r-barb', competencia: D21, status: 'pulado' }] });
      const o = await r.ocorrencias({ de: COMP, ate: COMP });
      eq((o.body.ajustes || []).some((a) => a.competencia === D21), true, '⚠️ 18h /ocorrencias devolve o ajuste do dia 21');
    }
  }
  console.log('  ok');

  console.log(`\n${falhas.length ? `${falhas.length} FALHA(S) ❌` : 'tudo passou ✅'}`);
  if (falhas.length) { falhas.forEach((x) => console.log('  · ' + x)); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
