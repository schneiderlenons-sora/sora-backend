const express = require('express');
const router  = express.Router();
const supabase = require('../db/supabase');
const hi = require('../services/habitoIntervalo');
const auth     = require('../middlewares/auth');
const { enviarTexto } = require('../services/mensageiro');
const norm = p => p?.replace(/\D/g, '');

async function getUser(req) {
  const { data } = await supabase.from('users')
    .select('id, grupo_ativo, plano, plano_grow, grow_trial_inicio, grow_trial_fim, painel_ativo')
    .eq('id', req.authUser?.id || '__none__').maybeSingle();
  return data;
}

// Acesso BASE ao Grow — todos os planos pagos (hábitos, tarefas, bem-estar,
// lista de compras, agenda).
function temAcessoGrow(user) {
  if (!user) return false;
  // ⚠️ 'gratis' ENTRA AQUI. O modo manual mantém hábitos, tarefas e bem-estar;
  // sem isto a API responderia 403 no Grow inteiro enquanto o painel mostrava
  // as abas — o pior dos dois mundos. A AGENDA é que sai, por `requireAgenda`.
  if (['gratis', 'basico', 'premium', 'platinum'].includes(user.plano)) return true;
  if (['grow_basico', 'grow_premium'].includes(user.plano_grow)) return true; // legado
  if (user.plano_grow === 'trial' && user.grow_trial_fim && new Date(user.grow_trial_fim) > new Date()) return true;
  return false;
}

// Grow PREMIUM — Saúde, Estudos e Casa avançada (despensa/receitas/manutenções).
function temGrowPremium(user) {
  if (!user) return false;
  if (['premium', 'platinum'].includes(user.plano)) return true;
  if (user.plano_grow === 'grow_premium') return true; // legado
  return false;
}

async function requireGrow(req, res, next) {
  // Usuario resolvido pelo JWT (getUser usa req.authUser.id) — NAO exigir phone,
  // senao chamadas autenticadas que nao mandam phone (ex.: PUT/DELETE de tarefa,
  // mover no Kanban) quebram com "phone obrigatorio".
  const user = await getUser(req);
  if (!user) return res.status(404).json({ erro: 'Usuario nao encontrado' });
  if (!temAcessoGrow(user)) return res.status(403).json({ erro: 'sem_acesso_grow', mensagem: 'Acesso ao Sora Grow indisponivel no seu plano.' });
  req.userRow = user;
  next();
}

// Pra a AGENDA — tudo do Grow base MENOS o modo manual.
//
// ⚠️ Guard próprio porque a Agenda é a única aba do Grow base que o `gratis`
// não tem. Espelha a feature `grow_agenda` do frontend e a lista GROW_AGENDA
// de config/planos.js.
async function requireAgenda(req, res, next) {
  const user = await getUser(req);
  if (!user) return res.status(404).json({ erro: 'Usuario nao encontrado' });
  if (!temAcessoGrow(user) || user.plano === 'gratis') {
    return res.status(403).json({ erro: 'sem_acesso_agenda', mensagem: 'A Agenda esta disponivel a partir do plano Basico.' });
  }
  req.userRow = user;
  next();
}

// Pra rotas Premium+ do Grow (despensa, receitas, manutenções)
async function requirePremiumGrow(req, res, next) {
  // Mesma logica do requireGrow: usuario vem do JWT, phone nao e exigido.
  const user = await getUser(req);
  if (!user) return res.status(404).json({ erro: 'Usuario nao encontrado' });
  if (!temGrowPremium(user)) return res.status(403).json({ erro: 'sem_acesso_premium', mensagem: 'Disponivel no plano Premium.' });
  req.userRow = user;
  next();
}

// ─── Privacidade / compartilhamento do Grow ──────────────────────────
// Cada linha guarda user_id (dono) + grupo_id. Abas pessoais (Hábitos,
// Tarefas, Agenda, Bem-estar) leem SEMPRE por user_id. Abas opcionais
// (Casa + Coleções) leem por grupo_id quando a flag do grupo está ligada,
// senão por user_id. Alternar a flag não migra dado — só troca o filtro.
const { growShareCfg } = require('../services/growShare');
// Aplica o filtro de leitura numa query: compartilhado→grupo_id, privado→user_id.
function escopoLeitura(query, req, compartilhado) {
  return compartilhado
    ? query.eq('grupo_id', req.userRow.grupo_ativo)
    : query.eq('user_id', req.userRow.id);
}

// ─── STATUS ──────────────────────────────────────────────────────────
router.get('/status/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(404).json({ erro: 'Usuario nao encontrado' });
    const agora = new Date();
    const diasTrial = user.grow_trial_fim
      ? Math.max(0, Math.ceil((new Date(user.grow_trial_fim) - agora) / 86400000)) : 0;
    res.json({
      temAcesso: temAcessoGrow(user),
      plano: user.plano,
      planoGrow: user.plano_grow,
      painelAtivo: user.painel_ativo || 'finance',
      trial: {
        ativo: user.plano_grow === 'trial' && diasTrial > 0,
        diasRestantes: diasTrial,
        inicio: user.grow_trial_inicio,
        fim: user.grow_trial_fim,
      },
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/ativar-trial/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(404).json({ erro: 'Usuario nao encontrado' });
    // Premium e Platinum JÁ incluem o Sora Grow — o trial de 7 dias é do Básico.
    if (['premium','platinum'].includes(user.plano))
      return res.status(400).json({ erro: 'Seu plano ja inclui o Sora Grow.' });
    if (user.plano_grow !== 'sem_acesso')
      return res.status(400).json({ erro: 'Trial ja utilizado ou voce ja tem acesso' });
    const inicio = new Date();
    const fim    = new Date(inicio.getTime() + 7 * 86400000);
    await supabase.from('users').update({
      plano_grow: 'trial',
      grow_trial_inicio: inicio.toISOString(),
      grow_trial_fim:    fim.toISOString(),
      painel_ativo:      'grow',
    }).eq('id', req.authUser?.id || '__none__');
    res.json({ ok: true, fim: fim.toISOString(), diasRestantes: 7 });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/trocar-painel/:phone', auth, async (req, res) => {
  try {
    const { painel } = req.body;
    if (!['finance','grow'].includes(painel)) return res.status(400).json({ erro: 'Painel invalido' });
    await supabase.from('users').update({ painel_ativo: painel }).eq('id', req.authUser?.id || '__none__');
    res.json({ ok: true, painelAtivo: painel });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── HABITOS ─────────────────────────────────────────────────────────
router.get('/habitos/:phone', auth, requireGrow, async (req, res) => {
  try {
    const dias = parseInt(req.query.dias) || 120;
    const incluirArquivados = req.query.incluir_arquivados === 'true';
    const inicio = new Date(Date.now() - dias * 86400000).toISOString().slice(0, 10);
    let qh = supabase.from('habitos').select('*').eq('user_id', req.userRow.id);
    if (!incluirArquivados) qh = qh.eq('ativo', true);
    qh = qh.order('ordem', { ascending: true }).order('created_at', { ascending: true });
    const { data: lista } = await qh;
    // "A cada X dias": a última vez pode ser mais antiga que a janela pedida.
    const habitos = await hi.comHistorico(supabase, lista, inicio);
    const { data: registros } = await supabase.from('registros_habito')
      .select('habito_id, data, concluido')
      .eq('user_id', req.userRow.id).gte('data', inicio);
    // Lembrete buscado à parte e tolerante: se a migration 031 ainda não
    // rodou, as colunas não existem → data vem null e devolvemos o default
    // sem derrubar a listagem de hábitos.
    let lembrete = { ativo: false, horario: null };
    const { data: u } = await supabase.from('users')
      .select('habito_lembrete_ativo, habito_lembrete_horario')
      .eq('id', req.userRow.id).maybeSingle();
    if (u) lembrete = { ativo: !!u.habito_lembrete_ativo, horario: u.habito_lembrete_horario || null };
    res.json({ habitos: habitos || [], registros: registros || [], lembrete });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Liga/desliga o lembrete diário de hábitos (opt-in) + horário (HH:MM, fuso SP).
// Registrada ANTES de PUT /habitos/:id pra não cair na rota de :id.
router.post('/habitos/lembrete', auth, requireGrow, async (req, res) => {
  try {
    const { ativo, horario } = req.body;
    const patch = { habito_lembrete_ativo: !!ativo };
    if (horario !== undefined) {
      patch.habito_lembrete_horario = horario && /^\d{1,2}:\d{2}$/.test(horario) ? horario : null;
    }
    // Ao reativar/atualizar, zera o dedup pra poder enviar hoje ainda.
    patch.habito_lembrete_ultimo = null;
    const { error } = await supabase.from('users').update(patch).eq('id', req.userRow.id);
    if (error) {
      return res.status(503).json({ erro: 'Lembrete indisponível: rode a migration 031 no Supabase.' });
    }
    res.json({
      ok: true,
      lembrete: {
        ativo: patch.habito_lembrete_ativo,
        horario: patch.habito_lembrete_horario !== undefined ? patch.habito_lembrete_horario : null,
      },
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Campos de "a cada X dias" (migration 220). Devolve { erro } ou { campos }.
// `atual` = o hábito como está no banco (só na edição).
async function camposIntervalo(body, atual = null) {
  if (!('intervalo_dias' in body) && !('intervalo_inicio' in body)) return { campos: {} };
  const dias = 'intervalo_dias' in body ? body.intervalo_dias : atual?.intervalo_dias;
  if (dias === null || dias === undefined) {
    return { campos: atual?.intervalo_dias ? { intervalo_dias: null, intervalo_inicio: null, intervalo_desde: null } : {} };
  }
  if (!hi.intervaloValido(dias)) return { erro: `Escolha um intervalo de ${hi.MIN_INTERVALO} a ${hi.MAX_INTERVALO} dias.` };
  const inicio = body.intervalo_inicio;
  if (inicio && (!/^\d{4}-\d{2}-\d{2}$/.test(inicio) || Number.isNaN(Date.parse(inicio)))) return { erro: 'Data da próxima vez inválida.' };
  const campos = { intervalo_dias: dias };
  if (!atual) return { campos: { ...campos, intervalo_inicio: inicio || humorReg.hojeSP() } };
  if (inicio || !hi.porIntervalo(atual)) {
    // Data escolhida à mão: o que já foi marcado (até hoje) não empurra mais ela.
    const hoje = humorReg.hojeSP();
    const { data: feitoHoje, error } = await supabase.from('registros_habito')
      .select('id').eq('habito_id', atual.id).eq('data', hoje).eq('concluido', true).maybeSingle();
    if (error) throw error;
    campos.intervalo_inicio = inicio || hoje;
    campos.intervalo_desde = feitoHoje ? hi.somaDias(hoje, 1) : hoje;
  }
  return { campos };
}
const ERRO_220 = 'Repetir a cada X dias ainda está sendo liberado. Tente de novo em instantes.';

router.post('/habitos', auth, requireGrow, async (req, res) => {
  try {
    const { nome, descricao, icone, cor, frequencia, dias_semana, horario_lembrete, motivo, tipo, ordem, treino_id, treino_duracao_padrao } = req.body;
    if (!nome?.trim()) return res.status(400).json({ erro: 'Nome obrigatorio' });
    const insert = {
      grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id,
      nome: nome.trim(), descricao, icone: icone || '🎯', cor: cor || '#7c3aed',
      frequencia: frequencia || 'diario',
      dias_semana: dias_semana || [1,2,3,4,5,6,7],
      horario_lembrete: horario_lembrete || null,
      motivo: motivo || null,
      tipo: tipo || 'construir',
      ordem: ordem ?? 0,
    };
    // Só inclui os campos de treino quando vier um vínculo — assim hábitos
    // normais continuam sendo criados mesmo se a migration 045 não rodou.
    if (treino_id) {
      insert.treino_id = treino_id;
      insert.treino_duracao_padrao = treino_duracao_padrao ?? null;
    }
    const intervalo = await camposIntervalo(req.body);
    if (intervalo.erro) return res.status(400).json({ erro: intervalo.erro });
    Object.assign(insert, intervalo.campos);
    const { data, error } = await supabase.from('habitos').insert(insert).select().single();
    if (error) {
      if (hi.colunaFaltando(error)) return res.status(503).json({ erro: ERRO_220 });
      console.error('❌ POST /habitos:', error.message);
      // Coluna faltando → migration 015 (motivo/tipo/ordem) não rodou.
      const faltaCol = /column .* does not exist|could not find/i.test(error.message);
      const migr = treino_id ? '045' : '015';
      return res.status(faltaCol ? 503 : 500).json({
        erro: faltaCol ? `Falta rodar a migration ${migr} no Supabase. (${error.message})` : error.message,
      });
    }
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.put('/habitos/:id', auth, requireGrow, async (req, res) => {
  try {
    const allowed = ['nome','descricao','icone','cor','frequencia','dias_semana','horario_lembrete','ativo','motivo','tipo','ordem','treino_id','treino_duracao_padrao'];
    const patch = {};
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
    if ('intervalo_dias' in req.body || 'intervalo_inicio' in req.body) {
      const { data: atual, error: e1 } = await supabase.from('habitos').select('*').eq('id', req.params.id).eq('user_id', req.userRow.id).maybeSingle();
      if (e1) throw e1;
      if (!atual) return res.status(404).json({ erro: 'Hábito não encontrado.' });
      const intervalo = await camposIntervalo(req.body, atual);
      if (intervalo.erro) return res.status(400).json({ erro: intervalo.erro });
      Object.assign(patch, intervalo.campos);
    }
    const { data, error } = await supabase.from('habitos').update(patch).eq('id', req.params.id).eq('user_id', req.userRow.id).select().maybeSingle();
    if (error && hi.colunaFaltando(error)) return res.status(503).json({ erro: ERRO_220 });
    if (error) throw error;
    if (!data) return res.status(404).json({ erro: 'Hábito não encontrado.' });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/habitos/reordenar', auth, requireGrow, async (req, res) => {
  try {
    const { ordens } = req.body;
    if (!Array.isArray(ordens)) return res.status(400).json({ erro: 'ordens deve ser array de {id, ordem}' });
    await Promise.all(ordens.map((o) =>
      supabase.from('habitos').update({ ordem: o.ordem }).eq('id', o.id).eq('user_id', req.userRow.id)
    ));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/habitos/:id', auth, requireGrow, async (req, res) => {
  try {
    const { error } = await supabase.from('habitos').update({ ativo: false }).eq('id', req.params.id).eq('user_id', req.userRow.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/habitos/:id/toggle', auth, requireGrow, async (req, res) => {
  try {
    const { data: hoje } = req.body;
    const dataReg = data_req(hoje);
    // Só o hábito da própria pessoa.
    const { data: meu, error } = await supabase.from('habitos').select('id').eq('id', req.params.id).eq('user_id', req.userRow.id).maybeSingle();
    if (error) throw error;
    if (!meu) return res.status(404).json({ erro: 'Hábito não encontrado.' });
    const { data: existing } = await supabase.from('registros_habito')
      .select('id, concluido').eq('habito_id', req.params.id).eq('data', dataReg).maybeSingle();
    let resultado, concluido;
    if (existing) {
      concluido = !existing.concluido;
      const { data: upd } = await supabase.from('registros_habito')
        .update({ concluido }).eq('id', existing.id).select().single();
      resultado = upd;
    } else {
      concluido = true;
      const { data: novo } = await supabase.from('registros_habito').insert({
        habito_id: req.params.id, grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id, data: dataReg, concluido: true,
      }).select().single();
      resultado = novo;
    }
    // Hábito vinculado a treino → reflete o check na aba Treinos.
    // Tolerante: se a migration 045 não rodou, ignora sem quebrar o toggle.
    await sincronizarTreinoDoHabito(req.params.id, req.userRow, dataReg, concluido).catch(() => {});
    res.json(resultado);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});
function data_req(v) { return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : humorReg.hojeSP(); }

const { sincronizarTreinoDoHabito } = require('../services/habitoTreino');

// ─── ROTINA (planejamento semanal) ───────────────────────────────────
// Blocos de dia × horário. Sem check-in: é organização/visualização.
//   • template (data_especifica null) → repete TODA semana
//   • pontual  (data_especifica set)  → só naquele dia (veio da Agenda)
// Rotina é PESSOAL: filtra por user_id (igual hábitos/agenda).

// GET /rotina/:phone?de=YYYY-MM-DD&ate=YYYY-MM-DD
// Sempre traz o template; os pontuais só se caírem no intervalo pedido.
router.get('/rotina/:phone', auth, requireGrow, async (req, res) => {
  try {
    const { de, ate } = req.query;
    const { data, error } = await supabase.from('rotina_blocos')
      .select('*').eq('user_id', req.userRow.id)
      .order('dia_semana', { ascending: true }).order('hora', { ascending: true });
    if (error) throw error;
    const blocos = (data || []).filter(b => {
      if (!b.data_especifica) return true;                    // template: sempre
      if (!de || !ate) return false;                          // sem semana → só template
      return b.data_especifica >= de && b.data_especifica <= ate;
    });
    res.json(blocos);
  } catch (err) {
    console.error('[grow/rotina]', err.message);
    res.json([]); // tolerante: migration 073 pode não ter rodado — não quebra a aba
  }
});

// Aceita UM dia (dia_semana) ou VÁRIOS (dias_semana[]) — o "colar em todos os
// dias" manda a lista e cria tudo numa tacada só. Responde sempre um array.
router.post('/rotina', auth, requireGrow, async (req, res) => {
  try {
    const { dia_semana, dias_semana, hora, titulo, cor, data_especifica } = req.body;
    const dias = Array.isArray(dias_semana) && dias_semana.length
      ? [...new Set(dias_semana.map(d => parseInt(d, 10)))]
      : [parseInt(dia_semana, 10)];

    if (!titulo?.trim()) return res.status(400).json({ erro: 'Título obrigatório' });
    if (!dias.length || dias.some(d => !(d >= 1 && d <= 7))) {
      return res.status(400).json({ erro: 'Dia inválido (1=Seg … 7=Dom)' });
    }
    if (!/^\d{2}:\d{2}$/.test(hora || '')) return res.status(400).json({ erro: 'Hora inválida (use HH:MM)' });

    const base = {
      grupo_id:        req.userRow.grupo_ativo,
      user_id:         req.userRow.id,
      hora,
      titulo:          titulo.trim().slice(0, 60),
      cor:             cor || null,
      data_especifica: data_especifica || null,
    };
    const { data, error } = await supabase.from('rotina_blocos')
      .insert(dias.map(d => ({ ...base, dia_semana: d }))).select();
    if (error) throw error;
    res.json(data || []);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.put('/rotina/:id', auth, requireGrow, async (req, res) => {
  try {
    const { hora, titulo, cor, dia_semana } = req.body;
    const patch = {};
    if (titulo?.trim()) patch.titulo = titulo.trim().slice(0, 60);
    if (/^\d{2}:\d{2}$/.test(hora || '')) patch.hora = hora;
    if (cor !== undefined) patch.cor = cor || null;
    const dia = parseInt(dia_semana, 10);
    if (dia >= 1 && dia <= 7) patch.dia_semana = dia;
    if (!Object.keys(patch).length) return res.status(400).json({ erro: 'Nada para atualizar' });
    const { data, error } = await supabase.from('rotina_blocos')
      .update(patch).eq('id', req.params.id).eq('user_id', req.userRow.id)
      .select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/rotina/:id', auth, requireGrow, async (req, res) => {
  try {
    await supabase.from('rotina_blocos').delete()
      .eq('id', req.params.id).eq('user_id', req.userRow.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── TAREFAS ─────────────────────────────────────────────────────────
const { camposDePrazo, faltaColunaHora } = require('../services/tarefaHora');
const AVISO_HORA = 'O horário da tarefa ainda está sendo liberado. Salve sem horário por enquanto.';
const hojeDeSP = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
router.get('/tarefas/:phone', auth, requireGrow, async (req, res) => {
  try {
    const { concluida, projeto_id, prioridade } = req.query;
    let q = supabase.from('tarefas').select('*, projetos(nome,cor,icone)')
      .eq('user_id', req.userRow.id).order('created_at', { ascending: false });
    if (concluida !== undefined) q = q.eq('concluida', concluida === 'true');
    if (projeto_id) q = q.eq('projeto_id', projeto_id);
    if (prioridade) q = q.eq('prioridade', prioridade);
    const { data } = await q;
    res.json(data || []);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/tarefas', auth, requireGrow, async (req, res) => {
  try {
    const { titulo, descricao, prioridade, recorrente,
            frequencia_recorrencia, categoria, projeto_id, tags, status_kanban } = req.body;
    if (!titulo?.trim()) return res.status(400).json({ erro: 'Titulo obrigatorio' });
    // Prazo + horário opcional (migration 210). Sem horário, a coluna nem vai
    // no insert: criar tarefa funciona antes e depois da migration.
    const prazo = camposDePrazo(req.body, { criando: true, hoje: hojeDeSP() });
    if (prazo.erro) return res.status(400).json({ erro: prazo.erro });
    const { hora, data_vencimento } = prazo.campos;
    const { data, error } = await supabase.from('tarefas').insert({
      grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id, titulo: titulo.trim(), descricao,
      prioridade: prioridade || 'media',
      data_vencimento: data_vencimento || null,
      ...(hora ? { hora } : {}),
      recorrente: !!recorrente,
      // ⚠️ Frequência só existe quando é recorrente. Pendurada numa tarefa
      // avulsa, a tela mostraria "toda semana" em algo que acontece uma vez.
      frequencia_recorrencia: recorrente ? (frequencia_recorrencia || 'semanal') : null,
      // Antes só o WhatsApp gravava categoria (o handler dava UPDATE depois do
      // insert). Aceitando aqui, o painel grava junto, numa chamada só.
      categoria: categoria || null,
      projeto_id: projeto_id || null,
      tags: tags || null, status_kanban: status_kanban || 'a_fazer',
      criado_por: req.userRow.id,
    }).select().single();
    if (error) {
      if (faltaColunaHora(error)) return res.status(503).json({ erro: AVISO_HORA });
      throw new Error(error.message);
    }
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Várias de uma vez: muda só o dia, e o "Desfazer". Regras em services/tarefasLote.js.
const tarefasLote = require('../services/tarefasLote');
const rotaLote = (fn) => async (req, res) => {
  try { res.json(await fn(req)); }
  catch (e) {
    if (e.status) return res.status(e.status).json({ erro: e.message });
    console.error('[tarefas-lote]', e.message);
    res.status(500).json({ erro: 'Não consegui reagendar agora. Tente de novo.' });
  }
};
router.post('/tarefas/reagendar', auth, requireGrow, rotaLote((q) =>
  tarefasLote.reagendar(supabase, q.userRow.id, q.body, { hoje: hojeDeSP() })));
router.post('/tarefas/reagendar/desfazer', auth, requireGrow, rotaLote((q) =>
  tarefasLote.desfazer(supabase, q.userRow.id, q.body)));

router.put('/tarefas/:id', auth, requireGrow, async (req, res) => {
  try {
    // ⚠️ `recorrente`, `frequencia_recorrencia` e `categoria` FALTAVAM aqui.
    // As colunas existem desde sempre e o POST já aceitava `recorrente`, mas o
    // PUT descartava calado: editar uma tarefa recorrente pelo painel não tinha
    // como ligar/desligar a repetição, e corrigir a categoria que a IA errou
    // era impossível fora do banco.
    const allowed = ['titulo','descricao','concluida','prioridade','data_vencimento',
                     'recorrente','frequencia_recorrencia','categoria','projeto_id','tags','status_kanban'];
    const patch = { updated_at: new Date().toISOString() };
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
    const prazo = camposDePrazo(req.body, { criando: false, hoje: hojeDeSP() });
    if (prazo.erro) return res.status(400).json({ erro: prazo.erro });
    Object.assign(patch, prazo.campos);
    if ('concluida' in req.body && req.body.concluida === true) patch.status_kanban = 'concluida';
    // Desligar a recorrência tem de limpar a frequência junto — senão fica um
    // "semanal" órfão que reaparece se alguém religar o toggle.
    if (patch.recorrente === false) patch.frequencia_recorrencia = null;
    // ⚠️ Só a PRÓPRIA tarefa: antes bastava o id.
    const gravar = (p) => supabase.from('tarefas').update(p)
      .eq('id', req.params.id).eq('user_id', req.userRow.id).select().maybeSingle();
    let { data, error } = await gravar(patch);
    // Sem a migration 210: tirar o horário não precisa da coluna; pôr, sim.
    if (error && faltaColunaHora(error)) {
      if (patch.hora) return res.status(503).json({ erro: AVISO_HORA });
      delete patch.hora;
      ({ data, error } = await gravar(patch));
    }
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ erro: 'Tarefa não encontrada.' });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/tarefas/:id', auth, requireGrow, async (req, res) => {
  try {
    const { error } = await supabase.from('tarefas').delete()
      .eq('id', req.params.id).eq('user_id', req.userRow.id);
    if (error) throw new Error(error.message);
    // Subtarefas saem em cascata; os arquivos, aqui (ou na limpeza diária).
    anexosTarefa.limpar(supabase, { userId: req.userRow.id }).catch(() => {});
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── SUBTAREFAS e ARQUIVOS DA TAREFA (migration 223) ─────────────────
// Regras em services/subtarefas.js e services/anexosTarefa.js (eval:subtarefas).
const subtarefas = require('../services/subtarefas');
const anexosTarefa = require('../services/anexosTarefa');
const rotaSub = (fn) => async (req, res) => {
  try { res.json(await fn(req.userRow.id, req)); }
  catch (e) {
    if (e.status) return res.status(e.status).json({ erro: e.message });
    if (anexosTarefa.faltaTabela(e)) return res.status(503).json({ erro: 'As subtarefas ainda estão sendo liberadas. Tente de novo mais tarde.' });
    console.error('[subtarefas]', e.message);
    res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' });
  }
};
// No modo manual (grátis) a Agenda não existe: só subtarefa de tarefa.
const semAgenda = (req) => req.userRow.plano === 'gratis' && req.body && req.body.compromisso_id;
router.get('/subtarefas/:phone', auth, requireGrow, rotaSub((u, q) => subtarefas.listar(supabase, u, { comAgenda: q.userRow.plano !== 'gratis' })));
router.post('/subtarefas', auth, requireGrow, rotaSub((u, q) => {
  if (semAgenda(q)) throw new subtarefas.ErroSubtarefa('A Agenda está disponível a partir do plano Básico.', 403);
  return subtarefas.criar(supabase, u, q.body, { hoje: hojeDeSP() });
}));
router.put('/subtarefas/:id', auth, requireGrow, rotaSub((u, q) => subtarefas.editar(supabase, u, q.params.id, q.body, { hoje: hojeDeSP() })));
router.delete('/subtarefas/:id', auth, requireGrow, rotaSub(async (u, q) => {
  const r = await subtarefas.apagar(supabase, u, q.params.id);
  anexosTarefa.limpar(supabase, { userId: u }).catch(() => {});
  return r;
}));
router.get('/anexos-de/:dono/:id', auth, requireGrow, rotaSub((u, q) => anexosTarefa.listar(supabase, u, q.params.dono, q.params.id)));
router.post('/anexos-de/:dono/:id', auth, requireGrow, rotaSub((u, q) => anexosTarefa.preparar(supabase, u, q.params.dono, q.params.id, q.body || {})));
router.post('/anexo-tarefa/:id/confirmar', auth, requireGrow, rotaSub((u, q) => anexosTarefa.confirmar(supabase, u, q.params.id)));
router.post('/anexo-tarefa/:id/drive', auth, requireGrow, rotaSub((u, q) => anexosTarefa.guardarNoDrive(supabase, u, q.params.id)));
router.delete('/anexo-tarefa/:id', auth, requireGrow, rotaSub((u, q) => anexosTarefa.remover(supabase, u, q.params.id)));

// ─── PROJETOS ────────────────────────────────────────────────────────
router.get('/projetos/:phone', auth, requireGrow, async (req, res) => {
  try {
    const { data } = await supabase.from('projetos').select('*').eq('user_id', req.userRow.id).order('created_at');
    res.json(data || []);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/projetos', auth, requireGrow, async (req, res) => {
  try {
    const { nome, descricao, cor, icone, data_prazo } = req.body;
    if (!nome?.trim()) return res.status(400).json({ erro: 'Nome obrigatorio' });
    const { data } = await supabase.from('projetos').insert({
      grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id, nome: nome.trim(), descricao,
      cor: cor || '#7c3aed', icone: icone || '📋', data_prazo: data_prazo || null,
    }).select().single();
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/projetos/:id', auth, requireGrow, async (req, res) => {
  try {
    // Só o dono apaga (antes apagava por id puro). Tarefas ficam, sem projeto (set null).
    const { error } = await supabase.from('projetos').delete().eq('id', req.params.id).eq('user_id', req.userRow.id);
    if (error) return res.status(500).json({ erro: error.message });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── HUMOR / BEM-ESTAR ───────────────────────────────────────────────
// Pedido de cliente (Tatiane, nov/2026): escolher a DATA do registro (dormiu
// depois da meia-noite, esqueceu um dia) e corrigir a data depois. Regra em
// services/humorRegistro.js (eval:humor). ⚠️ "Hoje" é o dia de São Paulo —
// era UTC, e das 21h à meia-noite o humor caía no dia seguinte.
const humorReg = require('../services/humorRegistro');
const bemEstar = require('../services/bemEstar');

// Sem a migration 217 o humor continua salvando, só que sem as emoções.
const semColuna = (e) => ['42703', 'PGRST204'].includes(e?.code);
async function gravarHumor(dados, fn) {
  const r = await fn(dados);
  if (!semColuna(r.error) || !('emocoes' in dados)) return r;
  const { emocoes, ...resto } = dados;
  return fn(resto);
}
/** Sintomas marcados no registro vão pro diário da Saúde (Premium). Falhar aqui não perde o humor. */
async function sintomasDoHumor(req, datas) {
  if (!Array.isArray(req.body?.sintomas) || !temGrowPremium(req.userRow)) return {};
  try {
    for (const [data, nomes] of datas) await bemEstar.sincronizarSintomas(supabase, req.userRow.id, data, nomes);
    return {};
  } catch (e) {
    console.error('[humor] sintomas:', e.code || e.message);
    return { aviso: 'O humor foi salvo, mas os sintomas não. Tente salvar de novo.' };
  }
}

// Emoções × sintomas (services/bemEstar.js). Só da própria pessoa.
router.get('/bem-estar', auth, requireGrow, async (req, res) => {
  try {
    const uid = req.userRow.id, hoje = humorReg.hojeSP(), premium = temGrowPremium(req.userRow);
    const desde = require('../services/pesoRegistro').somarDias(hoje, -bemEstar.JANELA);
    const ler = (t, campos) => supabase.from(t).select(campos).eq('user_id', uid).gte('data', desde).order('data', { ascending: false }).limit(1000);
    const [h, s, c] = await Promise.all([
      ler('registros_humor', 'data, humor, sono_horas, emocoes'),
      premium ? ler('sintomas', 'data, nome, duracao_min, em_curso, remedio, origem') : { data: [] },
      premium ? ler('ciclo_dias', 'data, sintomas, dor') : { data: [] },
    ]);
    const erro = h.error || s.error || c.error;
    if (semColuna(erro)) return res.json({ pronto: false });
    if (erro) throw erro;
    res.json({
      pronto: true, ...bemEstar.analisar({ registros: h.data, sintomas: s.data, cicloDias: c.data, premium, hoje }),
      diario: s.data.map((x) => ({ data: String(x.data).slice(0, 10), nome: x.nome, marcado: x.origem === 'humor' })),
    });
  } catch (err) {
    console.error('[bem-estar]', err.code || err.message);
    res.status(500).json({ erro: 'Não consegui carregar agora. Tente de novo.' });
  }
});

router.get('/humor/:phone', auth, requireGrow, async (req, res) => {
  try {
    const dias = Math.min(Math.max(parseInt(req.query.dias) || 30, 1), 400);
    const inicio = require('../services/pesoRegistro').somarDias(humorReg.hojeSP(), -dias);
    const { data } = await supabase.from('registros_humor')
      .select('*').eq('user_id', req.userRow.id)
      .gte('data', inicio).order('data', { ascending: true });
    res.json(data || []);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Registrar (um por dia): no dia que já tem registro, SUBSTITUI — e avisa.
router.post('/humor', auth, requireGrow, async (req, res) => {
  try {
    const v = humorReg.limparHumor(req.body);
    if (!v.ok) return res.status(400).json({ erro: v.erro });
    const { data: ja } = await supabase.from('registros_humor').select('id')
      .eq('grupo_id', req.userRow.grupo_ativo).eq('user_id', req.userRow.id).eq('data', v.dados.data).maybeSingle();
    const { data: r, error } = await gravarHumor(v.dados, (dados) => supabase.from('registros_humor').upsert({
      grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id, ...dados,
    }, { onConflict: 'grupo_id,user_id,data' }).select().single());
    if (error || !r) return res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' });
    res.json({ ...r, substituiu: !!ja, ...(await sintomasDoHumor(req, [[v.dados.data, req.body.sintomas]])) });
  } catch (err) { res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' }); }
});

// Editar um registro — inclusive MUDAR A DATA. Dia que já tem outro registro:
// 409 (a pessoa escolhe qual fica; nunca apaga um pelo outro em silêncio).
router.put('/humor/:id', auth, requireGrow, async (req, res) => {
  try {
    const v = humorReg.limparHumor(req.body, { parcial: true });
    if (!v.ok) return res.status(400).json({ erro: v.erro });
    const { data: atual } = await supabase.from('registros_humor').select('id, data')
      .eq('id', req.params.id).eq('user_id', req.userRow.id).maybeSingle();
    if (!atual) return res.status(404).json({ erro: 'Registro não encontrado.' });
    if (v.dados.data && v.dados.data !== String(atual.data).slice(0, 10)) {
      const { data: outro } = await supabase.from('registros_humor').select('id')
        .eq('user_id', req.userRow.id).eq('data', v.dados.data).neq('id', atual.id).limit(1);
      if (outro && outro.length) {
        return res.status(409).json({ erro: 'Esse dia já tem um registro de humor. Edite o que já existe ou apague um dos dois.', codigo: 'dia_ocupado' });
      }
    }
    const { data, error } = await gravarHumor(v.dados, (dados) => supabase.from('registros_humor').update(dados)
      .eq('id', atual.id).eq('user_id', req.userRow.id).select().single());
    if (error && /duplicate|unique/i.test(error.message || '')) {
      return res.status(409).json({ erro: 'Esse dia já tem um registro de humor. Edite o que já existe ou apague um dos dois.', codigo: 'dia_ocupado' });
    }
    if (error || !data) return res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' });
    // Mudou o dia: os sintomas marcados neste registro vão junto.
    const antes = String(atual.data).slice(0, 10), agora = String(data.data).slice(0, 10);
    if (antes !== agora && !Array.isArray(req.body.sintomas)) {
      await supabase.from('sintomas').update({ data: agora }).eq('user_id', req.userRow.id).eq('data', antes).eq('origem', 'humor');
    }
    res.json({ ...data, ...(await sintomasDoHumor(req, [...(antes !== agora ? [[antes, []]] : []), [agora, req.body.sintomas]])) });
  } catch (err) { res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' }); }
});

router.delete('/humor/:id', auth, requireGrow, async (req, res) => {
  try {
    const { data, error } = await supabase.from('registros_humor').delete()
      .eq('id', req.params.id).eq('user_id', req.userRow.id).select('id, data');
    if (error) return res.status(500).json({ erro: 'Não consegui apagar agora. Tente de novo.' });
    if (!data || !data.length) return res.status(404).json({ erro: 'Registro não encontrado.' });
    // Os sintomas marcados nele (sem detalhe) saem junto. Sem a 217, não há nenhum.
    await supabase.from('sintomas').delete().eq('user_id', req.userRow.id).eq('data', data[0].data).eq('origem', 'humor');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: 'Não consegui apagar agora. Tente de novo.' }); }
});

// ─── LISTA DE COMPRAS ────────────────────────────────────────────────
// Regra da despensa com quantidade e da lista: services/despensa.js (227).
const despensa = require('../services/despensa');
const getOrCreateLista = (grupoId) => despensa.getOrCreateLista(supabase, grupoId);

router.get('/lista-compras/:phone', auth, requirePremiumGrow, async (req, res) => {
  try {
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const listaId = await getOrCreateLista(req.userRow.grupo_ativo);
    let qi = supabase.from('itens_lista_compras').select('*').eq('lista_id', listaId);
    if (!cfg.casa) qi = qi.eq('user_id', req.userRow.id);
    const { data: itens } = await qi.order('created_at', { ascending: false });
    res.json({ lista_id: listaId, itens: itens || [] });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/lista-compras/item', auth, requirePremiumGrow, async (req, res) => {
  try {
    const { nome, quantidade, unidade, categoria, preco_estimado } = req.body;
    if (!nome?.trim()) return res.status(400).json({ erro: 'Nome obrigatorio' });
    const listaId = await getOrCreateLista(req.userRow.grupo_ativo);
    const { data } = await supabase.from('itens_lista_compras').insert({
      lista_id: listaId, nome: nome.trim(), user_id: req.userRow.id,
      quantidade: quantidade || '1', unidade: unidade || null,
      categoria: categoria || null,
      preco_estimado: preco_estimado ? parseFloat(preco_estimado) : null,
    }).select().single();
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.patch('/lista-compras/item/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const allowed = ['nome','quantidade','unidade','categoria','preco_estimado'];
    const patch = {};
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
    const grupoId = req.userRow.grupo_ativo;
    const listaId = await getOrCreateLista(grupoId);
    const doItem = (q) => q.eq('id', req.params.id).eq('lista_id', listaId);
    if (Object.keys(patch).length) {
      const { error } = await doItem(supabase.from('itens_lista_compras').update(patch));
      if (error) return res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' });
    }
    // Loop: comprou um item que veio da despensa → repõe (a quantidade, se contado).
    if (typeof req.body.comprado === 'boolean') {
      await despensa.marcarComprado(supabase, { id: req.params.id, listaId, grupoId, comprado: req.body.comprado });
    }
    const { data } = await doItem(supabase.from('itens_lista_compras').select('*')).maybeSingle();
    if (!data) return res.status(404).json({ erro: 'Item não encontrado na lista.' });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/lista-compras/item/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const listaId = await getOrCreateLista(req.userRow.grupo_ativo);
    await supabase.from('itens_lista_compras').delete()
      .eq('id', req.params.id).eq('lista_id', listaId);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/lista-compras/limpar', auth, requirePremiumGrow, async (req, res) => {
  try {
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const listaId = await getOrCreateLista(req.userRow.grupo_ativo);
    let qdel = supabase.from('itens_lista_compras').delete().eq('lista_id', listaId).eq('comprado', true);
    if (!cfg.casa) qdel = qdel.eq('user_id', req.userRow.id);
    await qdel;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Envia a lista de compras (itens pendentes, agrupados por categoria) pro WhatsApp
router.post('/lista-compras/enviar', auth, requirePremiumGrow, async (req, res) => {
  try {
    const grupoId = req.userRow.grupo_ativo;
    const cfg = await growShareCfg(grupoId);
    const listaId = await getOrCreateLista(grupoId);
    let qe = supabase.from('itens_lista_compras').select('nome, quantidade, unidade, categoria, comprado').eq('lista_id', listaId);
    if (!cfg.casa) qe = qe.eq('user_id', req.userRow.id);
    const { data: itens } = await qe;
    const pendentes = (itens || []).filter(i => !i.comprado);

    // Destinatários: IDs de membros do grupo escolhidos no painel. Valida contra
    // os membros reais (ninguém manda pra telefone arbitrário). Default = só eu.
    const { data: membros } = await supabase.from('grupo_membros')
      .select('user_id, users(phone)').eq('grupo_id', grupoId);
    const phonePorId = new Map((membros || [])
      .filter(m => m.users?.phone).map(m => [m.user_id, m.users.phone]));
    if (req.authUser?.phone) phonePorId.set(req.userRow.id, req.authUser.phone); // garante o próprio

    const pedidos = Array.isArray(req.body?.destinatarios) ? req.body.destinatarios : [];
    let phones = pedidos.length
      ? pedidos.map(id => phonePorId.get(id)).filter(Boolean)
      : [req.authUser?.phone].filter(Boolean);
    phones = [...new Set(phones)];
    if (!phones.length) return res.status(400).json({ erro: 'Nenhum WhatsApp válido pra enviar.' });

    if (!pendentes.length) {
      for (const p of phones) await enviarTexto(p, '🛒 A lista de compras está vazia — não há nada pendente. 🎉');
      return res.json({ ok: true, enviados: 0, destinatarios: phones.length });
    }
    // Agrupa por categoria
    const grupos = {};
    for (const i of pendentes) {
      const c = i.categoria || '📦 Outros';
      (grupos[c] = grupos[c] || []).push(i);
    }
    const blocos = Object.entries(grupos).map(([cat, lista]) => {
      const linhas = lista.map(i => `• ${i.nome}${despensa.qtdDaLista(i)}`);
      return `*${cat}*\n${linhas.join('\n')}`;
    });
    const msg = `🛒 *Lista de compras*\n\n${blocos.join('\n\n')}\n\n_${pendentes.length} item${pendentes.length === 1 ? '' : 's'} pra comprar_`;
    for (const p of phones) await enviarTexto(p, msg);
    res.json({ ok: true, enviados: pendentes.length, destinatarios: phones.length });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── DESPENSA ────────────────────────────────────────────────────────
// Com quantidade, o status é consequência dela; faltando, entra na lista de
// compras; abastecido, sai. Tudo em services/despensa.js.
const ERRO_DESPENSA = 'Não consegui salvar agora. Tente de novo.';
const CAMPOS_CONTAGEM = ['quantidade', 'minimo', 'ideal'];
const MSG_CONTAGEM_NAO_LIBERADA = 'A contagem de quantidade ainda está sendo liberada. Tente de novo mais tarde.';
// A lista é complemento: se falhar, o item já está salvo e não vira erro.
async function sincronizarDespensaLista(grupoId, item) {
  try { await despensa.sincronizarLista(supabase, grupoId, item); }
  catch (e) { console.error('[despensa] lista de compras:', e.message); }
}

router.get('/despensa/:phone', auth, requirePremiumGrow, async (req, res) => {
  try {
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const [{ data, error }, contagem] = await Promise.all([
      escopoLeitura(supabase.from('despensa_itens').select('*'), req, cfg.casa).order('created_at', { ascending: false }),
      despensa.contagemLiberada(supabase),
    ]);
    if (error) return res.status(500).json({ erro: 'Não consegui carregar a despensa.' });
    res.json({ itens: data || [], contagem });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/despensa', auth, requirePremiumGrow, async (req, res) => {
  try {
    const { erro, patch } = despensa.montarCampos(req.body);
    if (erro) return res.status(400).json({ erro });
    if (CAMPOS_CONTAGEM.some((k) => k in patch) && !(await despensa.contagemLiberada(supabase)))
      return res.status(503).json({ erro: MSG_CONTAGEM_NAO_LIBERADA });
    const { data, error } = await supabase.from('despensa_itens').insert({
      ...patch, grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id,
      quantidade_ideal: req.body.quantidade_ideal || null,
    }).select().single();
    if (error) { console.error('[despensa] criar:', error.message); return res.status(500).json({ erro: ERRO_DESPENSA }); }
    if (data.status !== 'tem') await sincronizarDespensaLista(req.userRow.grupo_ativo, data);
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.put('/despensa/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    // Escopo de escrita = mesmo da leitura (compartilhado→grupo_id, privado→
    // user_id). Antes filtrava só por grupo_id e itens criados em outro grupo
    // davam "Item nao encontrado" / não deletavam.
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const escopo = (q) => escopoLeitura(q, req, cfg.casa);
    const { data: atual } = await escopo(supabase.from('despensa_itens').select('*').eq('id', req.params.id)).maybeSingle();
    if (!atual) return res.status(404).json({ erro: 'Item nao encontrado' });
    const { erro, patch } = despensa.montarCampos(req.body, atual);
    if (erro) return res.status(400).json({ erro });
    if (CAMPOS_CONTAGEM.some((k) => k in patch) && !(await despensa.contagemLiberada(supabase)))
      return res.status(503).json({ erro: MSG_CONTAGEM_NAO_LIBERADA });
    const { data, error } = await escopo(supabase.from('despensa_itens')
      .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', req.params.id)).select().single();
    if (error || !data) { console.error('[despensa] editar:', error && error.message); return res.status(500).json({ erro: ERRO_DESPENSA }); }
    // Sempre: nome, unidade ou mínimo novos também mudam o que está na lista.
    if (data.status !== 'tem' || atual.status !== 'tem') await sincronizarDespensaLista(req.userRow.grupo_ativo, data);
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Os botões − e +: soma/tira da quantidade que estiver no banco AGORA.
router.post('/despensa/:id/ajustar', auth, requirePremiumGrow, async (req, res) => {
  try {
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const r = await despensa.ajustar(supabase, {
      id: req.params.id, delta: req.body && req.body.delta, escopo: (q) => escopoLeitura(q, req, cfg.casa),
    });
    if (r.erro) return res.status(r.http).json({ erro: r.erro === 'sem_contagem' ? 'Este item não tem quantidade. Abra o item e ligue a contagem.' : r.erro });
    await sincronizarDespensaLista(req.userRow.grupo_ativo, r.item);
    res.json(r.item);
  } catch (err) { console.error('[despensa] ajustar:', err.message); res.status(500).json({ erro: ERRO_DESPENSA }); }
});

router.delete('/despensa/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    // Mesmo escopo da leitura (senão item de outro grupo não some).
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const { data: del } = await escopoLeitura(
      supabase.from('despensa_itens').delete().eq('id', req.params.id), req, cfg.casa
    ).select('id');
    // Remove também o item ligado na lista de compras (evita "fantasma").
    await supabase.from('itens_lista_compras').delete().eq('despensa_item_id', req.params.id);
    res.json({ ok: true, removidos: del?.length || 0 });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── MANUTENÇÕES ─────────────────────────────────────────────────────
router.get('/manutencoes/:phone', auth, requirePremiumGrow, async (req, res) => {
  try {
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const { data } = await escopoLeitura(supabase.from('manutencoes').select('*'), req, cfg.casa)
      .order('created_at', { ascending: false });
    res.json({ itens: data || [] });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/manutencoes', auth, requirePremiumGrow, async (req, res) => {
  try {
    const { nome, icone, frequencia_dias, ultima_data, observacao, lembrete_ativo } = req.body;
    if (!nome?.trim()) return res.status(400).json({ erro: 'Nome obrigatorio' });
    const freq = parseInt(frequencia_dias);
    const { data, error } = await supabase.from('manutencoes').insert({
      grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id, nome: nome.trim(),
      icone: icone || '🔧',
      frequencia_dias: freq > 0 ? freq : 90,
      ultima_data: ultima_data || null,
      observacao: observacao || null,
      lembrete_ativo: !!lembrete_ativo,
    }).select().single();
    if (error) return res.status(500).json({ erro: error.message });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.put('/manutencoes/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const allowed = ['nome','icone','frequencia_dias','ultima_data','observacao','lembrete_ativo'];
    const patch = {};
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
    if ('frequencia_dias' in patch) patch.frequencia_dias = parseInt(patch.frequencia_dias) || 90;
    if ('lembrete_ativo' in patch) patch.lembrete_ultimo = null; // reabilita o aviso
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const { data, error } = await escopoLeitura(
      supabase.from('manutencoes').update(patch).eq('id', req.params.id), req, cfg.casa
    ).select().single();
    if (error || !data) return res.status(404).json({ erro: 'Manutencao nao encontrada' });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Marca como feita hoje → recalcula a próxima e zera o dedup do lembrete
router.post('/manutencoes/:id/feito', auth, requirePremiumGrow, async (req, res) => {
  try {
    const hoje = humorReg.hojeSP();
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const { data, error } = await escopoLeitura(
      supabase.from('manutencoes')
        .update({ ultima_data: req.body.data || hoje, lembrete_ultimo: null })
        .eq('id', req.params.id), req, cfg.casa
    ).select().single();
    if (error || !data) return res.status(404).json({ erro: 'Manutencao nao encontrada' });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/manutencoes/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    await escopoLeitura(
      supabase.from('manutencoes').delete().eq('id', req.params.id), req, cfg.casa
    );
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── RECEITAS ────────────────────────────────────────────────────────
// Cada receita carrega seus ingredientes embutidos. "Cozinhar" cruza os
// ingredientes com a despensa e manda o que falta pra lista de compras.
async function ingredientesDe(receitaIds) {
  if (!receitaIds.length) return [];
  const { data } = await supabase.from('receita_ingredientes')
    .select('*').in('receita_id', receitaIds).order('ordem');
  return data || [];
}

router.get('/receitas/:phone', auth, requirePremiumGrow, async (req, res) => {
  try {
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const { data: receitas } = await escopoLeitura(supabase.from('receitas').select('*'), req, cfg.casa)
      .order('created_at', { ascending: false });
    const ings = await ingredientesDe((receitas || []).map(r => r.id));
    const itens = (receitas || []).map(r => ({
      ...r, ingredientes: ings.filter(i => i.receita_id === r.id),
    }));
    res.json({ itens });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/receitas', auth, requirePremiumGrow, async (req, res) => {
  try {
    const { nome, icone, porcoes, tempo_min, modo_preparo, ingredientes } = req.body;
    if (!nome?.trim()) return res.status(400).json({ erro: 'Nome obrigatorio' });
    const { data: receita, error } = await supabase.from('receitas').insert({
      grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id, nome: nome.trim(), icone: icone || '🍳',
      porcoes: porcoes ? parseInt(porcoes) : null,
      tempo_min: tempo_min ? parseInt(tempo_min) : null,
      modo_preparo: modo_preparo || null,
    }).select().single();
    if (error) return res.status(500).json({ erro: error.message });
    const ings = Array.isArray(ingredientes) ? ingredientes.filter(i => i?.nome?.trim()) : [];
    if (ings.length) {
      await supabase.from('receita_ingredientes').insert(ings.map((i, idx) => ({
        receita_id: receita.id, nome: i.nome.trim(),
        quantidade: i.quantidade || null, categoria: i.categoria || null, ordem: idx,
      })));
    }
    res.json({ ...receita, ingredientes: await ingredientesDe([receita.id]) });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.put('/receitas/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const allowed = ['nome', 'icone', 'porcoes', 'tempo_min', 'modo_preparo'];
    const patch = { updated_at: new Date().toISOString() };
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
    if ('porcoes' in patch)   patch.porcoes   = patch.porcoes ? parseInt(patch.porcoes) : null;
    if ('tempo_min' in patch) patch.tempo_min = patch.tempo_min ? parseInt(patch.tempo_min) : null;
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const { data: receita, error } = await escopoLeitura(
      supabase.from('receitas').update(patch).eq('id', req.params.id), req, cfg.casa
    ).select().single();
    if (error || !receita) return res.status(404).json({ erro: 'Receita nao encontrada' });
    // Substitui ingredientes inteiros quando vierem no body
    if (Array.isArray(req.body.ingredientes)) {
      await supabase.from('receita_ingredientes').delete().eq('receita_id', receita.id);
      const ings = req.body.ingredientes.filter(i => i?.nome?.trim());
      if (ings.length) {
        await supabase.from('receita_ingredientes').insert(ings.map((i, idx) => ({
          receita_id: receita.id, nome: i.nome.trim(),
          quantidade: i.quantidade || null, categoria: i.categoria || null, ordem: idx,
        })));
      }
    }
    res.json({ ...receita, ingredientes: await ingredientesDe([receita.id]) });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/receitas/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    await escopoLeitura(
      supabase.from('receitas').delete().eq('id', req.params.id), req, cfg.casa
    );
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// Cozinhar: o que falta (não está 'tem' na despensa) vai pra lista de compras
router.post('/receitas/:id/cozinhar', auth, requirePremiumGrow, async (req, res) => {
  try {
    const grupoId = req.userRow.grupo_ativo;
    const cfg = await growShareCfg(grupoId);
    const { data: receita } = await supabase.from('receitas')
      .select('id, nome').eq('id', req.params.id).eq('grupo_id', grupoId).maybeSingle();
    if (!receita) return res.status(404).json({ erro: 'Receita nao encontrada' });
    const ings = await ingredientesDe([receita.id]);
    if (!ings.length) return res.json({ ok: true, receita: receita.nome, adicionados: [], jaTem: [] });

    const { data: emCasa } = await escopoLeitura(
      supabase.from('despensa_itens').select('*'), req, cfg.casa);
    const acha = nome => (emCasa || []).find(d => {
      const a = d.nome.toLowerCase(), b = nome.toLowerCase();
      return a.includes(b) || b.includes(a);
    });

    const listaId = await getOrCreateLista(grupoId);
    const adicionados = [], jaTem = [];
    for (const ing of ings) {
      const match = acha(ing.nome);
      if (match && match.status === 'tem') { jaTem.push(ing.nome); continue; }
      // Item contado que falta: a lista já pede a quantidade certa dele.
      if (match && despensa.contado(match)) {
        await sincronizarDespensaLista(grupoId, match);
        adicionados.push(ing.nome);
        continue;
      }
      let qd = supabase.from('itens_lista_compras')
        .select('id').eq('lista_id', listaId).ilike('nome', ing.nome).eq('comprado', false);
      if (!cfg.casa) qd = qd.eq('user_id', req.userRow.id);
      const { data: dup } = await qd.maybeSingle();
      if (!dup) {
        await supabase.from('itens_lista_compras').insert({
          lista_id: listaId, nome: ing.nome, quantidade: ing.quantidade || '1', user_id: req.userRow.id,
          categoria: ing.categoria || null, despensa_item_id: match ? match.id : null,
        });
      }
      adicionados.push(ing.nome);
    }
    res.json({ ok: true, receita: receita.nome, adicionados, jaTem });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── AGENDA / COMPROMISSOS ───────────────────────────────────────────
const CATS_COMP = ['pessoal', 'trabalho', 'familia', 'saude', 'financas', 'estudos', 'outro'];

// Compromisso de MAIS DE UM DIA (migration 204): regra em
// services/compromissoPeriodo.js. `data` segue sendo o início; `data_fim`
// nulo = um dia só. Sem a 204, marcar "até" responde 503 sem jargão e o resto
// funciona como antes.
const periodoComp = require('../services/compromissoPeriodo');
const faltaColunaFim = (e) => /data_fim/i.test(String((e && e.message) || ''));
const MSG_FIM_NAO_LIBERADO = 'Evento de mais de um dia ainda está sendo liberado. Por enquanto, marque um dia só.';
// Repetir a cada X dias (migration 213): as colunas novas só vão pro banco
// quando o compromisso repete (ou repetia). Sem a 213, só a repetição dá 503.
const faltaColunaRepete = (e) => /intervalo_dias|lembrete_proximo/i.test(String((e && e.message) || ''));
const MSG_REPETE_NAO_LIBERADO = 'A repetição de compromisso ainda está sendo liberada. Tente de novo mais tarde.';

const textoDescricao = (d) => String(d || '').trim().slice(0, 1000) || null;
// Até 2 dias: é a janela que o JOB 1J consegue antecipar.
const antecedenciaValida = (n) => (Number.isInteger(n) && n >= 0 ? Math.min(n, 2880) : 60);

// ─── ARQUIVOS DO COMPROMISSO (migration 219) ─────────────────────────
// Regras e travas em services/anexosAgenda.js. Só de quem criou.
const anexos = require('../services/anexosAgenda');
const rotaAnexo = (fn) => async (req, res) => {
  try { res.json(await fn(req.userRow.id, req)); }
  catch (e) {
    if (e.status) return res.status(e.status).json({ erro: e.message });
    if (/compromisso_anexos/.test(String(e.message))) return res.status(503).json({ erro: 'Os anexos ainda estão sendo liberados. Tente de novo mais tarde.' });
    console.error('[anexos]', e.message);
    res.status(500).json({ erro: 'Não consegui mexer no arquivo agora. Tente de novo.' });
  }
};
router.get('/compromissos/:id/anexos', auth, requireAgenda, rotaAnexo((u, q) => anexos.listar(supabase, u, q.params.id)));
router.post('/compromissos/:id/anexos', auth, requireAgenda, rotaAnexo((u, q) => anexos.prepararUpload(supabase, u, q.params.id, q.body || {})));
router.post('/anexos/:id/confirmar', auth, requireAgenda, rotaAnexo((u, q) => anexos.confirmarUpload(supabase, u, q.params.id)));
router.post('/anexos/:id/drive', auth, requireAgenda, rotaAnexo((u, q) => anexos.guardarNoDrive(supabase, u, q.params.id)));
router.delete('/anexos/:id', auth, requireAgenda, rotaAnexo((u, q) => anexos.remover(supabase, u, q.params.id)));

router.get('/compromissos/:phone', auth, requireAgenda, async (req, res) => {
  try {
    let q = supabase.from('compromissos')
      .select('*').eq('user_id', req.userRow.id);
    // ⚠️ Busca pelo INÍCIO desde antes da janela e filtra aqui: evento que
    // começou antes de `de` e ainda acontece dentro dela tem de vir. (Filtrar
    // por `data_fim` na consulta quebraria tudo antes da migration 204.)
    if (req.query.de)  q = q.gte('data', periodoComp.inicioDaBusca(req.query.de));
    if (req.query.ate) q = q.lte('data', req.query.ate);
    const { data } = await q.order('data', { ascending: true }).order('hora', { ascending: true, nullsFirst: true });
    const de = req.query.de || '0000-01-01', ate = req.query.ate || '9999-12-31';
    res.json({ itens: (data || []).filter((c) => periodoComp.cruzaIntervalo(c, de, ate)) });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/compromissos', auth, requireAgenda, async (req, res) => {
  try {
    const { titulo, descricao, data, hora, local, categoria, cor, lembrete_ativo, lembrete_antecedencia } = req.body;
    if (!titulo?.trim()) return res.status(400).json({ erro: 'Titulo obrigatorio' });
    if (!data)           return res.status(400).json({ erro: 'Data obrigatoria' });
    const per = periodoComp.validarRepeticao(data, req.body.data_fim, req.body.intervalo_dias);
    if (!per.ok) return res.status(400).json({ erro: per.erro });
    const linha = {
      grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id, titulo: titulo.trim(),
      descricao: textoDescricao(descricao), data, hora: hora || null, local: local || null,
      categoria: CATS_COMP.includes(categoria) ? categoria : 'pessoal',
      cor: cor || '#7c3aed',
      lembrete_ativo: !!lembrete_ativo,
      lembrete_antecedencia: antecedenciaValida(lembrete_antecedencia),
    };
    // Só manda a coluna nova quando há fim: evento de um dia grava igual a antes
    // (e funciona mesmo sem a migration 204).
    if (per.dataFim) linha.data_fim = per.dataFim;
    if (per.intervalo) {
      linha.intervalo_dias = per.intervalo;
      Object.assign(linha, periodoComp.marcasDoLembrete(linha));
    }
    const { data: novo, error } = await supabase.from('compromissos').insert(linha).select().single();
    if (error && per.intervalo && faltaColunaRepete(error)) return res.status(503).json({ erro: MSG_REPETE_NAO_LIBERADO });
    if (error && per.dataFim && faltaColunaFim(error)) return res.status(503).json({ erro: MSG_FIM_NAO_LIBERADO });
    if (error) return res.status(500).json({ erro: error.message });

    // Espelha no Planejamento Semanal como bloco PONTUAL (só nesse dia).
    const { sincronizarCompromisso } = require('../services/rotinaSync');
    await sincronizarCompromisso(novo);

    res.json(novo);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.put('/compromissos/:id', auth, requireAgenda, async (req, res) => {
  try {
    const allowed = ['titulo', 'descricao', 'data', 'hora', 'local', 'categoria', 'cor', 'lembrete_ativo', 'lembrete_antecedencia'];
    const patch = { updated_at: new Date().toISOString() };
    for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
    if ('categoria' in patch && !CATS_COMP.includes(patch.categoria)) patch.categoria = 'pessoal';
    if ('descricao' in patch) patch.descricao = textoDescricao(patch.descricao);
    if ('lembrete_antecedencia' in patch) patch.lembrete_antecedencia = antecedenciaValida(patch.lembrete_antecedencia);

    // Período (início/fim). Mudar só o início MANTÉM a duração; o fim é sempre
    // conferido contra o início que vai ficar valendo.
    const mexePeriodo = 'data' in req.body || 'data_fim' in req.body || 'intervalo_dias' in req.body;
    const mexeLembrete = 'hora' in req.body || 'lembrete_ativo' in req.body || 'lembrete_antecedencia' in req.body;
    let atual = null;
    if (mexePeriodo || mexeLembrete) {
      ({ data: atual } = await supabase.from('compromissos').select('*')
        .eq('id', req.params.id).eq('user_id', req.userRow.id).maybeSingle());
      if (!atual) return res.status(404).json({ erro: 'Compromisso nao encontrado' });
    }
    if (mexePeriodo) {
      const inicio = 'data' in req.body ? req.body.data : atual.data;
      const fim = 'data_fim' in req.body
        ? req.body.data_fim
        : ('data' in req.body ? periodoComp.fimAoMoverInicio(atual, inicio) : (atual.data_fim ?? null));
      // Tela antiga (sem o campo) que tira o "até" volta a um dia só, sem repetição.
      const intervalo = 'intervalo_dias' in req.body ? req.body.intervalo_dias : (fim ? (atual.intervalo_dias ?? null) : null);
      const per = periodoComp.validarRepeticao(inicio, fim, intervalo);
      if (!per.ok) return res.status(400).json({ erro: per.erro });
      if ('data_fim' in req.body || atual.data_fim) patch.data_fim = per.dataFim;
      if (per.intervalo || atual.intervalo_dias) patch.intervalo_dias = per.intervalo;
    }

    // Mexeu em data/hora/lembrete → reabilita o disparo do aviso
    if ('data' in patch || 'hora' in patch || 'lembrete_ativo' in patch || 'lembrete_antecedencia' in patch) {
      patch.lembrete_enviado = false;
    }
    // Compromisso que SE REPETE (ou deixou de repetir): as marcas são outras.
    if (atual && (atual.intervalo_dias || patch.intervalo_dias)) {
      const fica = { ...atual, ...patch };
      if (!periodoComp.intervaloDe(fica)) patch.lembrete_proximo = null;
      else {
        // Salvar sem mudar data/hora/lembrete (só o título) não repete um aviso que já saiu.
        const mudou = ['data', 'data_fim', 'intervalo_dias', 'hora', 'lembrete_ativo', 'lembrete_antecedencia']
          .some((k) => (atual[k] ?? null) !== (fica[k] ?? null));
        if (mudou) Object.assign(patch, periodoComp.marcasDoLembrete(fica));
        else patch.lembrete_enviado = true;
      }
    }
    const gravar = () => supabase.from('compromissos')
      .update(patch).eq('id', req.params.id).eq('user_id', req.userRow.id)
      .select().single();
    let { data, error } = await gravar();
    if (error && patch.intervalo_dias && faltaColunaRepete(error)) return res.status(503).json({ erro: MSG_REPETE_NAO_LIBERADO });
    // Sem a migration 204: "um dia só" grava como sempre; "até" não dá.
    if (error && 'data_fim' in patch && faltaColunaFim(error)) {
      if (patch.data_fim) return res.status(503).json({ erro: MSG_FIM_NAO_LIBERADO });
      delete patch.data_fim;
      ({ data, error } = await gravar());
    }
    if (error || !data) return res.status(404).json({ erro: 'Compromisso nao encontrado' });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/compromissos/:id', auth, requireAgenda, async (req, res) => {
  try {
    await supabase.from('compromissos').delete()
      .eq('id', req.params.id).eq('user_id', req.userRow.id);
    // Os arquivos vão junto. Se falhar (ou sem a 219), a limpeza diária recolhe.
    anexos.limparAnexos(supabase, { userId: req.userRow.id }).catch(() => {});
    anexosTarefa.limpar(supabase, { userId: req.userRow.id }).catch(() => {}); // os das subtarefas
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── AGENDA: ANIVERSÁRIOS E DATAS COMEMORATIVAS (migration 205) ──────
// Pedido de cliente (Tatiane, nov/2026). Repetem todo ano; lembrete 1 semana
// antes e no dia (JOB 1U). Regra em services/aniversarios.js
// (eval:aniversarios). Pessoais (por user_id), como a Agenda. Sem a 205 a
// lista vem vazia com `liberado: false` e criar responde 503 sem jargão.
const aniv = require('../services/aniversarios');
const faltaTabelaAniv = (e) => /aniversarios/i.test(String((e && e.message) || ''));
const MSG_ANIV_NAO_LIBERADO = 'A aba Aniversários ainda está sendo liberada. Tente de novo mais tarde.';
const ANIV_COLS = 'id, nome, tipo, dia, mes, ano, lembrete_semana, lembrete_dia, observacao, created_at';

router.get('/aniversarios/:phone', auth, requireAgenda, async (req, res) => {
  try {
    const { data, error } = await supabase.from('aniversarios').select(ANIV_COLS)
      .eq('user_id', req.userRow.id).order('mes', { ascending: true }).order('dia', { ascending: true });
    if (error) {
      if (faltaTabelaAniv(error)) return res.json({ itens: [], liberado: false });
      return res.status(500).json({ erro: 'Não consegui carregar os aniversários agora. Eles continuam salvos.' });
    }
    res.json({ itens: data || [], liberado: true });
  } catch (err) { res.status(500).json({ erro: 'Não consegui carregar os aniversários agora. Eles continuam salvos.' }); }
});

router.post('/aniversarios', auth, requireAgenda, async (req, res) => {
  try {
    const v = aniv.validarAniversario(req.body);
    if (!v.ok) return res.status(400).json({ erro: v.erro });
    const { data, error } = await supabase.from('aniversarios')
      .insert({ ...v.dados, user_id: req.userRow.id, grupo_id: req.userRow.grupo_ativo || null })
      .select(ANIV_COLS).single();
    if (error) {
      if (faltaTabelaAniv(error)) return res.status(503).json({ erro: MSG_ANIV_NAO_LIBERADO });
      console.warn('[aniversarios] criar falhou:', error.message);
      return res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' });
    }
    res.json(data);
  } catch (err) { res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' }); }
});

router.put('/aniversarios/:id', auth, requireAgenda, async (req, res) => {
  try {
    const mexeNaData = ['dia', 'mes', 'ano'].some((k) => k in (req.body || {}));
    let corpo = req.body || {};
    let atual = null;
    if (mexeNaData) {
      // Junta com o que está salvo ANTES de validar: dia + mês + ano têm de
      // fechar juntos (29/02 só em ano bissexto; mudar só o dia é permitido).
      ({ data: atual } = await supabase.from('aniversarios').select('dia, mes, ano')
        .eq('id', req.params.id).eq('user_id', req.userRow.id).maybeSingle());
      if (!atual) return res.status(404).json({ erro: 'Data não encontrada.' });
      corpo = { ...corpo, dia: 'dia' in corpo ? corpo.dia : atual.dia, mes: 'mes' in corpo ? corpo.mes : atual.mes, ano: 'ano' in corpo ? corpo.ano : atual.ano };
    }
    const v = aniv.validarAniversario(corpo, { parcial: true });
    if (!v.ok) return res.status(400).json({ erro: v.erro });
    const patch = { ...v.dados, updated_at: new Date().toISOString() };
    // Mudou a DATA: os avisos deste ano voltam a valer pra data nova.
    if (atual && (v.dados.dia !== atual.dia || v.dados.mes !== atual.mes)) {
      patch.aviso_semana_ano = null; patch.aviso_dia_ano = null;
    }
    const { data, error } = await supabase.from('aniversarios').update(patch)
      .eq('id', req.params.id).eq('user_id', req.userRow.id).select(ANIV_COLS).single();
    if (error && faltaTabelaAniv(error)) return res.status(503).json({ erro: MSG_ANIV_NAO_LIBERADO });
    if (error || !data) return res.status(404).json({ erro: 'Data não encontrada.' });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' }); }
});

router.delete('/aniversarios/:id', auth, requireAgenda, async (req, res) => {
  try {
    const { data, error } = await supabase.from('aniversarios').delete()
      .eq('id', req.params.id).eq('user_id', req.userRow.id).select('id');
    if (error) return res.status(500).json({ erro: 'Não consegui apagar agora. Tente de novo.' });
    if (!data || !data.length) return res.status(404).json({ erro: 'Data não encontrada.' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: 'Não consegui apagar agora. Tente de novo.' }); }
});

// ─── AGENDA: FEED UNIFICADO (Fase 2 — agregador) ─────────────────────
// Lógica em src/services/agendaFeed.js (reutilizada pelo briefing matinal).
const { montarFeed, isoLocal } = require('../services/agendaFeed');

router.get('/agenda/feed/:phone', auth, requireAgenda, async (req, res) => {
  try {
    const hoje = new Date();
    const de  = req.query.de  || isoLocal(new Date(hoje.getTime() - 31 * 86400000));
    const ate = req.query.ate || isoLocal(new Date(hoje.getTime() + 180 * 86400000));
    const cfg = await growShareCfg(req.userRow.grupo_ativo);
    const [eventos, qtd] = await Promise.all([
      montarFeed(req.userRow.grupo_ativo, de, ate, { userId: req.userRow.id, casaCompartilhada: cfg.casa, veiculosCompartilhados: cfg.veiculos, incluirTransacoes: true }),
      anexos.contarPorCompromisso(supabase, req.userRow.id).catch(() => ({})),
    ]);
    for (const e of eventos) if (e.source === 'compromisso' && qtd[e.raw?.id]) e.anexos = qtd[e.raw.id];
    res.json({ eventos });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── AGENDA: briefing matinal (opt-in) ───────────────────────────────
// Lê/grava de forma tolerante: se a migration 036 não rodou, não quebra.
router.get('/agenda/briefing/:phone', auth, requireAgenda, async (req, res) => {
  try {
    const { data } = await supabase.from('users')
      .select('agenda_briefing_ativo, agenda_briefing_horario')
      .eq('id', req.userRow.id).maybeSingle();
    res.json({ ativo: !!data?.agenda_briefing_ativo, horario: data?.agenda_briefing_horario || '07:00' });
  } catch {
    res.json({ ativo: false, horario: '07:00' });
  }
});

router.post('/agenda/briefing', auth, requireAgenda, async (req, res) => {
  try {
    const patch = {};
    if ('ativo' in req.body)   patch.agenda_briefing_ativo = !!req.body.ativo;
    if ('horario' in req.body && /^\d{2}:\d{2}$/.test(req.body.horario)) patch.agenda_briefing_horario = req.body.horario;
    if (patch.agenda_briefing_ativo) patch.agenda_briefing_ultimo = null; // reabilita pra hoje
    const { error } = await supabase.from('users').update(patch).eq('id', req.userRow.id);
    if (error) return res.status(503).json({ erro: 'Briefing indisponível: rode a migration 036 no Supabase.' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─────────────────────────────────────────────────────────────────────
// COLEÇÕES DO GROW — Viagens, Bucket list, Mídia (filmes/séries), Leituras.
// CRUD genérico (base do Grow, todos os planos pagos). Migration 038.
// ─────────────────────────────────────────────────────────────────────
// `flag` = chave em growShareCfg que decide se a coleção é compartilhada
// (bucket_list compartilha a flag de viagens — são a mesma aba no app).
function crudColecao(tabela, campos, obrigatorio, flag) {
  router.get(`/${tabela}/:phone`, auth, requirePremiumGrow, async (req, res) => {
    try {
      const cfg = await growShareCfg(req.userRow.grupo_ativo);
      const { data, error } = await escopoLeitura(supabase.from(tabela).select('*'), req, !!cfg[flag])
        .order('created_at', { ascending: false });
      if (error) return res.status(503).json({ erro: `Coleção indisponível: rode a migration 038. (${error.message})` });
      res.json(data || []);
    } catch (e) { res.status(500).json({ erro: e.message }); }
  });
  router.post(`/${tabela}`, auth, requirePremiumGrow, async (req, res) => {
    try {
      if (obrigatorio && !String(req.body[obrigatorio] ?? '').trim())
        return res.status(400).json({ erro: `${obrigatorio} obrigatório` });
      const ins = { grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id };
      for (const k of campos) if (k in req.body) ins[k] = req.body[k];
      const { data, error } = await supabase.from(tabela).insert(ins).select().single();
      if (error) return res.status(500).json({ erro: error.message });
      res.json(data);
    } catch (e) { res.status(500).json({ erro: e.message }); }
  });
  router.put(`/${tabela}/:id`, auth, requirePremiumGrow, async (req, res) => {
    try {
      const patch = {};
      for (const k of campos) if (k in req.body) patch[k] = req.body[k];
      // ⚠️ Editar e apagar no mesmo escopo da leitura: era só `.eq('id')`, de qualquer conta.
      const cfg = await growShareCfg(req.userRow.grupo_ativo);
      const { data, error } = await escopoLeitura(supabase.from(tabela).update(patch).eq('id', req.params.id), req, !!cfg[flag]).select().maybeSingle();
      if (error) return res.status(500).json({ erro: error.message });
      if (!data) return res.status(404).json({ erro: 'Item não encontrado.' });
      res.json(data);
    } catch (e) { res.status(500).json({ erro: e.message }); }
  });
  router.delete(`/${tabela}/:id`, auth, requirePremiumGrow, async (req, res) => {
    try {
      const cfg = await growShareCfg(req.userRow.grupo_ativo);
      const { error } = await escopoLeitura(supabase.from(tabela).delete().eq('id', req.params.id), req, !!cfg[flag]);
      if (error) throw error;
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ erro: e.message }); }
  });
}

crudColecao('viagens',     ['destino','emoji','data_inicio','data_fim','orcamento','status','notas','checklist','cover_url'], 'destino', 'viagens');
crudColecao('bucket_list', ['titulo','categoria','emoji','status','notas'], 'titulo', 'viagens');
crudColecao('midia',       ['titulo','tipo','status','nota','cover_url','genero','ano','comentario','favorito'], 'titulo', 'midia');
crudColecao('leituras',    ['titulo','autor','status','nota','cover_url','total_paginas','pagina_atual','genero','comentario','favorito'], 'titulo', 'leituras');

// ═══════════════════════════════════════════════════════════════════════
// VEÍCULOS (migration 252) — carros da família e as manutenções deles
// (Fábio, 29/12/2026). Premium+. Compartilhado com o grupo por padrão
// (grupos.grow_compartilha_veiculos); privado = só os seus, no grupo ativo.
// Regra pura em services/veiculos.js (npm run eval:veiculos). O gasto nas
// finanças é criado pelo PAINEL na rota de Transações (as mesmas regras de
// saldo, cartão e conta conectada) e só o id dele fica aqui (transacao_id).
// ═══════════════════════════════════════════════════════════════════════
const VE = require('../services/veiculos');
const faltaMigration252 = (e) => /veiculo/i.test(e?.message || '')
  && /does not exist|schema cache|could not find|relation/i.test(e?.message || '');
const ERRO_252 = { erro: 'A aba Veículos ainda está sendo preparada. Tente de novo em alguns minutos.', codigo: 'migration_252' };

// Sempre no grupo ativo; privado = também só os do próprio usuário.
async function escopoVeiculos(query, req) {
  const cfg = await growShareCfg(req.userRow.grupo_ativo);
  let q = query.eq('grupo_id', req.userRow.grupo_ativo);
  if (!cfg.veiculos) q = q.eq('user_id', req.userRow.id);
  return { q, compartilhado: cfg.veiculos };
}

async function veiculoNoEscopo(req, id) {
  const { q } = await escopoVeiculos(supabase.from('veiculos').select('*').eq('id', id), req);
  const { data, error } = await q.maybeSingle();
  if (error) throw error;
  return data || null;
}

// O gasto citado tem de ser do MESMO grupo (nunca ligar transação alheia).
async function transacaoDoGrupo(req, txId) {
  if (!txId) return true;
  const { data } = await supabase.from('transacoes').select('id')
    .eq('id', txId).eq('grupo_id', req.userRow.grupo_ativo).maybeSingle();
  return !!data;
}

// Serviço com KM maior que o do carro atualiza o KM do carro.
async function subirKm(veiculo, km) {
  if (!Number.isFinite(km) || (Number.isFinite(veiculo.km_atual) && veiculo.km_atual >= km)) return;
  await supabase.from('veiculos').update({ km_atual: km, updated_at: new Date().toISOString() })
    .eq('id', veiculo.id).eq('grupo_id', veiculo.grupo_id);
}

router.get('/veiculos/:phone', auth, requirePremiumGrow, async (req, res) => {
  try {
    const { q, compartilhado } = await escopoVeiculos(supabase.from('veiculos').select('*'), req);
    const { data: vs, error } = await q.order('arquivado').order('created_at');
    if (error) {
      if (faltaMigration252(error)) return res.status(503).json(ERRO_252);
      throw error;
    }
    const ids = (vs || []).map((v) => v.id);
    let servicos = [];
    if (ids.length) {
      const { data, error: e2 } = await supabase.from('veiculo_servicos').select('*')
        .eq('grupo_id', req.userRow.grupo_ativo).in('veiculo_id', ids)
        .order('data', { ascending: false }).order('created_at', { ascending: false });
      if (e2) throw e2;
      servicos = data || [];
    }
    const hoje = hojeDeSP();
    res.json({
      compartilhado,
      veiculos: (vs || []).map((v) => {
        const sv = servicos.filter((s) => s.veiculo_id === v.id);
        return { ...v, km_hoje: VE.kmAtual(v, sv), proximas: VE.proximas(v, sv, hoje), gastos: VE.gastos(sv, hoje), total_servicos: sv.length };
      }),
      servicos,
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/veiculos', auth, requirePremiumGrow, async (req, res) => {
  try {
    const r = VE.limparVeiculo(req.body || {});
    if (!r.ok) return res.status(400).json({ erro: r.erro });
    const { data, error } = await supabase.from('veiculos')
      .insert({ ...r.linha, grupo_id: req.userRow.grupo_ativo, user_id: req.userRow.id }).select().single();
    if (error) {
      if (faltaMigration252(error)) return res.status(503).json(ERRO_252);
      return res.status(400).json({ erro: `Não consegui salvar: ${error.message}` });
    }
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.put('/veiculos/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const atual = await veiculoNoEscopo(req, req.params.id);
    if (!atual) return res.status(404).json({ erro: 'Veículo não encontrado.' });
    const r = VE.limparVeiculo(req.body || {}, { parcial: true });
    if (!r.ok) return res.status(400).json({ erro: r.erro });
    const junto = { ...atual, ...r.linha };
    if (!(junto.apelido || junto.marca || junto.modelo || junto.placa)) {
      return res.status(400).json({ erro: 'Dê um nome ao veículo (apelido, marca, modelo ou placa).' });
    }
    const { data, error } = await supabase.from('veiculos')
      .update({ ...r.linha, updated_at: new Date().toISOString() })
      .eq('id', atual.id).eq('grupo_id', atual.grupo_id).select().single();
    if (error) return res.status(400).json({ erro: `Não consegui salvar: ${error.message}` });
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/veiculos/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const atual = await veiculoNoEscopo(req, req.params.id);
    if (!atual) return res.status(404).json({ erro: 'Veículo não encontrado.' });
    // Os serviços saem junto (on delete cascade). Os gastos lançados nas
    // finanças FICAM: são dinheiro que saiu de verdade.
    const { data, error } = await supabase.from('veiculos').delete()
      .eq('id', atual.id).eq('grupo_id', atual.grupo_id).select('id');
    if (error) return res.status(500).json({ erro: error.message });
    if (!data || !data.length) return res.status(404).json({ erro: 'Veículo não encontrado.' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/veiculos/:id/servicos', auth, requirePremiumGrow, async (req, res) => {
  try {
    const v = await veiculoNoEscopo(req, req.params.id);
    if (!v) return res.status(404).json({ erro: 'Veículo não encontrado.' });
    const r = VE.limparServico(req.body || {}, { hoje: hojeDeSP() });
    if (!r.ok) return res.status(400).json({ erro: r.erro });
    const txId = req.body?.transacao_id || null;
    if (!(await transacaoDoGrupo(req, txId))) return res.status(400).json({ erro: 'Lançamento não encontrado.' });
    const { data, error } = await supabase.from('veiculo_servicos').insert({
      ...r.linha, veiculo_id: v.id, grupo_id: v.grupo_id, user_id: req.userRow.id, transacao_id: txId,
    }).select().single();
    if (error) return res.status(400).json({ erro: `Não consegui salvar: ${error.message}` });
    await subirKm(v, data.km);
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

async function servicoNoEscopo(req, id) {
  const { data: s, error } = await supabase.from('veiculo_servicos').select('*')
    .eq('id', id).eq('grupo_id', req.userRow.grupo_ativo).maybeSingle();
  if (error) throw error;
  if (!s) return { s: null, v: null };
  const v = await veiculoNoEscopo(req, s.veiculo_id);
  return v ? { s, v } : { s: null, v: null };
}

router.put('/veiculos/servicos/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const { s, v } = await servicoNoEscopo(req, req.params.id);
    if (!s) return res.status(404).json({ erro: 'Manutenção não encontrada.' });
    const r = VE.limparServico(req.body || {}, { hoje: hojeDeSP(), parcial: true });
    if (!r.ok) return res.status(400).json({ erro: r.erro });
    const erro = VE.conferirProxima({ ...s, ...r.linha });
    if (erro) return res.status(400).json({ erro });
    const patch = { ...r.linha, updated_at: new Date().toISOString() };
    if (req.body && 'transacao_id' in req.body) {
      if (!(await transacaoDoGrupo(req, req.body.transacao_id))) return res.status(400).json({ erro: 'Lançamento não encontrado.' });
      patch.transacao_id = req.body.transacao_id || null;
    }
    const { data, error } = await supabase.from('veiculo_servicos').update(patch)
      .eq('id', s.id).eq('grupo_id', s.grupo_id).select().single();
    if (error) return res.status(400).json({ erro: `Não consegui salvar: ${error.message}` });
    await subirKm(v, data.km);
    res.json(data);
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.delete('/veiculos/servicos/:id', auth, requirePremiumGrow, async (req, res) => {
  try {
    const { s } = await servicoNoEscopo(req, req.params.id);
    if (!s) return res.status(404).json({ erro: 'Manutenção não encontrada.' });
    const { data, error } = await supabase.from('veiculo_servicos').delete()
      .eq('id', s.id).eq('grupo_id', s.grupo_id).select('id');
    if (error) return res.status(500).json({ erro: error.message });
    if (!data || !data.length) return res.status(404).json({ erro: 'Manutenção não encontrada.' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ─── COMPARTILHAMENTO DO GROW (toggles por aba, por grupo) ───────────
// Abas opcionais: Casa + Coleções. Hábitos/Saúde/Tarefas/Agenda são sempre
// privados (sem flag). Só admin do grupo altera; o estado é por grupo.
const SHARE_ABAS = {
  casa:     'grow_compartilha_casa',
  viagens:  'grow_compartilha_viagens',
  midia:    'grow_compartilha_midia',
  leituras: 'grow_compartilha_leituras',
  veiculos: 'grow_compartilha_veiculos',
};

router.get('/share-config/:phone', auth, requireGrow, async (req, res) => {
  try {
    const grupoId = req.userRow.grupo_ativo;
    const cfg = await growShareCfg(grupoId);
    // quantos membros + se sou admin (compartilhar só faz sentido com 2+)
    const { data: membros } = await supabase.from('grupo_membros')
      .select('user_id, papel').eq('grupo_id', grupoId);
    const eu = (membros || []).find(m => m.user_id === req.userRow.id);
    res.json({
      config: cfg,
      totalMembros: (membros || []).length || 1,
      isAdmin: eu ? eu.papel === 'admin' : true, // grupo pessoal sem linha de membro → trata como admin
    });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

router.post('/share-config', auth, requireGrow, async (req, res) => {
  try {
    const { aba, valor } = req.body;
    const coluna = SHARE_ABAS[aba];
    if (!coluna) return res.status(400).json({ erro: 'aba invalida' });
    const grupoId = req.userRow.grupo_ativo;
    // só admin do grupo pode alterar (grupo pessoal de 1 membro: dono é admin)
    const { data: eu } = await supabase.from('grupo_membros')
      .select('papel').eq('grupo_id', grupoId).eq('user_id', req.userRow.id).maybeSingle();
    if (eu && eu.papel !== 'admin')
      return res.status(403).json({ erro: 'Apenas o admin do grupo pode mudar o compartilhamento.' });
    const { error } = await supabase.from('grupos').update({ [coluna]: !!valor }).eq('id', grupoId);
    if (error) return res.status(503).json({ erro: aba === 'veiculos' ? ERRO_252.erro : 'Compartilhamento indisponível: rode a migration 040 no Supabase.' });
    res.json({ ok: true, config: await growShareCfg(grupoId) });
  } catch (err) { res.status(500).json({ erro: err.message }); }
});

// ═══════════════════════════════════════════════════════════════════════
// METAS DE VIDA (migration 221) — "300 dias de treino", "emagrecer 10 kg",
// "ler 24 livros". Dado da PESSOA (user_id). O progresso sai pronto daqui
// (services/metaVida.js, eval:meta-vida): o painel só desenha.
// ═══════════════════════════════════════════════════════════════════════
const mv = require('../services/metaVida');
const pesoRegMv = require('../services/pesoRegistro');
const MV_COLS = 'id, tipo, titulo, icone, cor, alvo, atual, base, unidade, habito_id, peso_inicial, inicio, prazo, concluida_em, ordem, created_at';
const mvIndisponivel = (res) => res.status(503).json({
  erro: 'As metas de vida ainda estão sendo liberadas. Tente de novo daqui a pouco.', motivo: 'migration_221',
});
const dataSP = (ts) => mv.hojeSP(new Date(ts));

// Tudo o que o cálculo precisa, em poucas consultas (contagem do hábito por
// `count`, nunca baixando as linhas: 300 dias de treino passariam do limite de
// 1000 linhas por consulta).
async function contextoDasMetas(userId, metas, hoje) {
  const ctx = {};
  const deHabito = metas.filter((m) => m.tipo === 'habito' && m.habito_id);
  const ids = [...new Set(deHabito.map((m) => m.habito_id))];
  if (ids.length) {
    const [{ data: habs, error: e1 }, { data: hojeRegs, error: e2 }] = await Promise.all([
      supabase.from('habitos').select('id, nome, icone, cor, intervalo_dias, ativo').eq('user_id', userId).in('id', ids),
      supabase.from('registros_habito').select('habito_id').in('habito_id', ids).eq('data', hoje).eq('concluido', true),
    ]);
    if (e1 || e2) throw e1 || e2;
    const feitosHoje = new Set((hojeRegs || []).map((r) => r.habito_id));
    await Promise.all(deHabito.map(async (m) => {
      const h = (habs || []).find((x) => x.id === m.habito_id);
      if (!h) { ctx[m.id] = { habito: { existe: false } }; return; }
      const { count, error } = await supabase.from('registros_habito').select('id', { count: 'exact', head: true })
        .eq('habito_id', m.habito_id).eq('concluido', true).gte('data', m.inicio).lte('data', hoje);
      if (error) throw error;
      ctx[m.id] = { habito: { existe: true, feitos: count || 0, feitoHoje: feitosHoje.has(m.habito_id), ...h } };
    }));
  }
  const dePeso = metas.filter((m) => m.tipo === 'peso');
  if (dePeso.length) {
    const desde = dePeso.map((m) => m.inicio).sort()[0];
    const { data: pts, error } = await supabase.from('pesos').select('data, peso_kg')
      .eq('user_id', userId).gte('data', desde).lte('data', hoje).order('data').limit(1000);
    if (error) throw error;
    for (const m of dePeso) {
      const meus = (pts || []).filter((p) => p.data >= m.inicio);
      ctx[m.id] = { pesos: meus, ultimoPeso: meus.length ? meus[meus.length - 1] : null };
    }
  }
  return ctx;
}

// Monta o card e grava a data de conclusão na 1ª vez que a meta chega lá.
async function montarMetas(userId, metas, hoje = mv.hojeSP()) {
  const ctx = await contextoDasMetas(userId, metas, hoje);
  const agora = new Date().toISOString();
  const novasConcluidas = [];
  const out = metas.map((m) => {
    const progresso = mv.calcularProgresso(m, ctx[m.id] || {}, hoje);
    const h = ctx[m.id]?.habito;
    let concluida_em = m.concluida_em;
    if (progresso.atingida && !concluida_em) { concluida_em = agora; novasConcluidas.push(m.id); }
    return {
      ...m, concluida_em, progresso, acabouDeConcluir: novasConcluidas.includes(m.id),
      habito: h && h.existe ? { id: h.id, nome: h.nome, icone: h.icone, cor: h.cor, ativo: h.ativo !== false } : null,
    };
  });
  if (novasConcluidas.length) {
    const { error } = await supabase.from('metas_vida').update({ concluida_em: agora })
      .eq('user_id', userId).in('id', novasConcluidas).is('concluida_em', null);
    if (error) console.error('[metas-vida] gravar conclusão:', error.message);
  }
  return out;
}

async function metaDaPessoa(id, userId) {
  const { data, error } = await supabase.from('metas_vida').select(MV_COLS).eq('id', id).eq('user_id', userId).maybeSingle();
  return { meta: data, error };
}

async function habitoDaPessoa(id, userId) {
  const { data, error } = await supabase.from('habitos').select('id').eq('id', id).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return !!data;
}

router.get('/metas-vida', auth, requireGrow, async (req, res) => {
  try {
    const { data, error } = await supabase.from('metas_vida').select(MV_COLS)
      .eq('user_id', req.userRow.id).order('ordem').order('created_at');
    if (error) {
      if (mv.tabelaFaltando(error)) return res.json({ metas: [], indisponivel: true });
      throw error;
    }
    res.json({ metas: await montarMetas(req.userRow.id, data || []), podePeso: temGrowPremium(req.userRow) });
  } catch (err) { console.error('[metas-vida] listar:', err.message); res.status(500).json({ erro: 'Não foi possível carregar as metas.' }); }
});

// O que a tela de "Nova meta" oferece: hábitos (com quantas vezes já foram
// feitos, pra "contar desde que comecei") e o último peso.
router.get('/metas-vida/opcoes', auth, requireGrow, async (req, res) => {
  try {
    const uid = req.userRow.id;
    const hoje = mv.hojeSP();
    const { data: habs, error } = await supabase.from('habitos').select('id, nome, icone, cor, intervalo_dias, created_at')
      .eq('user_id', uid).eq('ativo', true).order('ordem').order('created_at');
    if (error) throw error;
    const habitos = await Promise.all((habs || []).map(async (h) => {
      const { count, error: e } = await supabase.from('registros_habito').select('id', { count: 'exact', head: true })
        .eq('habito_id', h.id).eq('concluido', true).lte('data', hoje);
      if (e) throw e;
      const { data: primeiro } = await supabase.from('registros_habito').select('data')
        .eq('habito_id', h.id).eq('concluido', true).order('data').limit(1).maybeSingle();
      const criado = dataSP(h.created_at);
      return { id: h.id, nome: h.nome, icone: h.icone, cor: h.cor, porVezes: Number(h.intervalo_dias) > 1,
        feitos: count || 0, desde: primeiro && primeiro.data < criado ? primeiro.data : criado };
    }));
    const podePeso = temGrowPremium(req.userRow);
    let peso = null;
    if (podePeso) {
      const { data: ult, error: ep } = await supabase.from('pesos').select('data, peso_kg')
        .eq('user_id', uid).lte('data', hoje).order('data', { ascending: false }).limit(1).maybeSingle();
      if (ep) throw ep;
      peso = ult || null;
    }
    res.json({ habitos, peso, podePeso, hoje });
  } catch (err) { console.error('[metas-vida] opcoes:', err.message); res.status(500).json({ erro: 'Não foi possível carregar as opções.' }); }
});

router.post('/metas-vida', auth, requireGrow, async (req, res) => {
  try {
    const u = req.userRow;
    const hoje = mv.hojeSP();
    const v = mv.validarMeta(req.body || {}, { hoje, criando: true, podePeso: temGrowPremium(u) });
    if (v.erro) return res.status(v.erro.includes('Premium') ? 403 : 400).json({ erro: v.erro });
    if (v.campos.tipo === 'habito' && !(await habitoDaPessoa(v.campos.habito_id, u.id))) {
      return res.status(404).json({ erro: 'Hábito não encontrado.' });
    }
    const { data: ultimas } = await supabase.from('metas_vida').select('ordem').eq('user_id', u.id).order('ordem', { ascending: false }).limit(1);
    const { data: nova, error } = await supabase.from('metas_vida').insert({
      ...v.campos, user_id: u.id, grupo_id: u.grupo_ativo || null, ordem: ((ultimas && ultimas[0]?.ordem) || 0) + 1,
    }).select(MV_COLS).single();
    if (error) { if (mv.tabelaFaltando(error)) return mvIndisponivel(res); throw error; }
    // "Seu peso hoje" digitado na criação vira um registro de peso (Saúde).
    if (nova.tipo === 'peso' && req.body.registrar_peso === true && nova.inicio === hoje) {
      const p = pesoRegMv.validarRegistro({ peso_kg: nova.peso_inicial, data: hoje }, hoje);
      if (!p.erro) {
        const { error: ep } = await supabase.from('pesos').upsert({ grupo_id: u.grupo_ativo, user_id: u.id, ...p }, { onConflict: 'user_id,data' });
        if (ep) console.error('[metas-vida] registrar peso:', ep.message);
      }
    }
    const [meta] = await montarMetas(u.id, [nova], hoje);
    res.json(meta);
  } catch (err) { console.error('[metas-vida] criar:', err.message); res.status(500).json({ erro: 'Não foi possível criar a meta.' }); }
});

router.put('/metas-vida/:id', auth, requireGrow, async (req, res) => {
  try {
    const u = req.userRow;
    const { meta, error } = await metaDaPessoa(req.params.id, u.id);
    if (error) { if (mv.tabelaFaltando(error)) return mvIndisponivel(res); throw error; }
    if (!meta) return res.status(404).json({ erro: 'Meta não encontrada.' });
    const b = req.body || {};
    const junto = { ...meta };
    for (const k of ['titulo', 'icone', 'cor', 'alvo', 'unidade', 'habito_id', 'peso_inicial', 'inicio', 'prazo']) {
      if (b[k] !== undefined) junto[k] = b[k];
    }
    const v = mv.validarMeta(junto, { criando: false });
    if (v.erro) return res.status(400).json({ erro: v.erro });
    const c = v.campos;
    if (c.tipo === 'habito' && c.habito_id && c.habito_id !== meta.habito_id && !(await habitoDaPessoa(c.habito_id, u.id))) {
      return res.status(404).json({ erro: 'Hábito não encontrado.' });
    }
    const patch = {
      titulo: c.titulo, icone: c.icone, cor: c.cor, alvo: c.alvo, unidade: c.unidade,
      habito_id: c.habito_id, peso_inicial: c.peso_inicial, inicio: c.inicio, prazo: c.prazo,
    };
    // Mudou a régua? A conclusão é refeita (pode deixar de valer ou valer de novo).
    if (Number(c.alvo) !== Number(meta.alvo) || c.inicio !== meta.inicio || c.habito_id !== meta.habito_id
      || Number(c.peso_inicial || 0) !== Number(meta.peso_inicial || 0)) patch.concluida_em = null;
    const { data: nova, error: eu } = await supabase.from('metas_vida').update(patch)
      .eq('id', meta.id).eq('user_id', u.id).select(MV_COLS).single();
    if (eu) throw eu;
    const [out] = await montarMetas(u.id, [nova]);
    res.json(out);
  } catch (err) { console.error('[metas-vida] editar:', err.message); res.status(500).json({ erro: 'Não foi possível salvar a meta.' }); }
});

// Contagem: { delta: 1 } soma, { delta: -1 } tira.
router.post('/metas-vida/:id/progresso', auth, requireGrow, async (req, res) => {
  try {
    const u = req.userRow;
    const { meta, error } = await metaDaPessoa(req.params.id, u.id);
    if (error) { if (mv.tabelaFaltando(error)) return mvIndisponivel(res); throw error; }
    if (!meta) return res.status(404).json({ erro: 'Meta não encontrada.' });
    if (meta.tipo !== 'contagem') return res.status(400).json({ erro: 'Essa meta anda sozinha, pelo que você registra.' });
    const d = mv.aplicarDelta(meta.atual, (req.body || {}).delta);
    if (d.erro) return res.status(400).json({ erro: d.erro });
    const patch = { atual: d.atual };
    if (d.atual < Number(meta.alvo)) patch.concluida_em = null; // desfez: volta a andar
    const { data: nova, error: eu } = await supabase.from('metas_vida').update(patch)
      .eq('id', meta.id).eq('user_id', u.id).select(MV_COLS).single();
    if (eu) throw eu;
    const [out] = await montarMetas(u.id, [nova]);
    res.json(out);
  } catch (err) { console.error('[metas-vida] progresso:', err.message); res.status(500).json({ erro: 'Não foi possível somar.' }); }
});

router.delete('/metas-vida/:id', auth, requireGrow, async (req, res) => {
  try {
    const { data, error } = await supabase.from('metas_vida').delete()
      .eq('id', req.params.id).eq('user_id', req.userRow.id).select('id');
    if (error) { if (mv.tabelaFaltando(error)) return mvIndisponivel(res); throw error; }
    if (!data || !data.length) return res.status(404).json({ erro: 'Meta não encontrada.' });
    res.json({ ok: true });
  } catch (err) { console.error('[metas-vida] apagar:', err.message); res.status(500).json({ erro: 'Não foi possível apagar a meta.' }); }
});

// ═══════════════════════════════════════════════════════════════════════
// MAPA DOS SONHOS (migration 255) — fotos das metas num mosaico, dentro de
// Metas de vida. Regras em services/mapaSonhos.js (eval:mapa-sonhos). As fotos
// contam no espaço do Drive.
// ═══════════════════════════════════════════════════════════════════════
const mapa = require('../services/mapaSonhos');
const progressoVida = (u) => (rows) => montarMetas(u, rows);
const rotaMapa = (fn) => async (req, res) => {
  try { res.json(await fn(req.userRow.id, req)); }
  catch (e) {
    if (e.status) return res.status(e.status).json({ erro: e.message });
    if (mapa.semColuna256(e)) return res.status(503).json({ erro: 'O quadro está sendo liberado. Tente de novo daqui a pouco.', motivo: 'migration_256' });
    if (mapa.faltaTabela(e)) return res.status(503).json({ erro: 'O mapa dos sonhos está sendo liberado. Tente de novo daqui a pouco.', motivo: 'migration_255' });
    console.error('[mapa-sonhos]', e.message);
    res.status(500).json({ erro: 'Não consegui salvar agora. Tente de novo.' });
  }
};
router.get('/mapa-sonhos', auth, requireGrow, rotaMapa((u, q) => mapa.listar(supabase, u, q.userRow.grupo_ativo, progressoVida(u))));
router.get('/mapa-sonhos/opcoes', auth, requireGrow, rotaMapa((u, q) => mapa.opcoes(supabase, u, q.userRow.grupo_ativo)));
router.post('/mapa-sonhos/fotos', auth, requireGrow, rotaMapa((u, q) => mapa.preparar(supabase, u, q.body || {})));
router.post('/mapa-sonhos/fotos/:id/confirmar', auth, requireGrow, rotaMapa((u, q) => mapa.confirmar(supabase, u, q.params.id, q.userRow.grupo_ativo, progressoVida(u))));
router.put('/mapa-sonhos/fotos/:id', auth, requireGrow, rotaMapa((u, q) => mapa.editar(supabase, u, q.params.id, q.body || {}, q.userRow.grupo_ativo, progressoVida(u))));
router.delete('/mapa-sonhos/fotos/:id', auth, requireGrow, rotaMapa((u, q) => mapa.remover(supabase, u, q.params.id)));
router.put('/mapa-sonhos/palavra', auth, requireGrow, rotaMapa((u, q) => mapa.salvarPalavra(supabase, u, (q.body || {}).palavra)));
// Quadro livre (migration 256): lugar/moldura/zoom das fotos e o modo/formato escolhidos.
router.put('/mapa-sonhos/quadro', auth, requireGrow, rotaMapa((u, q) => mapa.salvarQuadro(supabase, u, q.body || {})));
router.put('/mapa-sonhos/ajustes', auth, requireGrow, rotaMapa((u, q) => mapa.salvarAjustes(supabase, u, q.body || {})));
router.put('/mapa-sonhos/textos', auth, requireGrow, rotaMapa((u, q) => mapa.salvarTextos(supabase, u, q.body || {})));

module.exports = router;
