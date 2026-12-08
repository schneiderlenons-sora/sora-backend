// EVAL — emoções × sintomas (services/bemEstar.js). Rodar: node evals/bemEstar.eval.js
const B = require('../src/services/bemEstar');
const { somarDias } = require('../src/services/pesoRegistro');
const hoje = '2026-12-07', d = (n) => somarDias(hoje, -n);
let total = 0; const falhas = [];
const ok = (c, t, x) => { total++; if (!c) falhas.push(`${t} ${x === undefined ? '' : JSON.stringify(x)}`); };
const eq = (a, b, t) => ok(JSON.stringify(a) === JSON.stringify(b), t, { veio: a, era: b });
let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

// ── Entrada ──
eq(B.limparEmocoes(undefined), undefined, 'não veio = não mexe');
eq(B.limparEmocoes(null), null, 'null = não respondeu');
eq(B.limparEmocoes([]), [], '[] = nenhuma');
eq(B.limparEmocoes(['Irritação', 'x', 'Irritação', 'Alegria']), ['Alegria', 'Irritação'], 'só da lista, sem repetir');

// ── Fisher (valores conhecidos) ──
ok(Math.abs(B.fisher(3, 1, 1, 3) - 0.242857) < 1e-5, 'chá da senhora 3/4', B.fisher(3, 1, 1, 3));
ok(Math.abs(B.fisher(4, 0, 0, 4) - 0.0142857) < 1e-6, 'chá da senhora 4/4', B.fisher(4, 0, 0, 4));

// ── O caso do pedido: irritação × dor de cabeça ──
const irr = [2, 3, 9, 16, 17, 23, 30, 37, 44], cab = [2, 3, 9, 16, 23, 30, 37, 12, 40];
const reg = (n, f = () => ({})) => Array.from({ length: n }, (_, i) => ({ data: d(i), humor: 4, emocoes: irr.includes(i) ? ['Irritação'] : ['Calma'], ...f(i) }));
const dor = cab.map((i) => ({ data: d(i), nome: i % 2 ? 'Enxaqueca' : 'Dor de cabeça' }));
let r = B.analisar({ registros: reg(50), sintomas: dor, premium: true, hoje });
eq(r.padroes.map(({ tipo, a, b, juntos, dias_a, sem, dias_sem, quem }) => [tipo, a, b, juntos, dias_a, sem, dias_sem, quem]), [['emocao', 'Irritação', 'Dor de cabeça', 7, 9, 2, 41, 'clínico geral ou neurologista']], 'acha irritação × dor de cabeça e junta enxaqueca');
ok(!('p' in r.padroes[0]), 'não expõe número estatístico');
eq(B.analisar({ registros: reg(50), sintomas: dor, premium: false, hoje }).padroes, [], 'sem Premium não cruza');
eq(B.analisar({ registros: reg(50), sintomas: dor, premium: false, hoje }).sintomas, [], 'sem Premium não lê sintoma');
eq(B.analisar({ registros: reg(13), sintomas: dor, premium: true, hoje }).padroes, [], '13 dias ainda não conclui');
eq(B.analisar({ registros: reg(50, () => ({ emocoes: null })), sintomas: dor, premium: true, hoje }).completos, 0, 'humor de um toque não conta como completo');

// Uma gripe: 6 dias seguidos com tudo junto é UMA época, não um padrão.
r = B.analisar({ registros: Array.from({ length: 40 }, (_, i) => ({ data: d(i), humor: 3, emocoes: i >= 10 && i < 16 ? ['Desânimo'] : [] })), sintomas: [{ data: d(15), nome: 'Febre', duracao_min: 6 * 1440 }], premium: true, hoje });
eq(r.padroes, [], 'uma doença só não vira padrão');
eq(r.sintomas[0].dias.length, 6, 'sintoma de 6 dias conta 6 dias');

// Sono curto × ansiedade
r = B.analisar({ registros: Array.from({ length: 45 }, (_, i) => ({ data: d(i), humor: 3, sono_horas: i % 5 === 0 ? 4.5 : 7.5, emocoes: i % 5 === 0 && i !== 10 ? ['Ansiedade'] : [] })), premium: true, hoje });
eq([r.padroes[0]?.tipo, r.padroes[0]?.b, r.padroes[0]?.quem], ['sono', 'Ansiedade', 'psicólogo ou clínico geral'], 'dormir pouco × ansiedade');

// ── Acaso: quantas pessoas SEM relação nenhuma ganhariam um padrão? ──
function acaso(grude) {
  let com = 0; const N = 400;
  for (let k = 0; k < N; k++) {
    // `grude` = chance de o estado de ontem continuar hoje (humor e doença vêm em blocos).
    const serie = (p) => { let x = rnd() < p; return Array.from({ length: 90 }, () => (x = rnd() < grude ? x : rnd() < p)); };
    const em = B.DIFICEIS.map((e) => [e, serie(0.1 + rnd() * 0.25)]), si = ['Dor de cabeça', 'Enjoo', 'Dor nas costas', 'Tontura', 'Insônia', 'Azia'].map((s) => [s, serie(0.05 + rnd() * 0.15)]);
    const registros = Array.from({ length: 90 }, (_, i) => ({ data: d(i), humor: 3, sono_horas: 5 + rnd() * 4, emocoes: em.filter(([, s]) => s[i]).map(([e]) => e) }));
    const sintomas = si.flatMap(([nome, s]) => s.flatMap((v, i) => (v ? [{ data: d(i), nome }] : [])));
    if (B.analisar({ registros, sintomas, premium: true, hoje }).padroes.length) com++;
  }
  return com / N;
}
const solto = acaso(0), blocos = acaso(0.4);
console.log(`   padrão falso por acaso: ${(solto * 100).toFixed(1)}% das pessoas (dias soltos), ${(blocos * 100).toFixed(1)}% (em blocos)`);
ok(solto <= 0.05, 'acaso com dias soltos até 5%', solto);
ok(blocos <= 0.12, 'acaso em blocos até 12%', blocos);
// E quando a relação existe de verdade (60% × 10%), ele acha?
let achou = 0;
for (let k = 0; k < 200; k++) {
  const registros = [], sintomas = [];
  for (let i = 0; i < 90; i++) { const x = rnd() < 0.2; registros.push({ data: d(i), humor: 3, emocoes: [...(x ? ['Irritação'] : []), ...(rnd() < 0.2 ? ['Estresse'] : [])] }); if (rnd() < (x ? 0.6 : 0.1)) sintomas.push({ data: d(i), nome: 'Dor de cabeça' }); }
  if (B.analisar({ registros, sintomas, premium: true, hoje }).padroes.some((p) => p.a === 'Irritação')) achou++;
}
console.log(`   relação verdadeira encontrada em ${achou / 2}% das pessoas (90 dias)`);
ok(achou >= 160, 'acha a relação verdadeira em 80%', achou);

// ── Alertas ──
const al = (registros, sintomas = [], premium = true) => B.analisar({ registros, sintomas, premium, hoje }).alertas.map((a) => a.id);
const hum = (n, f) => Array.from({ length: n }, (_, i) => ({ data: d(i), emocoes: null, humor: 4, ...f(i) }));
eq(al(hum(14, (i) => ({ humor: i < 8 ? 2 : 4 }))), ['baixo'], '8 de 14 dias ruins');
eq(al(hum(14, (i) => ({ humor: i < 7 ? 2 : 4 }))), [], '7 de 14 não alerta');
eq(al(hum(9, () => ({ humor: 1 }))), [], 'com 9 registros não conclui');
eq(al(hum(14, (i) => ({ emocoes: i < 9 ? ['Ansiedade'] : [] })), [], false), ['tenso'], 'sinal de humor vale em qualquer plano');
ok(B.analisar({ registros: hum(14, () => ({ humor: 1 })), hoje }).alertas[0].apoio, 'dias difíceis mostram apoio');
const s = (n, f = () => ({})) => Array.from({ length: n }, (_, i) => ({ data: d(i * 2), nome: 'Dor de cabeça', ...f(i) }));
eq(al([], s(8)), ['freq-dor de cabeca'], '8 dias em 30'); eq(al([], s(7)), [], '7 dias em 30');
eq(al([], s(10, () => ({ remedio: 'Dipirona' }))), ['remedio'], 'remédio em 10 dias');
eq(al([], [{ data: d(60), nome: 'Tosse', em_curso: true }]), [], 'em curso esquecido não pinta o mês');
eq(B.analisar({ registros: [{ data: d(0), humor: 4, emocoes: ['Alegria'] }, { data: d(0), humor: 2, emocoes: ['Estresse'] }], hoje }).emocoes.map((e) => e.nome), ['Alegria', 'Estresse'], 'dois grupos no mesmo dia: junta');
eq(B.analisar({ cicloDias: [{ data: d(1), sintomas: ['Intestino solto'], dor: 3 }], premium: true, hoje }).sintomas.map((x) => x.nome), ['Cólica', 'Diarreia'], 'sintomas do ciclo entram');

// ── Sincronizar com o diário (banco de mentira) ──
(async () => {
  let T = [{ id: 1, user_id: 'u', data: hoje, nome: 'Crise de asma', origem: null }, { id: 2, user_id: 'u', data: hoje, nome: 'Enjoo', origem: 'humor' }, { id: 3, user_id: 'z', data: hoje, nome: 'Tosse', origem: 'humor' }];
  const db = { from: () => { let f = [], op = 'sel'; const q = { select: () => q, eq: (c, v) => (f.push((r) => r[c] === v), q), in: (c, v) => (f.push((r) => v.includes(r[c])), q), insert: (l) => { T.push(...l.map((x, i) => ({ id: 100 + i, ...x }))); return { error: null }; }, delete: () => ((op = 'del'), q), then: (k) => { const r = T.filter((x) => f.every((g) => g(x))); if (op === 'del') T = T.filter((x) => !r.includes(x)); k({ data: r, error: null }); } }; return q; } };
  const nomes = () => T.map((x) => x.nome);
  await B.sincronizarSintomas(db, 'u', hoje, ['crise de asma', 'Dor de cabeça']);
  eq(nomes(), ['Crise de asma', 'Tosse', 'Dor de cabeça'], 'tira só o que veio do humor, não repete, não toca em outra pessoa');
  await B.sincronizarSintomas(db, 'u', hoje, ['dor de cabeca', 'Dor de cabeça']); eq(T.length, 3, 'salvar de novo não duplica');
  await B.sincronizarSintomas(db, 'u', hoje, []); eq(nomes(), ['Crise de asma', 'Tosse'], 'desmarcar tudo mantém o detalhado');
  console.log(falhas.length ? `❌ ${falhas.length} de ${total}\n\n${falhas.map((f) => '  ✗ ' + f).join('\n')}` : `✅ ${total} verificações`);
  process.exit(falhas.length ? 1 : 0);
})();
