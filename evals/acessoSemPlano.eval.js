// Quem para de pagar perde o acesso — avisos, WhatsApp e plano vencido.
// node evals/acessoSemPlano.eval.js  (sem rede: banco e envio são dublês)
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'eval';   // só pra os módulos carregarem; a IA é dublê
const path = require('path');
const raiz = path.join(__dirname, '..', 'src');
let ok = 0, falhas = 0;
const t = (nome, cond) => { if (cond) ok++; else { falhas++; console.log('✗', nome); } };

// ── Dublê do banco ──────────────────────────────────────────────────────────
const banco = { users: [], transacoes_pendentes: [] };
const lidas = [];
const gravacoes = [];
function from(tabela) {
  const filtros = []; let patch = null;
  const linhas = () => (banco[tabela] || []).filter((l) => filtros.every((f) => f(l)));
  const fim = () => {
    lidas.push(tabela);
    const l = linhas();
    if (patch) { l.forEach((x) => Object.assign(x, patch)); gravacoes.push({ tabela, patch, n: l.length }); }
    return { data: l, error: null, count: l.length };
  };
  const q = new Proxy({}, { get(_, k) {
    if (k === 'then') return (res, rej) => Promise.resolve(fim()).then(res, rej);
    if (k === 'single' || k === 'maybeSingle') return async () => ({ data: fim().data[0] || null, error: null });
    return (...a) => {
      if (k === 'eq') filtros.push((l) => l[a[0]] === a[1]);
      if (k === 'lt') filtros.push((l) => l[a[0]] != null && String(l[a[0]]) < String(a[1]));
      if (k === 'not' && a[1] === 'in') filtros.push((l) => !a[2].includes(`"${l[a[0]]}"`));
      if (k === 'update') patch = a[0];
      return q;
    };
  } });
  return q;
}
const dubla = (rel, exp) => { const id = require.resolve(path.join(raiz, rel)); require.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
const supabase = { from };
const enviados = [];
const envia = async (phone, m) => { enviados.push({ phone, texto: typeof m === 'string' ? m : m?.message }); return true; };
dubla('db/supabase.js', supabase);
dubla('services/mensageiro.js', { enviarTexto: envia, enviarMenu: envia, enviarLink: envia, enviarBotaoLink: envia, enviarImagem: envia });

dubla('services/ia.js', { interpretarMensagem: async () => ({ acao: 'conversa', resposta: 'oi' }), classificarIntencao: async () => 'finance' });

(async () => {
  const { semAcesso } = require('../src/config/planos');
  t('inativo não tem acesso', semAcesso({ plano: 'inativo' }));
  t('plano nulo no banco não tem acesso', semAcesso({ plano: null }));
  for (const p of ['gratis', 'basico', 'kit', 'premium', 'platinum', 'black']) t(`${p} tem acesso`, !semAcesso({ plano: p }));
  t('vitalício nunca é cortado', !semAcesso({ plano: 'inativo', vitalicio: true }));
  t('coluna não lida não corta', !semAcesso({ id: 'x' }) && !semAcesso(null));

  // ── Avisos automáticos ────────────────────────────────────────────────────
  const { avisosLigados } = require('../src/services/avisos');
  banco.users = [
    { id: 'saiu', plano: 'inativo', avisos_ativos: true },
    { id: 'paga', plano: 'premium', avisos_ativos: true },
    { id: 'desligou', plano: 'premium', avisos_ativos: false },
    { id: 'saiuEdesligou', plano: 'inativo', avisos_ativos: false },
    { id: 'vital', plano: 'inativo', vitalicio: true },
    { id: 'gratis', plano: 'gratis' },
  ];
  t('quem saiu não recebe aviso', !(await avisosLigados('saiu')));
  t('quem saiu recebe o aviso de desligar banco', await avisosLigados('saiu', { mesmoSemPlano: true }));
  t('e a resposta não contamina o cache', !(await avisosLigados('saiu')));
  t('quem paga recebe', await avisosLigados('paga'));
  t('quem desligou não recebe', !(await avisosLigados('desligou')));
  t('quem saiu e desligou não recebe nem esse', !(await avisosLigados('saiuEdesligou', { mesmoSemPlano: true })));
  t('vitalício recebe', await avisosLigados('vital'));
  t('grátis continua como era', await avisosLigados('gratis'));

  // ── Plano vencido ─────────────────────────────────────────────────────────
  const { planoAposVencer, encerrarVencidos, MAXIMO_POR_VEZ } = require('../src/services/vencimentoPlano');
  const agora = Date.parse('2026-12-17T12:00:00Z');
  const em = (dias) => new Date(agora + dias * 864e5).toISOString();
  const u = (x) => ({ plano: 'premium', plano_valido_ate: em(-3), ...x });
  t('venceu há 3 dias → inativo', planoAposVencer(u(), agora) === 'inativo');
  t('venceu ontem → ainda na folga', planoAposVencer(u({ plano_valido_ate: em(-1) }), agora) === null);
  t('vence no futuro → nada', planoAposVencer(u({ plano_valido_ate: em(5) }), agora) === null);
  t('sem data → nada', planoAposVencer(u({ plano_valido_ate: null }), agora) === null);
  t('data ilegível → nada', planoAposVencer(u({ plano_valido_ate: 'x' }), agora) === null);
  t('vitalício → nada', planoAposVencer(u({ vitalicio: true }), agora) === null);
  t('grátis com data → nada', planoAposVencer(u({ plano: 'gratis' }), agora) === null);
  t('Play vencida → grátis', planoAposVencer(u({ plano_fonte: 'play' }), agora) === 'gratis');

  banco.users = [
    { id: 'a', ...u() }, { id: 'b', ...u({ plano_valido_ate: em(20) }) },
    { id: 'c', ...u({ plano_fonte: 'play' }) }, { id: 'd', ...u({ vitalicio: true }) },
  ];
  const r = await encerrarVencidos({ supabase, agora });
  const de = (id) => banco.users.find((x) => x.id === id);
  t('encerra só os dois vencidos', r.encerrados === 2 && !r.erro);
  t('a → inativo, b e d intactos, c → grátis', de('a').plano === 'inativo' && de('b').plano === 'premium' && de('d').plano === 'premium' && de('c').plano === 'gratis' && de('c').plano_fonte === null);
  banco.users = Array.from({ length: MAXIMO_POR_VEZ + 1 }, (_, i) => ({ id: `m${i}`, ...u() }));
  const r2 = await encerrarVencidos({ supabase, agora });
  t('muitos de uma vez → não corta ninguém e avisa', r2.encerrados === 0 && !!r2.erro && banco.users.every((x) => x.plano === 'premium'));

  // ── WhatsApp ──────────────────────────────────────────────────────────────
  const { processarMensagem } = require('../src/routes/webhook');
  const log = console.log; console.log = () => {};
  const fala = async (linha, mensagem) => {
    banco.users = [{ id: 'z', phone: '5511900000000', grupo_ativo: 'g', name: 'Z', ...linha }];
    lidas.length = 0; enviados.length = 0; gravacoes.length = 0;
    await processarMensagem({ phone: '5511900000000', mensagem });
    return { texto: enviados.map((e) => e.texto).join('\n'), leuPendente: lidas.includes('transacoes_pendentes'), lancou: gravacoes.length };
  };
  const g1 = await fala({ plano: 'inativo' }, 'gastei 50 no mercado');
  const g2 = await fala({ plano: 'inativo' }, 'tem alguma duplicada?');
  const g3 = await fala({ plano: 'premium' }, 'oi sora tudo bem com voce');
  console.log = log;
  t('sem plano: lançar é recusado', /plano ativo/.test(g1.texto) && !g1.lancou);
  t('sem plano: pendente antigo não é consultado', !g1.leuPendente);
  t('sem plano: caçar duplicada não roda', !/duplicad/i.test(g2.texto));
  t('com plano: pendente continua sendo consultado', g3.leuPendente);

  console.log(`${falhas ? '✗' : '✓'} acesso sem plano: ${ok} ok, ${falhas} falha(s)`);
  process.exit(falhas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
