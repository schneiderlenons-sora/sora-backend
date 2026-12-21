// =============================================================================
// EVAL da aba "Vale a pena?" (services/valeAPena).
//
// O veredito é do Oráculo (saudeCompra, que tem o próprio eval). Aqui se trava
// o que a aba põe em volta dele: juros, comprometimento, atraso das metas,
// plano de guardar e a escolha entre à vista e parcelado. Um erro aqui é a
// tela dizendo "R$ 650 de parcela" para uma compra que custa R$ 779.
//
// Rodar:  npm run eval:vale-a-pena
// =============================================================================
const {
  analisar, analisarForma, montarCompra, parcelaPrice, taxaImplicita,
  comprometimento, mesesDeSobra, atrasoDasMetas, planoDeGuardar, ateQuantoCabe,
  rendaConhecida, somarMeses, TAXA_SUPOSTA, gastosCortaveis, ondeCortar,
} = require('../src/services/valeAPena');
const { avaliarCompra } = require('../src/services/saudeCompra');

const falhas = [];
let total = 0;
const ok = (c, m) => { total++; if (!c) falhas.push(m); };
const eq = (a, b, m) => ok(a === b, `${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`);
const R = (reais) => Math.round(reais * 100);

// Uma foto "saudável": ganha 6.000, gasta 4.000, sobra 2.000; 9.000 em caixa.
const fotoBase = (over = {}) => ({
  renda: { valor: R(6000), fonte: 'fixa', estavel: true, variacao: null },
  saida: { valor: R(4000), fonte: 'historico', compromissos: R(3000), historico: R(4000) },
  caixa: R(9000),
  cartao: { nome: 'Nubank', limite: R(12000), faturaAberta: R(1000), parcelasFuturas: 0 },
  faturasEmDia: true,
  ...over,
});
const extras = (over = {}) => ({ metas: [], hojeYM: '2026-12', ...over });

// ── 1. Juros ────────────────────────────────────────────────────────────────
console.log('── 1. juros ──');
{
  // O caso do vídeo de referência: 7.750 em 12x a 3% = 12x de ~779, total ~9.343.
  const p = parcelaPrice(R(7750), 12, 0.03);
  eq(p, 77858, 'Price 7.750 em 12x a 3% = R$ 778,58');
  eq(Math.round(p * 12 / 100), 9343, 'total pago ≈ R$ 9.343');

  // Sem juros arredonda PRA CIMA no centavo (o que a maquininha cobra).
  eq(parcelaPrice(R(100), 3, 0), 3334, '100 em 3x sem juros = 33,34');
  eq(parcelaPrice(R(100), 1, 0.03), R(100), '1x não tem juros');

  // A taxa implícita volta à taxa de origem.
  const t = taxaImplicita(R(7750), 12, 77858);
  ok(Math.abs(t - 0.03) < 0.0001, `taxa implícita ≈ 3% (veio ${t})`);
  eq(taxaImplicita(R(1200), 12, R(100)), 0, 'parcela × n = preço → sem juros');
  eq(taxaImplicita(R(1200), 12, R(90)), 0, 'parcela × n < preço → desconto, não juros');
}

// ── 2. montarCompra ─────────────────────────────────────────────────────────
console.log('── 2. montarCompra ──');
{
  const v = montarCompra({ preco: R(500), forma: 'vista' });
  eq(v.compra.forma, 'vista', 'à vista');
  eq(v.compra.totalPago, R(500), 'à vista paga o preço');
  eq(v.compra.parcelas, 1, 'à vista = 1 parcela');

  const ns = montarCompra({ preco: R(7750), forma: 'parcelado', parcelas: 12, juros: 'nao_sei' });
  eq(ns.compra.taxa, TAXA_SUPOSTA, '"não sei" supõe a taxa de loja');
  eq(ns.compra.taxaSuposta, true, '"não sei" marca que supôs');
  eq(ns.compra.juros, 77858 * 12 - R(7750), 'juros = total pago − preço');

  const sim = montarCompra({ preco: R(1000), forma: 'parcelado', parcelas: 10, juros: 'sim', parcelaInformada: R(120) });
  eq(sim.compra.parcela, R(120), 'juros "sim" usa a parcela que a pessoa informou');
  eq(sim.compra.totalPago, R(1200), 'total = parcela informada × n');
  eq(sim.compra.taxaSuposta, false, 'parcela informada não é suposição');
  ok(sim.compra.taxa > 0.03 && sim.compra.taxa < 0.04, `taxa implícita de 1.000 → 10×120 ≈ 3,5% (veio ${sim.compra.taxa})`);

  const simSem = montarCompra({ preco: R(1000), forma: 'parcelado', parcelas: 10, juros: 'sim' });
  eq(simSem.compra.taxaSuposta, true, 'juros "sim" sem a parcela cai na taxa suposta');

  const desc = montarCompra({ preco: R(1000), forma: 'parcelado', parcelas: 10, juros: 'sim', parcelaInformada: R(90) });
  eq(desc.compra.totalPago, R(1000), 'parcela que soma menos que o preço não vira total menor que o preço');
  eq(desc.compra.juros, 0, '…e não tem juros');

  const nao = montarCompra({ preco: R(1000), forma: 'parcelado', parcelas: 3, juros: 'nao' });
  eq(nao.compra.juros, 0, 'sem juros');
  eq(nao.compra.totalPago, R(1000), 'sem juros paga o preço (o centavo do arredondamento não vira juros)');

  eq(montarCompra({ preco: 0, forma: 'vista' }).ok, false, 'preço zero é recusado');
  eq(montarCompra({ preco: -R(10), forma: 'vista' }).ok, false, 'preço negativo é recusado');
  eq(montarCompra({ preco: R(100), forma: 'parcelado', parcelas: 1 }).ok, false, 'parcelado em 1x é recusado');
  eq(montarCompra({ preco: R(100), forma: 'parcelado', parcelas: 49 }).ok, false, 'mais de 48x é recusado');
  eq(montarCompra({ preco: R(2_000_000), forma: 'vista' }).ok, false, 'acima de R$ 1 milhão é recusado');
}

// ── 3. Comprometimento e meses de sobra ────────────────────────────────────
console.log('── 3. comprometimento ──');
{
  const c = comprometimento(R(6000), R(4000), R(600));
  ok(Math.abs(c.antes - 4000 / 6000) < 1e-9, 'antes = saída / renda');
  ok(Math.abs(c.depois - 4600 / 6000) < 1e-9, 'depois soma a parcela');
  eq(comprometimento(0, R(100), 0), null, 'sem renda não há porcentagem');

  eq(mesesDeSobra(R(4000), R(2000)), 2, '4.000 com sobra de 2.000 = 2 meses');
  eq(mesesDeSobra(R(4000), 0), null, 'sem sobra não há "meses de sobra"');
  eq(mesesDeSobra(R(4000), -R(10)), null, 'sobra negativa também não');
}

// ── 4. Metas ────────────────────────────────────────────────────────────────
console.log('── 4. metas ──');
{
  const metas = [
    { id: 'a', titulo: 'Viagem', valor_objetivo: R(5000), valor_atual: R(1000), data_alvo: '2027-07-15' },
    { id: 'b', titulo: 'Reserva', valor_objetivo: R(10000), valor_atual: R(2000), data_alvo: null },
    { id: 'c', titulo: 'Já deu', valor_objetivo: R(1000), valor_atual: R(1000), data_alvo: '2027-01-01' },
  ];
  const a = atrasoDasMetas(metas, 11.2);
  eq(a.length, 2, 'meta já alcançada não atrasa');
  eq(a[0].meses, 12, '11,2 meses de sobra = 12 meses de atraso (arredonda pra cima)');
  eq(a[0].antes, '2027-07', 'antes = mês da data-alvo');
  eq(a[0].depois, '2028-07', 'depois = data-alvo + atraso');
  eq(a[1].antes, null, 'meta sem data fica sem data');
  eq(a[1].depois, null, '…e sem data depois');
  eq(atrasoDasMetas(metas, 2)[0].meses, 2, 'número exato de meses não arredonda pra mais');
  eq(atrasoDasMetas(metas, null).length, 0, 'sem sobra, não há atraso calculável');
  eq(somarMeses('2026-12', 1), '2027-01', 'virada de ano');
  eq(somarMeses('2026-03', -3), '2025-12', 'meses pra trás');
}

// ── 5. Guardar e comprar à vista ───────────────────────────────────────────
console.log('── 5. guardar ──');
{
  // O caso do vídeo: 7.750 → 597/mês por 13 meses. Sobra de 2.000 → teto 600.
  const g = planoDeGuardar(R(7750), R(2000), '2026-12');
  eq(g.meses, 13, '7.750 a até 600/mês = 13 meses');
  eq(g.porMes, R(597), '…guardando só o necessário: 597/mês');
  eq(g.quando, '2028-01', '13 meses depois de dez/2026');
  ok(g.porMes <= R(600), 'nunca passa do teto de 30% da sobra');
  ok(g.porMes * g.meses >= R(7750), 'guardar porMes × meses junta o preço inteiro');
  eq(g.longe, false, '13 meses não é "longe"');
  eq(planoDeGuardar(R(7750), 0, '2026-12'), null, 'sem sobra não há plano de guardar');
  eq(planoDeGuardar(R(100000), R(1000), '2026-12').longe, true, 'mais de 5 anos guardando = longe');
  eq(planoDeGuardar(R(100), R(5000), '2026-12').meses, 1, 'compra pequena: 1 mês');
  eq(g.jaTem, 0, 'sem dinheiro acima da reserva, junta tudo');

  // ⚠️ O que já está guardado acima da reserva entra na conta.
  // 30.000 com 22.851 livres acima da reserva: falta 7.149.
  const comCaixa = planoDeGuardar(R(30000), R(2000), '2026-12', R(22851));
  eq(comCaixa.jaTem, R(22851), 'o que já tem acima da reserva aparece');
  eq(comCaixa.meses, 12, 'falta 7.149 a até 600/mês = 12 meses (não 50)');
  ok(comCaixa.porMes * comCaixa.meses + comCaixa.jaTem >= R(30000), 'já tem + guardado cobre o preço');
  eq(planoDeGuardar(R(5000), R(2000), '2026-12', R(6000)), null, 'já tem mais que o preço: nada a guardar');
  eq(planoDeGuardar(R(5000), R(2000), '2026-12', -R(3000)).jaTem, 0, 'caixa abaixo da reserva conta como zero, nunca negativo');
}

// ── 6. Análise de uma forma (veredito é o do Oráculo) ──────────────────────
console.log('── 6. analisarForma ──');
{
  const foto = fotoBase();
  const compra = montarCompra({ preco: R(3000), forma: 'parcelado', parcelas: 10, juros: 'nao' }).compra;
  const a = analisarForma(compra, foto, extras());
  const direto = avaliarCompra({ total: R(3000), parcela: compra.parcela, parcelas: 10, noCartao: true }, foto);
  eq(a.veredito, direto.veredito, 'o veredito é exatamente o do Oráculo');
  eq(a.veredito, 'pode', '10x de 300 com sobra de 2.000 pode');
  eq(a.guardar, null, 'quando pode, não sugere guardar');
  ok(Math.abs(a.mesesDeSobra - 1.5) < 1e-9, '3.000 com sobra de 2.000 = 1,5 mês');

  // No cartão, parcelado com juros trava o TOTAL financiado.
  const fotoLim = fotoBase({ cartao: { nome: 'X', limite: R(9000), faturaAberta: 0, parcelasFuturas: 0 } });
  const caro = montarCompra({ preco: R(7750), forma: 'parcelado', parcelas: 12, juros: 'nao_sei' }).compra;
  const lim = analisarForma(caro, fotoLim, extras());
  eq(lim.regras.cartao, false, '7.750 com juros = 9.343 não cabe em 9.000 de limite');
  eq(lim.veredito, 'nao', '…e não cabe no cartão é "não"');

  // Fora do cartão (carnê), o limite não entra.
  const carne = analisarForma(caro, fotoLim, extras({ noCartao: false }));
  eq(carne.noCartao, false, 'carnê não usa o cartão');
  eq(carne.regras.cartao, true, 'carnê não esbarra no limite');

  // Parcelado que não passa, mas o caixa já paga à vista: o caminho é à vista hoje.
  eq(lim.vistaHoje, null, 'caixa 9.000 − reserva 4.000 < 7.750: não dá à vista hoje');
  const fotoRica = fotoBase({ caixa: R(20000), cartao: { nome: 'X', limite: R(9000), faturaAberta: 0, parcelasFuturas: 0 } });
  const rica = analisarForma(caro, fotoRica, extras());
  eq(rica.veredito, 'nao', 'parcelado ainda não passa no limite…');
  eq(rica.vistaHoje && rica.vistaHoje.economia, caro.juros, '…mas à vista hoje economiza os juros');
  eq(rica.vistaHoje && rica.vistaHoje.sobraAcimaDaReserva, R(20000) - R(4000) - R(7750), '…e diz quanto sobra acima da reserva');
  eq(rica.guardar, null, 'com o dinheiro já guardado, não há "guarde por N meses"');
  eq(a.vistaHoje, null, 'quando o parcelado pode, não sugere à vista');

  // À vista: tira do caixa, a parcela mensal é zero.
  const vista = analisarForma(montarCompra({ preco: R(2000), forma: 'vista' }).compra, foto, extras());
  eq(vista.caixaDepois, R(7000), 'à vista: caixa depois = caixa − preço');
  ok(Math.abs(vista.comprometimento.depois - vista.comprometimento.antes) < 1e-9, 'à vista não muda o comprometimento mensal');
  eq(vista.noCartao, false, 'à vista não passa pelo cartão');

  // À vista que fura a reserva: "cuidado" com plano de guardar.
  const fura = analisarForma(montarCompra({ preco: R(7000), forma: 'vista' }).compra, foto, extras());
  eq(fura.veredito, 'cuidado', 'caixa 9.000 − 7.000 < reserva de 4.000 = cuidado');
  ok(fura.guardar && fura.guardar.porMes > 0, 'cuidado oferece o plano de guardar');

  // Sem renda: sem veredito, sem números derivados.
  const semRenda = analisarForma(compra, fotoBase({ renda: { valor: null, fonte: null, estavel: false, variacao: null } }), extras());
  eq(semRenda.veredito, null, 'sem renda não há veredito');
  eq(semRenda.comprometimento, null, 'sem renda não há comprometimento');
  eq(semRenda.metas.length, 0, 'sem renda não há atraso de metas');
  eq(semRenda.guardar, null, 'sem renda não há plano de guardar');
}

// ── 7. "Quero que você decida" ─────────────────────────────────────────────
console.log('── 7. decidir ──');
{
  // Sem juros e os dois "pode": parcelado (o dinheiro fica na conta).
  const r1 = analisar({ preco: R(1000), forma: 'decidir', parcelas: 5, juros: 'nao' }, fotoBase(), extras());
  eq(r1.decidiu, true, 'decidir marca que escolheu');
  eq(r1.principal.compra.forma, 'parcelado', 'empate sem juros → parcelado');
  eq(r1.alternativa.compra.forma, 'vista', 'a outra forma vem como alternativa');

  // Com juros e os dois "pode": à vista (mais barato).
  const r2 = analisar({ preco: R(1000), forma: 'decidir', parcelas: 5, juros: 'nao_sei' }, fotoBase(), extras());
  eq(r2.principal.compra.forma, 'vista', 'empate com juros → à vista');

  // À vista fura a reserva, parcelado sem juros cabe: parcelado.
  // 12x de 583,34 = 29% da sobra de 2.000.
  const r3 = analisar({ preco: R(7000), forma: 'decidir', parcelas: 12, juros: 'nao' }, fotoBase(), extras());
  eq(r3.principal.compra.forma, 'parcelado', 'veredito melhor ganha do mais barato');
  eq(r3.principal.veredito, 'pode', '…e o parcelado de 583 cabe');
  eq(r3.alternativa.veredito, 'cuidado', '…enquanto à vista fura a reserva');

  // À vista do caixa: com muito guardado, compra grande cabe (não é "parcela do mês").
  const rica = analisarForma(montarCompra({ preco: R(7000), forma: 'vista' }).compra, fotoBase({ caixa: R(50000) }), extras());
  eq(rica.veredito, 'pode', 'à vista 7.000 com 50.000 guardados e sobra de 2.000 = pode');
  const semDinheiro = analisarForma(montarCompra({ preco: R(12000), forma: 'vista' }).compra, fotoBase(), extras());
  eq(semDinheiro.veredito, 'nao', 'à vista maior que o caixa = não');
  const mesNegativo = analisarForma(montarCompra({ preco: R(1000), forma: 'vista' }).compra,
    fotoBase({ caixa: R(50000), saida: { valor: R(6500), fonte: 'historico', compromissos: 0, historico: R(6500) } }), extras());
  eq(mesNegativo.veredito, 'cuidado', 'à vista com o mês já negativo = cuidado (gasta o guardado)');

  eq(analisar({ preco: 0, forma: 'decidir', parcelas: 5 }, fotoBase(), extras()).ok, false, 'decidir valida o preço');
}

// ── 8. Até quanto cabe ─────────────────────────────────────────────────────
console.log('── 8. até quanto cabe ──');
{
  const n = { folga: R(2000), caixa: R(9000), reservaAlvo: R(4000), limiteDisponivel: null };
  const semJuros = montarCompra({ preco: R(9000), forma: 'parcelado', parcelas: 10, juros: 'nao' }).compra;
  eq(ateQuantoCabe(semJuros, n), R(6000), '10x de até 600 = até 6.000');
  const comLimite = ateQuantoCabe(semJuros, { ...n, limiteDisponivel: R(4500) });
  eq(comLimite, R(4500), 'o limite livre do cartão também segura');
  const vista = montarCompra({ preco: R(9000), forma: 'vista' }).compra;
  eq(ateQuantoCabe(vista, n), R(5000), 'à vista: caixa acima da reserva');
  eq(ateQuantoCabe(vista, { ...n, caixa: R(1000) }), 0, 'caixa abaixo da reserva = 0, nunca negativo');
  const comJuros = montarCompra({ preco: R(9000), forma: 'parcelado', parcelas: 10, juros: 'nao_sei' }).compra;
  ok(ateQuantoCabe(comJuros, n) < R(6000), 'com juros, cabe menos que sem juros');
}

// ── 9. Renda conhecida ─────────────────────────────────────────────────────
console.log('── 9. renda conhecida ──');
{
  eq(rendaConhecida({ valor: R(6000) }, { valor: R(4000) }), true, 'renda coerente');
  eq(rendaConhecida({ valor: null }, { valor: R(4000) }), false, 'sem renda');
  eq(rendaConhecida({ valor: R(50) }, { valor: R(4000) }), false, 'renda de 50 contra saída de 4.000 é renda desconhecida');
  eq(rendaConhecida({ valor: R(3000) }, { valor: 0 }), true, 'sem saída conhecida, a renda vale');
}

// ── 10. Onde cortar ─────────────────────────────────────────────────────────
console.log('── 10. onde cortar ──');
{
  const cats = [
    { id: 1, nome: 'Delivery', parent_id: null }, { id: 2, nome: 'iFood', parent_id: 1 },
    { id: 3, nome: 'Alimentação', parent_id: null }, { id: 4, nome: 'Restaurante', parent_id: 3 },
    { id: 5, nome: 'Supermercado', parent_id: 3 }, { id: 6, nome: 'Transporte', parent_id: null },
    { id: 7, nome: 'Uber', parent_id: 6 }, { id: 8, nome: 'Encomendas', parent_id: null },
    { id: 9, nome: 'Amazon', parent_id: 8 },
  ];
  const g = gastosCortaveis({
    'iFood': R(900), '🛵 Delivery': R(300), 'Restaurante': R(600), 'Supermercado': R(1500),
    'Pix enviado': R(500), 'Uber': R(150), 'Amazon': R(300), 'Mercado': R(100),
  }, cats, 3);
  eq(g.map((x) => x.nome).join(','), 'Delivery,Restaurante,Encomendas,Uber',
    'iFood e "🛵 Delivery" somam em Delivery; Amazon vira Encomendas; mercado, supermercado e Pix ficam fora');
  eq(g[0].media, R(400), 'média mensal: (900 + 300) / 3');
  eq(gastosCortaveis({ iFood: R(300) }, cats, 0).length, 0, 'sem meses, sem média');

  // fotoBase: sobra 2.000; fixas 3.000, histórico 4.000 → dá pra cortar até 1.000.
  const gastos = [{ nome: 'Delivery', media: R(2000) }, { nome: 'Lazer', media: R(1000) }, { nome: 'Compras', media: R(800) }];
  const parc = montarCompra({ preco: R(9000), forma: 'parcelado', parcelas: 10, juros: 'nao' }).compra;   // 10x de 900
  const a = analisarForma(parc, fotoBase(), extras({ gastos }));
  eq(a.veredito, 'cuidado', '900 de parcela numa sobra de 2.000 (45%) = cuidado');
  eq(a.cortes && a.cortes.falta, R(1000), 'precisa de 3.000 de sobra pra 900 caber em 30%: faltam 1.000');
  eq(a.cortes && a.cortes.cortes.map((c) => c.corte).join(','), [R(600), R(300), R(100)].join(','),
    'corta até 30% de cada, do maior pro menor, e só o que falta no último');
  eq(a.cortes && a.cortes.total, R(1000), 'o total cobre a falta');
  const depois = analisarForma(parc, fotoBase({ saida: { valor: R(3000), fonte: 'historico', compromissos: R(3000), historico: R(3000) } }), extras());
  eq(depois.veredito, 'pode', 'cortando os 1.000, a mesma compra vira pode');

  eq(analisarForma(parc, fotoBase({ saida: { valor: R(4000), fonte: 'compromissos', compromissos: R(4000), historico: R(3500) } }), extras({ gastos })).cortes, null,
    'saída vinda das contas fixas: cortar delivery não muda a conta, não sugere');
  eq(analisarForma(parc, fotoBase(), extras({ gastos: [{ nome: 'Delivery', media: R(2000) }] })).cortes, null,
    '30% de uma categoria só não cobre: não sugere corte pela metade');
  const pequena = montarCompra({ preco: R(5000), forma: 'parcelado', parcelas: 10, juros: 'nao' }).compra;
  eq(analisarForma(pequena, fotoBase(), extras({ gastos })).cortes, null, 'já é pode: nada a cortar');
  const semLimite = fotoBase({ cartao: { nome: 'Nubank', limite: R(5000), faturaAberta: 0, parcelasFuturas: 0 } });
  eq(analisarForma(parc, semLimite, extras({ gastos })).cortes, null, 'o limite não cobre: cortar não resolve');
  const vista = montarCompra({ preco: R(9000), forma: 'vista' }).compra;
  eq(analisarForma(vista, fotoBase(), extras({ gastos })).cortes, null, 'à vista não tem parcela pra caber');

  // À vista NO CRÉDITO (o WhatsApp sabe pela frase): confere o limite, não o caixa.
  const credito = analisarForma(montarCompra({ preco: R(11500), forma: 'vista' }).compra, fotoBase(), extras({ vistaNoCartao: true }));
  eq(credito.noCartao, true, 'à vista no crédito usa o cartão');
  eq(credito.regras.cartao, false, 'à vista no crédito: 11.500 passa dos 11.000 livres');
  eq(credito.veredito, 'nao', 'não cabe no cartão = não');
  eq(credito.regras.temODinheiro, undefined, 'no crédito não é julgado pelo caixa');
}

if (falhas.length) {
  console.log(`\n❌ ${falhas.length} de ${total} falharam:`);
  for (const f of falhas) console.log('  -', f);
  process.exit(1);
}
console.log(`\n✅ ${total} ok`);
