// =============================================================================
// Lembretes da Saúde (migration 216): ciclo menstrual e cuidados periódicos.
// Chamado pelo JOB 1Y a cada 15 min, das 9h às 20h de São Paulo.
//
// ⚠️ Marca ANTES de enviar, com condição (só um processo ganha): duplicar um
// aviso íntimo é pior do que perder um. Falha provada da Meta desfaz a marca.
// ⚠️ Um erro numa pessoa não para as outras, e o log nunca leva o conteúdo.
// =============================================================================
const C = require('./ciclo');
const D = require('./saudeDiario');

const PLANOS = ['premium', 'platinum'];

async function processarSaude({ supabase, hoje, enviar, avisosLigados, briefingLigado }) {
  const out = { ciclo: 0, cuidados: 0 };
  const dono = async (id) => {
    const { data } = await supabase.from('users').select('phone, plano, plano_grow').eq('id', id).maybeSingle();
    if (!data?.phone || !(PLANOS.includes(data.plano) || data.plano_grow === 'grow_premium')) return null;
    return (await avisosLigados(id)) ? data.phone : null;
  };

  const { data: configs, error } = await supabase.from('ciclo_config').select('*').eq('lembrete_ativo', true).neq('modo', 'pausado');
  if (error) return out;                                   // 216 não rodada
  for (const cfg of configs || []) {
    try {
      const { data: periodos, error: e1 } = await supabase.from('ciclo_menstrual').select('id, data_inicio, data_fim')
        .eq('user_id', cfg.user_id).order('data_inicio', { ascending: false }).limit(12);
      if (e1 || !periodos?.length) continue;
      const an = C.analisar({ config: cfg, periodos, hoje });
      const av = C.avisoDoDia(cfg, an);
      if (!av) continue;
      const phone = await dono(cfg.user_id);
      if (!phone) continue;
      const avisos = { ...cfg.avisos, [av.tipo]: av.chave };
      const { data: ganhou, error: e2 } = await supabase.from('ciclo_config').update({ avisos })
        .eq('user_id', cfg.user_id).or(`avisos->>${av.tipo}.is.null,avisos->>${av.tipo}.neq.${av.chave}`).select('user_id');
      if (e2 || !ganhou?.length) continue;
      const txt = C.textoDoAviso(av.tipo, an, cfg.lembrete_discreto);
      const r = await enviar(phone, txt, txt);
      if (r?.nadaSaiu) await supabase.from('ciclo_config').update({ avisos: cfg.avisos }).eq('user_id', cfg.user_id);
      else out.ciclo++;
    } catch (e) { console.error('[saude] lembrete do ciclo:', e.code || e.message); }
  }

  const limite = new Date(Date.parse(`${hoje}T12:00:00Z`) + 61 * 86400000).toISOString().slice(0, 10);
  const desde = new Date(Date.parse(`${hoje}T12:00:00Z`) - 11 * 86400000).toISOString().slice(0, 10);
  const { data: cuidados, error: e3 } = await supabase.from('cuidados_saude').select('*').eq('lembrete_ativo', true)
    .gte('proxima_data', desde).lte('proxima_data', limite);
  if (e3) return out;
  for (const c of cuidados || []) {
    try {
      const av = D.avisoDoCuidado(c, hoje, { briefing: await briefingLigado(c.user_id) });
      if (!av) continue;
      const phone = await dono(c.user_id);
      if (!phone) continue;
      const { data: ganhou, error: e4 } = await supabase.from('cuidados_saude').update({ ultimo_aviso: av.chave })
        .eq('id', c.id).or(`ultimo_aviso.is.null,ultimo_aviso.neq."${av.chave}"`).select('id');
      if (e4 || !ganhou?.length) continue;
      const data = C.ddmm(String(c.proxima_data));
      const quando = av.tipo === 'hoje' ? 'é hoje' : av.tipo === 'atrasado' ? `era para ${data} e ainda não foi marcado como feito`
        : av.falta === 1 ? 'é amanhã' : `é daqui a ${av.falta} dias (${data})`;
      const txt = `🩺 Lembrete de saúde: *${c.nome}* ${quando}. Quando fizer, marque no painel em Saúde > Cuidados.`;
      const r = await enviar(phone, txt, txt);
      if (r?.nadaSaiu) await supabase.from('cuidados_saude').update({ ultimo_aviso: c.ultimo_aviso }).eq('id', c.id);
      else out.cuidados++;
    } catch (e) { console.error('[saude] lembrete de cuidado:', e.code || e.message); }
  }
  return out;
}

module.exports = { processarSaude };
