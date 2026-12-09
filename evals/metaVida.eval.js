// EVAL — metas de vida do Grow (hábito, peso, contagem).  Rodar: node evals/metaVida.eval.js
const R = require('../src/services/metaVida');
const falhas = []; let total = 0;
const eq = (a, b, m) => { total++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m} — esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)}`); };
const ok = (c, m) => { total++; if (!c) falhas.push(m); };
const HOJE = '2026-12-09';
const V = (m, o = {}) => R.validarMeta(m, { hoje: HOJE, ...o });

// §1 Validação
eq(V({}).erro, 'Escolha o tipo da meta.', 'sem tipo');
eq(V({ tipo: 'x', titulo: 'a', alvo: 1 }).erro, 'Escolha o tipo da meta.', 'tipo inválido');
ok(V({ tipo: 'contagem', titulo: '  ', alvo: 3 }).erro, 'sem nome');
ok(V({ tipo: 'contagem', titulo: 'x'.repeat(81), alvo: 3 }).erro, 'nome longo');
eq(V({ tipo: 'contagem', titulo: ' Ler   24 livros ', alvo: '24' }).campos.titulo, 'Ler 24 livros', 'nome sem espaços duplos');
ok(V({ tipo: 'habito', titulo: 'Treino', alvo: 300 }).erro, 'hábito sem habito_id na criação');
ok(!V({ tipo: 'habito', titulo: 'Treino', alvo: 300 }, { criando: false }).erro, 'edição de meta cujo hábito sumiu continua válida');
for (const a of [0, -1, 1.5, '1,5', '', null, 10001, 'abc']) ok(V({ tipo: 'habito', titulo: 'T', alvo: a, habito_id: 'h' }).erro, `hábito alvo ${a} recusado`);
eq(V({ tipo: 'habito', titulo: 'T', alvo: '300', habito_id: 'h' }).campos.alvo, 300, 'alvo em texto');
const hab = V({ tipo: 'habito', titulo: 'T', alvo: 300, habito_id: 'h', unidade: 'x', peso_inicial: 80 }).campos;
eq([hab.unidade, hab.peso_inicial, hab.atual], [null, null, undefined], 'hábito ignora campos de outro tipo e não mexe em atual');
eq(V({ tipo: 'peso', titulo: 'P', alvo: 70, peso_inicial: 80 }, { podePeso: false }).erro, 'Meta de peso faz parte da Saúde, nos planos Premium e Platinum.', 'peso sem Premium');
ok(!V({ tipo: 'peso', titulo: 'P', alvo: 70, peso_inicial: 80 }, { podePeso: false, criando: false }).erro, 'editar peso já criada não depende do plano');
ok(V({ tipo: 'peso', titulo: 'P', alvo: 70 }).erro, 'peso sem peso inicial');
ok(V({ tipo: 'peso', titulo: 'P', alvo: 80, peso_inicial: '80,0' }).erro, 'peso igual ao de hoje');
ok(V({ tipo: 'peso', titulo: 'P', alvo: 700, peso_inicial: 80 }).erro, 'peso alvo absurdo');
const p = V({ tipo: 'peso', titulo: 'P', alvo: '69,96', peso_inicial: '80,04' }).campos;
eq([p.alvo, p.peso_inicial, p.unidade], [70, 80, 'kg'], 'peso com vírgula e 1 casa');
const c = V({ tipo: 'contagem', titulo: 'Correr', alvo: '500,5', unidade: ' km ', atual: '12,5' }).campos;
eq([c.alvo, c.unidade, c.atual, c.base], [500.5, 'km', 12.5, 12.5], 'contagem com o que já tem vira base');
eq(V({ tipo: 'contagem', titulo: 'C', alvo: 5 }).campos.atual, 0, 'contagem sem "já tenho" começa em zero');
ok(V({ tipo: 'contagem', titulo: 'C', alvo: 5, atual: 'x' }).erro, 'já tenho inválido');
eq(V({ tipo: 'contagem', titulo: 'C', alvo: 5, atual: 9 }, { criando: false }).campos.atual, undefined, 'edição não reescreve atual');
ok(V({ tipo: 'contagem', titulo: 'C', alvo: 5, unidade: 'x'.repeat(21) }).erro, 'unidade longa');
eq(V({ tipo: 'contagem', titulo: 'C', alvo: 5 }).campos.inicio, HOJE, 'início padrão = hoje (SP)');
ok(V({ tipo: 'contagem', titulo: 'C', alvo: 5, inicio: '2026-02-30' }).erro, 'data inexistente');
ok(V({ tipo: 'contagem', titulo: 'C', alvo: 5, inicio: '2028-01-01' }).erro, 'início longe demais');
eq(V({ tipo: 'habito', titulo: 'T', alvo: 5, habito_id: 'h', inicio: '2025-01-10' }).campos.inicio, '2025-01-10', 'início no passado (contar o que já fez)');
ok(V({ tipo: 'contagem', titulo: 'C', alvo: 5, prazo: '2026-12-08' }).erro, 'prazo no passado na criação');
ok(!V({ tipo: 'contagem', titulo: 'C', alvo: 5, inicio: '2026-01-01', prazo: '2026-12-08' }, { criando: false }).erro, 'prazo passado na edição pode');
ok(V({ tipo: 'contagem', titulo: 'C', alvo: 5, inicio: '2026-12-20', prazo: '2026-12-10' }).erro, 'prazo antes do início');
eq(V({ tipo: 'contagem', titulo: 'C', alvo: 5, prazo: '' }).campos.prazo, null, 'prazo vazio = sem prazo');
eq(V({ tipo: 'contagem', titulo: 'C', alvo: 5, cor: '#7C3AED', icone: '📚' }).campos.cor, '#7c3aed', 'cor normalizada');
eq(V({ tipo: 'contagem', titulo: 'C', alvo: 5, cor: 'red', icone: 'abcdefgh' }).campos.cor, null, 'cor inválida some');
eq(V({ tipo: 'contagem', titulo: 'C', alvo: 5, icone: 'abcdefgh' }).campos.icone, null, 'ícone longo some');

// §2 Somar na contagem
eq(R.aplicarDelta(3, 1), { atual: 4 }, '+1');
eq(R.aplicarDelta(3, '2,5'), { atual: 5.5 }, '+2,5 em texto');
eq(R.aplicarDelta(3, '-1'), { atual: 2 }, '−1 em texto');
eq(R.aplicarDelta(3, -1), { atual: 2 }, '−1 número');
eq(R.aplicarDelta(1, -5), { atual: 0 }, 'nunca abaixo de zero');
for (const d of [0, '', 'x', null, undefined, NaN, 2e6]) ok(R.aplicarDelta(3, d).erro, `delta ${d} recusado`);

// §3 Hábito
const mh = { tipo: 'habito', alvo: 300, inicio: '2026-11-10', habito_id: 'h' };
let r = R.calcularProgresso(mh, { habito: { feitos: 21, feitoHoje: true } }, HOJE);
eq([r.atual, r.faltam, r.pct, r.atingida, r.unidade, r.feitoHoje, r.habitoExiste], [21, 279, 7, false, 'dias', true, true], 'contagem básica');
eq(r.diasCorridos, 30, 'dias corridos contam o dia do início');
eq(r.ritmo.porSemana, 4.9, 'ritmo = 21 em 30 dias');
eq(r.ritmo.previsao, R.somarDias(HOJE, Math.ceil(279 / (21 / 30))), 'previsão pelo ritmo');
eq(R.calcularProgresso(mh, { habito: { feitos: 1 } }, HOJE).unidade, 'dia', 'singular');
eq(R.calcularProgresso(mh, { habito: { feitos: 3, intervalo_dias: 15 } }, HOJE).unidade, 'vezes', 'hábito a cada X dias conta vezes');
r = R.calcularProgresso(mh, { habito: { feitos: 300 } }, HOJE);
eq([r.atingida, r.pct, r.faltam, r.ritmo.previsao], [true, 100, 0, null], 'concluída');
eq(R.calcularProgresso(mh, { habito: { feitos: 299 } }, HOJE).pct, 99, '99% nunca vira 100 antes de chegar');
eq(R.calcularProgresso({ ...mh, habito_id: null }, {}, HOJE).habitoExiste, false, 'hábito apagado');
r = R.calcularProgresso({ ...mh, inicio: '2026-12-05' }, { habito: { feitos: 4 } }, HOJE);
eq(r.ritmo.porSemana, null, 'menos de uma semana: sem ritmo');
r = R.calcularProgresso({ ...mh, inicio: '2026-12-20' }, { habito: { feitos: 0 } }, HOJE);
eq([r.comecou, r.diasCorridos, r.ritmo.porSemana], [false, 0, null], 'meta que começa no futuro');
r = R.calcularProgresso({ ...mh, prazo: '2027-01-08' }, { habito: { feitos: 21 } }, HOJE);
eq([r.ritmo.diasAtePrazo, r.ritmo.status, r.ritmo.impossivel], [30, 'atrasada', true], '279 em 31 dias é impossível pra hábito diário');
r = R.calcularProgresso({ ...mh, alvo: 30, prazo: '2026-12-31' }, { habito: { feitos: 21 } }, HOJE);
eq([r.ritmo.status, r.ritmo.impossivel, r.ritmo.precisaPorSemana], ['no_ritmo', false, 2.7], 'no ritmo (9 em 23 dias)');
r = R.calcularProgresso({ ...mh, prazo: '2026-12-01' }, { habito: { feitos: 21 } }, HOJE);
eq(r.ritmo.status, 'prazo_passou', 'prazo passou');
r = R.calcularProgresso({ ...mh, prazo: HOJE }, { habito: { feitos: 21 } }, HOJE);
eq([r.ritmo.diasAtePrazo, r.ritmo.precisaPorSemana], [0, 1953], 'prazo hoje conta o dia de hoje');
eq(R.calcularProgresso({ ...mh, prazo: '2026-12-01' }, { habito: { feitos: 300 } }, HOJE).ritmo.status, null, 'concluída não fica atrasada');

// §4 Peso
const mp = { tipo: 'peso', alvo: 70, peso_inicial: 80, inicio: '2026-11-01' };
r = R.calcularProgresso(mp, { ultimoPeso: null, pesos: [] }, HOJE);
eq([r.direcao, r.pesoAtual, r.atual, r.alvo, r.faltam, r.pct, r.atingida], ['perder', 80, 0, 10, 10, 0, false], 'sem registro novo');
const pesos = [{ data: '2026-11-08', peso_kg: 79 }, { data: '2026-11-22', peso_kg: 77.5 }, { data: '2026-12-06', peso_kg: 76.6 }];
r = R.calcularProgresso(mp, { ultimoPeso: pesos[2], pesos }, HOJE);
eq([r.pesoAtual, r.atual, r.faltam, r.pct, r.pesoData], [76.6, 3.4, 6.6, 34, '2026-12-06'], 'perdeu 3,4 de 10');
eq(r.ritmo.porSemana, 0.7, 'ritmo 3,4 kg em 35 dias');
eq(r.ritmo.previsao, R.somarDias('2026-12-06', Math.ceil(6.6 / (3.4 / 35))), 'previsão parte do último registro');
eq(r.serie.map((x) => x.v), [80, 79, 77.5, 76.6], 'série começa no peso inicial');
r = R.calcularProgresso(mp, { ultimoPeso: { data: '2026-12-08', peso_kg: 81.2 }, pesos: [{ data: '2026-12-08', peso_kg: 81.2 }] }, HOJE);
eq([r.atual, r.pct, r.faltam, r.ritmo.porSemana, r.ritmo.previsao], [-1.2, 0, 11.2, null, null], 'engordou: progresso negativo, sem previsão');
r = R.calcularProgresso(mp, { ultimoPeso: { data: '2026-10-20', peso_kg: 90 }, pesos: [] }, HOJE);
eq([r.pesoAtual, r.atual, r.pesoData], [80, 0, null], 'peso de antes do início não é o atual');
r = R.calcularProgresso(mp, { ultimoPeso: { data: HOJE, peso_kg: 69.8 }, pesos: [] }, HOJE);
eq([r.atingida, r.pct, r.faltam], [true, 100, 0], 'chegou e passou do alvo');
r = R.calcularProgresso({ ...mp, peso_inicial: 55, alvo: 60 }, { ultimoPeso: { data: HOJE, peso_kg: 57 }, pesos: [] }, HOJE);
eq([r.direcao, r.atual, r.pct], ['ganhar', 2, 40], 'ganhar peso');
r = R.calcularProgresso(mp, { ultimoPeso: { data: '2026-11-02', peso_kg: 79.8 }, pesos: [{ data: '2026-11-02', peso_kg: 79.8 }] }, HOJE);
eq(r.ritmo.porSemana, null, 'peso: menos de 14 dias de dados, sem ritmo');
r = R.calcularProgresso(mp, { ultimoPeso: { data: '2026-11-01', peso_kg: 79 }, pesos: [{ data: '2026-11-01', peso_kg: 79 }] }, HOJE);
eq(r.serie, [{ data: '2026-11-01', v: 79 }], 'registro no dia do início substitui o inicial na série');
const muitos = Array.from({ length: 100 }, (_, i) => ({ data: R.somarDias('2026-08-01', i), peso_kg: 80 - i * 0.05 }));
eq(R.calcularProgresso({ ...mp, inicio: '2026-08-01' }, { ultimoPeso: muitos[99], pesos: muitos }, HOJE).serie.length, 60, 'série limitada a 60 pontos');
ok(R.calcularProgresso(mp, { ultimoPeso: pesos[2], pesos: [{ data: '2026-10-01', peso_kg: 90 }, ...pesos] }, HOJE).serie[0].v === 80, 'registro antes do início fica fora da série');

// §5 Contagem
const mc = { tipo: 'contagem', alvo: 24, atual: 8, base: 5, unidade: 'livros', inicio: '2026-10-10' };
r = R.calcularProgresso(mc, {}, HOJE);
eq([r.atual, r.faltam, r.pct, r.unidade], [8, 16, 33, 'livros'], 'contagem');
eq(r.ritmo.porSemana, arred1(3 / 61 * 7), 'ritmo ignora a base');
r = R.calcularProgresso({ ...mc, base: 8 }, {}, HOJE);
eq([r.ritmo.porSemana, r.ritmo.previsao], [null, null], 'nada feito desde o início: sem previsão');
eq(R.calcularProgresso({ ...mc, atual: 24.5 }, {}, HOJE).atingida, true, 'passou do alvo');
function arred1(n) { return Math.round(n * 10) / 10; }

// §6 Exaustivo: pct sempre 0–100, 100 só quando atingida; faltam ≥ 0; previsão nunca no passado
for (let alvo = 1; alvo <= 60; alvo++) {
  for (let feitos = 0; feitos <= 70; feitos += 3) {
    for (const ini of ['2026-09-01', '2026-11-30', '2026-12-09', '2027-01-05']) {
      for (const prazo of [null, '2026-12-09', '2027-03-01']) {
        const x = R.calcularProgresso({ tipo: 'habito', alvo, inicio: ini, prazo, habito_id: 'h' }, { habito: { feitos } }, HOJE);
        total++;
        if (x.pct < 0 || x.pct > 100 || (x.pct === 100) !== x.atingida || x.faltam < 0
          || (x.ritmo.previsao && x.ritmo.previsao <= HOJE) || x.atingida !== (feitos >= alvo)) {
          falhas.push(`invariante hábito alvo=${alvo} feitos=${feitos} ini=${ini} prazo=${prazo} → ${JSON.stringify(x)}`);
        }
      }
    }
  }
}
for (let ini = 50; ini <= 120; ini += 7) {
  for (let alvo = 45; alvo <= 125; alvo += 9) {
    if (alvo === ini) continue;
    for (let atual = 40; atual <= 130; atual += 5) {
      const x = R.calcularProgresso({ tipo: 'peso', alvo, peso_inicial: ini, inicio: '2026-10-01' },
        { ultimoPeso: { data: '2026-12-01', peso_kg: atual }, pesos: [{ data: '2026-12-01', peso_kg: atual }] }, HOJE);
      total++;
      const chegou = alvo < ini ? atual <= alvo : atual >= alvo;
      if (x.pct < 0 || x.pct > 100 || (x.pct === 100) !== chegou || x.atingida !== chegou || x.faltam < 0
        || (x.ritmo.previsao && x.ritmo.previsao <= HOJE)) {
        falhas.push(`invariante peso ini=${ini} alvo=${alvo} atual=${atual} → ${JSON.stringify(x)}`);
      }
    }
  }
}

// §7 Datas e tabela faltando
eq(R.hojeSP(new Date('2026-12-10T02:30:00Z')), '2026-12-09', '23h30 em SP ainda é o dia 9');
eq(R.diasEntre('2026-12-31', '2027-01-01'), 1, 'virada de ano');
eq(R.diasEntre('2028-02-28', '2028-03-01'), 2, 'bissexto');
eq(R.tabelaFaltando({ code: '42P01' }), true, '42P01');
eq(R.tabelaFaltando({ code: 'PGRST205', message: "Could not find the table 'public.metas_vida' in the schema cache" }), true, 'PGRST205');
eq(R.tabelaFaltando({ code: '23514', message: 'violates check constraint' }), false, 'outro erro não é tabela faltando');
eq(R.tabelaFaltando(null), false, 'sem erro');

console.log(falhas.length ? `❌ ${falhas.length}/${total}\n${falhas.slice(0, 15).join('\n')}` : `✅ ${total}/${total}`);
process.exit(falhas.length ? 1 : 0);
