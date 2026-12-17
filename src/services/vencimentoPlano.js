// =====================================================================
// PLANO VENCIDO — a rede de segurança do corte de acesso.
//
// Quem corta é o webhook (Stripe, Play, Apple), no dia. Isto existe pros dois
// casos que não passam por ele:
//   · o webhook falhou ou não chegou;
//   · acesso dado por N dias no /admin: grava `plano_valido_ate` e nenhum
//     evento virá encerrar. Antes só Investimentos e Wrapped olhavam a data
//     (`exigirPlano`), e o resto da Sora seguia aberto pra sempre.
//
// ⚠️ FOLGA DE 2 DIAS: na virada do período a renovação ainda está sendo cobrada.
// ⚠️ TRAVA DE VOLUME: muita gente vencendo junto não é cancelamento, é o
// webhook parado (ninguém teve a validade renovada). Aí não corta ninguém:
// tirar o acesso de quem paga é pior do que adiar o corte.
// =====================================================================
const { normalizarPlano } = require('../config/planos');

const FOLGA_MS = 2 * 24 * 60 * 60 * 1000;
const MAXIMO_POR_VEZ = 8;

/** Plano em que a conta fica, ou `null` se ela não venceu. */
function planoAposVencer(u, agora = Date.now()) {
  if (!u || u.vitalicio || !u.plano_valido_ate) return null;
  const plano = normalizarPlano(u.plano);
  if (plano === 'inativo' || plano === 'gratis') return null;
  const fim = Date.parse(u.plano_valido_ate);
  if (!Number.isFinite(fim) || agora <= fim + FOLGA_MS) return null;
  // Loja de aplicativo volta pro grátis, nunca pro paywall (lib/play-billing.ts).
  return u.plano_fonte === 'play' || u.plano_fonte === 'apple' ? 'gratis' : 'inativo';
}

async function encerrarVencidos({ supabase = require('../db/supabase'), agora = Date.now() } = {}) {
  const { data, error } = await supabase.from('users')
    .select('id, plano, plano_valido_ate, plano_fonte, vitalicio')
    .not('plano', 'in', '("inativo","gratis")')
    .lt('plano_valido_ate', new Date(agora - FOLGA_MS).toISOString());
  if (error) return { encerrados: 0, erro: error.message };

  const vencidos = (data || []).filter((u) => planoAposVencer(u, agora));
  if (vencidos.length > MAXIMO_POR_VEZ) {
    return { encerrados: 0, erro: `${vencidos.length} planos vencidos de uma vez: conferir se o webhook do Stripe está chegando. Ninguém foi cortado.` };
  }

  let encerrados = 0;
  const falhas = [];
  for (const u of vencidos) {
    const novo = planoAposVencer(u, agora);
    // O filtro pela validade lida evita cortar quem renovou neste instante.
    const { data: gravou, error: e } = await supabase.from('users')
      .update(novo === 'gratis'
        ? { plano: 'gratis', plano_intervalo: null, plano_valido_ate: null, plano_fonte: null }
        : { plano: 'inativo' })
      .eq('id', u.id).eq('plano_valido_ate', u.plano_valido_ate).select('id');
    if (e) falhas.push(e.message);
    else if (gravou?.length) encerrados++;
  }
  return falhas.length ? { encerrados, erro: falhas[0] } : { encerrados };
}

module.exports = { planoAposVencer, encerrarVencidos, FOLGA_MS, MAXIMO_POR_VEZ };
