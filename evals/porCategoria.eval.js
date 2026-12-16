// EVAL: a mesma categoria gravada de dois jeitos é UMA (relato do Cleiton, dez/2026).
// Rodar: npm run eval:por-categoria
const assert = require('assert');
const {
  chaveCategoria, somarPorCategoria, categoriaParaGravar, filtrarCategoria, jaLancadoHoje,
} = require('../src/services/porCategoria');
let n = 0; const eq = (a, b, m) => { n++; assert.deepStrictEqual(a, b, m); };
const g = (categoria, valor) => ({ categoria, valor });

// 1. O relato
eq(somarPorCategoria([g('🛍️ Compras', 40), g('Compras', 60), g('Lazer', 70)]),
  [{ categoria: 'Compras', total: 100 }, { categoria: 'Lazer', total: 70 }], 'as duas Compras viram uma, e ela passa na frente');
eq(somarPorCategoria([g('🛍️ Compras', 40)])[0].categoria, '🛍️ Compras', 'uma grafia só: rótulo intocado');
eq(somarPorCategoria([g('Farmacia', 1), g('Farmácia', 2)]).length, 2, 'acento diferente = categorias da pessoa, continuam duas');
eq(chaveCategoria('99'), '99', 'número não é emoji');
eq(chaveCategoria('📦'), '📦', 'só emoji continua sendo ela mesma');
eq(chaveCategoria('↩️ Reembolso'), 'reembolso', 'invisíveis do emoji saem');
eq(somarPorCategoria([g(null, 5), g(undefined, 1)], { padrao: 'Outros' }), [{ categoria: 'Outros', total: 6 }], 'receita sem categoria = Outros');

// 2. Idêntico ao cálculo antigo quando não há grafia dupla (sorteio)
const antigo = (ls) => { const m = {}; ls.forEach((r) => { m[r.categoria] = (m[r.categoria] || 0) + r.valor; }); return Object.entries(m).map(([categoria, total]) => ({ categoria, total })).sort((a, b) => b.total - a.total); };
let s = 7; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
for (let i = 0; i < 2000; i++) {
  const nomes = ['Compras', '🍔 Alimentação', 'Lazer', '99', 'Conta de Luz'];
  const ls = Array.from({ length: 1 + Math.floor(rnd() * 12) }, () => g(nomes[Math.floor(rnd() * 5)], Math.round(rnd() * 1e5) / 100));
  eq(somarPorCategoria(ls).map((x) => x.total), antigo(ls).map((x) => x.total), 'totais idênticos');
  const dupla = ls.map((l) => (rnd() > 0.5 ? { ...l, categoria: `🛒 ${l.categoria.replace('🍔 ', '')}` } : l));
  const soma = (a) => Math.round(a.reduce((t, x) => t + x.total, 0) * 100);
  eq(soma(somarPorCategoria(dupla)), soma(antigo(ls)), 'juntar grafias não cria nem perde dinheiro');
}

// 3. Gravação
eq(categoriaParaGravar('🛍️ Compras'), 'Compras');
eq(categoriaParaGravar('Compras'), 'Compras');
eq(categoriaParaGravar('🎓 Cursos'), 'Cursos');
eq(categoriaParaGravar('🔄 Transferências'), '🔄 Transferências', 'limpar mudaria a conta: fica como veio');
eq(categoriaParaGravar('📦'), '📦');
eq(categoriaParaGravar(undefined), undefined);
eq(categoriaParaGravar(null), null);

// 4. Filtro: ancorado e com os símbolos do nome escapados
const q = { filter: (c, op, v) => [c, op, v], eq: (c, v) => [c, 'eq', v] };
const casa = (nome, cat) => { const [, , v] = filtrarCategoria(q, nome); return new RegExp(v.replace(/\[\^\[:alnum:\]\]/g, '[^\\p{L}\\p{N}]'), 'iu').test(cat); };
eq(casa('🛍️ Compras', 'Compras'), true); eq(casa('Compras', '🛍️ Compras'), true);
eq(casa('Compras', 'Minhas Compras'), false); eq(casa('Compras', 'Compras online'), false);
eq(casa('Casa (aluguel)', 'Casa (aluguel)'), true); eq(casa('A.B', 'AxB'), false);
eq(filtrarCategoria(q, '📦'), ['categoria', 'eq', '📦']);

// 5. Dedup da conta fixa no cron
const rec = { id: 'r1', categoria: '🏠 Moradia' };
eq(jaLancadoHoje([{ categoria: 'Moradia' }], rec), true, 'lançada à mão pelo zap: não lança de novo');
eq(jaLancadoHoje([{ categoria: '🏠 Moradia', recorrencia_id: 'r2' }], rec), true, 'texto igual: regra antiga');
eq(jaLancadoHoje([{ categoria: 'Moradia', recorrencia_id: 'r2' }], rec), false, 'outra conta fixa de mesmo valor não cala esta');
eq(jaLancadoHoje([{ categoria: 'Lazer' }], rec), false); eq(jaLancadoHoje(null, rec), false);
console.log(`porCategoria: ${n} verificações ok`);
