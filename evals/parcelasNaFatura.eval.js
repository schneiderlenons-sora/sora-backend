// =============================================================================
// EVAL — trocar o fechamento não junta duas parcelas na mesma fatura
// (Arisson, 28/12/2026; services/parcelasNaFatura.js)
//
//   1. Sem troca de dias, nada se move (inclusive séries que pulam fatura).
//   2. Com troca, cada parcela fica à MESMA distância em faturas da de
//      referência que tinha antes; fatura fechada e a referência não mudam;
//      só o dia muda (a hora fica).
//   3. O caso do Arisson ao pé da letra.
// Rodar: node evals/parcelasNaFatura.eval.js   (npm run eval:parcelas-na-fatura)
// =============================================================================
const fs = require('fs');
const path = require('path');
const C = require('../src/services/cicloFatura');
const PF = require('../src/services/parcelasNaFatura');

let ok = 0; const falhas = [];
const conf = (c, m) => { if (c) ok++; else { if (falhas.length < 30) falhas.push(m); else falhas.length++; } };

let s = 1228;
const rnd = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return s % n; };
const p2 = (n) => String(n).padStart(2, '0');
const somaMeses = (dia, n) => { const [Y, M, D] = dia.split('-').map(Number); const d = new Date(Date.UTC(Y, M - 1 + n, D, 12)); return d.toISOString().slice(0, 10); };
const aplica = (linhas, plano) => linhas.map((t) => { const m = plano.find((x) => x.id === t.id); return m ? { ...t, data: m.para } : t; });

// Série como a Sora grava: parcela N = compra + (N−1) meses (dia ≤ 28, sem estouro).
function serie(grupo, compra, total, pulo = 0) {
  return Array.from({ length: total }, (_, i) => ({
    id: `${grupo}-${i + 1}`, parcela_grupo: grupo, parcela_num: i + 1, parcela_total: total,
    data: `${somaMeses(compra, i === 0 ? 0 : i + pulo)}T12:00:00+00:00`,
  }));
}

// Dias que já repetiam o mês de vencimento antes da troca (fecha 28–30, vence
// logo depois): lá duas parcelas já dividiam uma fatura, e a regra preserva a
// distância de antes. Defeito antigo (cicloHistorico.eval.js) — fora da conta
// de "uma por fatura"; a distância é conferida mesmo assim.
const degenerado = (f, v) => { const vis = new Set(); for (let m = 0; m < 48; m++) { const c = C.cicloPorFechamento(2025, m, f, v, {}).competencia; if (vis.has(c)) return true; vis.add(c); } return false; };

// ── 1 e 2. Cartões e trocas sorteados ───────────────────────────────────────
let trocas = 0, movidas = 0;
for (let i = 0; i < 800; i++) {
  const antes = { id: 'w', nome: 'Cartão', dia_fechamento: 1 + rnd(31), dia_vencimento: 1 + rnd(31), fechamento_dia_proxima: rnd(3) === 0 };
  const hoje = `2026-${p2(3 + rnd(9))}-${p2(1 + rnd(28))}`;
  const linhas = [];
  for (let g = 0; g < 5; g++) {
    const compra = somaMeses(`${hoje.slice(0, 8)}${p2(1 + rnd(28))}`, -rnd(6));
    linhas.push(...serie(`g${g}`, compra, 2 + rnd(11), g === 4 ? 1 : 0)); // g4 pula uma fatura de propósito
  }
  conf(PF.planoDeParcelas(antes, linhas, hoje, antes).length === 0, `sem troca moveu algo ${JSON.stringify(antes)}`);

  const novos = { dia_fechamento: 1 + rnd(31), dia_vencimento: 1 + rnd(31) };
  const hist = C.historicoAoTrocar(antes, novos, hoje);
  if (!hist) continue;
  trocas++;
  const depois = { ...antes, ...novos, ciclos_anteriores: hist };
  const plano = PF.planoDeParcelas(depois, linhas, hoje, antes);
  movidas += plano.length;
  const novo = aplica(linhas, plano);
  conf(PF.planoDeParcelas(depois, novo, hoje, depois).length === 0, 'aplicar o plano e rodar de novo moveu algo (não é idempotente)');
  for (let g = 0; g < 5; g++) {
    const velhas = linhas.filter((t) => t.parcela_grupo === `g${g}`);
    const novas = novo.filter((t) => t.parcela_grupo === `g${g}`);
    const cv = velhas.map((t) => PF.competenciaDoDia(antes, t.data.slice(0, 10)));
    const cn = novas.map((t) => PF.competenciaDoDia(depois, t.data.slice(0, 10)));
    const fechada = (c) => C.cicloPorCompetencia(depois, c).fimExcl <= hoje;
    let ref = 0; cn.forEach((c, k) => { if (fechada(PF.competenciaDoDia(depois, velhas[k].data.slice(0, 10)))) ref = k; });
    for (let k = 0; k < velhas.length; k++) {
      const mudou = velhas[k].data !== novas[k].data;
      if (k <= ref) conf(!mudou, `mexeu na referência ou antes dela g${g} #${k + 1}`);
      if (mudou) {
        conf(!fechada(PF.competenciaDoDia(depois, velhas[k].data.slice(0, 10))), 'mexeu em parcela de fatura fechada');
        conf(novas[k].data.slice(10) === velhas[k].data.slice(10), 'a hora gravada mudou');
      }
      if (k > ref) {
        conf(PF.faturasEntre(depois, cn[ref], cn[k]) === PF.faturasEntre(antes, cv[ref], cv[k]),
          `distância em faturas mudou g${g} #${k + 1}: ${JSON.stringify({ antes, novos, hoje })}`);
      }
    }
    if (g < 4 && !degenerado(antes.dia_fechamento, antes.dia_vencimento)) conf(new Set(cn.slice(ref)).size === cn.slice(ref).length, `duas parcelas na mesma fatura g${g} ${JSON.stringify({ antes, novos, hoje })}`);
  }
}
conf(trocas > 500 && movidas > 100, `poucos casos: ${trocas} trocas, ${movidas} movidas`);

// ── 3. O caso do Arisson ─────────────────────────────────────────────────────
{
  const antes = { id: 'w', nome: 'Itaú', dia_fechamento: 25, dia_vencimento: 1, fechamento_dia_proxima: true };
  const hoje = '2026-12-26';
  const depois = { ...antes, dia_fechamento: 29, dia_vencimento: 5, ciclos_anteriores: C.historicoAoTrocar(antes, { dia_fechamento: 29, dia_vencimento: 5 }, hoje) };
  const linhas = serie('cel', '2026-11-27', 10);
  const semPlano = linhas.filter((t) => PF.competenciaDoDia(depois, t.data.slice(0, 10)) === '2027-02');
  conf(semPlano.length === 2, `sem a correção fevereiro tinha 2 parcelas (${semPlano.length})`);
  const novo = aplica(linhas, PF.planoDeParcelas(depois, linhas, hoje, antes));
  const por = (comp) => novo.filter((t) => PF.competenciaDoDia(depois, t.data.slice(0, 10)) === comp).map((t) => t.parcela_num);
  conf(JSON.stringify(por('2027-01')) === '[1]', `jan: ${por('2027-01')}`);
  conf(JSON.stringify(por('2027-02')) === '[2]', `fev (fecha 29/01): ${por('2027-02')}`);
  conf(JSON.stringify(por('2027-03')) === '[3]', `mar: ${por('2027-03')}`);
  conf(JSON.stringify(por('2027-10')) === '[10]', `a última vai pra outubro: ${por('2027-10')}`);
  conf(novo[2].data === '2027-02-27T12:00:00+00:00', `parcela 3 no mesmo dia 27, um mês depois: ${novo[2].data}`);
  // Do banco: não mexe.
  conf(PF.planoDeParcelas({ ...depois, of_conta_id: 'x' }, linhas, hoje, antes).length === 0, 'cartão do Open Finance não se mexe');
  // Sem os dias de antes, a função assíncrona não faz nada.
  PF.redistribuirParcelas({ supabase: null, grupoId: 'g', cartao: depois, hoje }).then((r) => conf(r.movidas === 0, 'sem antes moveu'));
}

// ── 4. Dia dentro do ciclo ───────────────────────────────────────────────────
{
  const ciclo = { ini: '2026-12-25', ultimo: '2027-01-28' };
  conf(PF.diaNoCiclo(ciclo, 27, '2027-01-27') === '2027-01-27', 'escolhe o mesmo dia mais perto (jan)');
  conf(PF.diaNoCiclo(ciclo, 27, '2026-12-27') === '2026-12-27', 'escolhe o mesmo dia mais perto (dez)');
  conf(PF.diaNoCiclo({ ini: '2027-01-29', ultimo: '2027-02-27' }, 28, '2027-01-28') === '2027-01-29', 'dia que não cabe vai pra ponta mais perto');
}

// ── 5. Ligação na rota ───────────────────────────────────────────────────────
{
  const rota = fs.readFileSync(path.join(__dirname, '../src/routes/wallets.js'), 'utf8');
  conf(/redistribuirParcelas\(\{ supabase, grupoId, cartao: data, antes: atual/.test(rota), 'rota PUT não redistribui as parcelas');
  conf(/diasMudaram = data && data\.tipo === 'Crédito' && !data\.of_conta_id/.test(rota), 'rota sem as guardas (crédito manual, dias mudaram)');
}

setTimeout(() => {
  console.log(`parcelasNaFatura: ${ok} ok, ${falhas.length} falha(s) (${trocas} trocas, ${movidas} parcelas movidas)`);
  for (const f of falhas.slice(0, 30)) console.log('  ✗', f);
  process.exit(falhas.length ? 1 : 0);
}, 50);
