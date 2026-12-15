// =============================================================================
// EVAL — compras parceladas do cartão (pedido do Heraldo, 14/12/2026).
//
// 1. Nome da compra sem o marcador da parcela.
// 2. Agrupamento: uma compra por grupo; compras IGUAIS no mesmo grupo viram
//    compras separadas (122 grupos assim na base, medido em 15/12/2026).
// 3. Falta pagar, parcela k de N, termina em, antecipadas.
// 4. Parcelas que só o banco conhece (of_parcelas_previstas).
// 5. Invariante: a soma das compras é a soma dos meses e a soma das linhas.
//
// Rodar:  npm run eval:compras-parceladas
// =============================================================================
const { agruparCompras, nomeDaCompra } = require('../src/services/comprasParceladas');

const falhas = [];
const ok = (c, m) => { if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`);
const cent = (v) => Math.round(v * 100) / 100;
const p = (id, comp, num, total, valor, extra = {}) => ({ id, competencia: comp, parcela_num: num, parcela_total: total, valor, observacao: extra.obs || 'LOJA X', parcela_grupo: 'g' in extra ? extra.g : 'G1', antecipada: !!extra.ant });

console.log('── 1. nome da compra ──');
eq(nomeDaCompra('RAIA DROGASIL SA  03/03'), 'RAIA DROGASIL SA', 'marcador NN/NN no fim');
eq(nomeDaCompra('MP *DEYSEBEATRPARC04/12'), 'MP *DEYSEBEATR', 'marcador PARCNN/NN colado');
eq(nomeDaCompra('Geladeira - parcela 2 de 10'), 'Geladeira', 'parcela N de M');
eq(nomeDaCompra('Notebook (3/12)'.replace(/[()]/g, '')), 'Notebook', 'N/M sem parênteses');
eq(nomeDaCompra('LOJASPLENITUD PARC 05/06 BRASIL'), 'LOJASPLENITUD', 'Banco do Brasil: marcador no meio');
eq(nomeDaCompra('PARCO MARIA 02/05'), 'PARCO MARIA', 'nome que começa com PARC não some');
eq(nomeDaCompra('Netflix'), 'Netflix', 'sem marcador fica igual');
eq(nomeDaCompra('10/10'), '10/10', 'só marcador: não fica vazio');
eq(nomeDaCompra(''), 'Compra parcelada', 'vazio');

console.log('── 2. agrupamento ──');
{
  const r = agruparCompras({
    parcelas: [
      p(1, '2027-01', 3, 5, 100), p(2, '2027-02', 4, 5, 100), p(3, '2027-03', 5, 5, 100),
      p(4, '2027-01', 1, 2, 50, { g: 'G2', obs: 'TENIS 01/02' }), p(5, '2027-02', 2, 2, 50, { g: 'G2', obs: 'TENIS 02/02' }),
    ],
    previstas: [],
  });
  eq(r.compras.length, 2, 'dois grupos → duas compras');
  const g1 = r.compras.find((c) => c.nome === 'LOJA X');
  eq([g1.restante, g1.restantes, g1.pagas, g1.parcelas_total, g1.termina, g1.completa], [300, 3, 2, 5, '2027-03', true], 'LOJA X: falta 300 em 3, pagas 2 de 5');
  eq(g1.proxima, { num: 3, competencia: '2027-01', valor: 100 }, 'próxima parcela');
  const g2 = r.compras.find((c) => c.nome === 'TENIS');
  eq([g2.restante, g2.termina], [100, '2027-02'], 'TENIS sem o marcador e somado');
  eq(r.compras[0].nome, 'TENIS', 'a que termina antes vem primeiro');
  eq(r.porCompetencia, [
    { competencia: '2027-01', total: 150, parcelas: 2 },
    { competencia: '2027-02', total: 150, parcelas: 2 },
    { competencia: '2027-03', total: 100, parcelas: 1 },
  ], 'comprometido por mês');
  eq(r.total, 400, 'total a pagar');
}

{
  // Duas compras IGUAIS no mesmo dia (mesmo parcela_grupo): 2× "SHEIN 6x".
  const linhas = [];
  let id = 1;
  for (let vez = 0; vez < 2; vez++) for (let n = 4; n <= 6; n++) linhas.push(p(id++, `2027-0${n - 3}`, n, 6, 29.4, { g: 'SHEIN', obs: 'BRS*SHEINCOM' }));
  const r = agruparCompras({ parcelas: linhas, previstas: [] });
  eq(r.compras.length, 2, 'compras iguais no mesmo grupo: duas compras, não uma de 6 parcelas por mês');
  eq(r.compras.map((c) => [c.restantes, c.restante, c.termina]), [[3, 88.2, '2027-03'], [3, 88.2, '2027-03']], 'cada uma com 3 parcelas');
  eq(r.porCompetencia.map((m) => m.total), [58.8, 58.8, 58.8], 'o mês soma as duas');
}

{
  // Repetição desigual (RAIA 1/3 ×1, 2/3 ×2, 3/3 ×2): uma compra tem 3, a outra 2.
  const r = agruparCompras({
    parcelas: [
      p(1, '2027-01', 1, 3, 20, { g: 'R' }), p(2, '2027-02', 2, 3, 20, { g: 'R' }), p(3, '2027-02', 2, 3, 20, { g: 'R' }),
      p(4, '2027-03', 3, 3, 20, { g: 'R' }), p(5, '2027-03', 3, 3, 20, { g: 'R' }),
    ],
    previstas: [],
  });
  eq(r.compras.map((c) => c.parcelas.length).sort(), [2, 3], 'repetição desigual: 3 + 2');
  eq(r.total, 100, 'nada se perde');
  for (const c of r.compras) eq(new Set(c.parcelas.map((x) => x.num)).size, c.parcelas.length, 'nenhuma compra com número repetido');
}

{
  // Linha sem parcela_grupo (antiga/manual): agrupa por nome + total + valor.
  const r = agruparCompras({
    parcelas: [
      p(1, '2027-01', 2, 3, 70, { g: null, obs: 'Sofá 2/3' }), p(2, '2027-02', 3, 3, 70, { g: null, obs: 'Sofá 3/3' }),
      p(3, '2027-01', 2, 3, 70, { g: null, obs: 'Mesa 2/3' }),
    ],
    previstas: [],
  });
  eq(r.compras.map((c) => c.nome).sort(), ['Mesa', 'Sofá'], 'sem grupo: separa pelo nome');
  eq(r.compras.find((c) => c.nome === 'Sofá').restante, 140, 'Sofá junta as duas');
}

console.log('── 3. antecipadas ──');
{
  const r = agruparCompras({
    parcelas: [p(1, '2027-01', 3, 5, 100), p(2, '2027-02', 4, 5, 100, { ant: true }), p(3, '2027-03', 5, 5, 100, { ant: true })],
    previstas: [],
  });
  const c = r.compras[0];
  eq([c.restante, c.restantes, c.antecipadas], [100, 1, 2], 'antecipada não entra no falta pagar');
  eq(r.porCompetencia.map((m) => m.competencia), ['2027-01'], 'nem no comprometido do mês');
  eq(r.total, 100, 'total sem as antecipadas');
  eq(c.termina, '2027-03', 'termina segue a última parcela da compra');
}

console.log('── 4. previstas do banco ──');
{
  const r = agruparCompras({
    parcelas: [p(1, '2027-01', 2, 4, 25)],
    previstas: [
      { competencia: '2027-02', descricao: 'CELULAR 05/10', valor: 150, parcela_num: 5, parcela_total: 10, assinatura: 'A1' },
      { competencia: '2027-03', descricao: 'CELULAR 06/10', valor: 150, parcela_num: 6, parcela_total: 10, assinatura: 'A1' },
      { competencia: 'lixo', descricao: 'X', valor: 1, parcela_num: 1, parcela_total: 2, assinatura: 'A2' },
    ],
  });
  const cel = r.compras.find((c) => c.nome === 'CELULAR');
  eq([cel.restante, cel.prevista, cel.completa, cel.pagas], [300, true, false, 4], 'prevista: falta 300, ainda incompleta (vai até 10)');
  eq(r.compras.length, 2, 'competência inválida é ignorada');
  eq(r.total, 325, 'total junta lançadas e previstas');
}

console.log('── 4b. lançada + prevista são a MESMA compra ──');
{
  const prev = (o = {}) => [8, 9, 10].map((num, i) => ({ competencia: o.mes ? o.mes[i] : `2027-0${i + 2}`, descricao: o.d || 'AMAZON BR', valor: o.v || 48.01, parcela_num: num, parcela_total: o.t || 10, assinatura: o.a || 'S1' }));
  const tx = p(1, '2027-01', 7, 10, 48, { g: 'AM', obs: 'AMAZON BR 7/10' });
  const r = agruparCompras({ parcelas: [tx], previstas: prev() });
  eq([r.compras.length, r.compras[0].restantes, r.compras[0].restante, r.compras[0].completa, r.compras[0].feitas, r.compras[0].prevista], [1, 4, 192.03, true, 6, false], 'uma compra só: 7/10 lançada + 8 a 10 previstas');
  eq(agruparCompras({ parcelas: [tx], previstas: prev({ d: 'HAVAN LOJAS' }) }).compras.length, 2, 'nome diferente: não junta');
  eq(agruparCompras({ parcelas: [tx], previstas: prev({ v: 60 }) }).compras.length, 2, 'valor diferente: não junta');
  eq(agruparCompras({ parcelas: [tx], previstas: prev({ t: 12 }) }).compras.length, 2, 'total diferente: não junta');
  eq(agruparCompras({ parcelas: [tx], previstas: prev({ mes: ['2027-03', '2027-04', '2027-05'] }) }).compras.length, 2, 'fora da sequência: não junta');
  const dois = agruparCompras({ parcelas: [tx, p(2, '2027-01', 7, 10, 48.6, { g: 'AM2', obs: 'AMAZON BR 7/10' })], previstas: [...prev(), ...prev({ a: 'S2', v: 48.6 })] });
  eq(dois.compras.map((c) => c.restantes), [4, 4], 'duas compras parecidas: cada prevista vai pra sua');
  eq(dois.total, 386.43, 'e a soma continua a das linhas');
  // Itaú: cada parcela com a sua data → um grupo por parcela.
  const itau = (obs, g, v = 29.9) => [1, 2, 3, 4].map((x) => p(g + x, `2027-0${x}`, x + 2, 6, v, { g: g + x, obs }));
  const it = agruparCompras({ parcelas: itau('ASAAS *Trilh', 'I'), previstas: [] });
  eq([it.compras.length, it.compras[0].restantes, it.compras[0].feitas], [1, 4, 2], 'um grupo por parcela vira UMA compra');
  eq(agruparCompras({ parcelas: [...itau('ASAAS *Trilh', 'I'), ...itau('ASAAS *Trilh', 'J')], previstas: [] }).compras.map((c) => c.restantes), [4, 4], 'duas compras iguais fragmentadas: duas');
  eq(agruparCompras({ parcelas: [...itau('ASAAS *Trilh', 'I'), ...itau('ASAAS *Trilh', 'J', 31)], previstas: [] }).compras.map((c) => c.restante), [124, 119.6], 'valores diferentes não se misturam');
  // Antecipada no MEIO: nunca mais "feitas" do que o total.
  const ant = agruparCompras({ parcelas: [2, 3, 4, 5].map((n) => p(n, `2027-0${n}`, n, 5, 10, { ant: n < 5 })), previstas: [] }).compras[0];
  eq([ant.proxima.num, ant.antecipadas, ant.feitas, ant.restantes], [5, 3, 4, 1], 'antecipou 2 a 4: feitas 4 de 5, não 7');
}

console.log('── 5. invariante em dados aleatórios ──');
{
  let semente = 7;
  const rnd = () => { semente = (semente * 1103515245 + 12345) % 2147483648; return semente / 2147483648; };
  for (let caso = 0; caso < 400; caso++) {
    const parcelas = [];
    let id = 1;
    const nGrupos = 1 + Math.floor(rnd() * 6);
    for (let g = 0; g < nGrupos; g++) {
      const total = 2 + Math.floor(rnd() * 11);
      const vezes = 1 + Math.floor(rnd() * 3);
      const ini = 1 + Math.floor(rnd() * total);
      const valor = cent(5 + rnd() * 400);
      for (let v = 0; v < vezes; v++) {
        for (let n = ini; n <= total; n++) {
          if (rnd() < 0.08) continue; // buraco
          const mes = n - ini;
          const comp = `${2027 + Math.floor(mes / 12)}-${String((mes % 12) + 1).padStart(2, '0')}`;
          parcelas.push(p(id++, comp, n, total, valor, { g: `G${g}`, ant: rnd() < 0.05 }));
        }
      }
    }
    const r = agruparCompras({ parcelas, previstas: [] });
    const somaLinhas = cent(parcelas.filter((x) => !x.antecipada).reduce((s, x) => s + x.valor, 0));
    ok(Math.abs(r.total - somaLinhas) < 0.01, `caso ${caso}: total ${r.total} ≠ soma das linhas ${somaLinhas}`);
    ok(Math.abs(cent(r.porCompetencia.reduce((s, m) => s + m.total, 0)) - r.total) < 0.01, `caso ${caso}: meses ≠ compras`);
    const ids = r.compras.flatMap((c) => c.parcelas.map((x) => x.id));
    ok(ids.length === parcelas.length && new Set(ids).size === ids.length, `caso ${caso}: linha perdida ou em dobro`);
    for (const c of r.compras) {
      ok(c.feitas == null || (c.feitas >= 0 && c.feitas + c.restantes <= c.parcelas_total), `caso ${caso}: feitas + a pagar passa do total`);
      ok(new Set(c.parcelas.map((x) => x.num)).size === c.parcelas.length, `caso ${caso}: número repetido numa compra`);
      ok(new Set(c.parcelas.map((x) => x.competencia)).size === c.parcelas.length, `caso ${caso}: mês repetido numa compra`);
    }
  }
}

console.log('');
if (falhas.length) {
  console.error(`✗ ${falhas.length} falha(s):`);
  falhas.slice(0, 30).forEach((f) => console.error('  ·', f));
  process.exit(1);
}
console.log('✓ compras parceladas: todos os casos passaram');
