// =============================================================================
// EVAL — "a cobrança desta conta fixa já chegou do banco?" (a régua pura).
//
// Casos de verdade, medidos em 15/12/2026 (143 baixas manuais em grupos com
// banco): os que TÊM de ser perguntados e as coincidências que NÃO podem.
// A parte de rota (409, vínculo, /fundir) está em eval:quitacao.
//
// Rodar:  npm run eval:cobranca-previsto
// =============================================================================
const { vencimentoDa, combina, cobrancasProvaveis, baixaCombina, paresDeBaixa } = require('../src/services/cobrancaDoPrevisto');
const falhas = []; let n = 0;
const eq = (a, b, m) => { n++; if (JSON.stringify(a) !== JSON.stringify(b)) falhas.push(`${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`); };
const alvo = (descricao, valor, vencimento, categoria = 'Assinaturas', extra = {}) => ({ descricao, valor, vencimento, categoria, tipo: 'Gasto', ...extra });
let id = 0;
const tx = (observacao, valor, data, categoria = 'Outros', extra = {}) => ({ id: `t${++id}`, of_tx_id: `of${id}`, observacao, valor, data, categoria, tipo: 'Gasto', pago: true, recorrencia_id: null, ...extra });
const motivo = (a, t) => combina(a, t)?.motivo ?? null;

// ── Tem de perguntar ─────────────────────────────────────────────────────────
eq(motivo(alvo('Supabase', 120, '2026-12-05'), tx('SUPABASE', 144.65, '2026-12-03', 'Assinaturas')), 'nome', 'dólar: 120 × 144,65');
eq(motivo(alvo('Claude', 110, '2026-12-13'), tx('Claude', 113.85, '2026-12-14', 'Assinaturas')), 'nome', 'Claude 110 × 113,85');
eq(motivo(alvo('Academia', 150, '2026-12-05', 'Academia'), tx('Pix enviado Luiz Fernando', 150, '2026-12-05', 'Pix enviado')), 'valor', 'Pix a uma pessoa, mesmo valor e dia');
eq(motivo(alvo('Aluguel', 4400, '2026-12-10', 'Aluguel'), tx('JK - Gestor Imobiliario', 4782.05, '2026-12-07', 'Aluguel')), 'categoria', 'mesma categoria específica, reajuste de até 10%');
eq(motivo(alvo('Salário', 3000, '2026-12-05', 'Salário', { tipo: 'Recebimento' }), tx('SALARIO EMPRESA', 3100, '2026-12-04', 'Salário', { tipo: 'Recebimento' })), 'nome', 'recebimento também');

// ── Não pode ─────────────────────────────────────────────────────────────────
eq(motivo(alvo('Cartão Havan', 49.99, '2026-12-06', 'Compras'), tx('PIX ENVIADO CELSO', 50, '2026-12-12', 'Pix enviado')), null, '⚠️ 49,99 × 50,00 sem nome é coincidência');
eq(motivo(alvo('NETFLIX ENTRETENIMENTO BARUERI', 44.9, '2026-12-10', 'Netflix'), tx('LANCHETERIA CENTRAL BARUERI', 32, '2026-12-10', 'Restaurante')), null, '⚠️ só a cidade em comum e categorias que se desmentem');
eq(motivo(alvo('Vercel', 100, '2026-12-13', 'Assinaturas', { outras: ['Claude'] }), tx('Claude', 100, '2026-12-14', 'Assinaturas')), null, '⚠️ tem o nome de OUTRA conta fixa da pessoa');
eq(motivo(alvo('Supabase', 120, '2026-12-05'), tx('SUPABASE', 300, '2026-12-03', 'Assinaturas')), null, 'mais de 40% de diferença');
const supa = alvo('Supabase', 120, '2026-12-05');
eq(motivo(supa, tx('SUPABASE', 120, '2026-11-14')), null, '21 dias antes: é a do mês passado');
eq(motivo(supa, tx('SUPABASE', 120, '2026-11-15')), 'nome', '20 dias antes ainda vale (mesmo limite do vínculo)');
eq(motivo(supa, tx('SUPABASE', 120, '2026-12-20')), 'nome', '15 dias depois vale');
eq(motivo(supa, tx('SUPABASE', 120, '2026-12-21')), null, '16 dias depois não');
eq(motivo(alvo('Academia', 150, '2026-12-05', 'Academia'), tx('Pix Fulano', 150, '2026-12-13', 'Pix enviado')), null, 'sem nome, 8 dias já é longe');
for (const [k, v] of [['recorrencia_id', 'outra'], ['pago', false], ['transferencia', true], ['of_tx_id', null], ['tipo', 'Recebimento'], ['ignorar_em', 'tudo'], ['categoria', 'Fatura']]) {
  eq(motivo(supa, tx('SUPABASE', 120, '2026-12-05', 'Assinaturas', { [k]: v })), null, `fora: ${k}=${v}`);
}
eq(combina(null, tx('x', 1, '2026-12-05')), null, 'sem alvo'); eq(combina(alvo('x', 0, '2026-12-05'), tx('x', 0, '2026-12-05')), null, 'valor zero');

// ── Ordem e lista ────────────────────────────────────────────────────────────
{
  const l = [tx('SUPABASE', 144.65, '2026-12-03'), tx('SUPABASE', 121, '2026-12-06'), tx('PADARIA', 120, '2026-12-05')];
  const r = cobrancasProvaveis(supa, l);
  eq(r.map((x) => x.valor), [121, 144.65], '⚠️ valor mais próximo primeiro, e a coincidência de valor sai quando há nome');
  eq(cobrancasProvaveis(supa, []), [], 'lista vazia'); eq(cobrancasProvaveis(supa, null), [], 'null');
  eq(cobrancasProvaveis(supa, [1, 2, 3, 4, 5].map((i) => tx('SUPABASE', 120 + i, '2026-12-05'))).length, 3, 'no máximo 3');
}

// ── Vencimento ───────────────────────────────────────────────────────────────
eq(vencimentoDa({ dia_vencimento: 31 }, '2026-02'), '2026-02-28', 'dia 31 em fevereiro');
eq(vencimentoDa({ dia_vencimento: 5, frequencia: 'semanal' }, '2026-02'), null, 'semanal não');
eq(vencimentoDa({ dia_vencimento: 5 }, 'x'), null, 'competência inválida'); eq(vencimentoDa({}, '2026-02'), null, 'sem dia');

// ── Baixa já feita × cobrança que chegou depois ──────────────────────────────
{
  const recs = [
    { id: 'r1', descricao: 'Claude', categoria: 'Assinaturas', tipo: 'Gasto', valor: 110, dia_vencimento: 13, ativa: true },
    { id: 'r2', descricao: 'Vercel', categoria: 'Assinaturas', tipo: 'Gasto', valor: 100, dia_vencimento: 13, ativa: true },
  ];
  const baixa = (o = {}) => ({ id: 'b1', tipo: 'Gasto', valor: 110, data: '2026-12-15', pago: true, of_tx_id: null, recorrencia_id: 'r1', competencia: '2026-12', observacao: 'Claude', ...o });
  const cob = tx('Claude', 113.85, '2026-12-14', 'Assinaturas');
  eq(paresDeBaixa([baixa()], [cob], recs).map((p) => [p.previsto.id, p.banco.id]), [['b1', cob.id]], 'par achado com outro valor');
  eq(paresDeBaixa([baixa(), baixa({ id: 'b2' })], [cob], recs), [], '⚠️ duas baixas disputando a mesma cobrança: ninguém leva');
  eq(paresDeBaixa([baixa({ pago: false })], [cob], recs), [], 'pendente tem o caminho próprio');
  eq(paresDeBaixa([baixa({ dividida_com: 'Ana' })], [cob], recs), [], 'dividida não se apaga');
  eq(paresDeBaixa([baixa({ of_tx_id: 'x' })], [cob], recs), [], '⚠️ linha do banco nunca é a que sai');
  eq(paresDeBaixa([baixa({ recorrencia_id: 'sumiu' })], [cob], recs), [], 'conta fixa apagada');
  eq(!!baixaCombina(baixa(), cob, recs), true, 'a prova do /fundir aceita o par');
  eq(baixaCombina(baixa({ recorrencia_id: 'r2', valor: 100 }), cob, recs), null, '⚠️ e recusa o de outra conta fixa');
  eq(baixaCombina(baixa(), { ...cob, recorrencia_id: 'r2' }, recs), null, 'cobrança já usada');
}

console.log(falhas.length ? `✗ ${falhas.length} falha(s) de ${n}:\n  ${falhas.join('\n  ')}` : `✓ ${n} casos`);
process.exit(falhas.length ? 1 : 0);
