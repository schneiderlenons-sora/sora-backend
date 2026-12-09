// EVAL — hábito "a cada X dias".  Rodar: node evals/habitoIntervalo.eval.js
const R = require('../src/services/habitoIntervalo');
const falhas = []; let total = 0;
const eq = (a, b, m) => { total++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m} — esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)}`); };
const h = (x = {}) => ({ id: 'h', intervalo_dias: 15, intervalo_inicio: '2026-12-08', ...x });

// §1 Hábito por dia da semana não muda em nada (todas as combinações, 14 dias)
for (let mask = 0; mask < 128; mask++) {
  const dias = [1, 2, 3, 4, 5, 6, 7].filter((d) => mask & (1 << (d - 1)));
  for (let i = 0; i < 14; i++) {
    const dia = R.somaDias('2026-12-01', i);
    const j = new Date(`${dia}T12:00:00Z`).getUTCDay();
    const antes = dias.includes(j === 0 ? 7 : j);
    for (const hab of [{ dias_semana: dias }, { dias_semana: dias, intervalo_dias: null }]) {
      if (R.ehDoDia(hab, [], dia) !== antes || R.contaNoDia(hab, [], dia, '2026-12-08') !== antes) falhas.push(`semana mudou ${dias} ${dia}`);
      total++;
    }
  }
}
eq(R.ehDoDia({}, [], '2026-12-08'), true, 'sem dias_semana = todo dia');

// §2 Quando aparece
eq(R.ehDoDia(h(), [], '2026-12-07'), false, 'antes da primeira vez');
eq(R.ehDoDia(h(), [], '2026-12-08'), true, 'na primeira vez');
eq(R.ehDoDia(h(), [], '2026-12-12'), true, 'atrasado continua na lista');
eq(R.ehDoDia(h(), ['2026-12-12'], '2026-12-12'), true, 'feito hoje aparece como feito');
eq(R.ehDoDia(h(), ['2026-12-12'], '2026-12-13'), false, 'no dia seguinte some');
eq(R.ehDoDia(h(), ['2026-12-12'], '2026-12-26'), false, 'véspera');
eq(R.ehDoDia(h(), ['2026-12-12'], '2026-12-27'), true, '15 dias depois de FEITO, não da data prevista');
eq(R.ehDoDia(h(), ['2026-12-05'], '2026-12-08'), false, 'feito antes da primeira data: a conta parte dele');
eq(R.proximaData(h({ intervalo_dias: 30 }), ['2026-12-31'], '2027-01-01'), '2027-01-30', 'vira o ano');
eq(R.proximaData(h({ intervalo_inicio: null, created_at: '2026-12-03T12:00:00Z' }), [], '2026-12-08'), '2026-12-03', 'sem início usa a criação');

// §3 Data escolhida na edição vale sobre as marcações antigas
const ed = h({ intervalo_inicio: '2026-12-10', intervalo_desde: '2026-12-09' });
eq(R.proximaData(ed, ['2026-12-07', '2026-12-08'], '2026-12-10'), '2026-12-10', 'era diário e virou a cada 15');
eq(R.proximaData(ed, ['2026-12-08', '2026-12-10'], '2026-12-11'), '2026-12-25', 'depois segue a conta');

// §4 Conta do dia: passado sem marcar não vira falha
eq(R.contaNoDia(h(), [], '2026-12-09', '2026-12-12'), false, 'ontem pendente não pesa');
eq(R.contaNoDia(h(), [], '2026-12-12', '2026-12-12'), true, 'hoje pendente conta');
eq(R.contaNoDia(h(), ['2026-12-09'], '2026-12-09', '2026-12-12'), true, 'dia feito conta');

// §5 Sequência em vezes
const s = (f, hoje, x) => R.sequencia(h(x), f, hoje);
eq(s([], '2026-12-08'), { atual: 0, maior: 0 }, 'vazio');
eq(s(['2026-11-01', '2026-11-16', '2026-12-01'], '2026-12-08'), { atual: 3, maior: 3 }, '3 vezes em dia');
eq(s(['2026-11-01', '2026-11-19'], '2026-12-07'), { atual: 2, maior: 2 }, '3 dias de folga em 15');
eq(s(['2026-11-01', '2026-11-20'], '2026-11-20'), { atual: 1, maior: 1 }, '4 dias de atraso quebra');
eq(s(['2026-11-01', '2026-11-16'], '2026-12-05'), { atual: 0, maior: 2 }, 'parado: zera a atual, guarda o recorde');
eq(s(['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'], '2026-12-04'), { atual: 1, maior: 1 }, 'dias colados não inflam');
eq(s(['2026-12-01', '2026-12-03', '2026-12-05'], '2026-12-05', { intervalo_dias: 2 }), { atual: 3, maior: 3 }, 'a cada 2');

// §6 Resumo da semana/mês
eq(R.noPeriodo(h(), ['2026-12-01'], '2026-12-07', '2026-12-14'), { feitos: 0, possiveis: 0, emDia: true }, 'não era a semana dele');
eq(R.noPeriodo(h(), [], '2026-12-07', '2026-12-14'), { feitos: 0, possiveis: 1, emDia: false }, 'era e não fez');
eq(R.noPeriodo(h(), ['2026-12-09'], '2026-12-07', '2026-12-14'), { feitos: 1, possiveis: 1, emDia: true }, 'era e fez');

// §7 Frase do WhatsApp
for (const [t, nome, n] of [
  ['trocar o filtro a cada 15 dias', 'trocar o filtro', 15], ['lavar o carro a cada quinze dias', 'lavar o carro', 15],
  ['limpar a geladeira cada 30 dias', 'limpar a geladeira', 30], ['cortar cabelo a cada 2 meses', 'cortar cabelo', 60],
  ['cortar cabelo a cada três semanas', 'cortar cabelo', 21], ['checar pneus de 10 em 10 dias', 'checar pneus', 10],
  ['faxina quinzenal', 'faxina', 15], ['Revisar gastos mensalmente', 'Revisar gastos', 30], ['backup a cada mês', 'backup', 30],
  ['beber água', 'beber água', null], ['beber água a cada 2 horas', 'beber água a cada 2 horas', null],
  ['ler a cada dia', 'ler a cada dia', null], ['ler 10 páginas', 'ler 10 páginas', null],
  ['exame a cada 2 anos', 'exame a cada 2 anos', null], ['exame a cada ano', 'exame', 365], ['a cada 15 dias', 'a cada 15 dias', null],
  ['ler de 2 em 3 dias', 'ler de 2 em 3 dias', null], ['quinzenal', 'quinzenal', null],
]) eq(R.lerIntervalo(t), { nome, intervalo: n }, `"${t}"`);
eq(['2026-12-08', '2026-12-09', '2026-12-13', '2026-12-07', '2026-12-01'].map((d) => R.quandoTexto(d, '2026-12-08')),
  ['hoje', 'amanhã', 'em 5 dias', 'atrasado há 1 dia', 'atrasado há 7 dias'], 'texto de quando');

// §8 Histórico: sem hábito por intervalo não consulta; erro não vira "pendente"
(async () => {
  let consultas = 0;
  const banco = (resp) => { const q = new Proxy({}, { get: (_, k) => (k === 'then' ? (ok) => ok(resp) : () => q) }); return { from: () => { consultas++; return q; } }; };
  eq(await R.comHistorico(banco({ data: [] }), [{ id: 'a' }], '2026-12-08'), [{ id: 'a' }], 'semanal passa direto');
  eq(consultas, 0, 'sem consulta extra');
  const [x] = await R.comHistorico(banco({ data: [{ habito_id: 'h', data: '2026-12-01' }] }), [h()], '2026-12-08');
  eq(R.ehDoDia(x, R.feitosDe(x, []), '2026-12-08'), false, 'histórico entra na conta');
  let lancou = false;
  try { await R.comHistorico(banco({ error: new Error('x') }), [h()], '2026-12-08'); } catch { lancou = true; }
  eq(lancou, true, 'erro do banco é lançado');

  console.log(falhas.length ? `❌ ${falhas.length}/${total}\n${falhas.slice(0, 15).join('\n')}` : `✅ ${total}/${total}`);
  process.exit(falhas.length ? 1 : 0);
})();
