// EVAL — créditos do Consultor (IA), migration 236 (services/consultorCreditos.js).
// Rodar: node evals/consultorCreditos.eval.js
const C = require('../src/services/consultorCreditos');
let ok = 0; const falhas = [];
const eq = (a, b, m) => (JSON.stringify(a) === JSON.stringify(b) ? ok++ : falhas.push(`${m}\n  esperado ${JSON.stringify(b)}\n  veio     ${JSON.stringify(a)}`));
const agora = new Date('2026-12-21T15:00:00Z');

// Quanto o plano dá por mês
eq(C.mensalDoPlano({ plano: 'basico' }, agora), 30, 'Básico: 30');
eq(C.mensalDoPlano({ plano: 'premium' }, agora), 80, 'Premium: 80');
eq(C.mensalDoPlano({ plano: 'black' }, agora), 80, 'Black = Premium');
eq(C.mensalDoPlano({ plano: 'platinum' }, agora), 150, 'Platinum: 150');
eq(C.mensalDoPlano({ plano: 'premium', vitalicio: true }, agora), 0, 'vitalício começa sem crédito');
eq(C.mensalDoPlano({ plano: 'kit', vitalicio: true }, agora), 0, 'Kit: 0');
eq(C.mensalDoPlano({ plano: 'gratis' }, agora), 0, 'modo grátis: 0');
eq(C.mensalDoPlano({ plano: 'inativo' }, agora), 0, 'sem plano: 0');
eq(C.mensalDoPlano({ plano: 'xyz' }, agora), 0, 'plano desconhecido: 0');
eq(C.mensalDoPlano(null, agora), 0, 'sem linha: 0');
eq(C.mensalDoPlano({ plano: 'premium', plano_valido_ate: '2026-12-20T00:00:00Z' }, agora), 0, 'plano vencido: 0');
eq(C.mensalDoPlano({ plano: 'premium', plano_valido_ate: '2027-01-20T00:00:00Z' }, agora), 80, 'plano em dia: conta');

// Ciclo em São Paulo (virada do mês)
eq(C.cicloSP(new Date('2027-01-01T02:00:00Z')), '2026-12', '23h de 31/12 em SP ainda é dezembro');
eq(C.cicloSP(new Date('2027-01-01T03:30:00Z')), '2027-01', '00h30 de 1/1 em SP já é janeiro');

// Custo em dólar
const uso = { entrada: 3000, cacheLido: 10000, cacheEscrito: 0, saida: 400 };
eq(Math.round(C.custoUsd('claude-sonnet-5-5', uso) * 1e6), 11000, 'Sonnet: 3k×2 + 10k×0,10 + 400×10 = US$ 0,011');
eq(C.custoUsd('modelo-que-nao-existe', uso), 0, 'modelo sem preço: 0 (não inventa)');
eq(C.custoUsd('gpt-6.2-sol', null), 0, 'sem uso: 0');

// Créditos por mensagem (1 crédito = até R$ 0,10)
eq(C.creditosDaMensagem(0, 5.5), 1, 'resposta de custo zero ainda gasta 1');
eq(C.creditosDaMensagem(0.011, 5.5), 1, 'pergunta comum (R$ 0,06): 1');
eq(C.creditosDaMensagem(0.10 / 5.5, 5.5), 1, 'exatamente R$ 0,10: 1 (não arredonda pra 2 por float)');
eq(C.creditosDaMensagem(0.0185, 5.5), 2, 'R$ 0,10175: 2');
eq(C.creditosDaMensagem(0.045, 5.5), 3, 'análise grande (R$ 0,25): 3');
eq(C.creditosDaMensagem(5, 5.5), 5, 'teto de 5 por mensagem');
eq(C.creditosDaMensagem(-1, 5.5), 1, 'custo negativo é tratado como zero');

// Quanto o saldo rende
eq(C.mensagensQueRendem(72, 1), 72, '72 créditos, média 1: 72 mensagens');
eq(C.mensagensQueRendem(72, 1.5), 48, 'média 1,5: 48');
eq(C.mensagensQueRendem(1, 1.4), 0, 'não promete mensagem que não cabe');
eq(C.mensagensQueRendem(10, 0), 10, 'média zero vira 1');
eq(C.mensagensQueRendem(0, 1), 0, 'sem saldo: 0');
eq(C.mediaDeCreditos([]), 1, 'sem histórico: média 1');
eq(C.mediaDeCreditos([-1, -1, -3]), 1.7, 'média dos usos (negativos no extrato)');

// Margem dos pacotes propostos (R$ 6 / 10,90 / 16,90), no pior caso do crédito
const taxa = (p) => p * 0.0399 + 0.39;
for (const [preco, creditos] of [[6, 30], [10.9, 60], [16.9, 100]]) {
  const sobra = preco - taxa(preco) - creditos * C.VALOR_DO_CREDITO_BRL;
  eq(sobra > 0, true, `pacote R$ ${preco} com ${creditos} créditos não dá prejuízo (sobra R$ ${sobra.toFixed(2)})`);
}
// E os planos: usando TUDO, o custo fica até 30% da mensalidade
for (const [plano, preco] of [['basico', 19.9], ['premium', 29.9], ['platinum', 49.9]]) {
  const pct = (C.MENSAL[plano] * C.VALOR_DO_CREDITO_BRL) / preco;
  eq(pct <= 0.31, true, `${plano}: custo máximo ${(pct * 100).toFixed(0)}% da mensalidade`);
}

eq(C.semTabela({ code: '42P01', message: 'relation "consultor_uso" does not exist' }), true, 'reconhece a falta da migration');
eq(C.semTabela({ code: 'PGRST202', message: 'Could not find the function public.consultor_usar_creditos' }), true, 'reconhece a falta da função');
eq(C.semTabela({ code: '23505', message: 'duplicate key' }), false, 'outro erro não é confundido');

console.log(`consultor-creditos: ${ok} ok, ${falhas.length} falha(s)`); falhas.forEach((f) => console.log('✗', f)); process.exit(falhas.length ? 1 : 0);
