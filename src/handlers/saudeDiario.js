// ─────────────────────────────────────────────────────────────────
// WhatsApp: CICLO ("menstruei hoje", "quando vem minha menstruação?") e
// SINTOMAS ("estou com dor de cabeça forte", "a dor de cabeça passou").
//
// ⚠️ Roda ANTES do interpretador e da IA, com frases ESTRITAS: dado íntimo não
// vai pra OpenAI nem pro log. (Áudio passa pela transcrição, como qualquer um.)
// Devolve true se respondeu. Sem Premium, responde só ao ciclo (a frase é
// inequívoca); sintoma segue o caminho de sempre.
// ─────────────────────────────────────────────────────────────────
const supabase = require('../db/supabase');
const { enviarTexto, enviarBotaoLink } = require('../services/mensageiro');
const C = require('../services/ciclo');
const D = require('../services/saudeDiario');
const { hojeSP, dataDaFrase } = require('../services/pesoRegistro');

const URL_SAUDE = 'https://www.forsora.com/grow/saude';
const temPremium = (u) => ['premium', 'platinum'].includes(u?.plano) || u?.plano_grow === 'grow_premium';
const ok = ({ data, error }) => { if (error) throw error; return data; };
const quandoTxt = (d, hoje) => (d === hoje ? 'hoje' : d === C.ontem(hoje) ? 'ontem' : `em ${C.ddmm(d)}`);

async function ciclo(cmd, { phone, user }) {
  if (!temPremium(user)) {
    await enviarTexto(phone, '🌸 O acompanhamento do ciclo faz parte dos planos Premium e Platinum.');
    return true;
  }
  const { lerCiclo, periodosDe } = require('../routes/saudeDiario');
  const estado = await lerCiclo(user.id);
  if (!estado.ativo) {
    await enviarBotaoLink(phone, {
      message: '🌸 Para eu acompanhar o seu ciclo, ative primeiro no painel. São dados de saúde, então preciso da sua autorização. Leva um minuto.',
      label: 'Ativar o ciclo', url: `${URL_SAUDE}/ciclo`,
    });
    return true;
  }
  if (cmd.tipo === 'pergunta') { await enviarTexto(phone, C.resumoTexto(estado.analise)); return true; }

  const hoje = hojeSP();
  const dia = cmd.quando ? dataDaFrase(cmd.quando, hoje) : hoje;
  if (!dia) { await enviarTexto(phone, '🌸 Não entendi a data. Pode dizer assim: *menstruei dia 10* ou *menstruei ontem*.'); return true; }
  const todos = await periodosDe(user.id);

  if (cmd.tipo === 'inicio') {
    const v = C.validarPeriodo({ data_inicio: dia }, todos);
    if (v.erro) { await enviarTexto(phone, `🌸 ${v.erro}`); return true; }
    ok(await supabase.from('ciclo_menstrual').insert({ user_id: user.id, ...v }));
    const { analise } = await lerCiclo(user.id);
    const p = analise.previsoes[0];
    await enviarTexto(phone, `🌸 Anotado: começou ${quandoTxt(dia, hoje)}.`
      + (p && analise.atual?.inicio === dia && analise.atual.faltam > 0 ? `\nA próxima deve vir por volta de *${C.ddmm(p.inicio)}*.` : '')
      + '\n\nQuando terminar, me diga *menstruação acabou*.');
    return true;
  }
  // Fim: da menstruação mais recente que começou até aquele dia.
  const alvo = todos.find((p) => String(p.data_inicio).slice(0, 10) <= dia);
  if (!alvo || C.dias(String(alvo.data_inicio).slice(0, 10), dia) > 15) {
    await enviarTexto(phone, '🌸 Não achei uma menstruação recente para encerrar. Me diga quando ela começou, por exemplo *menstruei dia 10*.');
    return true;
  }
  const v = C.validarPeriodo({ data_inicio: alvo.data_inicio, data_fim: dia }, todos.filter((p) => p.id !== alvo.id));
  if (v.erro) { await enviarTexto(phone, `🌸 ${v.erro}`); return true; }
  ok(await supabase.from('ciclo_menstrual').update({ data_fim: dia }).eq('id', alvo.id).eq('user_id', user.id));
  const n = C.dias(v.data_inicio, dia) + 1;
  await enviarTexto(phone, `🌸 Anotado: terminou ${quandoTxt(dia, hoje)}. Durou ${n} dia${n === 1 ? '' : 's'}.`);
  return true;
}

async function sintoma(cmd, { phone, user }) {
  if (!temPremium(user)) return false;
  if (cmd.tipo === 'passou') {
    const [s] = ok(await supabase.from('sintomas').select('id, nome, data, hora').eq('user_id', user.id).eq('em_curso', true)
      .eq('nome', cmd.nome).order('data', { ascending: false }).limit(1));
    if (!s) return false;
    ok(await supabase.from('sintomas').update({ em_curso: false, duracao_min: D.duracaoAteAgora(s) }).eq('id', s.id).eq('user_id', user.id));
    await enviarTexto(phone, `🩺 Que bom! Marquei que passou: *${s.nome}*.`);
    return true;
  }
  const hora = cmd.em_curso ? new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }) : null;
  const v = D.validarSintoma({ ...cmd, hora });
  if (v.erro) return false;
  ok(await supabase.from('sintomas').insert({ user_id: user.id, ...v.linha }));
  await enviarTexto(phone, `🩺 Anotei no seu diário: *${cmd.nome}* ${quandoTxt(cmd.data, hojeSP())}.`
    + (cmd.em_curso ? `\nQuando melhorar, me diga *passou ${cmd.nome.toLowerCase()}*.` : '')
    + `\n\nSe for forte, diferente do normal ou não passar, procure atendimento médico. Histórico: ${URL_SAUDE}/sintomas`);
  return true;
}

/** @returns {Promise<boolean>} true = respondeu */
module.exports = async function capturaSaudeDiario(mensagem, ctx) {
  const c = C.lerComandoCiclo(mensagem);
  const s = c ? null : D.lerComandoSintoma(mensagem);
  if (!c && !s) return false;
  try {
    return await (c ? ciclo(c, ctx) : sintoma(s, ctx));
  } catch (e) {
    console.error('[saude-diario] whatsapp:', e.code || e.message);
    if (!c) return false;
    await enviarTexto(ctx.phone, '🌸 Não consegui anotar agora. Tente de novo em instantes, ou pelo painel em Saúde > Ciclo.');
    return true;
  }
};
