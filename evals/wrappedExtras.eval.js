// =============================================================================
// SORA WRAPPED — os números "de história" (services/wrappedExtras.js).
//
//   §1 ritmo: dia a dia no mês, mês a mês no ano, pico com a data certa;
//      lançamento fora do mês não entra;
//   §2 dia da semana: o de maior soma, com a fatia; com pouco dado, nada;
//   §3 favorito: pela CONTAGEM (não pela soma), grafias juntas, genérica fora,
//      menos de 3 idas não vale;
//   §4 calendário e maior sequência: datas distintas, virada de mês conta.
//
// Rodar: node evals/wrappedExtras.eval.js
// =============================================================================
const X = require('../src/services/wrappedExtras');

const falhas = [];
let total = 0;
const ok = (c, msg) => { total += 1; if (!c) falhas.push(msg); };

// ── §1 RITMO ─────────────────────────────────────────────────────────────────
{
  const P = { anual: false, inicio: '2026-11-01', fim: '2026-12-01' };
  const r = X.ritmo([
    { data: '2026-11-05', valor: 100 },
    { data: '2026-11-05T14:00:00', valor: 50.5 },
    { data: '2026-11-30', valor: 20 },
    { data: '2026-12-01', valor: 999 }, // fora do mês
  ], P);
  ok(r.serie.length === 30, `§1 novembro tem 30 dias (veio ${r.serie.length})`);
  ok(r.serie[4].total === 150.5, `§1 dia 5 soma 150,50 (veio ${r.serie[4].total})`);
  ok(r.serie[29].total === 20, '§1 dia 30 soma 20');
  ok(r.pico && r.pico.data === '2026-11-05' && r.pico.total === 150.5, `§1 pico no dia 5 (veio ${JSON.stringify(r.pico)})`);
  ok(!r.serie.some((s) => s.total === 999), '§1 lançamento de dezembro não entra em novembro');

  const fev = X.ritmo([], { anual: false, inicio: '2028-02-01', fim: '2028-03-01' });
  ok(fev.serie.length === 29, '§1 fevereiro bissexto tem 29 dias');
  ok(fev.pico === null, '§1 sem gasto, sem pico');

  const ano = X.ritmo([
    { data: '2026-01-10', valor: 10 }, { data: '2026-03-02', valor: 300 }, { data: '2026-03-20', valor: 1 },
  ], { anual: true, inicio: '2026-01-01', fim: '2027-01-01' });
  ok(ano.serie.length === 12 && ano.serie[2].total === 301, '§1 ano: março soma 301');
  ok(ano.pico.rotulo === 'mar' && ano.pico.data === undefined, '§1 ano: pico em março, sem data de dia');
}

// ── §2 DIA DA SEMANA ─────────────────────────────────────────────────────────
{
  // 2026-11-06 e 2026-11-13 são sextas.
  const linhas = [
    { data: '2026-11-02', valor: 10 }, { data: '2026-11-03', valor: 10 }, { data: '2026-11-04', valor: 10 },
    { data: '2026-11-05', valor: 10 }, { data: '2026-11-06', valor: 200 }, { data: '2026-11-09', valor: 10 },
    { data: '2026-11-10', valor: 10 }, { data: '2026-11-13', valor: 140 },
  ];
  const d = X.diaDaSemana(linhas);
  ok(d && d.dia === 'sexta-feira', `§2 sexta é o dia (veio ${d && d.dia})`);
  ok(d && d.pct === 85, `§2 fatia de 85% (veio ${d && d.pct})`);
  ok(X.diaDaSemana(linhas.slice(0, 5)) === null, '§2 com menos de 8 dias, nada');
  ok(X.diaDaSemana([]) === null, '§2 vazio, nada');
}

// ── §3 FAVORITO ──────────────────────────────────────────────────────────────
{
  const linhas = [
    { categoria: 'Aluguel', valor: 2000 },                       // maior soma, 1 vez
    { categoria: 'iFood', valor: 40 }, { categoria: '🍔 iFood', valor: 35 },
    { categoria: 'ifood', valor: 50 }, { categoria: 'iFood', valor: 30 },
    { categoria: 'Outros', valor: 5 }, { categoria: 'Outros', valor: 5 },
    { categoria: 'Outros', valor: 5 }, { categoria: 'Outros', valor: 5 }, { categoria: 'Outros', valor: 5 },
    { categoria: 'Uber', valor: 20 }, { categoria: 'Uber', valor: 20 }, { categoria: 'Uber', valor: 20 },
  ];
  const f = X.favorito(linhas);
  ok(f && f.categoria === 'iFood', `§3 iFood é o favorito, juntando as grafias (veio ${f && f.categoria})`);
  ok(f && f.vezes === 4 && f.total === 155, `§3 4 vezes, R$ 155 (veio ${f && f.vezes}/${f && f.total})`);
  ok(X.favorito([{ categoria: 'Uber', valor: 1 }, { categoria: 'Uber', valor: 1 }]) === null, '§3 menos de 3 idas não vale');
  ok(X.favorito([{ categoria: 'Outros', valor: 1 }, { categoria: 'Outros', valor: 1 }, { categoria: 'Outros', valor: 1 }]) === null, '§3 "Outros" não é favorito');
}

// ── §4 CALENDÁRIO E SEQUÊNCIA ────────────────────────────────────────────────
{
  const datas = ['2026-11-30', '2026-12-01', '2026-12-01T10:00:00', '2026-12-02', '2026-12-05', 'lixo'];
  const c = X.calendario(datas);
  ok(c.length === 4 && c[0] === '2026-11-30' && c[3] === '2026-12-05', `§4 datas distintas e ordenadas (veio ${c.join(',')})`);
  ok(X.maiorSequencia(datas) === 3, `§4 sequência de 3 atravessando o mês (veio ${X.maiorSequencia(datas)})`);
  ok(X.maiorSequencia(new Set(['2026-03-07', '2026-03-08', '2026-03-09'])) === 3, '§4 aceita Set e cruza o horário de verão antigo');
  ok(X.maiorSequencia([]) === 0, '§4 vazio dá 0');
}

if (falhas.length) {
  console.log(`❌ wrappedExtras: ${falhas.length} de ${total} falharam`);
  for (const f of falhas) console.log('   - ' + f);
  process.exit(1);
}
console.log(`✅ wrappedExtras: ${total} verificações ok`);
