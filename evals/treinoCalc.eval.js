// eval:treino-calc — regra pura da aba Treinos (migration 254).
// Roda: node evals/treinoCalc.eval.js
const assert = require('assert');
const T = require('../src/services/treinoCalc');
let falhas = 0;
const eq = (a, b, m) => { try { assert.deepStrictEqual(a, b); } catch { falhas++; console.log(`✗ ${m}\n   esperado ${JSON.stringify(b)}\n   veio     ${JSON.stringify(a)}`); } };

// ── força estimada e volume ─────────────────────────────────────────────────
eq(T.e1rm(100, 1), 100, '1 rep = a própria carga');
eq(T.e1rm(100, 10), 133.3, 'Epley 100×10');
eq(T.e1rm(0, 10), 0, 'sem carga = 0');
eq(T.e1rm(50, 0), 0, 'sem reps = 0');
eq(T.e1rm(10, 100), 20, 'reps acima de 30 travadas em 30');
eq(T.volume([{ carga: 40, reps: 10 }, { carga: 40, reps: 8 }, { carga: null, reps: 15 }]), 720, 'volume ignora peso do corpo');
eq(T.volume([]), 0, 'volume vazio');

// ── recordes ────────────────────────────────────────────────────────────────
const S = (ref, carga, reps, extra = {}) => ({ exercicio_ref: ref, exercicio_nome: ref, carga, reps, ...extra });
eq(T.recordesBatidos([S('supino', 40, 10)], []), [], 'primeira vez não é recorde');
eq(T.recordesBatidos([S('supino', 42, 8)], [S('supino', 40, 10)]).map((r) => [r.tipo, r.valor, r.antes]), [['carga', 42, 40]], 'carga maior = recorde de carga');
eq(T.recordesBatidos([S('supino', 40, 12)], [S('supino', 40, 10)]).map((r) => [r.tipo, r.reps, r.antes]), [['reps', 12, 10]], 'mesma carga, mais reps = recorde de reps');
eq(T.recordesBatidos([S('supino', 38, 15)], [S('supino', 40, 10)]), [], 'carga menor não é recorde (mesmo com força estimada maior)');
eq(T.recordesBatidos([S('supino', 40, 10)], [S('supino', 40, 10)]), [], 'empate não é recorde');
eq(T.recordesBatidos([S('flexao', null, 30)], [S('flexao', null, 20)]), [], 'peso do corpo não gera recorde de carga');
eq(T.recordesBatidos([S('supino', 45, 5), S('supino', 45, 6), S('rosca', 12, 10)], [S('supino', 40, 10), S('rosca', 14, 10)]).length, 1, 'um recorde por exercício, só os que subiram');

// ── da última vez ───────────────────────────────────────────────────────────
const hist = [
  S('supino', 40, 10, { registro_id: 'a', data: '2026-12-20', n: 1 }),
  S('supino', 40, 9, { registro_id: 'a', data: '2026-12-20', n: 2 }),
  S('supino', 42, 8, { registro_id: 'b', data: '2026-12-27', n: 2 }),
  S('supino', 42, 10, { registro_id: 'b', data: '2026-12-27', n: 1 }),
];
eq(T.ultimasPorExercicio(hist), { supino: { data: '2026-12-27', series: [{ carga: 42, reps: 10 }, { carga: 42, reps: 8 }] } }, 'última sessão, séries em ordem');

// ── limpeza ─────────────────────────────────────────────────────────────────
eq(T.limparSerie({ exercicio_ref: 'supino', exercicio_nome: 'Supino', carga: '42,5', reps: '10', n: 2 }, 0)?.carga, 42.5, 'carga com vírgula');
eq(T.limparSerie({ exercicio_ref: 'supino', exercicio_nome: 'Supino', carga: 40, reps: 0 }, 0), null, 'série sem reps não é gravada');
eq(T.limparSerie({ exercicio_ref: 'supino', exercicio_nome: 'Supino', carga: 5000, reps: 10 }, 0)?.carga, null, 'carga absurda vira sem carga');
eq(T.limparSerie({ exercicio_ref: '', exercicio_nome: 'X', reps: 10 }, 0), null, 'sem exercício');
eq(T.limparItem({ exercicio_ref: 'a', exercicio_nome: 'A', reps: '8 - 12', series: 4 }, 0).reps, '8-12', 'faixa de reps');
eq(T.limparItem({ exercicio_ref: 'a', exercicio_nome: 'A', reps: 'muitas' }, 0).reps, '10', 'reps inválida volta pro padrão');
eq(T.limparItem({ exercicio_ref: 'a', exercicio_nome: 'A', series: 99 }, 0).series, 3, 'séries fora da faixa voltam pro padrão');
eq(T.limparDias([5, 1, 1, 9, '3']), [1, 3, 5], 'dias válidos, sem repetir, em ordem');
eq(T.duracaoMin('2026-12-30T10:00:00Z', '2026-12-30T11:05:00Z'), 65, 'duração');
eq(T.duracaoMin('2026-12-30T10:00:00Z', '2026-12-31T10:00:00Z'), null, 'mais de 10 h = esqueceu aberto');
eq(T.duracaoMin('2026-12-30T11:00:00Z', '2026-12-30T10:00:00Z'), null, 'fim antes do início');

if (falhas) { console.log(`\n✗ treinoCalc: ${falhas} falha(s)`); process.exit(1); }
console.log('OK treinoCalc: força estimada, volume, recordes, última vez e limpeza');
