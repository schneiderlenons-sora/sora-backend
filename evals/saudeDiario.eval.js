// EVAL — diário de sintomas e cuidados periódicos. npm run eval:saude-diario
const D = require('../src/services/saudeDiario');
const C = require('../src/services/ciclo');
const falhas = []; let total = 0;
const eq = (a, b, m) => { total++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m}\n     esperado ${JSON.stringify(b)}\n     veio     ${JSON.stringify(a)}`); };
const H = '2026-12-07';

// §1 sintoma
eq(D.validarSintoma({}, H).erro, 'Diga o que você sentiu.', 'nome obrigatório');
eq(D.validarSintoma({ nome: 'x', data: '2026-12-08' }, H).erro, 'A data não pode ser no futuro.', 'futuro');
eq(D.validarSintoma({ nome: 'x', intensidade: 6 }, H).erro, 'Intensidade inválida.', 'intensidade 6');
eq(D.validarSintoma({ nome: ' Crise  de asma ', intensidade: '4', duracao_min: 90, hora: '14:30:00', tags: ['Poeira', 'Poeira', ''] }, H).linha,
  { nome: 'Crise de asma', data: H, hora: '14:30', intensidade: 4, duracao_min: 90, em_curso: false, tags: ['Poeira'], remedio: null, observacao: null }, 'registro completo');
eq(D.validarSintoma({ nome: 'x', em_curso: true, duracao_min: 60 }, H).linha.duracao_min, null, 'em curso não tem duração');
eq(D.duracaoAteAgora({ data: H, hora: '10:00:00' }, new Date('2026-12-07T15:30:00Z')), 150, '10h → 12h30 de SP');
eq(D.duracaoAteAgora({ data: '2026-12-05', hora: null }, new Date('2026-12-07T15:30:00Z')), 3 * 1440, 'sem hora: 3 dias');

// §2 intervalos
eq(D.somarIntervalo('2026-08-31', 6, 'meses'), '2027-02-28', '31/08 + 6 meses');
eq(D.somarIntervalo('2028-02-29', 1, 'anos'), '2029-02-28', 'bissexto + 1 ano');
eq(D.somarIntervalo('2026-12-07', 1, 'meses'), '2027-01-07', 'vira o ano');
eq(D.somarIntervalo('2026-12-07', 12, 'meses'), '2027-12-07', '12 meses em dezembro');
eq(D.somarIntervalo('2026-12-30', 2, 'semanas'), '2027-01-13', 'semanas');

// §3 cuidado
eq(D.validarCuidado({ nome: 'Vermífugo', intervalo: 6, unidade: 'meses', ultima: '2026-10-10' }, H).linha.proxima_data, '2027-04-10', 'próxima sai da última');
eq(!!D.validarCuidado({ nome: 'Vermífugo' }, H).erro, true, 'sem data nenhuma');
eq(!!D.validarCuidado({ nome: 'x', intervalo: 0, unidade: 'dias', proxima_data: H }, H).erro, true, 'intervalo zero');
eq(D.validarCuidado({ nome: 'x', proxima_data: '2027-01-01' }, H).linha.unidade, null, 'uma vez só');
const c6 = { intervalo: 6, unidade: 'meses' };
eq(D.proximaDepoisDe(c6, ['2026-12-01', '2025-01-01']), '2027-06-01', 'lançar dose antiga não puxa a próxima pra trás');
eq(D.proximaDepoisDe({ intervalo: null }, [H]), null, 'uma vez só: concluído');

// §4 avisos
const c = { lembrete_ativo: true, avisar_dias: 3, proxima_data: '2026-12-10' };
const t = (hoje, x = {}, o) => D.avisoDoCuidado({ ...c, ...x }, hoje, o)?.tipo || null;
eq(['2026-12-06', '2026-12-07', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-17', '2026-12-21'].map((d) => t(d)), [null, 'antes', 'antes', 'hoje', null, 'atrasado', null], 'calendário');
eq(t('2026-12-08', { ultimo_aviso: '2026-12-10:antes' }), null, 'não repete');
eq(t('2026-12-10', { ultimo_aviso: '2026-12-10:antes' }), 'hoje', 'no dia avisa de novo');
eq(t('2026-12-10', {}, { briefing: true }), null, 'com briefing, o dia é dele');
eq(t('2026-12-08', { lembrete_ativo: false }), null, 'desligado');

// §5 WhatsApp
const z = (f) => { const r = D.lerComandoSintoma(f, H); return r && [r.tipo, r.nome, r.intensidade ?? null, r.data ?? null, r.em_curso ?? null].join('|'); };
eq(z('estou com dor de cabeça forte'), 'novo|Dor de cabeça|4|2026-12-07|true', 'dor agora');
eq(z('Tive crise de asma ontem'), 'novo|Crise de asma||2026-12-06|false', 'crise ontem');
eq(z('tive uma enxaqueca muito forte dia 3'), 'novo|Enxaqueca|5|2026-12-03|false', 'com data e intensidade');
eq(z('sintoma formigamento na mão leve'), 'novo|Formigamento na mao|2|2026-12-07|false', 'livre com a palavra sintoma');
eq(z('a dor de cabeça passou'), 'passou|Dor de cabeça|||', 'passou');
for (const f of ['estou com 80 reais', 'estou com uma dívida', 'tive um gasto de 50', 'comprei remédio pra dor de cabeça 20 reais', 'gastei 35 com xarope pra tosse', 'estou com 80kg', 'marca consulta por causa da dor de cabeça amanhã', 'passou no cartão 50']) eq(z(f), null, `não captura: ${f}`);

console.log(falhas.length ? `❌ ${falhas.length} de ${total}\n\n${falhas.map((f) => '  ✗ ' + f).join('\n')}` : `✅ ${total} verificações`);
process.exit(falhas.length ? 1 : 0);
