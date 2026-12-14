// EVAL da DESPENSA COM QUANTIDADE: regras, lista de compras, toques ao mesmo
// tempo e o WhatsApp sem embolar com gasto. Rodar: npm run eval:despensa
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'x';
const D = require('../src/services/despensa');
const C = require('../src/services/despensaComando');
const capturar = require('../src/handlers/despensa');
let n = 0, f = 0;
const eq = (a, b, m) => { n++; if (JSON.stringify(a) !== JSON.stringify(b)) { f++; console.log('✗', m, '\n   esperado', JSON.stringify(b), '\n   veio    ', JSON.stringify(a)); } };

// ── Banco falso, com as operações que o serviço usa ──────────────────────────
function criarBanco({ semColunas = false } = {}) {
  const t = { despensa_itens: [], itens_lista_compras: [], listas_compras: [{ id: 'L1', grupo_id: 'g1', ativa: true }] };
  let seq = 0, antesDeGravar = null;
  const from = (tabela) => {
    let op = 'select', dado = null, cols = '*', um = false, unicoOuNulo = false;
    const filtros = [];
    const q = {
      select(c) { if (c) cols = c; return q; }, insert(d) { op = 'insert'; dado = d; return q; },
      update(d) { op = 'update'; dado = d; return q; }, delete() { op = 'delete'; return q; },
      eq(k, v) { filtros.push((l) => l[k] === v); return q; }, ilike(k, v) { const s = v.replace(/%/g, '').toLowerCase(); filtros.push((l) => l[k].toLowerCase().includes(s)); return q; },
      order() { return q; }, limit() { return q; }, single() { um = true; return q; }, maybeSingle() { unicoOuNulo = true; return q; },
      then(ok, ruim) {
        return Promise.resolve().then(() => {
          if (semColunas && /quantidade, minimo|reposto/.test(cols)) return { data: null, error: { message: 'column does not exist' } };
          if (semColunas && dado && ['quantidade', 'minimo', 'ideal', 'reposto'].some((k) => k in dado) && tabela === 'despensa_itens') return { data: null, error: { message: 'column does not exist' } };
          if (op === 'update' && antesDeGravar) { const g = antesDeGravar; antesDeGravar = null; g(t); }
          let r;
          if (op === 'insert') {
            const padrao = tabela === 'itens_lista_compras' ? { comprado: false } : {};
            r = [{ id: `${tabela}-${++seq}`, ...padrao, ...dado }]; t[tabela].push(r[0]);
          } else {
            r = t[tabela].filter((l) => filtros.every((x) => x(l)));
            if (op === 'update') r.forEach((l) => Object.assign(l, dado));
            if (op === 'delete') t[tabela] = t[tabela].filter((l) => !r.includes(l));
          }
          r = r.map((l) => ({ ...l }));
          return { data: um || unicoOuNulo ? (r[0] || null) : r, error: null };
        }).then(ok, ruim);
      },
    };
    return q;
  };
  return { from, t, interferir: (g) => { antesDeGravar = g; } };
}
const pendentes = (db) => db.t.itens_lista_compras.filter((i) => !i.comprado).map((i) => [i.nome, i.quantidade, i.unidade]);

(async () => {
  // ── §1 Regras puras ──
  eq([0, 1, 2, 3].map((q) => D.statusDe(q, 2)), ['acabou', 'acabando', 'acabando', 'tem'], '§1 aviso com 2: 0/1/2/3');
  eq([D.statusDe(1, 0), D.statusDe(0, 0), D.statusDe(0.25, 0.5), D.statusDe(5, null)], ['tem', 'acabou', 'acabando', 'tem'], '§1 sem aviso, fração, mínimo nulo');
  eq([D.lerNumero('1,5'), D.lerNumero(''), D.lerNumero(null), D.lerNumero('0'), D.lerNumero(3)], [1.5, null, null, 0, 3], '§1 lê número');
  eq(['-1', 'abc', '1e9', '100000', '1.2.3', NaN, Infinity].map((x) => Number.isNaN(D.lerNumero(x))), Array(7).fill(true), '§1 recusa número ruim');
  eq([D.quantoComprar({ quantidade: 2, minimo: 2, ideal: 5 }), D.quantoComprar({ quantidade: 0, minimo: 2, ideal: 5 }), D.quantoComprar({ quantidade: 0, minimo: 0 }),
    D.quantoComprar({ quantidade: 2, minimo: 2 }), D.quantoComprar({ quantidade: 0.3, minimo: 0.5, ideal: 2, unidade: 'kg' })], [3, 5, 1, 1, 1.7], '§1 quanto comprar');
  for (const i of [{ quantidade: 1, minimo: 3, ideal: 3 }, { quantidade: 0, minimo: 4 }, { quantidade: 100, minimo: 200, unidade: 'g' }, { quantidade: 2, minimo: 2, ideal: 5 }]) {
    eq(D.statusDe(i.quantidade + D.quantoComprar(i), i.minimo), 'tem', `§1 comprar o pedido sempre tira do aviso: ${JSON.stringify(i)}`);
  }
  eq([D.fmtQtd(2, 'un'), D.fmtQtd(1.5, 'kg'), D.fmtQtd(1, 'pct'), D.fmtQtd(3, 'cx'), D.fmtQtd(2, 'xyz')], ['2 un', '1,5 kg', '1 pacote', '3 caixas', '2 un'], '§1 texto da quantidade');
  eq([D.qtdDaLista({ quantidade: '1' }), D.qtdDaLista({ quantidade: '3', unidade: 'un' }), D.qtdDaLista({ quantidade: '500g' }), D.qtdDaLista({ quantidade: '2 xíc.', unidade: null }), D.qtdDaLista({}), D.qtdDaLista({ quantidade: '1', unidade: 'un' })],
    ['', ' (3 un)', ' (500g)', ' (2 xíc.)', '', ' (1 un)'], '§1 quantidade na lista');

  // ── §2 O que a tela manda ──
  const m = (b, a) => { const r = D.montarCampos(b, a); return r.erro ? 'ERRO' : r.patch; };
  const ITEM = { id: 'x', nome: 'Pasta', quantidade: 5, minimo: 2, ideal: 5, unidade: 'un', status: 'tem' };
  eq(m({ nome: ' Pasta  de dente ', quantidade: 5, minimo: 2 }), { nome: 'Pasta de dente', quantidade: 5, minimo: 2, ideal: 5, unidade: 'un', status: 'tem' }, '§2 cria contando');
  eq(m({ nome: 'Café' }), { nome: 'Café', status: 'tem' }, '§2 cria sem contar: nenhuma coluna nova');
  eq(m({ nome: 'Café', status: 'acabou', categoria: 'X' }), { nome: 'Café', categoria: 'X', status: 'acabou' }, '§2 cria sem contar, acabou');
  eq([m({ nome: '  ' }), m({}), m({ nome: 'x', quantidade: -1 }), m({ nome: 'x', quantidade: 'dois' }), m({ nome: 'x', status: 'zzz' }), m({ nome: 'x', quantidade: 5, minimo: 5, ideal: 4 })], Array(6).fill('ERRO'), '§2 recusas');
  eq(m({ nome: 'Novo' }, ITEM), { nome: 'Novo' }, '§2 renomear não mexe na contagem');
  eq(m({ minimo: 5 }, ITEM), { quantidade: 5, minimo: 5, ideal: null, unidade: 'un', status: 'acabando' }, '§2 subir o aviso até a quantidade: acabando, ideal antigo não serve mais');
  eq(m({ minimo: '' }, ITEM).minimo, 0, '§2 aviso vazio = só quando acabar');
  eq(m({ quantidade: 1 }, ITEM), { quantidade: 1, minimo: 2, ideal: 5, unidade: 'un', status: 'acabando' }, '§2 corrigir a quantidade mantém aviso e ideal');
  eq(m({ quantidade: null }, ITEM), { quantidade: null, minimo: null, ideal: null, unidade: null }, '§2 parar de contar mantém o status');
  eq(m({ quantidade: 3 }, { nome: 'Café', status: 'acabou' }), { quantidade: 3, minimo: 1, ideal: 3, unidade: 'un', status: 'tem' }, '§2 começar a contar um item antigo');
  eq([m({ status: 'acabou' }, ITEM), m({ status: 'acabando' }, ITEM), m({ status: 'tem' }, { ...ITEM, quantidade: 1 })],
    [{ quantidade: 0, status: 'acabou' }, { status: 'acabando' }, { status: 'acabando' }], '§2 botão de status em item contado não contradiz a quantidade');
  eq(m({ status: 'acabando' }, { nome: 'Café', status: 'tem' }), { status: 'acabando' }, '§2 item sem contar: status como sempre');

  // ── §3 Baixa, lista e compra ──
  let db = criarBanco();
  const novo = (o) => { const i = { id: `i${db.t.despensa_itens.length + 1}`, grupo_id: 'g1', user_id: 'u1', nome: 'Pasta de dente', categoria: '🧴 Higiene', quantidade: 5, minimo: 2, ideal: 5, unidade: 'un', status: 'tem', ...o }; db.t.despensa_itens.push(i); return i; };
  const usar = async (id, delta) => { const r = await D.ajustar(db, { id, delta }); if (r.item) await D.sincronizarLista(db, 'g1', r.item); return r; };
  const it = novo();
  await usar('i1', -1); await usar('i1', -1);
  eq([it.quantidade, it.status, pendentes(db)], [3, 'tem', []], '§3 5 → 3: nada na lista');
  await usar('i1', -1);
  eq([it.quantidade, it.status, pendentes(db)], [2, 'acabando', [['Pasta de dente', '3', 'un']]], '§3 chegou em 2: entra na lista pedindo 3');
  await usar('i1', -1);
  eq(pendentes(db), [['Pasta de dente', '4', 'un']], '§3 usou mais uma: a lista pede 4 (sem duplicar)');
  await usar('i1', -3);
  eq([it.quantidade, it.status, pendentes(db)], [0, 'acabou', [['Pasta de dente', '5', 'un']]], '§3 nunca fica negativo');
  const linha = () => db.t.itens_lista_compras[0];
  const marcar = (comprado, id = linha().id) => D.marcarComprado(db, { id, listaId: 'L1', grupoId: 'g1', comprado });
  await marcar(true);
  eq([it.quantidade, it.status, linha().comprado, linha().reposto], [5, 'tem', true, 5], '§3 comprou: volta a 5');
  await marcar(true);
  eq(it.quantidade, 5, '§3 marcar de novo não soma duas vezes');
  await marcar(false);
  eq([it.quantidade, it.status, linha().comprado, linha().reposto, pendentes(db).length], [0, 'acabou', false, null, 1], '§3 desmarcou: volta a 0 e fica um pendente só');
  await marcar(true); await usar('i1', -2); await marcar(false);
  eq([it.quantidade, pendentes(db).length], [0, 1], '§3 usou 2 depois de comprar e desmarcou: zera, não fica negativo');
  await usar('i1', 5);
  eq([it.quantidade, it.status, pendentes(db)], [5, 'tem', []], '§3 somou na mão: sai da lista');

  // Dois toques ao mesmo tempo
  db.interferir((t) => { t.despensa_itens[0].quantidade = 4; });
  const r = await usar('i1', -1);
  eq([r.item.quantidade, it.quantidade], [3, 3], '§3 outra pessoa usou 1 no mesmo instante: as duas baixas contam');
  it.quantidade = 2; it.status = 'acabando';
  await Promise.all([D.sincronizarLista(db, 'g1', it), D.sincronizarLista(db, 'g1', it)]);
  await D.sincronizarLista(db, 'g1', it);
  eq(pendentes(db).length, 1, '§3 pendente duplicado é limpo');
  db.t.itens_lista_compras = [];
  eq([(await D.ajustar(db, { id: 'nao', delta: 1 })).http, (await D.ajustar(db, { id: 'i1', delta: 0 })).http, (await D.ajustar(db, { id: 'i1', delta: 'x' })).http], [404, 400, 400], '§3 ajustes inválidos');
  eq((await D.ajustar(db, { id: 'i1', delta: -1, escopo: (q) => q.eq('grupo_id', 'outro') })).http, 404, '§3 item de outro grupo não é tocado');

  // Item sem contagem: igual a antes
  const cafe = novo({ nome: 'Café', quantidade: null, minimo: null, ideal: null, unidade: null, status: 'acabou' });
  await D.sincronizarLista(db, 'g1', cafe);
  eq(pendentes(db), [['Café', '1', null]], '§3 sem contar: entra na lista como antes');
  await marcar(true);
  eq([cafe.status, cafe.quantidade], ['tem', null], '§3 sem contar: comprou, volta pra Tem');
  eq((await D.ajustar(db, { id: cafe.id, delta: -1 })).erro, 'sem_contagem', '§3 sem contar: não há o que ajustar');

  // Receita pôs "500g" de um item contado em unidades
  it.quantidade = 0; it.status = 'acabou';
  db.t.itens_lista_compras = [{ id: 'rec', lista_id: 'L1', nome: 'x', quantidade: '500g', unidade: null, comprado: false, despensa_item_id: 'i1' }];
  await marcar(true, 'rec');
  eq(it.quantidade, 5, '§3 "500g" de receita não vira 500 unidades');
  db.t.itens_lista_compras = [{ id: 'rec', lista_id: 'L1', nome: 'x', quantidade: '300', unidade: null, comprado: false, despensa_item_id: 'i1' }];
  it.quantidade = 0; await marcar(true, 'rec');
  eq(it.quantidade, 5, '§3 número sem unidade também não');
  // Avulso, sem despensa
  db.t.itens_lista_compras = [{ id: 'av', lista_id: 'L1', nome: 'Vela', quantidade: '1', comprado: false, despensa_item_id: null }];
  await marcar(true, 'av');
  eq([linha().comprado, it.quantidade], [true, 5], '§3 item avulso: só marca');

  // ── §4 Sem a migration ──
  D._zerarCache();
  let velho = criarBanco({ semColunas: true });
  eq(await D.contagemLiberada(velho), false, '§4 sem a 227: contagem desligada');
  velho.t.despensa_itens.push({ id: 'i1', nome: 'Café', status: 'acabou', grupo_id: 'g1' });
  velho.t.itens_lista_compras.push({ id: 'a', lista_id: 'L1', nome: 'Café', quantidade: '1', comprado: false, despensa_item_id: 'i1' });
  await D.marcarComprado(velho, { id: 'a', listaId: 'L1', grupoId: 'g1', comprado: true });
  eq([velho.t.despensa_itens[0].status, 'reposto' in velho.t.itens_lista_compras[0]], ['tem', false], '§4 comprar funciona como antes');
  D._zerarCache();

  // ── §5 WhatsApp: leitura ──
  const ler = (t) => C.lerComandoDespensa(t);
  for (const [t, acao, qtd, nome, fraca, un = null] of [
    ['usei 2 pastas de dente', 'usar', 2, 'pastas de dente', true], ['Sora, usei uma pasta de dente!', 'usar', 1, 'pasta de dente', true], ['usei o café', 'usar', null, 'cafe', true],
    ['usei 1,5 kg de arroz da despensa', 'usar', 1.5, 'arroz', false, 'kg'], ['usei 300g de farinha', 'usar', 300, 'farinha', true, 'g'], ['usei meia dúzia de ovos', 'usar', 6, 'ovos', true],
    ['tirei 2 sabonetes da despensa', 'usar', 2, 'sabonetes', false], ['dá baixa em 1 shampoo', 'usar', 1, 'shampoo', true], ['gastei 2 ovos da despensa', 'usar', 2, 'ovos', false],
    ['coloca 3 pacotes de arroz na despensa', 'somar', 3, 'arroz', false, 'pct'], ['guardei 4 leites na despensa', 'somar', 4, 'leites', false],
    ['tenho 5 pastas de dente na despensa', 'definir', 5, 'pastas de dente', false], ['tenho 12 ovos em casa', 'definir', 12, 'ovos', true],
    ['quantas pastas de dente eu tenho?', 'consultar', null, 'pastas de dente', true], ['quanto café ainda tem na despensa', 'consultar', null, 'cafe', false],
  ]) { const c = ler(t), i = c && c.itens[0]; eq(c && [c.acao, i.qtd, i.nome, c.fraca, i.unidade], [acao, qtd, nome, fraca, un], `§5 ${t}`); }
  eq(ler('usei 1 leite, 2 ovos e 1,5 kg de arroz').itens.map((i) => [i.qtd, i.nome]), [[1, 'leite'], [2, 'ovos'], [1.5, 'arroz']], '§5 três de uma vez, com vírgula decimal');
  for (const t of ['usei 50 no mercado', 'gastei 50 no mercado', 'gastei 2 ovos', 'usei 200 do cartão', 'usei 30 reais de gasolina', 'usei R$ 20 de café', 'usei 20 pix café', 'quanto tenho?', 'quanto dinheiro tenho', 'dá baixa na conta de luz', 'dá baixa no boleto',
    'tirei 200 da poupança', 'peguei 100 emprestado do joão', 'abri uma conta no nubank', 'coloca 50 na caixinha', 'usei 50', 'tenho reunião amanhã', 'tenho 500 reais na despensa', 'comprei 2 pastas de dente', 'comprar leite', 'acabou o café', 'minha despensa', 'tira o gasto do mercado', 'remove a última transação', '']) eq(ler(t), null, `§5 não é despensa: "${t}"`);

  // ── §6 Achar o item ──
  const desp = ['Leite integral', 'Leite de coco', 'Pasta de dente', 'Pão', 'Papel higiênico', 'Arroz', 'Café', 'Café descafeinado'].map((nome) => ({ nome }));
  const achar = (t) => C.acharItens(desp, t).map((d) => d.nome);
  eq([achar('pastas de dente'), achar('paes'), achar('papeis higienicos'), achar('cafe'), achar('leite')], [['Pasta de dente'], ['Pão'], ['Papel higiênico'], ['Café'], ['Leite integral', 'Leite de coco']], '§6 plural, acento, igual vence, ambíguo');
  eq([achar('arroz integral'), achar('uber'), achar('de')], [[], [], []], '§6 "arroz integral" não dá baixa em Arroz');
  eq([C.converter(300, 'g', 'kg'), C.converter(1.5, 'L', 'ml'), C.converter(2, 'pct', 'un'), C.converter(300, 'g', 'un'), C.converter(2, null, 'kg')], [0.3, 1500, 2, null, 2], '§6 conversão');

  // ── §7 WhatsApp de ponta a ponta ──
  db = criarBanco();
  const dizer = async (t, o = {}) => {
    const env = [];
    const tratou = await capturar(t, { phone: '5511999998888', user: { id: 'u1', grupo_ativo: 'g1', plano: 'premium', ...o.user } },
      { supabase: o.db || db, enviarTexto: async (_p, x) => env.push(x), growShareCfg: async () => ({ casa: o.privado ? false : true }) });
    return [tratou, env.join('|')];
  };
  const pasta = novo({ nome: 'Pasta de dente' }); novo({ nome: 'Arroz', unidade: 'kg', quantidade: 5, minimo: 1, ideal: 5 }); const caf = novo({ nome: 'Café', quantidade: null, minimo: null, ideal: null, unidade: null });
  let z = await dizer('usei 2 pastas de dente');
  eq([z[0], pasta.quantidade, /Pasta de dente\*: 3 un/.test(z[1])], [true, 3, true], '§7 deu baixa em 2');
  z = await dizer('usei uma pasta de dente');
  eq([pasta.status, pendentes(db), /acabando.*3 un na lista/.test(z[1])], ['acabando', [['Pasta de dente', '3', 'un']], true], '§7 avisa e põe na lista');
  z = await dizer('usei a última pasta de dente');
  eq([pasta.quantidade, /acabou/.test(z[1])], [0, true], '§7 "a última" zera');
  eq((await dizer('usei uma pasta de dente'))[1].includes('já estava zerado'), true, '§7 já zerado: não inventa');
  await dizer('usei 500g de arroz'); eq(db.t.despensa_itens[1].quantidade, 4.5, '§7 gramas num item em kg');
  z = await dizer('usei 1 arroz e 1 pasta de dente no banho'); eq(z[0], true, '§7 frase com dois itens e "no banho"');
  z = await dizer('tenho 8 Pães de Queijo na despensa');
  eq([db.t.despensa_itens[3].nome, db.t.despensa_itens[3].quantidade, db.t.despensa_itens[3].user_id], ['Pão de Queijo', 8, 'u1'], '§7 cadastra com o nome escrito, no singular');
  z = await dizer('coloca 2 pastas de dente na despensa'); eq(pasta.quantidade, 2, '§7 soma');
  z = await dizer('usei o café'); eq([z[0], /Ainda não conto/.test(z[1]), caf.status], [true, true, 'tem'], '§7 item sem contagem: explica, não mexe');
  z = await dizer('tenho 3 cafés na despensa'); eq([caf.quantidade, caf.minimo, caf.unidade], [3, 1, 'un'], '§7 começa a contar');
  eq(/Café\*: 3 un/.test((await dizer('quanto café eu tenho?'))[1]), true, '§7 consulta');
  const antes = JSON.stringify(db.t);
  for (const t of ['peguei um uber', 'usei 50 cafés', 'tenho 2 filhos em casa', 'quantas parcelas tenho', 'usei 10 gasolina', 'peguei café no mercado']) eq((await dizer(t))[0], false, `§7 segue pras finanças: "${t}"`);
  eq((await dizer('usei 2 pastas de dente', { user: { plano: 'basico' } }))[0], false, '§7 sem Premium: segue');
  eq((await dizer('usei 1 café', { user: { id: 'u2' }, privado: true }))[0], false, '§7 Casa privada: não enxerga a despensa do outro');
  eq(JSON.stringify(db.t), antes, '§7 nada disso alterou a despensa');
  D._zerarCache(); velho = criarBanco({ semColunas: true }); velho.t.despensa_itens.push({ id: 'v', nome: 'Café', status: 'tem', grupo_id: 'g1' });
  eq([(await dizer('usei 1 café', { db: velho }))[0], /sendo liberada/.test((await dizer('tenho 2 cafés na despensa', { db: velho }))[1])], [false, true], '§7 sem a 227: frase comum segue, explícita avisa');

  // ── §7b Comprar falando em despensa (virava despesa de R$ 5 em 14/12/2026) ──
  const acao = (t) => { const r = C.lerComandoDespensa(t); return r && [r.acao, ...r.itens.map((i) => i.qtd)]; };
  eq(acao('comprei 5 pastas de dente pra despensa'), ['somar', 5], '§7b comprei N pra despensa soma');
  eq(acao('Trouxe 2 leites e 3 pães para nossa despensa'), ['somar', 2, 3], '§7b dois itens');
  for (const t of ['comprei 50 de arroz pra despensa', 'comprei 5 pastas de dente por 30 pra despensa', 'comprei 30 no mercado pra despensa', 'comprei 5 pastas de dente', 'comprei 2 ovos e 30 de carne pra despensa', 'gastei 200 pra despensa']) {
    eq(C.lerComandoDespensa(t), null, `§7b é dinheiro: ${t}`);
  }
  eq(['Pastas de dente', 'Pães', 'Lápis', 'Sabonetes líquidos', 'Arroz'].map(C.nomeNoSingular), ['Pasta de dente', 'Pão', 'Lápis', 'Sabonetes líquidos', 'Arroz'], '§7b nome no singular');
  eq(['Pasta de dente', 'Leite integral', 'Pão', 'Arroz', 'Ovo'].map(C.nomeNoPlural), ['pastas de dente', 'leite integral', 'pão', 'arroz', 'ovos'], '§7b nome no plural do exemplo');
  for (const t of ['o que está acabando?', 'O que tá acabando', 'que falta em casa', 'minha despensa', 'ver despensa', 'o que tem na despensa?']) eq(C.ehVerDespensa(t), true, `§7b ver: ${t}`);
  for (const t of ['o que está acabando esta semana pra pagar', 'o que tem pra pagar', 'que falta pagar', 'meu dinheiro está acabando']) eq(C.ehVerDespensa(t), false, `§7b não é ver: ${t}`);

  // ── §8 Ordem no webhook ──
  const fonte = require('fs').readFileSync(require('path').join(__dirname, '../src/routes/webhook.js'), 'utf8');
  eq(fonte.indexOf("require('../handlers/despensa')") < fonte.indexOf('data = interpretarRapido(mensagem)') && fonte.includes("require('../handlers/despensa')"), true, '§8 roda antes do interpretador de finanças');

  console.log(`${n} verificações · ${f ? `${f} FALHAS` : 'todas ok'}`);
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
