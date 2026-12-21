// ─────────────────────────────────────────────────────────────────────────────
// Consultor com IA no WhatsApp (dez/2026).
//
// · conversar(): entra no lugar da resposta genérica da ação 'conversa', só pra
//   quem está liberado E tem crédito. Lançamentos e comandos continuam no
//   caminho grátis de sempre (interpretarRapido), e "oi"/"obrigado" não gastam.
//   Sem crédito, erro ou pergunta em andamento → false (resposta de sempre).
// · respostaCurta(): "sim"/"não" a uma proposta aberta do Consultor e
//   "desfazer" até 15 min depois de uma mudança dele. Fora disso → false, e a
//   mensagem segue o fluxo normal ("desfazer" de sempre apaga o último lançamento).
// ─────────────────────────────────────────────────────────────────────────────
const supabase = require('../db/supabase');
const { enviarTexto } = require('../services/whatsapp');
const { atender, liberadoPara } = require('../services/consultorAtender');
const acoes = require('../services/consultorAcoes');

const SIM = /^(sim|s|isso|pode|pode sim|confirmo|confirmar|confirma|ok|okay|beleza|manda|fechado|👍|✅)[\s!.]*$/i;
const NAO = /^(n|nao|não|cancela|cancelar|deixa|esquece|deixa pra la|deixa pra lá|nao precisa|não precisa|👎|❌)[\s!.]*$/i;
const DESFAZER = /^(desfaz|desfazer|desfaça|desfaca)( isso| a ultima| a última)?[\s!.]*$/i;
const CONVERSA_FIADA = /^(oi+|ol[aá]|e a[ií]|bom dia|boa tarde|boa noite|obrigad[oa]|muito obrigad[oa]|valeu|vlw|ok|blz|beleza|tudo bem\??|tudo certo\??|kk+|haha+|rs+|👍|🙏|❤️)[\s!.?]*$/i;

/** Vale gastar um crédito? Pergunta de verdade, não cumprimento. */
function valeConsultor(m) {
  const t = String(m || '').trim();
  if (t.length < 8 || CONVERSA_FIADA.test(t)) return false;
  return t.split(/\s+/).length >= 2;
}

/** **negrito** (padrão da IA) → *negrito* (WhatsApp); sem títulos. */
const paraWhats = (t) => String(t || '').replace(/\*\*([^*\n]+)\*\*/g, '*$1*').replace(/^#+\s*/gm, '');

async function respostaCurta(mensagem, { phone, user }) {
  if (!liberadoPara(user)) return false;
  const t = String(mensagem || '').trim();
  const sim = SIM.test(t); const nao = !sim && NAO.test(t);
  if (sim || nao) {
    const abertas = await acoes.propostasAbertas(user.id);
    if (!abertas.length) return false;
    const linhas = [];
    for (const p of abertas) {
      const r = sim ? await acoes.confirmar(p.id, user.id) : await acoes.cancelar(p.id, user.id);
      linhas.push(`${r.ok ? (sim ? '✅' : '👌') : '⚠️'} ${r.ok && sim ? `${r.texto} ${p.resumo}` : r.texto}`);
    }
    if (sim && linhas.some((l) => l.startsWith('✅'))) linhas.push('\n_Se quiser voltar atrás, responda *desfazer*._');
    await enviarTexto(phone, linhas.join('\n'));
    return true;
  }
  if (DESFAZER.test(t)) {
    const { data } = await supabase.from('consultor_acoes').select('id')
      .eq('user_id', user.id).eq('estado', 'feita')
      .gt('executada_em', new Date(Date.now() - 15 * 60_000).toISOString())
      .order('executada_em', { ascending: false }).limit(1);
    if (!data?.[0]) return false;
    const r = await acoes.desfazer(data[0].id, user.id);
    await enviarTexto(phone, `${r.ok ? '↩️' : '⚠️'} ${r.texto}`);
    return true;
  }
  return false;
}

async function conversar(mensagem, { phone, user, grupoId }) {
  if (!liberadoPara(user) || !valeConsultor(mensagem)) return false;
  const r = await atender({ u: user, grupoId: grupoId || user.grupo_ativo, texto: mensagem, canal: 'whatsapp' });
  if (r.status !== 200) return false;
  let txt = paraWhats(r.texto);
  const abertas = (r.acoes || []).filter((a) => a.estado === 'pendente');
  if (abertas.length) {
    txt += `\n\n${abertas.map((a) => `• ${a.resumo}`).join('\n')}\n\nResponda *sim* para confirmar ou *não* para cancelar.`;
  }
  const c = r.creditos;
  const custo = c ? `${c} crédito${c === 1 ? '' : 's'}` : 'sem custo';
  txt += `\n\n_${custo} · restam ${r.saldo.total} (≈ ${r.saldo.rende} mensagens)_`;
  await enviarTexto(phone, txt);
  return true;
}

module.exports = { conversar, respostaCurta, valeConsultor, paraWhats, SIM, NAO, DESFAZER };
