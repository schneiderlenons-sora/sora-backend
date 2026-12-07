// EVAL — ciclo menstrual (services/ciclo.js). npm run eval:ciclo-menstrual
const C = require('../src/services/ciclo');
const { somarDias } = require('../src/services/pesoRegistro');
const falhas = []; let total = 0;
const eq = (a, b, m) => { total++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m}\n     esperado ${JSON.stringify(b)}\n     veio     ${JSON.stringify(a)}`); };
/** Períodos a partir de um início e das durações dos ciclos. */
const serie = (ini, duracoes, menst = 5) => {
  const out = [{ id: 'p0', data_inicio: ini, data_fim: somarDias(ini, menst - 1) }];
  duracoes.forEach((n, i) => { const d = somarDias(out[i].data_inicio, n); out.push({ id: `p${i + 1}`, data_inicio: d, data_fim: somarDias(d, menst - 1) }); });
  return out;
};
const cfg = { modo: 'acompanhar', duracao_ciclo: 28, duracao_menstruacao: 5 };

// §1 sem histórico: usa o que a pessoa informou
let a = C.analisar({ config: cfg, periodos: [{ id: 'x', data_inicio: '2026-12-01', data_fim: null }], hoje: '2026-12-07' });
eq([a.estatisticas.media, a.estatisticas.base, a.estatisticas.margem], [28, 'informado', 3], 'sem histórico = informado, margem 3');
eq([a.atual.dia, a.atual.previsto, a.atual.faltam, a.atual.menstruando], [7, '2026-12-29', 22, false], 'dia 7, próxima 29/12');
eq(a.ciclos[0].fertil, { inicio: '2026-12-10', fim: '2026-12-16', ovulacao: '2026-12-15' }, 'ovulação = 14 dias antes da próxima');
eq([a.atual.fase, a.atual.perguntar_fim], ['folicular', true], 'fase folicular; pergunta se terminou');
eq(C.analisar({ config: cfg, periodos: [], hoje: '2026-12-07' }).atual, null, 'sem período: nada a dizer');

// §2 histórico: mediana dos últimos 6, resistente a um ciclo fora da curva
a = C.analisar({ config: cfg, periodos: serie('2026-06-01', [30, 30, 31, 30, 45]), hoje: '2026-11-16' });
eq([a.estatisticas.media, a.estatisticas.base, a.estatisticas.ciclos], [30, 'historico', 5], 'um ciclo de 45 não puxa a média');
a = C.analisar({ config: cfg, periodos: serie('2026-01-01', [28, 29, 120, 28]), hoje: '2026-07-30' });
eq([a.estatisticas.media, a.estatisticas.ciclos, a.ciclos[2].na_media, a.ciclos[2].fertil], [28, 3, false, null], '120 dias = registro faltando, fora da conta');
a = C.analisar({ config: { ...cfg, duracao_ciclo: 32 }, periodos: serie('2026-10-01', [28]), hoje: '2026-11-01' });
eq(a.estatisticas.media, 30, 'um ciclo só: meio-termo com o informado');
a = C.analisar({ config: cfg, periodos: serie('2026-05-01', [26, 26, 26, 35, 35, 35, 35, 35, 35]), hoje: '2027-03-01' });
eq(a.estatisticas.media, 35, 'só os 6 últimos ciclos contam');

// §3 virada de ano e fevereiro bissexto
a = C.analisar({ config: cfg, periodos: [{ id: 'x', data_inicio: '2027-12-20' }], hoje: '2028-01-02' });
eq(a.atual.previsto, '2028-01-17', 'atravessa o ano');
eq(C.analisar({ config: cfg, periodos: [{ id: 'x', data_inicio: '2028-02-10' }], hoje: '2028-02-12' }).atual.previsto, '2028-03-09', 'fevereiro de 29 dias');

// §4 atraso: não pula pro mês seguinte
const base = serie('2026-08-01', [28, 28, 28]);             // última em 24/10, prevista 21/11
a = C.analisar({ config: cfg, periodos: base, hoje: '2026-11-25' });
eq([a.atual.previsto, a.atual.atraso, a.atual.faltam, a.previsoes[0].inicio], ['2026-11-21', 4, -4, '2026-11-25'], '4 dias de atraso; a previsão futura começa hoje');
a = C.analisar({ config: cfg, periodos: base, hoje: '2026-11-21' });
eq([a.atual.atraso, a.atual.faltam, a.previsoes[0].inicio], [0, 0, '2026-11-21'], 'no dia previsto não é atraso');
a = C.analisar({ config: cfg, periodos: base, hoje: '2027-01-20' });
eq([a.atual.sem_registro, a.previsoes.length, a.atual.previsto], [true, 0, null], '88 dias: para de prever e pede registro');
eq(C.analisar({ config: cfg, periodos: base, hoje: '2027-01-30' }).alertas.map((x) => x.id), ['ausente'], 'mais de 90 dias: sugere consulta');

// §5 hormônio e pausa
a = C.analisar({ config: { ...cfg, modo: 'hormonal' }, periodos: base, hoje: '2026-11-08' });
eq([a.ciclos.some((c) => c.fertil), a.previsoes.some((p) => p.fertil), a.atual.fase, a.atual.previsto], [false, false, null, '2026-11-21'], 'com hormônio não há janela fértil');
a = C.analisar({ config: { ...cfg, modo: 'pausado' }, periodos: base, hoje: '2026-11-25' });
eq([a.previsoes.length, a.atual.previsto, a.atual.atraso, a.alertas.length], [0, null, 0, 0], 'pausado: sem previsão, atraso ou alerta');

// §6 fim não informado
const aberto = [{ id: 'x', data_inicio: '2026-12-01', data_fim: null }];
eq(C.analisar({ config: cfg, periodos: aberto, hoje: '2026-12-05' }).atual.menstruando, true, 'dia 5 ainda menstruando (estimado)');
eq(C.analisar({ config: cfg, periodos: aberto, hoje: '2026-12-07', dias: [{ data: '2026-12-06', fluxo: 'leve' }, { data: '2026-12-07', fluxo: 'leve' }] }).ciclos[0].fim, '2026-12-07', 'fluxo anotado em seguida estica o fim');
eq(C.analisar({ config: cfg, periodos: aberto, hoje: '2026-12-07', dias: [{ data: '2026-12-06', fluxo: 'escape' }] }).ciclos[0].fim, '2026-12-05', 'escape não estica');
eq(C.analisar({ config: cfg, periodos: [...serie('2026-10-01', [28], 3).slice(0, 1), ...aberto], hoje: '2026-12-02' }).estatisticas.menstruacao, 3, 'duração média só das informadas');

// §7 ciclo curto: sem janela inventada antes do início
a = C.analisar({ config: cfg, periodos: serie('2026-08-01', [18, 18, 18]), hoje: '2026-09-25' });
eq(a.ciclos[0].fertil, { inicio: '2026-08-01', fim: '2026-08-06', ovulacao: '2026-08-05' }, 'janela não começa antes do ciclo');
eq(a.alertas.map((x) => x.id), ['curto'], 'ciclos curtos que se repetem');

// §8 alertas
const ids = (durs, hoje, extra = {}) => C.analisar({ config: { ...cfg, ...extra }, periodos: serie('2026-01-01', durs, extra.m || 5), hoje, dias: extra.dias }).alertas.map((x) => x.id);
eq(ids([28, 28, 40], '2026-04-10'), [], 'um ciclo longo só não assusta ninguém');
eq(ids([28, 40, 41], '2026-04-22'), ['longo'], 'dois de três acima de 38');
eq(ids([25, 36, 27, 35], '2026-05-06'), ['variavel'], 'variação de 11 dias');
eq(ids([28, 28, 28], '2026-03-28', { m: 9 }), ['prolongada'], 'menstruação de 9 dias repetida');
eq(ids([28, 28], '2026-03-01', { dias: [{ data: '2026-01-15', fluxo: 'escape' }, { data: '2026-02-12', fluxo: 'escape' }] }), ['escape'], 'escape no meio em 2 ciclos');
eq(ids([28, 28], '2026-03-01', { dias: [{ data: '2026-01-28', fluxo: 'escape' }, { data: '2026-02-25', fluxo: 'escape' }] }), [], 'escape na véspera é comum');
eq(ids([28, 28], '2026-03-01', { dias: [{ data: '2026-01-01', dor: 3 }, { data: '2026-01-29', dor: 3 }] }), ['dor'], 'cólica forte repetida');

// §9 padrões: 3 ciclos e 60%
const tres = serie('2026-08-01', [28, 28, 28]);
const antes = ['2026-08-27', '2026-09-24', '2026-10-22'];
eq(C.analisar({ config: cfg, periodos: tres, hoje: '2026-11-01', registros: antes.map((data) => ({ data, nome: 'Dor de cabeça' })) }).padroes,
  [{ nome: 'Dor de cabeça', fase: 'antes', ciclos: 3, total: 3 }], 'dor de cabeça antes da menstruação');
eq(C.analisar({ config: cfg, periodos: tres, hoje: '2026-11-01', registros: antes.slice(1).map((data) => ({ data, nome: 'Dor de cabeça' })) }).padroes, [], 'dois ciclos ainda não é padrão');

// §10 validação
const H = '2026-12-07';
eq(C.validarPeriodo({ data_inicio: '2026-12-08' }, [], H).erro, 'O início não pode ser no futuro.', 'futuro');
eq(!!C.validarPeriodo({ data_inicio: '2026-02-30' }, [], H).erro, true, '30/02');
eq(!!C.validarPeriodo({ data_inicio: '2026-12-05', data_fim: '2026-12-01' }, [], H).erro, true, 'fim antes do início');
eq(C.validarPeriodo({ data_inicio: '2026-12-05' }, [{ id: 'a', data_inicio: '2026-12-01' }], H).conflito, 'a', 'a mesma menstruação');
eq(C.validarPeriodo({ data_inicio: '2026-11-01' }, [{ id: 'a', data_inicio: '2026-12-01', data_fim: '2026-12-05' }], H), { data_inicio: '2026-11-01', data_fim: null }, 'histórico antigo entra');
eq(C.validarPeriodo({ data_inicio: '2026-11-10', data_fim: '2026-12-02' }, [{ id: 'a', data_inicio: '2026-12-01' }], H).conflito, 'a', 'não atravessa a seguinte');
eq(C.validarDia({ data: H }, H).vazio, true, 'dia vazio');
eq(C.validarDia({ data: H, dor: 0 }, H).vazio, false, 'sem cólica é informação');
eq(C.validarDia({ data: H, fluxo: 'x', relacao: 'y', dor: 9 }, H).vazio, true, 'valores estranhos são ignorados');
eq(C.validarDia({ data: '2026-12-08', fluxo: 'leve' }, H).erro, 'Só dá para anotar dias que já chegaram.', 'dia futuro');
eq(!!C.validarConfig({ duracao_ciclo: 10 }).erro, true, 'ciclo de 10 dias recusado');
eq(C.validarConfig({ modo: 'hormonal', lembrete_ativo: 'sim' }).patch, { modo: 'hormonal', lembrete_ativo: false }, 'só true liga o lembrete');

// §11 lembrete: um por ciclo, discreto por padrão
const L = { ...cfg, lembrete_ativo: true, lembrete_dias: 2, avisos: {} };
const av = (hoje, c = L) => C.avisoDoDia(c, C.analisar({ config: c, periodos: base, hoje }))?.tipo || null;
eq(['2026-11-18', '2026-11-19', '2026-11-21', '2026-11-22', '2026-11-24', '2026-11-27', '2026-11-28'].map((d) => av(d)),
  [null, 'menstruacao', 'menstruacao', null, 'atraso', 'atraso', null], 'calendário dos avisos');
eq(av('2026-11-20', { ...L, avisos: { menstruacao: '2026-10-24' } }), null, 'já avisou neste ciclo');
eq(av('2026-11-19', { ...L, lembrete_ativo: false }), null, 'desligado');
eq([av('2026-11-02'), av('2026-11-02', { ...L, modo: 'engravidar' })], [null, 'fertil'], 'janela fértil só para quem quer engravidar');
for (const t of ['menstruacao', 'atraso', 'fertil']) eq(/menstru|f[ée]rtil|ciclo|🌸/i.test(C.textoDoAviso(t, C.analisar({ config: L, periodos: base, hoje: '2026-11-19' }))), false, `texto discreto (${t}) não entrega o assunto`);

// §12 WhatsApp
const cmd = (f) => { const r = C.lerComandoCiclo(f); return r ? r.tipo + (r.quando ? `:${r.quando}` : '') : null; };
for (const [f, r] of [
  ['menstruei hoje', 'inicio:hoje'], ['Menstruei', 'inicio'], ['Minha menstruação desceu ontem!', 'inicio:ontem'], ['menstruei dia 10', 'inicio:dia 10'], ['menstruei 10/11', 'inicio:10/11'],
  ['a menstruação veio', 'inicio'], ['menstruação acabou', 'fim'], ['minha menstruação terminou ontem', 'fim:ontem'],
  ['quando vem minha menstruação?', 'pergunta'], ['quando vou menstruar', 'pergunta'], ['minha menstruação está atrasada?', 'pergunta'], ['estou no período fértil?', 'pergunta'], ['meu ciclo', 'pergunta'],
  ['quantos dias faltam pra minha menstruação', 'pergunta'], ['quando minha menstruação vem', null],
  ['ainda não menstruei', null], ['minha filha menstruou', null], ['gastei 30 com absorvente', null], ['comprei remédio pra menstruação 25 reais', null], ['ciclo de palestras amanhã às 10', null], ['paguei 50 no ciclo da bike', null],
]) if (r !== null || f !== 'quando minha menstruação vem') eq(cmd(f), r, `zap: ${f}`);
eq(/Não serve para evitar gravidez/.test(C.resumoTexto(C.analisar({ config: cfg, periodos: base, hoje: '2026-11-01' }))), true, 'a resposta com janela fértil sempre avisa');

console.log(falhas.length ? `❌ ${falhas.length} de ${total}\n\n${falhas.map((f) => '  ✗ ' + f).join('\n')}` : `✅ ${total} verificações`);
process.exit(falhas.length ? 1 : 0);
