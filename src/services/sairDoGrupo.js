// =============================================================================
// SAIR DE UM GRUPO NUNCA APAGA DADOS. Regra — eval:sair-grupo.
//
// Relato (29/11/2026): "a Sora zerou meus dados". O dono, sozinho no grupo,
// tocou em "Sair do grupo": a rota APAGAVA o grupo, e o banco apaga em cascata
// tudo que é dele (contas, lançamentos, dívidas, conexões de banco — estas sem
// cancelar a autorização no provedor). O aviso da tela falava só em "transferir
// o papel de admin". Medido: 20 grupos com dados podiam sumir do mesmo jeito.
//
// Regras:
//  · o grupo principal não se abandona (grupoDoUsuario.podeSairDoGrupo);
//  · o dono não sai do ÚNICO grupo que é dele;
//  · sozinho num grupo com QUALQUER registro: recusa;
//  · só se apaga grupo vazio — e leitura que falha NUNCA apaga.
// =============================================================================
const { podeSairDoGrupo } = require('./grupoDoUsuario');

/** O que a pessoa registrou (ou o banco trouxe). Uma linha em qualquer uma basta. */
const TABELAS_COM_DADOS = [
  // Finanças
  'transacoes', 'wallets', 'recorrencias', 'dividas', 'parcelas', 'metas', 'category_limits',
  'investimentos', 'investimento_movimentos', 'historico_investimentos', 'reserva_emergencia_config',
  'pagamentos_fatura', 'fatura_rollover', 'divisoes_acertos', 'previsao_ajustes', 'lembretes',
  'regras_categoria', 'marcas_personalizadas', 'aportes',
  // Open Finance
  'of_conexoes', 'of_caixinhas', 'of_faturas', 'of_parcelas_previstas', 'pluggy_items',
  // Negócios
  'empresas', 'config_negocio', 'custos_negocio', 'eventos_financeiros', 'integracoes',
  // Grow
  'habitos', 'registros_habito', 'tarefas', 'projetos', 'compromissos', 'notas', 'registros_humor',
  'despensa_itens', 'manutencoes', 'receitas', 'viagens', 'bucket_list', 'midia', 'leituras',
  'rotinas', 'rotina_blocos', 'checkups', 'aniversarios', 'metas_vida', 'paginas',
  // Saúde
  'agua_registros', 'ciclo_menstrual', 'consultas', 'exames', 'fotos_progresso', 'medicamentos',
  'medidas_corporais', 'metas_nutricao', 'perfil_saude', 'pesos', 'refeicoes', 'sintomas',
  'treino_registros', 'treinos', 'vacinas',
  // Estudos e Bíblia
  'anotacoes_estudo', 'cursos', 'disciplinas', 'metas_estudo', 'provas', 'sessoes_estudo',
  'biblia_leituras', 'biblia_memorizacao', 'biblia_oracoes', 'biblia_progresso',
];

/**
 * Têm `grupo_id` mas NÃO contam: participação, o que a Sora preenche sozinha
 * (categorias de conta nova, retratos diários, listas criadas ao abrir a tela)
 * e registros de manutenção. Tabela nova com `grupo_id` tem de entrar numa das
 * duas listas — o eval cobra.
 */
const TABELAS_IGNORADAS = [
  'grupo_membros', 'convites', 'categorias', 'grupo_versao', 'patrimonio_historico',
  'medicao_fatura_aberta', 'of_conexoes_historico', 'of_tx_ignoradas', 'recorrencias_dispensadas',
  'dre_snapshots', 'insights_negocio', 'listas_compras',
];

/** A tabela não existe neste banco (migration não rodada): não há dado nela. */
function tabelaNaoExiste(error) {
  const c = String((error && error.code) || '');
  if (c === '42P01' || c === 'PGRST205') return true;
  return /could not find the table|relation ".*" does not exist/i.test(String((error && error.message) || ''));
}

/** @returns {Promise<{resposta:'sim'|'nao'|'indefinido', onde:string[]}>} */
async function grupoTemDados(grupoId, supabase) {
  const consultas = TABELAS_COM_DADOS.map((t) => ({
    nome: t, fazer: () => supabase.from(t).select('grupo_id').eq('grupo_id', grupoId).limit(1),
  }));
  // A lista de compras nasce sozinha; o que conta é ter ITEM nela.
  consultas.push({
    nome: 'itens_lista_compras',
    fazer: () => supabase.from('itens_lista_compras').select('id, listas_compras!inner(grupo_id)')
      .eq('listas_compras.grupo_id', grupoId).limit(1),
  });

  const onde = [];
  let falhou = false;
  for (let i = 0; i < consultas.length; i += 10) {
    await Promise.all(consultas.slice(i, i + 10).map(async ({ nome, fazer }) => {
      try {
        const { data, error } = await fazer();
        if (error) { if (!tabelaNaoExiste(error)) { falhou = true; console.warn('[sair-grupo]', nome, error.message); } return; }
        if (data && data.length) onde.push(nome);
      } catch (e) { falhou = true; console.warn('[sair-grupo]', nome, e.message); }
    }));
    if (onde.length) return { resposta: 'sim', onde };
  }
  return { resposta: falhou ? 'indefinido' : 'nao', onde };
}

const recusa = (status, codigo, erro) => ({ status, corpo: { erro, codigo } });
const TENTE = 'Não consegui conferir o grupo agora. Nada foi alterado; tente de novo em instantes.';

/**
 * @param {{ user:{id:string, created_at:string, grupo_ativo?:string|null}, grupoId:string }} p
 * @returns {Promise<{status:number, corpo:object}>}
 */
async function sairDoGrupo({ user, grupoId }, { supabase = require('../db/supabase') } = {}) {
  const { data: grupo, error: erroGrupo } = await supabase.from('grupos')
    .select('id, nome, dono_id, created_at').eq('id', grupoId).maybeSingle();
  if (erroGrupo) return recusa(503, 'tente_de_novo', TENTE);
  if (!grupo) return recusa(404, 'nao_encontrado', 'Grupo não encontrado.');

  // O grupo que nasceu com a conta não se abandona, mesmo renomeado. Sair dele
  // passava a posse (e o histórico) pro convidado e deixava a conta sem grupo.
  if (!podeSairDoGrupo(grupo, user)) {
    return recusa(400, 'grupo_principal', 'Este é o grupo principal da sua conta, então não dá pra sair dele. Você pode remover os outros membros ou criar um novo grupo.');
  }

  let apagou = false;
  if (grupo.dono_id === user.id) {
    const proprios = await supabase.from('grupos').select('id').eq('dono_id', user.id);
    if (proprios.error) return recusa(503, 'tente_de_novo', TENTE);
    if (!(proprios.data || []).some((g) => g.id !== grupoId)) {
      return recusa(400, 'unico_grupo', 'Este é o único grupo seu, então não dá pra sair dele: seus registros sairiam da sua conta.');
    }

    // Se há outros membros: a posse passa pro mais antigo.
    const outros = await supabase.from('grupo_membros')
      .select('user_id, created_at').eq('grupo_id', grupoId)
      .neq('user_id', user.id).order('created_at', { ascending: true }).limit(1);
    if (outros.error) return recusa(503, 'tente_de_novo', TENTE);

    if (outros.data?.length) {
      const novoDono = outros.data[0].user_id;
      const posse = await supabase.from('grupos').update({ dono_id: novoDono }).eq('id', grupoId);
      if (posse.error) return recusa(500, 'falhou', 'Não consegui sair do grupo. Nada foi alterado; tente de novo.');
      await supabase.from('grupo_membros').update({ papel: 'admin' })
        .eq('grupo_id', grupoId).eq('user_id', novoDono);
    } else {
      const { resposta } = await grupoTemDados(grupoId, supabase);
      if (resposta === 'indefinido') return recusa(503, 'tente_de_novo', TENTE);
      if (resposta === 'sim') {
        return recusa(400, 'grupo_com_dados', 'Você é a única pessoa neste grupo e ele tem registros. Sair apagaria tudo de vez, por isso a Sora não deixa. Se quer mesmo apagar este grupo, fale com a gente em Ajuda → Suporte.');
      }
      const apagado = await supabase.from('grupos').delete().eq('id', grupoId);
      if (apagado.error) return recusa(500, 'falhou', 'Não consegui sair do grupo. Nada foi alterado; tente de novo.');
      apagou = true;
    }
  }

  const saiu = await supabase.from('grupo_membros').delete()
    .eq('grupo_id', grupoId).eq('user_id', user.id);
  if (saiu.error && !apagou) return recusa(500, 'falhou', 'Não consegui sair do grupo. Tente de novo.');

  // Se era o grupo ativo, troca para qualquer outro.
  //
  // ⚠️ BUG REAL (relato de cliente, ago/2026): esta busca olhava só
  // `grupo_membros` — mas o grupo Pessoal do próprio usuário é dono por
  // `grupos.dono_id` e NUNCA ganha uma linha em `grupo_membros`. Quem saía de um
  // grupo compartilhado sem estar em nenhum outro ficava com `grupo_ativo =
  // null`. Agora cai pro grupo mais antigo que a pessoa É DONA antes de aceitar
  // `null`.
  if (user.grupo_ativo === grupoId) {
    const { data: prox } = await supabase.from('grupo_membros')
      .select('grupo_id').eq('user_id', user.id).limit(1).maybeSingle();
    let novoAtivo = prox?.grupo_id || null;
    if (!novoAtivo) {
      const { data: proprio } = await supabase.from('grupos')
        .select('id').eq('dono_id', user.id)
        .order('created_at', { ascending: true }).limit(1).maybeSingle();
      novoAtivo = proprio?.id || null;
    }
    await supabase.from('users').update({ grupo_ativo: novoAtivo }).eq('id', user.id);
  }

  return { status: 200, corpo: { ok: true, apagou } };
}

module.exports = { sairDoGrupo, grupoTemDados, TABELAS_COM_DADOS, TABELAS_IGNORADAS };
