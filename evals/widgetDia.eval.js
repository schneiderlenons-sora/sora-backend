// Widgets "Hoje" e "Hábitos" (fase 3): as regras puras de services/widgetDia.js.
// Rodar: node evals/widgetDia.eval.js
const assert = require('assert');
const { itensDeHoje, habitosDeHoje, MAX_ITENS, MAX_HABITOS } = require('../src/services/widgetDia');
const hi = require('../src/services/habitoIntervalo');

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, msg); n++; };
const fmt = (v) => `R$ ${v.toFixed(2).replace('.', ',')}`;

// ── Hoje ─────────────────────────────────────────────────────────────────────
{
  const ev = [
    { id: 'tar-1', source: 'tarefa', titulo: 'Tarefa: Ligar pro banco', hora: null },
    { id: 'comp-1', source: 'compromisso', titulo: 'Dentista', hora: '14:30:00' },
    { id: 'rec-1', source: 'recorrencia', titulo: 'Luz', valor: 243.5, pago: true },
    { id: 'comp-2', source: 'compromisso', titulo: 'Reunião', hora: '09:00' },
    { id: 'div-1', source: 'divida', titulo: 'Dívida: Óculos', valor: 0 },
    { id: 'tx-1', source: 'transacao', titulo: 'Mercado', valor: 50 },
    { id: 'comp-3-2026-12-09', source: 'compromisso', titulo: 'Viagem', periodo: { dia: 2, total: 3 } },
    { id: 'comp-4', source: 'compromisso', titulo: 'Remédio', periodo: { dia: 1, total: 1, intervalo: 10 } },
  ];
  const r = itensDeHoje(ev, { fmt });
  eq(r.itens.map((i) => i.id), ['comp-2', 'comp-1', 'tar-1', 'rec-1', 'div-1', 'comp-3-2026-12-09', 'comp-4'],
    'hora primeiro (09:00, 14:30), depois os sem hora na ordem do feed; transação fica de fora');
  eq(r.total, 7, 'total conta só o que aparece');
  eq(r.itens[0].hora, '09:00', 'hora curta');
  eq(r.itens[1].hora, '14:30', 'segundos cortados');
  eq(r.itens[2].titulo, 'Ligar pro banco', 'tira o prefixo "Tarefa: "');
  eq(r.itens[2].icone, '☑️', 'ícone de tarefa');
  eq(r.itens[2].tipo, 'tarefa', 'tipo pro ícone vetorial');
  eq(r.itens[3].detalhe, 'R$ 243,50', 'valor formatado na moeda do grupo');
  eq(r.itens[3].feito, true, 'conta fixa paga sai riscada');
  eq(r.itens[3].conta, true, 'conta fixa é conta');
  eq(r.itens[4].titulo, 'Óculos', 'tira o prefixo "Dívida: "');
  eq(r.itens[4].detalhe, null, 'valor zero não aparece');
  eq(r.itens[5].detalhe, 'dia 2 de 3', 'evento de vários dias');
  eq(r.itens[6].detalhe, 'a cada 10 dias', 'compromisso que se repete');
  eq(r.itens[0].conta, false, 'compromisso não é conta');
}
{
  const muitos = Array.from({ length: 13 }, (_, i) => ({ id: `c${i}`, source: 'compromisso', titulo: `C${i}` }));
  const r = itensDeHoje(muitos, { fmt });
  eq(r.itens.length, MAX_ITENS, 'corta no máximo');
  eq(r.mais, 13 - MAX_ITENS, '"e mais N"');
  eq(itensDeHoje([], { fmt }), { itens: [], mais: 0, total: 0 }, 'dia vazio');
  eq(itensDeHoje(null, { fmt }).total, 0, 'feed nulo não quebra');
  const longo = itensDeHoje([{ id: 'x', source: 'compromisso', titulo: 'a'.repeat(90) }], { fmt });
  eq(longo.itens[0].titulo.length, 60, 'título longo é cortado');
}

// ── Hábitos ──────────────────────────────────────────────────────────────────
const HOJE = '2026-12-09'; // quarta = 3
{
  const habitos = [
    { id: 'a', nome: 'Beber água', icone: '💧', cor: '#0ea5e9', dias_semana: [1, 2, 3, 4, 5, 6, 7], tipo: 'construir' },
    { id: 'b', nome: 'Academia', icone: '🏋️', cor: 'azul', dias_semana: [1, 3, 5], tipo: 'construir' },
    { id: 'c', nome: 'Inglês', icone: '📚', dias_semana: [2, 4], tipo: 'construir' },
    { id: 'd', nome: 'Não fumar', icone: '🚭', cor: '#ef4444', dias_semana: null, tipo: 'eliminar' },
    { id: 'e', nome: 'Trocar filtro', icone: '🔧', intervalo_dias: 10, intervalo_inicio: '2026-11-01', feitos_antes: ['2026-11-29'], tipo: 'construir' },
    { id: 'f', nome: 'Cortar cabelo', icone: '💈', intervalo_dias: 30, feitos_antes: ['2026-12-01'], tipo: 'construir' },
  ];
  const regs = [
    { habito_id: 'a', data: HOJE, concluido: true },
    { habito_id: 'b', data: HOJE, concluido: false },
  ];
  const r = habitosDeHoje(habitos, regs, HOJE);
  eq(r.habitos.map((h) => h.id), ['a', 'b', 'd', 'e'], 'só os do dia: sem o de ter/qui nem o de 30 dias feito há 8');
  eq(r.feitos, 1, 'um feito');
  eq(r.total, 4, 'quatro hoje');
  eq(r.habitos[0].feito, true, 'água feita');
  eq(r.habitos[1].feito, false, 'registro desmarcado não conta');
  eq(r.habitos[1].cor, '#7c3aed', 'cor inválida vira a padrão');
  eq(r.habitos[2].evitar, true, 'hábito de eliminar');
  ok(!r.habitos[0].evitar, 'hábito de construir');
  // O mesmo que a aba decide, hábito a hábito.
  for (const h of habitos) {
    const naAba = hi.ehDoDia(h, hi.feitosDe(h, regs), HOJE);
    eq(r.habitos.some((x) => x.id === h.id), naAba, `widget e aba concordam: ${h.nome}`);
  }
}
{
  // "A cada X dias" feito HOJE continua na lista (riscado), como na aba.
  const h = [{ id: 'e', nome: 'Filtro', intervalo_dias: 10, feitos_antes: ['2026-11-20'] }];
  const r = habitosDeHoje(h, [{ habito_id: 'e', data: HOJE, concluido: true }], HOJE);
  eq(r.habitos.map((x) => [x.id, x.feito]), [['e', true]], 'feito hoje continua, marcado');
  const sem = habitosDeHoje([], [], HOJE);
  eq(sem, { feitos: 0, total: 0, habitos: [], mais: 0 }, 'sem hábitos');
  const muitos = Array.from({ length: 15 }, (_, i) => ({ id: `h${i}`, nome: `H${i}` }));
  const m = habitosDeHoje(muitos, [], HOJE);
  eq([m.habitos.length, m.mais, m.total], [MAX_HABITOS, 15 - MAX_HABITOS, 15], 'corta e conta o resto');
  eq(m.habitos[0].icone, '✨', 'sem ícone vira o padrão');
}

console.log(`OK widgetDia: ${n} verificações (Hoje = feed do resumo da manhã; Hábitos = regra da aba)`);
