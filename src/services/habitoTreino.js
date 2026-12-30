// Hábito ligado a um treino: marcar o hábito cria a sessão do dia na aba
// Treinos. Usado pela aba Hábitos (routes/grow.js) e pelo widget "Hábitos"
// (services/widgetDia.js) — um lugar só, pros dois nunca divergirem.
const supabase = require('../db/supabase');

// Sync hábito → treino. Checar cria a sessão do dia (origem 'habito') com a
// duração padrão; desmarcar remove só essa sessão auto-criada (nunca uma
// sessão detalhada digitada à mão). Se já existe QUALQUER sessão no dia, não duplica.
async function sincronizarTreinoDoHabito(habitoId, userRow, dataReg, concluido) {
  const { data: h } = await supabase.from('habitos')
    .select('treino_id, treino_duracao_padrao, nome').eq('id', habitoId).maybeSingle();
  if (!h || !h.treino_id) return;
  if (concluido) {
    const { data: ja } = await supabase.from('treino_registros')
      .select('id').eq('user_id', userRow.id).eq('treino_id', h.treino_id).eq('data', dataReg).limit(1);
    if (ja && ja.length) return; // já há sessão (manual ou auto) — não duplica
    await supabase.from('treino_registros').insert({
      grupo_id: userRow.grupo_ativo, user_id: userRow.id,
      treino_id: h.treino_id, treino_nome: h.nome,
      data: dataReg, duracao_min: h.treino_duracao_padrao || null,
      origem: 'habito',
    });
  } else {
    await supabase.from('treino_registros').delete()
      .eq('user_id', userRow.id).eq('treino_id', h.treino_id)
      .eq('data', dataReg).eq('origem', 'habito');
  }
}

// Sync treino → hábito. Ao registrar uma sessão detalhada de um treino que
// tem hábito vinculado: marca o hábito do dia como feito e apaga a sessão
// auto-criada (origem 'habito') desse dia, deixando só a sessão detalhada.
async function sincronizarHabitoDoTreino(u, treinoId, reg) {
  const { data: h } = await supabase.from('habitos')
    .select('id').eq('user_id', u.id).eq('treino_id', treinoId).eq('ativo', true).maybeSingle();
  if (!h) return;
  // Remove sessões auto-criadas do mesmo dia/treino (a detalhada as substitui).
  await supabase.from('treino_registros').delete()
    .eq('user_id', u.id).eq('treino_id', treinoId).eq('data', reg.data)
    .eq('origem', 'habito').neq('id', reg.id);
  // Marca o hábito do dia.
  const { data: existing } = await supabase.from('registros_habito')
    .select('id, concluido').eq('habito_id', h.id).eq('data', reg.data).maybeSingle();
  if (existing) {
    if (!existing.concluido) await supabase.from('registros_habito').update({ concluido: true }).eq('id', existing.id);
  } else {
    await supabase.from('registros_habito').insert({
      habito_id: h.id, grupo_id: u.grupo_ativo, user_id: u.id, data: reg.data, concluido: true,
    });
  }
}

module.exports = { sincronizarTreinoDoHabito, sincronizarHabitoDoTreino };
