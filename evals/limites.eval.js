// =============================================================================
// EVAL do alerta de limite (services/limites) — a parte pura.
//
// Três caminhos dependem desta regra agora (zap, painel e Open Finance), e o
// erro aqui não estoura: o alerta simplesmente não chega, ou chega com o texto
// quebrado, e ninguém percebe até o cliente reclamar.
//
// Rodar:  npm run eval:limites
// =============================================================================
const { templateLimite, ALVO_GERAL, ALVO_GERAL_ANUAL, limpaCat,
        ehChaveAnual, chaveDoPeriodo, limitesDoMes } = require('../src/services/limites');

const falhas = [];
const ok = (c, m) => { if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(a === b, `${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`);

// ── 1. A frase tem de ler bem depois de "seu limite de ___" ────────────────
console.log('── 1. rótulo ──');
{
  eq(ALVO_GERAL, 'gasto geral', 'limite geral vira "gasto geral"');
  // "Aviso sobre o seu limite de geral." estava errado — foi correção do usuário.
  const frase = `Aviso sobre o seu limite de ${templateLimite('Ana', ALVO_GERAL, 80, 8, 10).params[1]}.`;
  eq(frase, 'Aviso sobre o seu limite de gasto geral.', 'frase montada');
  ok(!/limite de geral/.test(frase), 'nunca "de geral"');
}
console.log('  ok');

// ── 2. Parâmetros que a Cloud API aceita ───────────────────────────────────
// Recusa \n, tab e 4+ espaços seguidos; e parâmetro VAZIO também é rejeitado.
console.log('── 2. formato dos params ──');
{
  const casos = [
    templateLimite('Lenon Schneider', 'Alimentação', 82.4, 652, 800),
    templateLimite(null, null, 100, 1234.5, 1000),
    templateLimite('   ', '🍔 Alimentação', 95.6, 3.1, 3.5),
    templateLimite('Maria', 'Casa e decoração', 0, 0, 100),
  ];
  for (const c of casos) {
    eq(c.params.length, 5, 'sempre 5 parâmetros');
    for (const p of c.params) {
      ok(String(p).trim().length > 0, `param vazio em ${JSON.stringify(c.params)}`);
      ok(!/[\n\t]/.test(p), `quebra/tab em ${JSON.stringify(p)}`);
      ok(!/\s{4,}/.test(p), `4+ espaços em ${JSON.stringify(p)}`);
      // Espaço não separável (U+00A0) é o que o Intl injeta em style:currency —
      // invisível no editor e problema só em produção.
      ok(!/[  ]/.test(p), `espaço não separável em ${JSON.stringify(p)}`);
    }
  }
}
console.log('  ok');

// ── 3. Valores e percentual ────────────────────────────────────────────────
console.log('── 3. números ──');
{
  const p = templateLimite('Ana', 'Mercado', 82.4, 652, 800).params;
  eq(p[2], '82%', 'percentual arredondado, com %');
  eq(p[3], 'R$ 652,00', 'gasto formatado');
  eq(p[4], 'R$ 800,00', 'teto formatado');
  // Separador de milhar: sem ele "R$ 1234,50" lê como valor menor de relance.
  eq(templateLimite('A', 'x', 10, 1234.5, 15230.9).params[3], 'R$ 1.234,50', 'milhar no gasto');
  eq(templateLimite('A', 'x', 10, 1234.5, 15230.9).params[4], 'R$ 15.230,90', 'milhar no teto');
  // Estourar o teto é o caso mais comum do alerta.
  eq(templateLimite('A', 'x', 137.8, 1378, 1000).params[2], '138%', 'acima de 100% não trava');
  // Sujeira não pode virar NaN no meio da frase.
  eq(templateLimite('A', 'x', 10, null, undefined).params[3], 'R$ 0,00', 'null vira zero');
  ok(!templateLimite('A', 'x', NaN, 1, 1).params.some((v) => /NaN/.test(v)), 'nunca imprime NaN');
}
console.log('  ok');

// ── 4. Abertura do Don Baleone (o {{1}}) ───────────────────────────────────
//
// ⚠️ O {{1}} MUDOU em ago/2026. Era o primeiro nome do usuário ("Eaí, Lenon!");
// o corpo reescrito trata por "Chefe", que é a voz do agente, e o slot passou a
// receber a ABERTURA sorteada. Mandar o nome ali agora o colocaria no lugar da
// fala — sairia "Lenon" solto onde deveria estar a frase dele.
console.log('── 4. abertura do agente ──');
{
  const { VOZES } = require('../src/agentes');
  const aberturas = VOZES['don-baleone.limite'].abre;

  const p = templateLimite('Lenon Schneider Silva', 'x', 1, 1, 1, 'seed-a').params;
  ok(aberturas.includes(p[0]), `{{1}} é uma abertura do Don Baleone (veio "${p[0]}")`);
  ok(!p[0].includes('Lenon'), 'o nome do usuário NÃO vai mais no {{1}}');

  // Mesma pessoa = mesma fala; sem isso o aviso mudaria de tom entre a tentativa
  // do template e a do fallback.
  eq(templateLimite('X', 'x', 1, 1, 1, 'seed-a').params[0],
     templateLimite('Y', 'x', 1, 1, 1, 'seed-a').params[0], 'mesma seed = mesma abertura');

  // Nome ausente não influencia mais nada — e nenhum parâmetro pode sair vazio,
  // senão a Meta recusa a mensagem inteira.
  for (const nome of ['', null, '   ']) {
    const q = templateLimite(nome, 'x', 1, 1, 1, 'seed-b').params;
    ok(aberturas.includes(q[0]), `sem nome ainda sai a abertura (veio "${q[0]}")`);
    ok(q.every((v) => String(v).trim().length > 0), 'nenhum parâmetro sai vazio');
  }

  // O cabeçalho de imagem virou OBRIGATÓRIO: o modelo passou a ter header de
  // mídia, e sem o parâmetro a Meta recusa o envio.
  ok(/agentes\/whatsapp\/don-baleone\.png/.test(templateLimite('A', 'x', 1, 1, 1).opts.headerImage || ''),
    'manda a capa do Don Baleone no cabeçalho');
}
console.log('  ok');

// ── 5. Comparação de categoria (subcategoria conta pro pai) ────────────────
console.log('── 5. normalização ──');
{
  eq(limpaCat('🦷 Dentista'), 'dentista', 'tira emoji');
  eq(limpaCat('Alimentação'), 'alimentacao', 'tira acento');
  eq(limpaCat('  CASA e Decoração '), 'casa e decoracao', 'minúsculo e sem borda');
  eq(limpaCat(null), '', 'null vira vazio');
}
console.log('  ok');

// ── 6. LIMITE ANUAL: a chave e o que separa os dois tetos ──────────────────
//
// O teto anual mora na MESMA category_limits que o mensal, e quem os separa e
// o mes_referencia (2026 x 2026-09). Toda a feature se apoia nisso: se as duas
// chaves colidirem, gravar o teto do ano SOBRESCREVE o do mes.
console.log('── 6. limite anual ──');
{
  eq(ehChaveAnual('2026'), true,      'ano e chave anual');
  eq(ehChaveAnual('2026-09'), false,  'mes nao e chave anual');
  eq(ehChaveAnual(null), false,        'nulo nao e anual');
  eq(ehChaveAnual(''), false,          'vazio nao e anual');

  const hoje = '2026-09-24';
  eq(chaveDoPeriodo('anual', null, hoje),  '2026',    'anual sem ref usa o ano de hoje');
  eq(chaveDoPeriodo('mensal', null, hoje), '2026-09', 'mensal sem ref usa o mes de hoje');
  // Periodo ausente tem de continuar MENSAL: e o que a base inteira usa hoje,
  // e todo payload antigo chega sem esse campo.
  eq(chaveDoPeriodo(undefined, null, hoje), '2026-09', 'sem periodo = mensal');

  // ⚠️ A COLISAO E O ERRO QUE DESTRUIRIA DADO: mesma categoria com teto mensal
  // e anual precisa gerar chaves DIFERENTES, senao o upsert (que conflita por
  // grupo+categoria+mes_referencia) sobrescreve um com o outro.
  ok(chaveDoPeriodo('anual', null, hoje) !== chaveDoPeriodo('mensal', null, hoje),
     'teto anual e mensal da mesma categoria nunca colidem');

  // Ref explicita e ACEITA, mas sempre cortada no formato do periodo: mandar
  // 2026-09 pedindo anual grava 2026, nao uma chave de 7 que viraria mes.
  eq(chaveDoPeriodo('anual', '2026-09', hoje), '2026', 'anual corta a ref pro ano');
  eq(chaveDoPeriodo('mensal', '2026', hoje), '2026', 'mensal com ref curta devolve o que veio');

  // O rotulo entra depois de "seu limite de ___" no template aprovado.
  eq(ALVO_GERAL_ANUAL, 'gasto geral do ano', 'rotulo do teto geral anual');
  const fraseAno = `Aviso sobre o seu limite de ${ALVO_GERAL_ANUAL}.`;
  eq(fraseAno, 'Aviso sobre o seu limite de gasto geral do ano.', 'frase anual montada');
  ok(ALVO_GERAL_ANUAL !== ALVO_GERAL, 'anual e mensal tem rotulos distintos');
}
console.log('  ok');

// ── 7. Herança: o teto mensal continua valendo ─────────────────────────────
console.log('── 7. herança ──');
{
  const l = (categoria, mes_referencia, limite_mensal = 100, extra = {}) =>
    ({ id: `${categoria}-${mes_referencia}`, categoria, mes_referencia, limite_mensal, ativo: true, ...extra });
  const ver = (linhas, mes) => limitesDoMes(linhas, mes)
    .map((x) => `${x.categoria}:${x.limite_mensal}:${x.ativo !== false}`).sort().join(' ');

  const nov = [l('Lazer', '2026-11', 250, { alerta_enviado: true }), l('Saúde', '2026-11', 70)];
  eq(ver(nov, '2026-12'), 'Lazer:250:true Saúde:70:true', 'novembro vale em dezembro');
  eq(ver(nov, '2027-03'), 'Lazer:250:true Saúde:70:true', 'atravessa a virada do ano');
  eq(limitesDoMes(nov, '2026-12')[0].alerta_enviado, false, 'aviso é por mês');
  eq(limitesDoMes(nov, '2026-12')[0].herdado_de, '2026-11', 'marca a origem');
  eq(limitesDoMes(nov, '2026-11')[0].alerta_enviado, true, 'no próprio mês a flag vale');
  // Caso do chamado: recadastrou só um em dezembro e os outros seguem.
  eq(ver([...nov, l('Lazer', '2026-12', 300)], '2026-12'), 'Lazer:300:true Saúde:70:true', 'o mais novo vence, por categoria');
  eq(ver([...nov, l('lazer', '2026-12', 300)], '2026-12'), 'Saúde:70:true lazer:300:true', 'caixa diferente é o mesmo limite');
  // Apagado (teto 0) não volta, nem nos meses seguintes.
  const apagado = [...nov, l('Lazer', '2026-12', 0, { ativo: false })];
  eq(ver(apagado, '2026-12'), 'Saúde:70:true', 'apagado some');
  eq(ver(apagado, '2027-02'), 'Saúde:70:true', 'apagado não ressuscita');
  eq(ver(apagado, '2026-11'), 'Lazer:250:true Saúde:70:true', 'o histórico fica');
  eq(ver([...apagado, l('Lazer', '2027-01', 90)], '2027-02'), 'Lazer:90:true Saúde:70:true', 'recriado volta');
  // Pausado continua pausado.
  eq(ver([...nov, l('Saúde', '2026-12', 70, { ativo: false })], '2027-01'), 'Lazer:250:true Saúde:70:false', 'pausado segue pausado');
  // Antes do início da herança cada mês é o que foi gravado.
  eq(ver([l('Pet', '2026-09')], '2026-12'), '', 'setembro não ressuscita');
  eq(ver([l('Pet', '2026-09')], '2026-10'), '', 'passado continua igual');
  eq(ver([l('Pet', '2026-09')], '2026-09'), 'Pet:100:true', 'mês antigo mostra o dele');
  eq(ver([l('Carro', '2026', 5000)], '2027-01'), '', 'anual não vira mensal');
  eq(ver([l('Futuro', '2027-02')], '2026-12'), '', 'futuro não vale antes');
}
console.log('  ok');

console.log('');
if (falhas.length) {
  console.error(`❌ ${falhas.length} falha(s):`);
  falhas.forEach((f) => console.error('   · ' + f));
  process.exit(1);
}
console.log('✅ Alerta de limite: todos os casos passaram.');
