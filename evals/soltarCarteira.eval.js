// =============================================================================
// EVAL — soltar a carteira do banco (devolver conta órfã ao uso manual).
//
// ⚠️ O ERRO CARO AQUI É SOLTAR UMA CARTEIRA COM CONEXÃO VIVA. O sync a
// recriaria no próximo passe e o histórico se partiria em duas contas — o
// estrago que já existe na base ("BTG Banking" 321 transações × "BTG Banking
// (OF)" 540) e que esta função existe para desfazer, não para repetir.
//
// Rodar: node evals/soltarCarteira.eval.js
// =============================================================================
const { podeSoltar, planoDeSoltar, venceuComOBanco } = require('../src/services/soltarCarteira');

const falhas = [];
const eq = (a, b, m) => { if (a !== b) falhas.push(`${m} (esperado ${JSON.stringify(b)}, veio ${JSON.stringify(a)})`); };

const ORFA = { id: 'w1', nome: 'BTG Banking', of_conta_id: 'acc-1', of_consent_id: 'consent-morto' };
const VIVA = { id: 'w2', nome: 'Nubank', of_conta_id: 'acc-2', of_consent_id: 'consent-vivo' };
const MANUAL = { id: 'w3', nome: 'Dinheiro', of_conta_id: null, of_consent_id: null };
const vivos = (...ids) => new Set(ids);

console.log('-- 1. carteira ORFA pode ser solta --');
{
  const r = podeSoltar(ORFA, vivos('consent-vivo'));
  eq(r.pode, true, '§1 o consentimento dela nao esta na lista de vivos');
}
console.log('  ok');

console.log('-- 2. CONEXAO VIVA NAO solta (o sync recriaria a conta) --');
{
  const r = podeSoltar(VIVA, vivos('consent-vivo', 'outro'));
  eq(r.pode, false, '§2 recusa');
  eq(r.motivo, 'conexao_viva', '§2 com motivo proprio');
  eq(/Desconecte/.test(r.erro), true, '§2 e diz o que fazer antes');
}
console.log('  ok');

console.log('-- 3. SEM A LISTA DE CONEXOES, NAO SOLTA --');
{
  // Falha de leitura nao pode virar "entao esta orfa": seria soltar uma conta
  // viva por causa de um solucho de rede.
  for (const semLista of [null, undefined, [], 'erro', 0, {}]) {
    const r = podeSoltar(ORFA, semLista);
    eq(r.pode, false, `§3 ${JSON.stringify(semLista)} -> recusa`);
    eq(r.motivo, 'conexoes_indisponiveis', `§3 ${JSON.stringify(semLista)} motivo certo`);
  }
  // Um Set VAZIO e resposta legitima ("nenhuma conexao viva"), nao ausencia.
  eq(podeSoltar(ORFA, new Set()).pode, true, '§3 Set vazio = nenhuma conexao viva -> solta');
}
console.log('  ok');

console.log('-- 4. carteira que JA e manual --');
{
  const r = podeSoltar(MANUAL, vivos());
  eq(r.pode, false, '§4 recusa (nao ha o que soltar)');
  eq(r.motivo, 'ja_manual', '§4 com motivo proprio');
}
console.log('  ok');

console.log('-- 5. carteira inexistente --');
{
  const r = podeSoltar(null, vivos());
  eq(r.pode, false, '§5 recusa');
  eq(r.motivo, 'nao_encontrada', '§5 com motivo proprio');
}
console.log('  ok');

console.log('-- 6. LEGADA sem consentimento gravado: pode soltar --');
{
  // Nenhum sync a reivindica, entao nao ha risco de recriacao.
  const legada = { id: 'w9', nome: 'Itaú', of_conta_id: 'acc-9', of_consent_id: null };
  eq(podeSoltar(legada, vivos('consent-vivo')).pode, true, '§6 sem consent -> solta');
}
console.log('  ok');

console.log('-- 7. o patch mexe SO nos vinculos --');
{
  const p = planoDeSoltar();
  eq(Object.keys(p).sort().join(','), 'of_consent_id,of_conta_id', '§7 exatamente 2 campos');
  eq(p.of_conta_id, null, '§7 zera a conta do banco');
  eq(p.of_consent_id, null, '§7 e o consentimento');
  // ⚠️ nome e saldo FORA: as transacoes casam por `carteira_nome`, e mexer no
  // nome aqui transformaria 2.370 lancamentos em conta-fantasma.
  eq('nome' in p, false, '§7 NAO toca no nome');
  eq('saldo' in p, false, '§7 NAO toca no saldo');
  eq('tipo' in p, false, '§7 NAO toca no tipo');
}
console.log('  ok');

console.log('-- 8. CARTAO solto: linha de corte e limite do banco --');
(async () => {
  const { faturasAtrasadas } = require('../src/services/faturaAtrasada');
  const { valorExibido } = require('../src/services/faturaVista');
  {
    const p = planoDeSoltar({ tipo: 'Crédito' }, '2026-12-14');
    eq(Object.keys(p).sort().join(','), 'of_consent_id,of_conta_id,of_limite_usado,of_solto_em', '§8 cartao: 4 campos');
    eq(p.of_solto_em, '2026-12-14', '§8 guarda o dia');
    eq(p.of_limite_usado, null, '§8 limite usado do banco nao fica congelado');
    eq(Object.keys(planoDeSoltar({ tipo: 'Corrente' }, '2026-12-14')).length, 2, '§8 conta continua com 2 campos');
    eq(venceuComOBanco({ of_solto_em: '2026-12-14' }, '2026-12-13'), true, '§8 venceu antes');
    eq(venceuComOBanco({ of_solto_em: '2026-12-14' }, '2026-12-14'), false, '§8 vence no dia: ja e da pessoa');
    eq(venceuComOBanco({ of_solto_em: null }, '2020-01-01'), false, '§8 manual de sempre: sem corte');
    eq(venceuComOBanco(undefined, '2020-01-01'), false, '§8 leitura que falhou: sem corte');
  }
  {
    // Fecha 5, vence 15. Nenhum pagamento conhecido: o caso do banco desconectado.
    const base = { id: 'c', tipo: 'Crédito', of_conta_id: null, dia_fechamento: 5, dia_vencimento: 15 };
    const status = async () => ({ fatura: 100, pago: 0, restante: 100 });
    const comps = async (c, hoje) => (await faturasAtrasadas(c, { hoje, status })).map((x) => x.competencia).join();
    eq((await comps({ ...base, of_solto_em: null }, '2026-12-20')).split(',').length, 6, '§8 manual de sempre segue acusando');
    eq(await comps({ ...base, of_solto_em: '2026-12-20' }, '2026-12-20'), '', '§8 recem solto: nenhum atraso falso');
    eq(await comps({ ...base, of_solto_em: '2026-12-10' }, '2026-12-20'), '2026-12', '§8 so a que venceu depois de solto');
    eq(await comps({ ...base, of_solto_em: '2026-12-15' }, '2027-02-20'), '2027-02,2027-01,2026-12', '§8 e as seguintes, normalmente');
  }
  {
    // Fatura que o banco fechou em R$ 250; a nossa soma e 180.
    const solto = { id: 'c', of_conta_id: null, of_solto_em: '2026-12-10', dia_fechamento: 5, dia_vencimento: 15, saldo: -999 };
    const st = { fatura: 180, pago: 0, restante: 180, ciclo: { ini: '2026-11-06', fim: '2026-12-05', venc: '2026-12-15' } };
    let leu = 0;
    const deps = (pags = []) => ({
      faturasBanco: async () => { leu++; return [{ competencia: '2026-12', total: 250, pago: 0, fechamento: '2026-12-05' }]; },
      pagamentosDaFatura: async () => pags,
      parcelasPrevistas: async () => ({ linhas: [], total: 77 }),
    });
    const v = await valorExibido(solto, '2026-12', st, deps());
    eq(v.fatura, 250, '§8 fatura fechada pelo banco segue com o valor dele');
    const pg = await valorExibido(solto, '2026-12', st, deps([{ valor: 250, data: '2026-12-12' }]));
    eq(pg.restante, 0, '§8 e o pagamento registrado na Sora quita');
    const prox = await valorExibido(solto, '2027-01', { ...st, ciclo: { ini: '2026-12-06', fim: '2027-01-05', venc: '2027-01-15' } }, deps());
    eq(prox.fatura, 180, '§8 fatura nova: so os lancamentos (nem saldo congelado, nem parcela prevista)');
    leu = 0;
    const manual = await valorExibido({ ...solto, of_solto_em: null }, '2026-12', st, deps());
    eq(manual.fatura, 180, '§8 manual de sempre: a soma, como antes');
    eq(leu, 0, '§8 e sem consulta a mais ao banco');
  }
  console.log('  ok');

console.log('');
  if (falhas.length) {
    console.error(`x ${falhas.length} falha(s):`);
    falhas.forEach((f) => console.error('  ·', f));
    process.exit(1);
  }
  console.log('OK soltarCarteira: solta a orfa, NUNCA uma com conexao viva, e cartao solto nao ganha atraso falso');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
