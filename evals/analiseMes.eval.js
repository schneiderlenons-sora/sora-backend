// eval:analise-mes — repartição conta × cartão, comparação justa e projeção.
const { analisar, somarMeses, diasNoMes } = require('../src/services/analiseMes');
const { repartirPorCarteira } = require('../src/services/gastoPorCarteira');
let ok = 0; let falhou = 0;
const t = (nome, cond, extra) => { if (cond) ok += 1; else { falhou += 1; console.log('FALHOU', nome, extra ?? ''); } };
const g = (data, valor, x = {}) => ({ data, valor, tipo: 'Gasto', categoria: 'Mercado', ...x });

// ── conta × cartão ──
const linhas = [
  { valor: 100, carteira_nome: 'Nubank' }, { valor: 50.5, carteira_nome: ' nubank ultravioleta ' },
  { valor: 20, carteira_nome: null }, { valor: 9.5, carteira_nome: 'Cartão apagado' },
];
const r = repartirPorCarteira(linhas, ['Nubank Ultravioleta']);
t('cartão casa sem caixa nem espaço', r.gastos_cartao === 50.5, r);
t('o resto é conta', r.gastos_conta === 129.5, r);
t('conta + cartão = total', r.gastos_conta + r.gastos_cartao === linhas.reduce((s, l) => s + l.valor, 0));
t('nome parecido NÃO é cartão', !r.por_carteira.find((c) => c.nome === 'Nubank').cartao);
t('sem carteira vira "Sem conta"', r.por_carteira.some((c) => c.nome === 'Sem conta' && c.total === 20));
t('sem cartão cadastrado: tudo conta', repartirPorCarteira(linhas, []).gastos_cartao === 0);

// ── datas ──
t('soma mês vira o ano', somarMeses('2027-01', -1) === '2026-12');
t('fevereiro bissexto', diasNoMes('2028-02') === 29);

// ── comparação no mesmo trecho ──
const base = [
  g('2026-11-05', 300), g('2026-11-25', 900, { categoria: 'Lazer' }),
  g('2026-12-05', 400), g('2026-12-28', 70),
  { data: '2026-12-05', valor: 5000, tipo: 'Receita', categoria: 'Salário' },
  { data: '2026-11-30', valor: 4000, tipo: 'Receita', categoria: 'Salário' },
];
const a = analisar({ linhas: base, mes: '2026-12', hoje: '2026-12-19' });
t('trecho = dia de hoje', a.comparacao.ate_dia === 19, a.comparacao);
t('gasto até hoje, sem o futuro', a.comparacao.gastos === 400, a.comparacao);
t('mês anterior no mesmo trecho', a.comparacao.gastos_ant === 300, a.comparacao);
t('receita do dia 30 não entra no trecho', a.comparacao.receitas_ant === 0, a.comparacao);
t('os meses trazem o mês inteiro', a.meses.find((m) => m.mes === '2026-11').gastos === 1200);
t('seis meses, em ordem', a.meses.length === 6 && a.meses[5].mes === '2026-12' && a.meses[0].mes === '2026-07');
const nov = analisar({ linhas: base, mes: '2026-11', hoje: '2026-12-19' });
t('mês fechado compara inteiro', nov.comparacao.ate_dia === null && nov.comparacao.gastos === 1200);
t('mês fechado não projeta', nov.projecao === null);
t('categoria some e aparece', nov.categorias.find((c) => c.categoria === 'Lazer').diferenca === 900);
const ultimo = analisar({ linhas: base, mes: '2026-12', hoje: '2026-12-31' });
t('último dia = mês inteiro', ultimo.comparacao.ate_dia === null && ultimo.comparacao.gastos_ant === 1200);

// ── o que não conta ──
const fora = analisar({ linhas: [g('2026-12-02', 10), g('2026-12-02', 99, { ignorar_em: 'tudo' }), g('2026-12-02', 99, { transferencia: true }), g('2026-12-02', 99, { categoria: 'Transferências' })], mes: '2026-12', hoje: '2026-12-19' });
t('transferência e "não considerar" ficam fora', fora.comparacao.gastos === 10, fora.comparacao);

// ── projeção ──
const hist = [];
for (const m of ['2026-09', '2026-10', '2026-11']) {
  const n = diasNoMes(m);
  for (let d = 1; d <= n; d += 1) hist.push(g(`${m}-${String(d).padStart(2, '0')}`, 50));
  hist.push(g(`${m}-05`, 2000, { recorrente: true }));
}
const dez = [g('2026-12-05', 2000, { recorrente: true }), g('2026-12-10', 600, { parcela_total: 3 }), g('2026-12-12', 400)];
const p = analisar({ linhas: [...hist, ...dez], mes: '2026-12', hoje: '2026-12-21', abertas: [{ valor: 150, origem: 'fixa' }, { valor: null, origem: 'fixa' }] }).projecao;
t('o aluguel pago não é multiplicado', p.ritmo === 50, p);
t('lançado + aberto + ritmo × dias', p.total === 3000 + 150 + 50 * 10, p);
t('conta sem valor não conta como aberta', p.em_aberto_qtd === 1, p);
t('diz em que se baseou', p.base === 'historico' && p.meses_base === 3, p);
const novo = analisar({ linhas: [g('2026-12-02', 100), g('2026-12-09', 100)], mes: '2026-12', hoje: '2026-12-10', abertas: [] }).projecao;
t('sem histórico usa o ritmo do mês', novo.base === 'mes' && novo.ritmo === 20 && novo.total === 200 + 20 * 21, novo);
t('dia 1 sem histórico não projeta', analisar({ linhas: [g('2026-12-01', 80)], mes: '2026-12', hoje: '2026-12-01', abertas: [] }).projecao === null);
t('filtro por membro não projeta', analisar({ linhas: [...hist, ...dez], mes: '2026-12', hoje: '2026-12-21', abertas: null }).projecao === null);
const c = analisar({ linhas: dez, mes: '2026-12', hoje: '2026-12-21' }).composicao;
t('composição soma o mês', c.fixas === 2000 && c.parcelas === 600 && c.dia_a_dia === 400, c);
const ac = analisar({ linhas: [...hist, ...dez], mes: '2026-12', hoje: '2026-12-21' });
t('acumulado do mês em curso para em hoje e o anterior vai até o fim', ac.acumulado.atual.length === 21 && ac.acumulado.anterior.length === 30, ac.acumulado);
t('acumulado termina nos mesmos totais da comparação', ac.acumulado.atual[20] === ac.comparacao.gastos && ac.acumulado.anterior[20] === ac.comparacao.gastos_ant, ac.comparacao);
t('acumulado nunca desce', ac.acumulado.anterior.every((v, i, l) => !i || v >= l[i - 1]));
t('vazio não quebra', analisar({ linhas: [], mes: '2026-12', hoje: '2026-12-19' }).projecao === null);

console.log(`analise-mes: ${ok} ok, ${falhou} falha(s)`);
process.exit(falhou ? 1 : 0);
