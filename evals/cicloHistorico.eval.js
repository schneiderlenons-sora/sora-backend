// =============================================================================
// EVAL — trocar o dia de fechamento/vencimento NÃO mexe nas faturas antigas
// (Arisson, dez/2026; migration 250, services/cicloFatura.js)
//
// Garante, em milhares de cartões e trocas sorteados:
//   1. SEM histórico (campo ausente, nulo, vazio ou lixo) a conta é a de antes.
//   2. Toda fatura que fechou até `ate` é IDÊNTICA à calculada com os dias
//      antigos (o pedido do Arisson).
//   3. Bem depois da troca, as faturas são as dos dias novos.
//   4. Os ciclos são contíguos (nenhum dia sem fatura ou em duas), a
//      competência só cresce e nenhuma fatura nova fecha antes do dia da troca.
//   5. Navegar (+1/-1), a fatura de um dia e a fatura atual concordam entre si.
//   6. O caso do Arisson, ao pé da letra.
//
// Rodar: node evals/cicloHistorico.eval.js   (npm run eval:ciclo-historico)
// =============================================================================
const fs = require('fs');
const path = require('path');
const C = require('../src/services/cicloFatura');

let ok = 0; const falhas = [];
const conf = (cond, msg) => { if (cond) ok++; else if (falhas.length < 40) falhas.push(msg); else falhas.length++; };
const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Gerador determinístico (mesma sequência a cada rodada).
let semente = 250;
const rnd = (n) => { semente = (semente * 1103515245 + 12345) % 2147483648; return semente % n; };
const dia = (k, d) => { const Y = Math.floor(k / 12), M0 = k % 12; const ul = new Date(Date.UTC(Y, M0 + 1, 0)).getUTCDate(); return `${Y}-${String(M0 + 1).padStart(2, '0')}-${String(Math.min(d, ul)).padStart(2, '0')}`; };
const maisDias = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const compDe = (k) => `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`;
const K0 = 2026 * 12;
// Dias que já repetiam o mês de vencimento SEM troca nenhuma (ex.: fecha 30,
// vence 31 → fevereiro e março vencem em março): defeito antigo, 7 cartões
// manuais em 585 (medido 26/12/2026). Lá a conta de antes já é incoerente, então
// "igual à de antes" não se compara — só as garantias 4 e 5.
const degenerado = (f, v) => { const s = new Set(); for (let m = 0; m < 48; m++) { const c = C.cicloPorFechamento(2025, m, f, v, {}).competencia; if (s.has(c)) return true; s.add(c); } return false; };

// ── 1. Sem histórico = a conta de antes ──────────────────────────────────────
for (let i = 0; i < 300; i++) {
  const base = { dia_fechamento: 1 + rnd(31), dia_vencimento: 1 + rnd(31), fechamento_dia_proxima: rnd(2) === 0 };
  const hoje = dia(K0 + rnd(24), 1 + rnd(31));
  const comp = compDe(K0 + rnd(24));
  for (const vazio of [null, [], 'lixo', [{ ate: 'x', fechamento: 5 }], [{ ate: '2026-01-05', fechamento: 0 }]]) {
    const c = { ...base, ciclos_anteriores: vazio };
    conf(C.competenciaAtual(c, hoje) === C.competenciaAtual(base, hoje), `sem histórico (${JSON.stringify(vazio)}): competenciaAtual mudou`);
    conf(igual(C.cicloPorCompetencia(c, comp), C.cicloPorCompetencia(base, comp)), `sem histórico: cicloPorCompetencia mudou ${comp}`);
    conf(C.competenciaVizinha(c, comp, 1) === C.competenciaVizinha(base, comp, 1), 'sem histórico: vizinha mudou');
    conf(C.competenciaDoDiaComHistorico(c, hoje) === undefined, 'sem histórico: competenciaDoDia devia ser undefined');
  }
}

// ── 2 a 5. Trocas sorteadas ──────────────────────────────────────────────────
let trocas = 0;
for (let i = 0; i < 1500; i++) {
  const antes = { dia_fechamento: 1 + rnd(31), dia_vencimento: 1 + rnd(31), fechamento_dia_proxima: rnd(3) === 0 };
  const novos = { dia_fechamento: 1 + rnd(31), dia_vencimento: rnd(4) === 0 ? undefined : 1 + rnd(31) };
  const kTroca = K0 + 3 + rnd(18);
  const hoje = dia(kTroca, 1 + rnd(31));
  let hist = C.historicoAoTrocar(antes, novos, hoje);
  const mudou = novos.dia_fechamento !== antes.dia_fechamento || (novos.dia_vencimento !== undefined && novos.dia_vencimento !== antes.dia_vencimento);
  conf(!!hist === mudou, `historicoAoTrocar devia ${mudou ? 'gravar' : 'ignorar'} ${JSON.stringify({ antes, novos })}`);
  if (!hist) continue;
  trocas++;
  const novo = { ...antes, dia_fechamento: novos.dia_fechamento, dia_vencimento: novos.dia_vencimento ?? antes.dia_vencimento, ciclos_anteriores: hist };
  const velho = { ...antes };
  const semHist = { ...novo, ciclos_anteriores: null };
  const r = hist[hist.length - 1];
  conf(r.ate < hoje && r.desde === hoje, `ate/desde errados ${JSON.stringify(r)} hoje ${hoje}`);

  // 2. passado intacto: toda fatura antiga que fechou até `ate`
  for (let k = kTroca - 14; k <= kTroca && !degenerado(antes.dia_fechamento, antes.dia_vencimento); k++) {
    const v = C.cicloPorCompetencia(velho, compDe(k));
    if (v.fim > r.ate) continue;
    const h = C.cicloPorCompetencia(novo, compDe(k));
    conf(igual(h, v), `passado mudou: troca ${hoje} ${JSON.stringify({ antes, novos })} comp ${compDe(k)} ${v.ini}..${v.fim} virou ${h.ini}..${h.fim}`);
  }

  // 3. futuro = dias novos, a partir de ~3 meses depois da troca
  for (let k = kTroca + 4; k <= kTroca + 10 && !degenerado(novo.dia_fechamento, novo.dia_vencimento); k++) {
    const comp = compDe(k);
    conf(igual(C.cicloPorCompetencia(novo, comp), C.cicloPorCompetencia(semHist, comp)), `futuro diferente dos dias novos: ${comp} ${JSON.stringify({ antes, novos, hoje })}`);
  }

  // 4. contíguos, competência crescente, nada novo fecha antes da troca
  const cs = C.ciclosComHistorico(novo, C.regimesDo(novo), kTroca - 6, kTroca + 6);
  for (let j = 1; j < cs.length; j++) {
    conf(cs[j].ini === cs[j - 1].fimExcl, `buraco/sobreposição ${cs[j - 1].fimExcl} → ${cs[j].ini} ${JSON.stringify({ antes, novos, hoje })}`);
    conf(cs[j].competencia > cs[j - 1].competencia, `competência repetida/voltando ${cs[j - 1].competencia} → ${cs[j].competencia}`);
    conf(cs[j].fim <= r.ate || cs[j].fim >= hoje, `fatura nova fechando antes da troca: ${cs[j].fim} (troca ${hoje})`);
    conf(cs[j].venc > cs[j].fim, `vencimento antes do fechamento ${cs[j].fim} ${cs[j].venc}`);
  }

  // 5. coerência entre as funções
  for (let j = 0; j < 6; j++) {
    const d = maisDias(hoje, rnd(200) - 100);
    const comp = C.competenciaDoDiaComHistorico(novo, d);
    const c = C.cicloPorCompetencia(novo, comp);
    conf(comp && d >= c.ini && d < c.fimExcl, `dia ${d} → ${comp} mas o ciclo é ${c.ini}..${c.fimExcl}`);
    if (comp) {
      const prox = C.competenciaVizinha(novo, comp, 1);
      conf(C.competenciaVizinha(novo, prox, -1) === comp, `vizinha ida/volta ${comp} → ${prox}`);
      conf(C.cicloPorCompetencia(novo, prox).ini === c.fimExcl, `próxima não começa onde esta termina ${comp}`);
    }
    const atual = C.competenciaAtual(novo, d);
    const ca = C.cicloPorCompetencia(novo, atual);
    const anterior = C.cicloPorCompetencia(novo, C.competenciaVizinha(novo, atual, -1));
    conf(ca.venc >= d && anterior.venc < d, `fatura atual em ${d}: ${atual} (vence ${ca.venc}, a anterior ${anterior.venc})`);
  }
}
conf(trocas > 1000, `poucas trocas sorteadas: ${trocas}`);

// ── 6. O caso do Arisson ─────────────────────────────────────────────────────
{
  const antes = { dia_fechamento: 25, dia_vencimento: 1 };
  const hist = C.historicoAoTrocar(antes, { dia_fechamento: 29, dia_vencimento: 5 }, '2026-12-26');
  conf(igual(hist, [{ ate: '2026-12-25', desde: '2026-12-26', fechamento: 25, vencimento: 1 }]), `Arisson: histórico ${JSON.stringify(hist)}`);
  const c = { dia_fechamento: 29, dia_vencimento: 5, ciclos_anteriores: hist };
  const f = (comp) => { const x = C.cicloPorCompetencia(c, comp); return `${x.ini}|${x.fim}|${x.venc}`; };
  conf(f('2026-12') === '2026-10-26|2026-11-25|2026-12-01', `Arisson dez: ${f('2026-12')}`);
  conf(f('2027-01') === '2026-11-26|2026-12-25|2027-01-01', `Arisson jan (a atual, fechou 25/12, vence 01/01): ${f('2027-01')}`);
  conf(f('2027-02') === '2026-12-26|2027-01-29|2027-02-05', `Arisson fev (fecha 29/01, vence 05/02): ${f('2027-02')}`);
  conf(f('2027-03') === '2027-01-30|2027-02-28|2027-03-05', `Arisson mar: ${f('2027-03')}`);
  conf(C.competenciaAtual(c, '2026-12-26') === '2027-01', 'Arisson: atual em 26/12');
  conf(C.competenciaAtual(c, '2027-01-02') === '2027-02', 'Arisson: atual em 02/01');
  // Troca de novo antes de fechar a 1ª fatura nova: só a data da troca anda.
  const h2 = C.historicoAoTrocar(c, { dia_fechamento: 10 }, '2027-01-05');
  conf(igual(h2, [{ ate: '2026-12-25', desde: '2027-01-05', fechamento: 25, vencimento: 1 }]), `troca dupla: ${JSON.stringify(h2)}`);
  // Mesmos dias / virar mês-calendário: nada a guardar.
  conf(C.historicoAoTrocar(antes, { dia_fechamento: 25, dia_vencimento: 1 }, '2026-12-26') === undefined, 'mesmos dias não grava');
  conf(C.historicoAoTrocar(antes, { dia_fechamento: null }, '2026-12-26') === undefined, 'sem fechamento não grava');
  conf(C.historicoAoTrocar({ dia_vencimento: 5 }, { dia_fechamento: 10 }, '2026-12-26') === undefined, 'cartão que era mês-calendário não grava');
  // Texto JSON (como pode vir do banco) vale igual.
  conf(f('2027-02') === (() => { const x = C.cicloPorCompetencia({ ...c, ciclos_anteriores: JSON.stringify(hist) }, '2027-02'); return `${x.ini}|${x.fim}|${x.venc}`; })(), 'histórico em texto JSON');
}

// ── 7. Ligações: a rota grava, só em cartão manual e com a coluna ───────────
{
  const rota = fs.readFileSync(path.join(__dirname, '../src/routes/wallets.js'), 'utf8');
  conf(/historicoAoTrocar\(atual/.test(rota), 'rota PUT /wallets/:id não chama historicoAoTrocar');
  conf(/!atual\.of_conta_id[\s\S]{0,120}hasOwnProperty\.call\(atual, 'ciclos_anteriores'\)/.test(rota), 'rota sem as guardas (manual + coluna)');
  const div = fs.readFileSync(path.join(__dirname, '../src/services/divisoesLista.js'), 'utf8');
  conf(/competenciaDoDiaComHistorico/.test(div), 'divisoesLista não olha o histórico');
}

console.log(`cicloHistorico: ${ok} ok, ${falhas.length} falha(s) (${trocas} trocas sorteadas)`);
for (const f of falhas.slice(0, 40)) console.log('  ✗', f);
process.exit(falhas.length ? 1 : 0);
