const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const { temNegocios } = require('../config/planos');
const auth     = require('../middlewares/auth');
const { gerarDre, sugerirConciliacao } = require('../handlers/negocios');
const { espelharConta, motivoInelegivel, inicioDoMesSP, ehMovimentacao, aplicarForaDoPessoal, validarTrazerDesde, ajustarPessoalDaConta, CAT_USO_PESSOAL } = require('../services/espelhoContaEmpresa');
const { reservasDasCarteiras } = require('../services/contaDaEmpresa');
const { encrypt, decrypt } = require('../services/cripto');
const { importarHistoricoHotmart } = require('../services/hotmart-import');
const { gerarInsights } = require('./../handlers/insights-negocio');
const { empresasDoUsuario, podeNaEmpresa } = require('../services/acessoEmpresa');
const { nanoid } = require('nanoid');
const {
  papelConviteValido, expiraEm, conviteUtilizavel, podeMexerNoMembro,
} = require('../services/conviteEmpresa');

const norm = p => p?.replace(/\D/g, '');

// ⚠️ `select('*')` DE PROPÓSITO. O gate de Negócios passou a depender de
// `negocios_liberado` (migration 142) e um select nominal quebraria a aba
// INTEIRA no intervalo entre o deploy e a migration rodar à mão no Supabase
// — é a lição registrada no CLAUDE.md (coluna nova em caminho crítico).
// Uma linha só, server-side: o custo é irrelevante.
async function getUser(req) {
  const { data } = await supabase.from('users')
    .select('*').eq('id', req.authUser?.id || '__none__').maybeSingle();
  return data;
}

// Acesso à aba Negócios. ⚠️ NÃO é `plano === 'platinum'`: soma o direito
// adquirido de quem já usava a aba quando ela saiu do Premium e o vitalício.
// Fonte única em config/planos.js, espelhada no front (lib/plans.ts).
const exigirNegocios = temNegocios;

// ─────────────────────────────────────────────────────────────────
// EMPRESAS — CRUD (fundação do multi-empresa; ILIMITADAS no Premium)
//
// Escopo por user_id, igual ao resto do Negócios (custos/DRE). A logo vem como
// data URL (crop no canvas do cliente — mesmo padrão de marcas_personalizadas),
// então não precisa de bucket; só limitamos o tamanho pra não inchar a linha.
// ─────────────────────────────────────────────────────────────────

const TIPOS_EMPRESA  = ['digital', 'fisico', 'hibrido'];
const LOGO_MAX_CHARS = 700000; // ~500 KB em base64

function validarEmpresa({ nome, tipo, cor, logo_url }) {
  if (!nome || !String(nome).trim()) return 'Informe o nome da empresa.';
  if (tipo && !TIPOS_EMPRESA.includes(tipo)) return 'Tipo de empresa inválido.';
  if (cor && !/^#[0-9a-fA-F]{6}$/.test(cor)) return 'Cor inválida.';
  if (logo_url && logo_url.length > LOGO_MAX_CHARS) return 'A logo é muito grande (máx. ~500 KB).';
  return null;
}

// GET /api/negocios/empresas/:phone — lista as empresas ativas
router.get('/empresas/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    // ⚠️ Não é mais `eq('user_id')`: a lista é a UNIÃO das próprias com as
    // que chegam por vínculo (173). Cada linha leva o `papel` e o `dono` —
    // é deles que a tela decide se mostra "Convidar" e "Excluir empresa".
    const alcancadas = await empresasDoUsuario(user.id);
    const ids = alcancadas.map((e) => e.id);
    if (!ids.length) return res.json([]);

    const { data, error } = await supabase.from('empresas')
      .select('*')
      .in('id', ids)
      .eq('ativa', true)
      .order('created_at', { ascending: true });
    if (error) throw error;

    const papeis = Object.fromEntries(alcancadas.map((e) => [e.id, e]));
    res.json((data || []).map((e) => ({
      ...e,
      papel: papeis[e.id]?.papel || 'operador',
      dono:  !!papeis[e.id]?.dono,
    })));
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// POST /api/negocios/empresas — cria (sem limite de quantidade no Premium)
router.post('/empresas', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const { nome, tipo, cor, logo_url, icone, cnpj } = req.body;
    const erro = validarEmpresa({ nome, tipo, cor, logo_url });
    if (erro) return res.status(400).json({ erro });

    const { data, error } = await supabase.from('empresas').insert({
      user_id:  user.id,
      grupo_id: user.grupo_ativo,
      nome:     String(nome).trim(),
      tipo:     tipo || 'digital',
      cor:      cor  || '#61D17B',
      logo_url: logo_url || null,
      icone:    icone || 'Store',
      cnpj:     cnpj  || null,
    }).select().single();
    if (error) throw error;

    // ⚠️ O dono entra como membro admin — assim a empresa nasce consistente com
    // o backfill da 173 (a lista de Acessos, o WhatsApp e o padrão olham
    // empresa_membros). Tolerante: o ramo do dono em acessoEmpresa já cobre
    // acesso mesmo se isto falhar, então não derruba a criação da empresa.
    try {
      await supabase.from('empresa_membros').upsert(
        { empresa_id: data.id, user_id: user.id, papel: 'admin' },
        { onConflict: 'empresa_id,user_id', ignoreDuplicates: true },
      );
    } catch { /* o ramo do dono cobre o acesso mesmo sem a linha */ }

    res.json({ ok: true, empresa: data });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// PUT /api/negocios/empresas/:id — edita
router.put('/empresas/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const { nome, tipo, cor, logo_url, icone, cnpj } = req.body;
    const erro = validarEmpresa({ nome, tipo, cor, logo_url });
    if (erro) return res.status(400).json({ erro });

    const patch = { nome: String(nome).trim(), tipo, cor, icone, cnpj: cnpj || null };
    if (logo_url !== undefined) patch.logo_url = logo_url || null;
    Object.keys(patch).forEach(k => patch[k] === undefined && delete patch[k]);

    // ⚠️ Mexer na EMPRESA em si (nome, logo, tipo) exige 'admin'. Operador
    // lança dinheiro; renomear a empresa alheia não é trabalho dele.
    if (!(await empresaDoUsuario(user.id, req.params.id, 'admin'))) {
      return res.status(404).json({ erro: 'Empresa não encontrada.' });
    }

    const { data, error } = await supabase.from('empresas')
      .update(patch)
      .eq('id', req.params.id)
      .select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ erro: 'Empresa não encontrada.' });
    res.json({ ok: true, empresa: data });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// DELETE /api/negocios/empresas/:id — arquiva (soft delete: preserva histórico)
router.delete('/empresas/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    // ⚠️ ARQUIVAR É SÓ DO DONO — nem o admin convidado. Arquivar some com o
    // caixa, o DRE e o histórico da empresa PARA TODA A EQUIPE de uma vez;
    // é a única ação aqui cujo estrago não cabe num "desfazer" de tela. O
    // dono continua sendo `empresas.user_id`, então a checagem é direta.
    const { data: alvo } = await supabase.from('empresas')
      .select('id, user_id').eq('id', req.params.id).maybeSingle();
    if (!alvo || alvo.user_id !== user.id) {
      return res.status(404).json({ erro: 'Empresa não encontrada.' });
    }

    // ⚠️ SOLTA AS CONTAS DO BANCO ANTES, igual ao DELETE /contas/:id. Conta da
    // empresa ligada ao Open Finance tira a carteira e as transações dela do
    // pessoal ("só da empresa"). Arquivar com o vínculo vivo faria esse
    // dinheiro sumir DOS DOIS lados: do pessoal e do Negócios, que deixa de
    // mostrar a empresa. Falhou aqui → não arquiva (nada pela metade).
    // A tela só ganhou o botão em 04/12/2026 (chamado do Sebastião: "não tem
    // nenhuma ferramenta pra apagar"); antes esta rota não tinha quem chamasse.
    const { data: ligadas, error: eLig } = await supabase.from('contas_negocio')
      .select('id').eq('empresa_id', req.params.id).not('wallet_id', 'is', null);
    if (eLig) throw eLig;
    for (const c of ligadas || []) {
      await aplicarForaDoPessoal(c.id, false);
      const { error: eSolta } = await supabase.from('contas_negocio')
        .update({ wallet_id: null }).eq('id', c.id);
      if (eSolta) throw eSolta;
    }

    const { error } = await supabase.from('empresas')
      .update({ ativa: false })
      .eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// ACESSOS — a EQUIPE que opera a empresa pelo app (Fase 3, migration 173)
//
// ⚠️ NÃO confundir com a aba "Equipe"/folha (funcionarios_negocio): aquela é
// quem você PAGA; esta é quem ACESSA a empresa (empresa_membros). Por isso a
// tela chama "Acessos". Convite por EMPRESA (convites_empresa), nunca pelo
// grupo pessoal — ver o cabeçalho da 173.
//
// Gerenciar acessos é SÓ do admin. O contador ('leitura') e o operador não
// convidam nem removem ninguém. O dono (empresas.user_id) nunca sai nem é
// rebaixado — nem pelo admin convidado (conviteEmpresa.podeMexerNoMembro).
// ─────────────────────────────────────────────────────────────────

// GET /api/negocios/empresas/:id/membros — lista quem acessa + convites abertos
router.get('/empresas/:id/membros', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    if (!(await empresaDoUsuario(user.id, req.params.id, 'admin'))) {
      return res.status(404).json({ erro: 'Empresa não encontrada.' });
    }

    const { data: emp } = await supabase.from('empresas')
      .select('id, user_id').eq('id', req.params.id).maybeSingle();

    const { data: membros } = await supabase.from('empresa_membros')
      .select('user_id, papel, padrao, created_at')
      .eq('empresa_id', req.params.id).order('created_at', { ascending: true });

    const { data: convites } = await supabase.from('convites_empresa')
      .select('id, codigo, papel, expira_em, usado, created_at')
      .eq('empresa_id', req.params.id).eq('usado', false)
      .order('created_at', { ascending: false });

    // ⚠️ Busca os users SEPARADO, sem embedding. `empresa_membros` tem DOIS
    // FKs pra `users` (user_id e convidado_por), então `users(...)` embutido é
    // AMBÍGUO e o PostgREST recusa — a lista sairia VAZIA pra toda empresa.
    const ids = [...new Set((membros || []).map((m) => m.user_id).filter(Boolean))];
    const { data: usrs } = ids.length
      ? await supabase.from('users').select('id, name, phone, email').in('id', ids)
      : { data: [] };
    const nomePorId = Object.fromEntries((usrs || []).map((u) => [u.id, u]));

    const lista = (membros || []).map((m) => ({
      user_id: m.user_id,
      nome:  nomePorId[m.user_id]?.name || nomePorId[m.user_id]?.email || 'Sem nome',
      phone: nomePorId[m.user_id]?.phone || null,
      papel: m.papel,
      dono:  emp && emp.user_id === m.user_id,
      desde: m.created_at,
    }));

    // ⚠️ O DONO SEMPRE APARECE, mesmo sem linha em empresa_membros. Empresa
    // criada DEPOIS da 173 não ganha a linha do backfill (o POST passou a
    // criá-la, mas as já existentes não têm) — e sem isto a lista de Acessos
    // sairia SEM o dono, que é justamente quem administra. Sintetiza do
    // `empresas.user_id`, igual ao ramo do dono em acessoEmpresa.
    if (emp?.user_id && !lista.some((m) => m.user_id === emp.user_id)) {
      const { data: d } = await supabase.from('users')
        .select('name, phone, email').eq('id', emp.user_id).maybeSingle();
      lista.unshift({
        user_id: emp.user_id,
        nome: d?.name || d?.email || 'Dono',
        phone: d?.phone || null,
        papel: 'admin', dono: true, desde: null,
      });
    }

    const agora = Date.now();
    res.json({
      membros: lista,
      // Só convites ainda no prazo — os expirados não servem pra nada na tela.
      convites: (convites || []).filter((c) => Date.parse(c.expira_em) >= agora),
    });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/empresas/:id/convite — cria um link de convite { papel }
router.post('/empresas/:id/convite', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    if (!(await empresaDoUsuario(user.id, req.params.id, 'admin'))) {
      return res.status(404).json({ erro: 'Empresa não encontrada.' });
    }

    const papel = String(req.body?.papel || 'operador');
    if (!papelConviteValido(papel)) return res.status(400).json({ erro: 'Papel inválido.' });

    const codigo = nanoid(8).toUpperCase();
    const { error } = await supabase.from('convites_empresa').insert({
      empresa_id: req.params.id, codigo, papel, criado_por: user.id, expira_em: expiraEm(),
    });
    if (error) return res.status(500).json({ erro: error.message });
    res.json({ ok: true, codigo });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// PATCH /api/negocios/empresas/:id/membros/:userId — troca o papel de um membro
router.patch('/empresas/:id/membros/:userId', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    if (!(await empresaDoUsuario(user.id, req.params.id, 'admin'))) {
      return res.status(404).json({ erro: 'Empresa não encontrada.' });
    }
    const papel = String(req.body?.papel || '');
    if (!papelConviteValido(papel)) return res.status(400).json({ erro: 'Papel inválido.' });

    const { data: emp } = await supabase.from('empresas')
      .select('user_id').eq('id', req.params.id).maybeSingle();
    const guard = podeMexerNoMembro(emp?.user_id, req.params.userId);
    if (!guard.ok) return res.status(409).json({ erro: guard.erro });

    const { error } = await supabase.from('empresa_membros')
      .update({ papel }).eq('empresa_id', req.params.id).eq('user_id', req.params.userId);
    if (error) return res.status(500).json({ erro: error.message });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// DELETE /api/negocios/empresas/:id/membros/:userId — tira alguém da empresa
router.delete('/empresas/:id/membros/:userId', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    if (!(await empresaDoUsuario(user.id, req.params.id, 'admin'))) {
      return res.status(404).json({ erro: 'Empresa não encontrada.' });
    }

    const { data: emp } = await supabase.from('empresas')
      .select('user_id').eq('id', req.params.id).maybeSingle();
    const guard = podeMexerNoMembro(emp?.user_id, req.params.userId);
    if (!guard.ok) return res.status(409).json({ erro: guard.erro });

    const { error } = await supabase.from('empresa_membros')
      .delete().eq('empresa_id', req.params.id).eq('user_id', req.params.userId);
    if (error) return res.status(500).json({ erro: error.message });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// GET /api/negocios/convite-empresa/:codigo — resolve o convite pra tela de
// aceitar (nome da empresa + papel). ⚠️ NÃO exige plano Platinum: o convidado
// pode ainda não ter assinado, e é justamente essa tela que vai dizer que
// precisa (plano 4.5). Só precisa estar logado.
router.get('/convite-empresa/:codigo', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const { data: convite } = await supabase.from('convites_empresa')
      .select('id, empresa_id, papel, expira_em, usado, empresas(nome, tipo)')
      .eq('codigo', String(req.params.codigo || '').toUpperCase()).maybeSingle();

    const v = conviteUtilizavel(convite);
    if (!v.ok) return res.status(410).json({ erro: v.erro });

    res.json({
      ok: true,
      empresa_id: convite.empresa_id,
      empresa_nome: convite.empresas?.nome || 'a empresa',
      papel: convite.papel,
      tem_plano: exigirNegocios(user),   // a tela usa pra mostrar o aviso de Platinum
    });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/convite-empresa/:codigo/aceitar — vira membro da empresa.
// ⚠️ NÃO exige Platinum: aceitar cria o VÍNCULO (acesso); OPERAR é que depende
// do plano do próprio usuário (exigirNegocios nas rotas de operação). Assim o
// convite fica "guardado" — quando a pessoa assinar, já entra direto, sem
// precisar de um convite novo. É o que o plano 4.5 exige.
router.post('/convite-empresa/:codigo/aceitar', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const codigo = String(req.params.codigo || '').toUpperCase();
    const { data: convite } = await supabase.from('convites_empresa')
      .select('id, empresa_id, papel, expira_em, usado').eq('codigo', codigo).maybeSingle();

    const v = conviteUtilizavel(convite);
    if (!v.ok) return res.status(410).json({ erro: v.erro });

    // Vínculo idempotente: a unique(empresa_id,user_id) + ignoreDuplicates faz
    // aceitar duas vezes não duplicar nem trocar o papel por acidente.
    const { error: errMembro } = await supabase.from('empresa_membros')
      .upsert({
        empresa_id: convite.empresa_id, user_id: user.id,
        papel: convite.papel || 'operador', convidado_por: null,
      }, { onConflict: 'empresa_id,user_id', ignoreDuplicates: true });
    if (errMembro) return res.status(500).json({ erro: errMembro.message });

    // Queima o convite (não é link eterno). Tolerante: se falhar, o vínculo já
    // existe; o convite usado some da lista no próximo load mesmo assim.
    await supabase.from('convites_empresa').update({ usado: true }).eq('id', convite.id);

    res.json({ ok: true, empresa_id: convite.empresa_id, tem_plano: exigirNegocios(user) });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ─────────────────────────────────────────────────────────────────
// LANÇAMENTOS — o livro caixa (entradas, saídas e contas a pagar)
//
// Uma tabela resolve as três coisas: conta a pagar é saída com
// status='pendente' + vencimento. `valor` SEMPRE em centavos (inteiro).
// ─────────────────────────────────────────────────────────────────

/**
 * Confirma que o usuário ALCANÇA a empresa (anti-IDOR em toda operação).
 *
 * ⚠️ "Alcança" deixou de ser "é o dono": desde a migration 173 um membro do
 * financeiro chega à mesma empresa por `empresa_membros`. A decisão inteira
 * mora em services/acessoEmpresa.js — aqui não pode nascer uma segunda regra.
 *
 * `minimo` é o papel exigido: 'leitura' pra GET, 'operador' pra escrever,
 * 'admin' pra mexer na empresa em si. O contador entra com 'leitura' e vê o
 * DRE sem poder lançar nada.
 */
async function empresaDoUsuario(userId, empresaId, minimo = 'operador') {
  if (!empresaId) return null;
  return (await podeNaEmpresa(userId, empresaId, minimo)) ? { id: empresaId } : null;
}

/** Empresa alvo de uma leitura: a informada (se alcançada) ou, na falta, a
 *  primeira que o usuário alcança — mantém compatibilidade com chamadas sem
 *  empresa_id. ⚠️ Percorre as ALCANÇADAS, não só as próprias: sem isso o
 *  membro convidado abriria o DRE vazio, por não ser dono de nenhuma. */
async function resolverEmpresaId(userId, empresaIdQuery) {
  if (empresaIdQuery && await podeNaEmpresa(userId, empresaIdQuery, 'leitura')) {
    return empresaIdQuery;
  }
  const lista = await empresasDoUsuario(userId);
  const padrao = lista.find((e) => e.padrao);
  return (padrao || lista[0])?.id || null;
}

/**
 * Anti-IDOR de LINHA: lê a linha pelo id e confirma que o usuário alcança a
 * EMPRESA dela. Devolve a linha ou `null`.
 *
 * ⚠️ SUBSTITUI o `.eq('user_id', user.id)` que estava em 11 updates/deletes.
 * Aquele filtro é exatamente o que tranca o multiusuário: o gerente não
 * conseguiria dar baixa numa conta lançada pelo dono, embora a empresa seja
 * a mesma — e o erro sairia como "não encontrado", sem explicar nada.
 *
 * ⚠️ LINHA SEM `empresa_id` CAI NA REGRA ANTIGA (só o próprio dono). Não é
 * hipótese: medido em 25/09/2026, as 3 linhas de `custos_negocio` da base
 * estão assim — o backfill da 090 casa por `user_id`+`grupo_id` e não as
 * alcançou. Liberar pra equipe uma linha cuja empresa não se sabe qual é
 * seria adivinhar escopo de dinheiro alheio.
 */
/**
 * Derruba o snapshot do DRE daquele mês pra ele ser recalculado.
 *
 * ⚠️ POR `empresa_id`, NÃO POR `user_id`. Apagar por usuário derruba o
 * snapshot de TODAS as empresas dele — na rede de 6 lojas do relato, mudar um
 * custo da loja A obrigava a recalcular as outras cinco. O ramo por usuário
 * fica só pra linha legada sem empresa (é o que ela sempre fez).
 */
async function invalidarSnapshot(linha, periodo) {
  const q = supabase.from('dre_snapshots').delete().eq('periodo', periodo);
  await (linha.empresa_id ? q.eq('empresa_id', linha.empresa_id) : q.eq('user_id', linha.user_id));
}

async function linhaAlcancada(userId, tabela, id, minimo = 'operador') {
  if (!id) return null;
  const { data } = await supabase.from(tabela)
    .select('*').eq('id', id).maybeSingle();
  if (!data) return null;
  if (data.empresa_id) {
    return (await podeNaEmpresa(userId, data.empresa_id, minimo)) ? data : null;
  }
  return data.user_id === userId ? data : null;
}

/** O centro de custo, se for da empresa (senão null). Tolerante à 105. */
async function centroDaEmpresa(empresaId, centroId) {
  if (!centroId) return null;
  try {
    const { data } = await supabase.from('centros_custo').select('id')
      .eq('id', centroId).eq('empresa_id', empresaId).maybeSingle();
    return data ? data.id : null;
  } catch { return null; }
}

function validarLancamento({ tipo, descricao, valor, data, status }) {
  if (!['entrada', 'saida'].includes(tipo)) return 'Tipo inválido.';
  if (!descricao || !String(descricao).trim()) return 'Descreva o lançamento.';
  if (!Number.isFinite(Number(valor)) || Math.round(Number(valor)) <= 0) return 'Informe um valor maior que zero.';
  if (!data) return 'Informe a data.';
  if (status && !['pago', 'pendente'].includes(status)) return 'Status inválido.';
  return null;
}

// GET /api/negocios/lancamentos/:phone?empresa_id=&mes=YYYY-MM
// Sem `mes` devolve o mês corrente. Também aceita ?status=pendente (fase 3).
router.get('/lancamentos/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const empresa = await empresaDoUsuario(user.id, req.query.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    let q = supabase.from('lancamentos_negocio').select('*').eq('empresa_id', empresa.id);

    if (req.query.status) {
      // Contas em aberto: ignora o período e ordena por vencimento.
      // ⚠️ É AQUI que mora "contas a receber": entrada + pendente. O espelho de
      // "conta a pagar = saída pendente" (091). Uma tabela paralela só pros
      // recebíveis seria uma segunda máquina pro mesmo fato.
      q = q.eq('status', req.query.status);
      if (req.query.tipo) q = q.eq('tipo', req.query.tipo);
      q = q.order('vencimento', { ascending: true, nullsFirst: false });
    } else if (req.query.periodo && req.query.periodo !== 'mes') {
      // Períodos do fluxo de caixa. O recorte é sempre em DATA (regime de
      // caixa) e no fuso de SP — em UTC, às 21h no Brasil "hoje" já virou
      // amanhã e o caixa do dia apareceria vazio.
      const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const [Y, M, D] = hoje.split('-').map(Number);
      const iso = (d) => d.toISOString().slice(0, 10);
      const base = new Date(Date.UTC(Y, M - 1, D));
      let inicio = hoje;

      if (req.query.periodo === 'semana') {
        // Semana corrente começando no DOMINGO (padrão comercial no Brasil).
        const d = new Date(base); d.setUTCDate(d.getUTCDate() - d.getUTCDay());
        inicio = iso(d);
      } else if (req.query.periodo === 'trimestre') {
        const inicioTri = Math.floor((M - 1) / 3) * 3;
        inicio = iso(new Date(Date.UTC(Y, inicioTri, 1)));
      } else if (req.query.periodo === 'ano') {
        inicio = iso(new Date(Date.UTC(Y, 0, 1)));
      }
      // Fim = amanhã (exclusivo) pra incluir tudo de hoje.
      const amanha = new Date(base); amanha.setUTCDate(amanha.getUTCDate() + 1);
      q = q.gte('data', inicio).lt('data', iso(amanha)).order('data', { ascending: false });
    } else {
      const mes = req.query.mes || new Date().toISOString().slice(0, 7);
      const inicio = `${mes}-01`;
      const [a, m] = mes.split('-').map(Number);
      const prox = new Date(a, m, 1);
      const fim = `${prox.getFullYear()}-${String(prox.getMonth() + 1).padStart(2, '0')}-01`;
      q = q.gte('data', inicio).lt('data', fim).order('data', { ascending: false });
    }

    const { data, error } = await q;
    if (error) throw error;
    // Fase 5: anexa "quem lançou" (criado_por_nome). Leitura tolerante — se a
    // busca de nomes falhar, a lista vem sem o autor, não quebra.
    const { anexarAutor } = require('../services/autorNegocio');
    res.json(await anexarAutor(data || []));
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// POST /api/negocios/lancamentos
router.post('/lancamentos', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const b = req.body || {};
    const empresa = await empresaDoUsuario(user.id, b.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    const erro = validarLancamento(b);
    if (erro) return res.status(400).json({ erro });

    const status = b.status || 'pago';

    // ── CONTA QUE SE REPETE (migration 192) ─────────────────────────────────
    // Esta é a 1ª ocorrência; as próximas são geradas logo abaixo, até o
    // horizonte (services/serieNegocio.js). Os campos de série só vão no insert
    // quando pedidos: sem a 192, quem não usa repetição não sente nada.
    const { RECORRENCIAS, gerarSerie } = require('../services/serieNegocio');
    const repete = RECORRENCIAS.includes(b.recorrencia);
    if (b.recorrencia && !repete) return res.status(400).json({ erro: 'Repetição inválida.' });
    const primeiraData = String(status === 'pago' ? b.data : (b.vencimento || b.data)).slice(0, 10);
    if (repete && b.serie_ate && String(b.serie_ate).slice(0, 10) < primeiraData) {
      return res.status(400).json({ erro: 'A data final da repetição é antes da primeira.' });
    }
    const serie = repete
      ? { serie_id: require('crypto').randomUUID(), serie_ate: b.serie_ate ? String(b.serie_ate).slice(0, 10) : null }
      : {};
    // ⚠️ O formulário sempre mandou o centro de custo e a rota o DESCARTAVA em
    // silêncio (out/2026). Só vale centro da PRÓPRIA empresa.
    const centro = await centroDaEmpresa(empresa.id, b.centro_custo_id);

    const { data, error } = await supabase.from('lancamentos_negocio').insert({
      ...serie,
      empresa_id:      empresa.id,
      user_id:         user.id,
      tipo:            b.tipo,
      categoria:       b.categoria || null,
      descricao:       String(b.descricao).trim(),
      valor:           Math.round(Number(b.valor)),
      data:            b.data,
      status,
      vencimento:      b.vencimento || null,
      pago_em:         status === 'pago' ? (b.pago_em || b.data) : null,
      forma_pagamento: b.forma_pagamento || null,
      contraparte:     b.contraparte || null,
      conta_id:        b.conta_id || null,
      ...(centro ? { centro_custo_id: centro } : {}),
      recorrente:      repete || !!b.recorrente,
      recorrencia:     repete ? b.recorrencia : (b.recorrencia || null),
      observacao:      b.observacao || null,
    }).select().single();
    if (error && repete && /serie_/i.test(error.message || '')) {
      // ⚠️ O texto vai pro CLIENTE (relato do Robert, 01/11/2026: o modal
      // mostrou "falta rodar a migration 192 no Supabase"). O detalhe técnico
      // fica só no log.
      console.warn('[negócios] migration 192 pendente: contas que se repetem indisponíveis');
      return res.status(503).json({ erro: 'Contas que se repetem ainda estão sendo liberadas. Tente de novo em alguns minutos — ou salve sem repetir por enquanto.' });
    }
    if (!error && repete) {
      // A 1ª já está gravada: falhar aqui não pode virar "não salvou". O job
      // diário completa a série se esta passada não conseguir.
      let gerados = 0;
      try { gerados = await gerarSerie(serie.serie_id); }
      catch (e) { console.warn('[negócios/série] gerar:', e.message); }
      return res.json({ ok: true, lancamento: data, gerados });
    }
    // Tolerante à migration 095: se a coluna conta_id ainda não existe, reinsere sem ela.
    if (error && /conta_id/i.test(error.message || '')) {
      const row = {
        empresa_id: empresa.id, user_id: user.id, tipo: b.tipo,
        categoria: b.categoria || null, descricao: String(b.descricao).trim(),
        valor: Math.round(Number(b.valor)), data: b.data, status,
        vencimento: b.vencimento || null,
        pago_em: status === 'pago' ? (b.pago_em || b.data) : null,
        forma_pagamento: b.forma_pagamento || null, contraparte: b.contraparte || null,
        recorrente: !!b.recorrente, recorrencia: b.recorrencia || null, observacao: b.observacao || null,
      };
      const r2 = await supabase.from('lancamentos_negocio').insert(row).select().single();
      if (r2.error) throw r2.error;
      return res.json({ ok: true, lancamento: r2.data });
    }
    if (error) throw error;
    res.json({ ok: true, lancamento: data });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// PUT /api/negocios/lancamentos/:id — editar ou dar baixa (status → pago)
router.put('/lancamentos/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const b = req.body || {};
    const patch = {};
    ['tipo', 'categoria', 'descricao', 'data', 'status', 'vencimento',
     'forma_pagamento', 'contraparte', 'conta_id', 'observacao', 'recorrencia'].forEach(k => {
      if (b[k] !== undefined) patch[k] = b[k];
    });
    if (b.valor !== undefined) patch.valor = Math.round(Number(b.valor));
    if (b.recorrente !== undefined) patch.recorrente = !!b.recorrente;
    // Baixa: ao virar pago registra a data do pagamento.
    if (b.status === 'pago') patch.pago_em = b.pago_em || new Date().toISOString().slice(0, 10);
    if (b.status === 'pendente') patch.pago_em = null;

    const atual = await linhaAlcancada(user.id, 'lancamentos_negocio', req.params.id);
    if (!atual) {
      return res.status(404).json({ erro: 'Lançamento não encontrado.' });
    }
    if (b.centro_custo_id !== undefined) {
      patch.centro_custo_id = b.centro_custo_id ? await centroDaEmpresa(atual.empresa_id, b.centro_custo_id) : null;
    }
    // ⚠️ VEIO DO BANCO (conta vinculada, migration 189): valor, data, sentido,
    // situação e conta são do BANCO — o espelho os reescreveria no próximo
    // sync, e a edição "sumiria" sem explicação. A pessoa ajusta o que é dela:
    // categoria, descrição, contraparte, observação.
    if (atual.transacao_id) {
      for (const k of ['tipo', 'valor', 'data', 'status', 'pago_em', 'vencimento', 'conta_id']) delete patch[k];
    }

    const { data, error } = await supabase.from('lancamentos_negocio')
      .update(patch)
      .eq('id', req.params.id)
      .select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ erro: 'Lançamento não encontrado.' });

    // ── Uso pessoal / retirada do sócio ──────────────────────────────────
    // Lançamento DO BANCO que entrou ou saiu dessa categoria: a transação volta
    // pras finanças pessoais (ou sai de novo). O estado é recalculado pra conta
    // inteira — idempotente, e nunca derruba a edição.
    if (data.transacao_id && data.conta_id && atual.categoria !== data.categoria
        && (atual.categoria === CAT_USO_PESSOAL || data.categoria === CAT_USO_PESSOAL)) {
      try { await ajustarPessoalDaConta(data.conta_id); }
      catch (e) { console.warn('[negócios/uso-pessoal]', e.message); }
    }

    // ── "Aplicar também às próximas" (conta que se repete, migration 192) ──
    // Só nas PRÓXIMAS em aberto e digitadas: as já pagas são história, e as
    // que vieram do banco têm valor/conta do banco. O reajuste do contrato
    // passa a valer daqui pra frente — inclusive nas que o job ainda vai gerar,
    // que copiam a ocorrência mais recente.
    let aplicadas = 0;
    if (b.aplicar_serie && atual.serie_id) {
      const prop = {};
      for (const k of ['categoria', 'descricao', 'valor', 'contraparte', 'conta_id', 'forma_pagamento', 'observacao', 'centro_custo_id']) {
        if (patch[k] !== undefined) prop[k] = patch[k];
      }
      if (Object.keys(prop).length) {
        const desde = String(atual.vencimento || atual.data).slice(0, 10);
        const { data: ups, error: eS } = await supabase.from('lancamentos_negocio').update(prop)
          .eq('serie_id', atual.serie_id).eq('status', 'pendente').is('transacao_id', null)
          .gt('vencimento', desde).select('id');
        if (eS) console.warn('[negócios/série] aplicar:', eS.message);
        else aplicadas = (ups || []).length;
      }
    }

    // ── "Classificar assim os próximos parecidos" (migration 192) ──────────
    // Grava a regra da empresa e acerta o que ainda está "a classificar" (nunca
    // a escolha da pessoa). Descrição genérica ("PIX RECEBIDO") não vira regra:
    // a resposta diz isso em vez de fingir que aprendeu.
    let aprendeu = null;
    if (b.aprender && data.categoria) {
      try {
        aprendeu = await require('../services/regrasNegocio').aprender({
          empresaId: data.empresa_id, userId: user.id,
          descricao: data.descricao, tipo: data.tipo, categoria: data.categoria,
        });
      } catch (e) { console.warn('[negócios/aprende]', e.message); }
    }
    res.json({ ok: true, lancamento: data, aplicadas, aprendeu });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// REGRAS APRENDIDAS (o "aprende" do caixa, migration 192)
// Ver, trocar a categoria e apagar. Apagar NÃO desfaz o que a regra já
// classificou — só para de classificar os próximos.
// ─────────────────────────────────────────────────────────────────

// GET /api/negocios/regras/:phone?empresa_id=
router.get('/regras/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const empresaId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empresaId) return res.json({ regras: [] });
    const { data, error } = await supabase.from('regras_negocio')
      .select('id, termo, tipo, categoria, created_at, updated_at')
      .eq('empresa_id', empresaId).order('created_at', { ascending: false });
    // Sem a migration 192 a tabela não existe: lista vazia, e a tela diz por quê.
    if (error) return res.json({ regras: [], semMigration: true });
    res.json({ regras: data || [] });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// PUT /api/negocios/regras/:id { categoria }
router.put('/regras/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const regra = await linhaAlcancada(user.id, 'regras_negocio', req.params.id);
    if (!regra) return res.status(404).json({ erro: 'Regra não encontrada.' });
    const categoria = String((req.body || {}).categoria || '').trim().slice(0, 40);
    if (!categoria || categoria === 'a_classificar') return res.status(400).json({ erro: 'Escolha uma categoria.' });
    const { data, error } = await supabase.from('regras_negocio')
      .update({ categoria, updated_at: new Date().toISOString() }).eq('id', regra.id).select().maybeSingle();
    if (error) throw error;
    const { aplicarNosPendentes } = require('../services/regrasNegocio');
    const aplicadas = await aplicarNosPendentes(regra.empresa_id, { termo: regra.termo, tipo: regra.tipo, categoria });
    res.json({ ok: true, regra: data, aplicadas });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// DELETE /api/negocios/regras/:id
router.delete('/regras/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const regra = await linhaAlcancada(user.id, 'regras_negocio', req.params.id);
    if (!regra) return res.status(404).json({ erro: 'Regra não encontrada.' });
    const { error } = await supabase.from('regras_negocio').delete().eq('id', regra.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ─────────────────────────────────────────────────────────────────
// CATEGORIAS PRÓPRIAS (migration 196) — regra em services/categoriasNegocio.js
//
// ⚠️ O lançamento guarda o NOME da categoria (texto), não um id. Por isso
// RENOMEAR, JUNTAR e MOVER passam por `cascatearCategoria`, que troca o nome
// nos lançamentos e nas regras aprendidas — senão o histórico ficaria numa
// categoria que não existe mais (a família da conta-fantasma).
// ─────────────────────────────────────────────────────────────────
const catNeg = require('../services/categoriasNegocio');
// Texto pra cliente: nada de "migration" (já chegou ao Robert uma vez).
const AVISO_CATEGORIAS = 'As categorias personalizadas ainda estão sendo liberadas. Tente de novo em alguns minutos.';
const semTabelaCat = (e) => !!e && /categorias_negocio|does not exist|schema cache/i.test(e.message || '');

/** Categorias guardadas da empresa. Sem a 196: lista vazia + `semMigration`. */
async function lerCategorias(empresaId) {
  const { data, error } = await supabase.from('categorias_negocio')
    .select('id, tipo, nome, icone, natureza, oculta')
    .eq('empresa_id', empresaId);
  if (error) {
    if (semTabelaCat(error)) {
      console.warn('[categorias-negocio] tabela ausente — falta rodar a migration 196');
      return { registradas: [], semMigration: true };
    }
    throw error;
  }
  return { registradas: data || [], semMigration: false };
}

/** tipo + categoria de TODOS os lançamentos da empresa (paginado: o select para em 1.000). */
async function categoriasUsadas(empresaId) {
  let todas = [];
  for (let de = 0; ; de += 1000) {
    const { data, error } = await supabase.from('lancamentos_negocio')
      .select('tipo, categoria')
      .eq('empresa_id', empresaId)
      .not('categoria', 'is', null)
      .range(de, de + 999);
    if (error) throw error;
    todas = todas.concat(data || []);
    if (!data || data.length < 1000) break;
  }
  return todas;
}

/** Troca o nome gravado — TODAS as grafias da mesma categoria — nos
 *  lançamentos e nas regras aprendidas. Devolve quantos lançamentos mudaram. */
async function cascatearCategoria(empresaId, tipo, de, para) {
  const usados = await categoriasUsadas(empresaId);
  const alvo = catNeg.variantes(de, usados.filter((l) => l.tipo === tipo).map((l) => l.categoria))
    .filter((v) => v !== para);
  let mudaram = 0;
  if (alvo.length) {
    const { data, error } = await supabase.from('lancamentos_negocio')
      .update({ categoria: para })
      .eq('empresa_id', empresaId).eq('tipo', tipo).in('categoria', alvo)
      .select('id');
    if (error) throw error;
    mudaram = (data || []).length;
  }
  // Regras aprendidas (192): tolerante — sem a tabela, não há regra pra trocar.
  const { data: regras, error: eR } = await supabase.from('regras_negocio')
    .select('id, tipo, categoria').eq('empresa_id', empresaId);
  if (!eR) {
    const k = catNeg.chave(de);
    const ids = (regras || [])
      .filter((r) => (r.tipo === tipo || r.tipo == null) && r.categoria
        && catNeg.chave(r.categoria) === k && r.categoria !== para)
      .map((r) => r.id);
    if (ids.length) {
      const { error } = await supabase.from('regras_negocio')
        .update({ categoria: para, updated_at: new Date().toISOString() }).in('id', ids);
      if (error) console.warn('[categorias-negocio] regras não acompanharam:', error.message);
    }
  }
  return mudaram;
}

// GET /api/negocios/categorias/:phone?empresa_id=
// As guardadas + as já digitadas em lançamentos (pra reaproveitar), com uso.
router.get('/categorias/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const empresaId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empresaId) return res.json({ categorias: [] });
    const [{ registradas, semMigration }, lancamentos] = await Promise.all([
      lerCategorias(empresaId), categoriasUsadas(empresaId),
    ]);
    res.json({ categorias: catNeg.montarLista({ registradas, lancamentos }), semMigration });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/categorias { empresa_id, tipo, nome, icone?, natureza? }
// Cria — ou, se já existe (mesmo nome sem caixa/acento), atualiza ícone e
// natureza e a devolve à lista. Quem lança (operador) pode criar.
router.post('/categorias', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const b = req.body || {};
    const empresa = await empresaDoUsuario(user.id, b.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });
    const v = catNeg.validarNome(b.tipo, b.nome);
    if (v.erro) return res.status(400).json({ erro: v.erro });
    const icone = catNeg.iconeValido(b.icone);
    if (icone === undefined) return res.status(400).json({ erro: 'Ícone inválido.' });
    const natureza = catNeg.naturezaValida(b.tipo, b.natureza);
    if (natureza === undefined) return res.status(400).json({ erro: 'Escolha fixa ou variável.' });

    const { registradas, semMigration } = await lerCategorias(empresa.id);
    if (semMigration) return res.status(503).json({ erro: AVISO_CATEGORIAS, semMigration: true });

    const k = catNeg.chave(v.nome);
    const ja = registradas.find((r) => r.tipo === b.tipo && catNeg.chave(r.nome) === k);
    const agora = new Date().toISOString();
    if (ja) {
      const patch = { oculta: false, updated_at: agora };
      if ('icone' in b) patch.icone = icone;
      if ('natureza' in b) patch.natureza = natureza;
      const { data, error } = await supabase.from('categorias_negocio')
        .update(patch).eq('id', ja.id).select().maybeSingle();
      if (error) throw error;
      return res.json({ ok: true, categoria: data, criada: false });
    }
    const { data, error } = await supabase.from('categorias_negocio').insert({
      empresa_id: empresa.id, tipo: b.tipo, nome: v.nome, icone, natureza, criado_por: user.id,
    }).select().maybeSingle();
    if (error) {
      if (error.code === '23505') return res.status(409).json({ erro: 'Essa categoria já existe.' });
      throw error;
    }
    // A mesma categoria digitada antes com outra grafia ("CONVENIENCIA") passa a
    // usar o nome guardado — senão o DRE mostraria duas linhas pra ela.
    await cascatearCategoria(empresa.id, b.tipo, v.nome, v.nome);
    res.json({ ok: true, categoria: data, criada: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/categorias/renomear { empresa_id, tipo, de, para, juntar? }
// Renomeia (e leva junto os lançamentos). Se `para` já é outra categoria,
// responde 409 até vir `juntar: true` — juntar é como se acerta "COVENIENCIA".
router.post('/categorias/renomear', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const b = req.body || {};
    const empresa = await empresaDoUsuario(user.id, b.empresa_id, 'admin');
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });
    if (!catNeg.TIPOS.includes(b.tipo)) return res.status(400).json({ erro: 'Tipo inválido.' });
    if (!catNeg.limpar(b.de) || catNeg.ehFixa(b.tipo, b.de)) {
      return res.status(400).json({ erro: 'As categorias padrão não podem ser renomeadas.' });
    }
    const v = catNeg.validarNome(b.tipo, b.para);
    if (v.erro) return res.status(400).json({ erro: v.erro });

    const [{ registradas, semMigration }, usados] = await Promise.all([
      lerCategorias(empresa.id), categoriasUsadas(empresa.id),
    ]);
    const lista = catNeg.montarLista({ registradas, lancamentos: usados });
    const kDe = catNeg.chave(b.de), kPara = catNeg.chave(v.nome);
    const origem = lista.find((c) => c.tipo === b.tipo && c.chave === kDe);
    if (!origem) return res.status(404).json({ erro: 'Categoria não encontrada.' });
    const destino = kPara !== kDe ? lista.find((c) => c.tipo === b.tipo && c.chave === kPara) : null;
    if (destino && !b.juntar) {
      return res.status(409).json({ erro: `Já existe a categoria "${destino.nome}".`, existente: destino.nome });
    }
    const nomeFinal = destino ? destino.nome : v.nome;
    const regDe = semMigration ? null : registradas.find((r) => r.tipo === b.tipo && catNeg.chave(r.nome) === kDe);
    const regPara = destino && !semMigration
      ? registradas.find((r) => r.tipo === b.tipo && catNeg.chave(r.nome) === kPara) : null;

    // 1) A linha guardada PRIMEIRO (é onde a unicidade pode estourar, e falhar
    //    aqui não deixa rastro). Juntando com outra guardada, ela sai no fim.
    let renomeou = false;
    if (regDe && !regPara) {
      const { error } = await supabase.from('categorias_negocio')
        .update({ nome: nomeFinal, updated_at: new Date().toISOString() }).eq('id', regDe.id);
      if (error) {
        if (error.code === '23505') return res.status(409).json({ erro: `Já existe a categoria "${nomeFinal}".`, existente: nomeFinal });
        throw error;
      }
      renomeou = true;
    }
    // 2) A cascata. Falhou? Desfaz o rename: histórico apontando pra um nome
    //    que não existe é pior que não renomear.
    let lancamentos;
    try {
      lancamentos = await cascatearCategoria(empresa.id, b.tipo, b.de, nomeFinal);
    } catch (e) {
      if (renomeou) {
        await supabase.from('categorias_negocio').update({ nome: regDe.nome }).eq('id', regDe.id);
      }
      throw e;
    }
    // 3) Juntou com uma guardada: a de origem deixa de existir.
    if (regDe && regPara) await supabase.from('categorias_negocio').delete().eq('id', regDe.id);
    res.json({ ok: true, nome: nomeFinal, lancamentos, juntou: !!destino });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/categorias/remover { empresa_id, tipo, nome, acao, para? }
//   acao 'mover'   → os lançamentos vão pra `para` (padrão ou própria) e ela sai
//   acao 'ocultar' → sai da lista; os lançamentos continuam com o nome
// Sem lançamento nenhum, só apaga.
router.post('/categorias/remover', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const b = req.body || {};
    const empresa = await empresaDoUsuario(user.id, b.empresa_id, 'admin');
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });
    if (!catNeg.TIPOS.includes(b.tipo)) return res.status(400).json({ erro: 'Tipo inválido.' });
    if (!catNeg.limpar(b.nome) || catNeg.ehFixa(b.tipo, b.nome)) {
      return res.status(400).json({ erro: 'As categorias padrão não podem ser removidas.' });
    }
    const [{ registradas, semMigration }, usados] = await Promise.all([
      lerCategorias(empresa.id), categoriasUsadas(empresa.id),
    ]);
    const lista = catNeg.montarLista({ registradas, lancamentos: usados });
    const k = catNeg.chave(b.nome);
    const origem = lista.find((c) => c.tipo === b.tipo && c.chave === k);
    if (!origem) return res.status(404).json({ erro: 'Categoria não encontrada.' });
    const reg = registradas.find((r) => r.tipo === b.tipo && catNeg.chave(r.nome) === k);
    const apagarLinha = async () => {
      if (!reg) return;
      const { error } = await supabase.from('categorias_negocio').delete().eq('id', reg.id);
      if (error) throw error;
    };

    if (!origem.usos) { await apagarLinha(); return res.json({ ok: true, removida: true, lancamentos: 0 }); }

    if (b.acao === 'mover') {
      // Destino: uma padrão (pelo valor ou pelo rótulo) ou outra própria da lista.
      const fixa = catNeg.valorFixa(b.tipo, b.para);
      const propria = fixa ? null
        : lista.find((c) => c.tipo === b.tipo && c.chave === catNeg.chave(b.para) && c.chave !== k);
      const destino = fixa || propria?.nome;
      if (!destino) return res.status(400).json({ erro: 'Escolha para qual categoria mover.' });
      const lancamentos = await cascatearCategoria(empresa.id, b.tipo, b.nome, destino);
      await apagarLinha();
      return res.json({ ok: true, removida: true, lancamentos, para: destino });
    }
    if (b.acao === 'ocultar') {
      if (semMigration) return res.status(503).json({ erro: AVISO_CATEGORIAS, semMigration: true });
      const { error } = reg
        ? await supabase.from('categorias_negocio').update({ oculta: true, updated_at: new Date().toISOString() }).eq('id', reg.id)
        : await supabase.from('categorias_negocio').insert({
          empresa_id: empresa.id, tipo: b.tipo, nome: origem.nome, oculta: true, criado_por: user.id,
        });
      if (error) throw error;
      return res.json({ ok: true, oculta: true });
    }
    return res.status(409).json({ erro: 'Esta categoria tem lançamentos.', usos: origem.usos });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/lancamentos/:id/parar-serie — "parar de repetir"
// A partir desta ocorrência: ela e as já pagas FICAM; as próximas em aberto
// (digitadas, sem vínculo com o banco) saem, e o job deixa de gerar.
router.post('/lancamentos/:id/parar-serie', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const atual = await linhaAlcancada(user.id, 'lancamentos_negocio', req.params.id);
    if (!atual) return res.status(404).json({ erro: 'Lançamento não encontrado.' });
    if (!atual.serie_id) return res.status(400).json({ erro: 'Este lançamento não se repete.' });
    const desde = String(atual.vencimento || atual.data).slice(0, 10);
    // ⚠️ PARA PRIMEIRO, apaga depois: com a ordem inversa, o job diário rodando
    // no meio regeraria o que acabou de sair.
    const { error: eP } = await supabase.from('lancamentos_negocio')
      .update({ recorrente: false, serie_ate: desde }).eq('serie_id', atual.serie_id);
    if (eP) throw eP;
    const { data: apagadas, error: eD } = await supabase.from('lancamentos_negocio').delete()
      .eq('serie_id', atual.serie_id).eq('status', 'pendente').is('transacao_id', null)
      .gt('vencimento', desde).select('id');
    if (eD) throw eD;
    res.json({ ok: true, removidas: (apagadas || []).length });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ─────────────────────────────────────────────────────────────────
// "CHEGOU DO BANCO, PARECIDO COM ESTA CONTA — DAR BAIXA?"
// Régua em services/baixaBancoNegocio.js. O espelho já junta sozinho o valor
// EXATO até 6 dias do vencimento; aqui ficam desconto, juros e atraso maior.
// ─────────────────────────────────────────────────────────────────

// GET /api/negocios/conciliacao-banco/:phone?empresa_id=  (só LÊ)
router.get('/conciliacao-banco/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const empresaId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empresaId) return res.json({ sugestoes: [] });
    const { sugestoesBaixaBanco } = require('../services/baixaBancoNegocio');
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const desde = new Date(Date.parse(hoje + 'T12:00:00Z') - 60 * 864e5).toISOString().slice(0, 10);
    const ate = new Date(Date.parse(hoje + 'T12:00:00Z') + 15 * 864e5).toISOString().slice(0, 10);
    const COLS = 'id, tipo, valor, data, vencimento, status, categoria, descricao, contraparte, transacao_id, origem, conta_id';
    const [abertos, banco] = await Promise.all([
      supabase.from('lancamentos_negocio').select(COLS).eq('empresa_id', empresaId)
        .eq('status', 'pendente').is('transacao_id', null).gte('vencimento', desde).lte('vencimento', ate),
      supabase.from('lancamentos_negocio').select(COLS).eq('empresa_id', empresaId)
        .eq('origem', 'banco').gte('data', desde),
    ]);
    // Sem a 189 (coluna origem) não há banco a conciliar.
    if (abertos.error || banco.error) return res.json({ sugestoes: [] });
    const sugestoes = sugestoesBaixaBanco({ lancamentos: [...(abertos.data || []), ...(banco.data || [])] });
    res.json({ sugestoes });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/lancamentos/:id/baixa-banco { banco_id }
// A conta em aberto (:id) é quitada pelo lançamento do banco (banco_id): ela
// herda o vínculo, o valor e a data do pagamento; o lançamento solto do banco
// sai (era a mesma coisa contada duas vezes).
router.post('/lancamentos/:id/baixa-banco', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const { ehAberta, ehDoBanco, patchDaBaixa } = require('../services/baixaBancoNegocio');
    const aberto = await linhaAlcancada(user.id, 'lancamentos_negocio', req.params.id);
    const banco = await linhaAlcancada(user.id, 'lancamentos_negocio', (req.body || {}).banco_id);
    if (!aberto || !banco) return res.status(404).json({ erro: 'Lançamento não encontrado.' });
    // O servidor RECONFERE: a tela pode estar velha (outra pessoa da equipe deu
    // baixa, o espelho juntou sozinho no meio-tempo).
    if (!ehAberta(aberto)) return res.status(409).json({ erro: 'Esta conta já não está em aberto.' });
    if (!ehDoBanco(banco)) return res.status(409).json({ erro: 'Esse lançamento do banco já foi usado.' });
    if (banco.empresa_id !== aberto.empresa_id || banco.tipo !== aberto.tipo) {
      return res.status(400).json({ erro: 'Os dois lançamentos não combinam.' });
    }
    // ⚠️ APAGA O DO BANCO PRIMEIRO: o vínculo com a transação é único (índice da
    // 189), então a conta só pode recebê-lo depois. Se o passo seguinte falhar,
    // nada se perde — o espelho traz o lançamento do banco de volta no próximo sync.
    const { error: eDel } = await supabase.from('lancamentos_negocio').delete()
      .eq('id', banco.id).eq('origem', 'banco');
    if (eDel) throw eDel;
    const { data, error } = await supabase.from('lancamentos_negocio')
      .update(patchDaBaixa(aberto, banco)).eq('id', aberto.id).is('transacao_id', null)
      .select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ erro: 'Esta conta já não está em aberto.' });
    res.json({ ok: true, lancamento: data });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// DELETE /api/negocios/lancamentos/:id
router.delete('/lancamentos/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const atual = await linhaAlcancada(user.id, 'lancamentos_negocio', req.params.id);
    if (!atual) {
      return res.status(404).json({ erro: 'Lançamento não encontrado.' });
    }
    // ⚠️ Apagar o que veio do banco não adianta: o próximo sync traria de novo.
    // O caminho é classificar — "Movimentação" tira do DRE e mantém no saldo.
    if (atual.transacao_id) {
      return res.status(409).json({
        erro: 'veio_do_banco',
        mensagem: 'Este lançamento veio do banco e voltaria no próximo sincronismo. '
          + 'Se ele não é da empresa, classifique como "Movimentação": sai do resultado e continua no saldo da conta.',
      });
    }

    const { error } = await supabase.from('lancamentos_negocio')
      .delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// FUNCIONÁRIOS + FOLHA (fase 4) — escopo SIMPLES: registro de pagamento,
// sem cálculo de encargos CLT (decisão de produto).
//
// "Pagar salário" não cria estrutura nova: gera um lançamento de saída na
// categoria 'folha' com funcionario_id — a folha já entra no caixa e no DRE.
// ─────────────────────────────────────────────────────────────────

const VINCULOS = ['clt', 'pj', 'diarista', 'estagio', 'outro'];
const FOTO_MAX_CHARS = 700000; // ~500 KB em base64

function validarFuncionario({ nome, vinculo, salario, dia_pagamento, foto_url }) {
  if (!nome || !String(nome).trim()) return 'Informe o nome.';
  if (vinculo && !VINCULOS.includes(vinculo)) return 'Vínculo inválido.';
  if (salario !== undefined && (!Number.isFinite(Number(salario)) || Number(salario) < 0)) return 'Salário inválido.';
  if (dia_pagamento != null && dia_pagamento !== '' &&
      (!Number.isInteger(Number(dia_pagamento)) || Number(dia_pagamento) < 1 || Number(dia_pagamento) > 31)) {
    return 'Dia de pagamento deve ser entre 1 e 31.';
  }
  if (foto_url && foto_url.length > FOTO_MAX_CHARS) return 'A foto é muito grande (máx. ~500 KB).';
  return null;
}

// GET /api/negocios/funcionarios/:phone?empresa_id=
router.get('/funcionarios/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const empresa = await empresaDoUsuario(user.id, req.query.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    const { data, error } = await supabase.from('funcionarios_negocio')
      .select('*').eq('empresa_id', empresa.id).eq('ativo', true)
      .order('nome', { ascending: true });
    if (error) throw error;
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// POST /api/negocios/funcionarios
router.post('/funcionarios', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const b = req.body || {};
    const empresa = await empresaDoUsuario(user.id, b.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    const erro = validarFuncionario(b);
    if (erro) return res.status(400).json({ erro });

    const { data, error } = await supabase.from('funcionarios_negocio').insert({
      empresa_id:    empresa.id,
      user_id:       user.id,
      nome:          String(b.nome).trim(),
      foto_url:      b.foto_url || null,
      cargo:         b.cargo || null,
      vinculo:       b.vinculo || 'clt',
      salario:       Math.round(Number(b.salario) || 0),
      dia_pagamento: b.dia_pagamento ? Number(b.dia_pagamento) : null,
      pix:           b.pix || null,
      observacao:    b.observacao || null,
      // Migration 109 — em base antiga o insert falharia por coluna inexistente;
      // só manda quando o usuário de fato configurou.
      ...(Number(b.comissao_pct) > 0 ? { comissao_pct: Number(b.comissao_pct) } : {}),
      ...(b.encargos ? { encargos: true } : {}),
    }).select().single();
    if (error) throw error;
    res.json({ ok: true, funcionario: data });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// PUT /api/negocios/funcionarios/:id
router.put('/funcionarios/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const b = req.body || {};
    const erro = validarFuncionario(b);
    if (erro) return res.status(400).json({ erro });

    const patch = {};
    ['nome', 'cargo', 'vinculo', 'pix', 'observacao'].forEach(k => { if (b[k] !== undefined) patch[k] = b[k]; });
    if (b.nome !== undefined) patch.nome = String(b.nome).trim();
    if (b.foto_url !== undefined) patch.foto_url = b.foto_url || null;
    if (b.salario !== undefined) patch.salario = Math.round(Number(b.salario) || 0);
    if (b.dia_pagamento !== undefined) patch.dia_pagamento = b.dia_pagamento ? Number(b.dia_pagamento) : null;

    // Migration 109: se ela ainda não rodou, o update inteiro falharia e o
    // usuário não conseguiria nem corrigir um nome. Vai em tentativa separada.
    const patch109 = {};
    if (b.comissao_pct !== undefined) patch109.comissao_pct = Math.max(0, Number(b.comissao_pct) || 0);
    if (b.encargos !== undefined) patch109.encargos = !!b.encargos;

    if (!(await linhaAlcancada(user.id, 'funcionarios_negocio', req.params.id))) {
      return res.status(404).json({ erro: 'Funcionário não encontrado.' });
    }

    let { data, error } = await supabase.from('funcionarios_negocio')
      .update({ ...patch, ...patch109 }).eq('id', req.params.id)
      .select().maybeSingle();
    if (error && Object.keys(patch109).length) {
      ({ data, error } = await supabase.from('funcionarios_negocio')
        .update(patch).eq('id', req.params.id)
        .select().maybeSingle());
    }
    if (error) throw error;
    if (!data) return res.status(404).json({ erro: 'Funcionário não encontrado.' });
    res.json({ ok: true, funcionario: data });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// DELETE /api/negocios/funcionarios/:id — arquiva (preserva o histórico da folha)
router.delete('/funcionarios/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    if (!(await linhaAlcancada(user.id, 'funcionarios_negocio', req.params.id))) {
      return res.status(404).json({ erro: 'Funcionário não encontrado.' });
    }

    const { error } = await supabase.from('funcionarios_negocio')
      .update({ ativo: false }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// POST /api/negocios/funcionarios/:id/pagar — registra o pagamento do salário
// como um lançamento de saída (categoria 'folha') vinculado ao funcionário.
router.post('/funcionarios/:id/pagar', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    const f = await linhaAlcancada(user.id, 'funcionarios_negocio', req.params.id);
    if (!f) return res.status(404).json({ erro: 'Funcionário não encontrado.' });

    const b = req.body || {};
    const valor = Math.round(Number(b.valor ?? f.salario) || 0);
    if (valor <= 0) return res.status(400).json({ erro: 'Informe um valor maior que zero.' });
    const data = b.data || new Date().toISOString().slice(0, 10);
    const pago = b.status !== 'pendente';

    const { data: lanc, error } = await supabase.from('lancamentos_negocio').insert({
      empresa_id:      f.empresa_id,
      user_id:         user.id,
      tipo:            'saida',
      categoria:       'folha',
      descricao:       `Salário — ${f.nome}`,
      valor,
      data,
      status:          pago ? 'pago' : 'pendente',
      vencimento:      pago ? null : (b.vencimento || data),
      pago_em:         pago ? data : null,
      forma_pagamento: b.forma_pagamento || 'pix',
      contraparte:     f.nome,
      funcionario_id:  f.id,
    }).select().single();
    if (error) throw error;
    res.json({ ok: true, lancamento: lanc });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// INTEGRAÇÕES — CRUD
// ─────────────────────────────────────────────────────────────────

// GET /api/negocios/integracoes/:phone
router.get('/integracoes/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empId) return res.json([]);

    const { data, error } = await supabase
      .from('integracoes')
      .select('id, plataforma, apelido, status, ultimo_sync, total_eventos, created_at, ultimo_erro')
      .eq('empresa_id', empId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// POST /api/negocios/integracoes — { phone, plataforma, credenciais, apelido? }
router.post('/integracoes', auth, async (req, res) => {
  try {
    const { phone, plataforma, credenciais, apelido } = req.body;
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });
    if (!['hotmart','kiwify','eduzz','stripe','mercadopago','asaas','pagseguro','shopify','woocommerce'].includes(plataforma))
      return res.status(400).json({ erro: 'Plataforma inválida.' });

    // ⚠️ `empresa_id` VAI NO INSERT. A integração é de UMA empresa (a loja
    // digital), e sem a coluna preenchida a linha nasce órfã: não aparece na
    // listagem por empresa e nenhum membro a alcança. É o mesmo defeito que
    // deixou as 3 linhas de `custos_negocio` da base sem empresa.
    const empId = await resolverEmpresaId(user.id, req.body.empresa_id);
    if (!empId) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    const { data, error } = await supabase
      .from('integracoes')
      .insert({
        user_id: user.id,
        grupo_id: user.grupo_ativo,
        empresa_id: empId,
        plataforma,
        apelido: apelido || null,
        credenciais: encrypt(credenciais || {}),
        webhook_secret: gerarSecret(),
        status: 'ativa',
        proximo_sync: new Date(Date.now() + 60_000).toISOString(),
      })
      .select()
      .single();
    if (error) throw error;
    res.json({ ok: true, integracao: { id: data.id, webhook_secret: data.webhook_secret } });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// DELETE /api/negocios/integracoes/:id
//
// ⚠️ ESTA ROTA NÃO TINHA DONO NENHUM (achado em 25/09/2026, ao converter o
// escopo pra empresa). `delete().eq('id', …)` com `auth` só provava que QUEM
// chamava estava logado — qualquer conta podia apagar a integração de
// qualquer outra sabendo o id. Não é regressão do multiusuário; é um furo que
// já estava em produção, e a checagem entra junto por estar na mesma linha.
router.delete('/integracoes/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    if (!(await linhaAlcancada(user.id, 'integracoes', req.params.id))) {
      return res.status(404).json({ erro: 'Integração não encontrada.' });
    }

    const { error } = await supabase.from('integracoes').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// POST /api/negocios/integracoes/:id/importar-historico
// Importa os últimos 90 dias via API REST da plataforma.
// Roda em background — responde imediatamente com { ok: true, job: 'iniciado' }.
router.post('/integracoes/:id/importar-historico', auth, async (req, res) => {
  try {
    // ⚠️ Mesmo furo do DELETE acima: lia a integração de QUALQUER conta pelo
    // id e disparava a importação nela.
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    const integ = await linhaAlcancada(user.id, 'integracoes', req.params.id);
    if (!integ) return res.status(404).json({ erro: 'Integração não encontrada.' });
    if (integ.status !== 'ativa') return res.status(409).json({ erro: 'Integração não está ativa.' });

    // Marca como sincronizando
    await supabase.from('integracoes')
      .update({ sincronizando: true }).eq('id', integ.id);

    // Responde imediatamente — importação roda em background
    res.json({ ok: true, job: 'iniciado' });

    // Background: descriptografa credenciais e importa
    const integDecrypted = { ...integ, credenciais: decrypt(integ.credenciais) };

    ;(async () => {
      try {
        if (integ.plataforma === 'hotmart') {
          const { importados, ignorados, erros } = await importarHistoricoHotmart(integDecrypted);
          await supabase.from('integracoes').update({
            sincronizando:  false,
            ultimo_sync:    new Date().toISOString(),
            ultimo_erro:    erros > 0 ? `${erros} erros na importação histórica` : null,
            total_eventos:  (integ.total_eventos || 0) + importados,
          }).eq('id', integ.id);
          console.log(`[import] ${integ.plataforma} ${integ.id}: +${importados} eventos`);
        }
      } catch (e) {
        console.error('[import] erro background:', e.message);
        await supabase.from('integracoes').update({
          sincronizando: false,
          ultimo_erro:   e.message?.slice(0, 500),
          status:        'erro',
        }).eq('id', integ.id);
      }
    })();
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// DRE — resumo por período
// ─────────────────────────────────────────────────────────────────

// GET /api/negocios/dre/:phone?periodo=YYYY-MM
router.get('/dre/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    const mesParam = req.query.periodo || new Date().toISOString().slice(0, 7);
    const periodo = `${mesParam}-01`;

    // DRE é POR EMPRESA. Sem empresa_id, usa a primeira ativa (compat).
    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empId) return res.json(null); // sem empresa cadastrada → sem DRE

    // Tenta usar snapshot cacheado; se não houver, gera
    let { data: snap } = await supabase
      .from('dre_snapshots')
      .select('*')
      .eq('empresa_id', empId)
      .eq('periodo', periodo)
      .maybeSingle();

    if (!snap) {
      snap = await gerarDre(user.id, user.grupo_ativo, periodo, empId);
    }
    if (!snap) return res.json(null);

    // Delta vs mês anterior
    const anteriorDate = new Date(periodo);
    anteriorDate.setMonth(anteriorDate.getMonth() - 1);
    const anterior = anteriorDate.toISOString().slice(0, 10);
    const { data: prev } = await supabase
      .from('dre_snapshots').select('lucro_liquido').eq('empresa_id', empId).eq('periodo', anterior).maybeSingle();
    const delta_vs_anterior = prev?.lucro_liquido
      ? ((snap.lucro_liquido - prev.lucro_liquido) / Math.abs(prev.lucro_liquido)) * 100
      : 0;

    // Sparkline — receita dos últimos 30 dias
    const trintaAtras = new Date();
    trintaAtras.setDate(trintaAtras.getDate() - 30);
    const { data: spark } = await supabase
      .from('eventos_financeiros')
      .select('data_evento, valor_liquido, tipo')
      .eq('empresa_id', empId)
      .gte('data_evento', trintaAtras.toISOString());

    const dias = Array.from({ length: 30 }, (_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (29 - i));
      const key = d.toISOString().slice(0, 10);
      const total = (spark || [])
        .filter(e => e.data_evento.slice(0, 10) === key && (e.tipo === 'venda' || e.tipo === 'assinatura_renovacao'))
        .reduce((s, e) => s + e.valor_liquido, 0);
      return Math.round(total / 100);
    });

    res.json({
      ...snap,
      delta_vs_anterior: Number(delta_vs_anterior.toFixed(2)),
      spark: dias,
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// GET /api/negocios/dre-gerencial/:phone?periodo=YYYY-MM&empresa_id=
//
// O DRE que serve pra decidir preço: cascata completa (receita → deduções →
// CMV → lucro bruto → despesas fixas/variáveis → resultado), ponto de
// equilíbrio, comparação com o mês anterior e histórico pro gráfico.
//
// ⚠️ O MÊS CORRENTE É SEMPRE RECALCULADO. Snapshot de mês em curso envelhece a
// cada venda — mostrar um número congelado de 3 horas atrás como se fosse "o
// resultado de hoje" é pior do que demorar 300ms a mais. Meses fechados usam o
// snapshot (e é por isso que ele existe).
router.get('/dre-gerencial/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empId) return res.json(null);

    const mesAtual = new Date().toISOString().slice(0, 7);
    const mesParam = req.query.periodo || mesAtual;
    const periodo  = `${mesParam}-01`;
    const emCurso  = mesParam >= mesAtual;

    const mesAnterior = (iso) => {
      const d = new Date(iso); d.setMonth(d.getMonth() - 1);
      return d.toISOString().slice(0, 10);
    };

    const buscarSnap = async (p) => {
      const { data } = await supabase.from('dre_snapshots')
        .select('*').eq('empresa_id', empId).eq('periodo', p).maybeSingle();
      return data;
    };

    let atual = emCurso ? null : await buscarSnap(periodo);
    if (!atual) atual = await gerarDre(user.id, user.grupo_ativo, periodo, empId);
    if (!atual) return res.json(null);

    // Mês anterior: só o snapshot. Regerar 1 mês fechado a cada abertura da
    // tela custaria 4 queries pra um número que não muda mais.
    const anterior = await buscarSnap(mesAnterior(periodo));

    // Histórico de 6 meses pro gráfico (o que já existe; mês sem snapshot fica
    // zerado em vez de sumir — buraco no gráfico esconde queda de faturamento).
    const meses = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(periodo); d.setMonth(d.getMonth() - i);
      meses.push(d.toISOString().slice(0, 10));
    }
    const { data: snaps } = await supabase.from('dre_snapshots')
      .select('periodo, receita_bruta, lucro_liquido, custos_total')
      .eq('empresa_id', empId).in('periodo', meses);
    const mapa = Object.fromEntries((snaps || []).map(s => [s.periodo, s]));
    mapa[periodo] = atual; // o mês em curso vem do cálculo fresco
    const historico = meses.map(m => ({
      periodo: m,
      receita_bruta: mapa[m]?.receita_bruta || 0,
      lucro_liquido: mapa[m]?.lucro_liquido || 0,
      custos_total:  mapa[m]?.custos_total  || 0,
    }));

    res.json({ ...atual, periodo, em_curso: emCurso, anterior: anterior || null, historico });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// GET /api/negocios/dre-detalhado/:phone?periodo=YYYY-MM
// Quebra cada linha do DRE por plataforma + lista custos por categoria
router.get('/dre-detalhado/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    const mesParam = req.query.periodo || new Date().toISOString().slice(0, 7);
    const inicio = `${mesParam}-01`;
    const fimDate = new Date(inicio);
    fimDate.setMonth(fimDate.getMonth() + 1);
    const fim = fimDate.toISOString().slice(0, 10);

    // ⚠️ ESTA ROTA SOMAVA TODAS AS EMPRESAS JUNTAS. Enquanto o `/dre` já
    // filtrava por `empresa_id`, aqui o filtro era `user_id` — quem tem duas
    // lojas via o detalhamento com as duas somadas, contradizendo o próprio
    // DRE logo acima. É o escopo por empresa que desfaz isso.
    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empId) return res.json(null);

    // 1. Eventos do período
    const { data: eventos } = await supabase
      .from('eventos_financeiros').select('*')
      .eq('empresa_id', empId)
      .gte('data_evento', inicio).lt('data_evento', fim);

    // 2. Custos do período (inclui o legado órfão — ver o GET /custos)
    const { data: custos } = await supabase
      .from('custos_negocio').select('*')
      .or(`empresa_id.eq.${empId},and(empresa_id.is.null,user_id.eq.${user.id})`)
      .gte('data', inicio).lt('data', fim);

    // 3. Config tributária
    const { data: cfg } = await supabase
      .from('config_negocio').select('*').eq('empresa_id', empId).maybeSingle();
    const aliquota = cfg?.aliquota_simples ?? 6.0;
    // Opt-in (default OFF) — sem config salvada, NÃO reserva imposto no DRE.
    const reservarImposto = cfg?.reservar_imposto ?? false;

    // Helpers de agregação por plataforma
    const novo = () => ({ total: 0, por_plataforma: {} });
    const acc  = (bag, plataforma, valor) => {
      bag.total += valor;
      bag.por_plataforma[plataforma] = (bag.por_plataforma[plataforma] || 0) + valor;
    };
    const fmtBreakdown = (bag) => ({
      total: bag.total,
      por_plataforma: Object.entries(bag.por_plataforma)
        .map(([plataforma, valor]) => ({ plataforma, valor }))
        .sort((a, b) => b.valor - a.valor),
    });

    const receitaBruta    = novo();
    const taxasPlataforma = novo();
    const taxasGateway    = novo();
    const reembolsos      = novo();
    const chargebacks     = novo();
    const comissoes       = novo();
    const impostoRetido   = novo();

    for (const e of eventos || []) {
      if (e.tipo === 'venda' || e.tipo === 'assinatura_renovacao') {
        acc(receitaBruta,    e.plataforma, e.valor_bruto);
        acc(taxasPlataforma, e.plataforma, e.taxa_plataforma);
        acc(taxasGateway,    e.plataforma, e.taxa_gateway);
        acc(impostoRetido,   e.plataforma, e.imposto);
        acc(comissoes,       e.plataforma, e.comissao_afiliado || 0);
      } else if (e.tipo === 'reembolso') {
        acc(reembolsos,  e.plataforma, e.valor_bruto);
      } else if (e.tipo === 'chargeback') {
        acc(chargebacks, e.plataforma, e.valor_bruto);
      }
    }

    // Receita líquida = bruta - taxas - reembolsos - chargebacks - comissões
    const receitaLiquida = novo();
    for (const plat of Object.keys(receitaBruta.por_plataforma)) {
      const v = (receitaBruta.por_plataforma[plat] || 0)
              - (taxasPlataforma.por_plataforma[plat] || 0)
              - (taxasGateway.por_plataforma[plat] || 0)
              - (reembolsos.por_plataforma[plat] || 0)
              - (chargebacks.por_plataforma[plat] || 0)
              - (comissoes.por_plataforma[plat] || 0);
      acc(receitaLiquida, plat, v);
    }

    // Imposto reserva (sobre receita_apos_taxas)
    const receitaAposTaxas = receitaBruta.total - taxasPlataforma.total - taxasGateway.total
                           - reembolsos.total - chargebacks.total - comissoes.total;
    const impostoReserva = reservarImposto ? Math.round(receitaAposTaxas * (aliquota / 100)) : 0;
    const impostoTotal   = impostoRetido.total + impostoReserva;

    // Custos por categoria
    const custosPorCat = {};
    for (const c of custos || []) {
      custosPorCat[c.categoria] = custosPorCat[c.categoria] || { total: 0, itens: [] };
      custosPorCat[c.categoria].total += c.valor;
      custosPorCat[c.categoria].itens.push({
        id: c.id, descricao: c.descricao, valor: c.valor, data: c.data, fornecedor: c.fornecedor
      });
    }
    const custosTotal = Object.values(custosPorCat).reduce((s, v) => s + v.total, 0);

    const lucroLiquido = (receitaLiquida.total - impostoReserva) - custosTotal;

    res.json({
      periodo: inicio,
      receita_bruta:    fmtBreakdown(receitaBruta),
      taxas_plataforma: fmtBreakdown(taxasPlataforma),
      taxas_gateway:    fmtBreakdown(taxasGateway),
      reembolsos:       fmtBreakdown(reembolsos),
      chargebacks:      fmtBreakdown(chargebacks),
      comissoes:        fmtBreakdown(comissoes),
      impostos: {
        total: impostoTotal,
        retido_origem: impostoRetido.total,
        reserva_simples: impostoReserva,
        aliquota_aplicada: aliquota,
      },
      receita_liquida:  fmtBreakdown(receitaLiquida),
      custos: {
        total: custosTotal,
        por_categoria: Object.entries(custosPorCat)
          .map(([categoria, v]) => ({ categoria, total: v.total, itens: v.itens }))
          .sort((a, b) => b.total - a.total),
      },
      lucro_liquido: lucroLiquido,
      margem_pct: receitaBruta.total > 0
        ? Number((lucroLiquido / receitaBruta.total * 100).toFixed(2))
        : 0,
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// GET /api/negocios/forecast/:phone
// Projeção de receita/lucro para os próximos 3 meses baseado nos últimos 6.
// Algoritmo: EMA (exponential moving average) + ajuste de tendência linear.
router.get('/forecast/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    // Pega últimos 6 meses de snapshots
    const meses = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date();
      d.setMonth(d.getMonth() - i);
      d.setDate(1);
      meses.push(d.toISOString().slice(0, 10));
    }

    // ⚠️ Por EMPRESA: a unique de `dre_snapshots` é (empresa_id, periodo), e
    // filtrar por usuário traz uma linha por empresa no MESMO mês — a
    // projeção somaria o mês em dobro em quem tem duas lojas.
    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empId) {
      return res.json({
        historico: [], projecao: [], confianca: 'baixa',
        motivo: 'Cadastre uma empresa pra ver a projeção.',
      });
    }

    const { data: snaps } = await supabase
      .from('dre_snapshots')
      .select('periodo, receita_bruta, lucro_liquido, custos_total, total_vendas')
      .eq('empresa_id', empId)
      .in('periodo', meses);

    // Garante todos 6 meses (mês sem dado vira zero)
    const mapa = Object.fromEntries((snaps || []).map(s => [s.periodo, s]));
    const historico = meses.map(m => ({
      periodo: m,
      receita_bruta: mapa[m]?.receita_bruta || 0,
      lucro_liquido: mapa[m]?.lucro_liquido || 0,
      custos_total:  mapa[m]?.custos_total  || 0,
      total_vendas:  mapa[m]?.total_vendas  || 0,
      tipo: 'historico',
    }));

    // Quantos meses têm dados? Se < 2, forecast não faz sentido
    const comDados = historico.filter(h => h.receita_bruta > 0).length;
    if (comDados < 2) {
      return res.json({
        historico,
        projecao: [],
        confianca: 'baixa',
        motivo: 'É necessário ao menos 2 meses de dados pra fazer previsões.',
      });
    }

    // EMA com alpha = 0.4 (mais peso aos meses recentes)
    const alpha = 0.4;
    const ema = (campo) => {
      const vals = historico.map(h => h[campo]);
      let acc = vals[0];
      for (let i = 1; i < vals.length; i++) {
        acc = alpha * vals[i] + (1 - alpha) * acc;
      }
      return acc;
    };

    // Tendência linear simples (regressão pelos mínimos quadrados)
    const tendencia = (campo) => {
      const xs = historico.map((_, i) => i);
      const ys = historico.map(h => h[campo]);
      const n = xs.length;
      const sumX = xs.reduce((a, b) => a + b, 0);
      const sumY = ys.reduce((a, b) => a + b, 0);
      const sumXY = xs.reduce((s, x, i) => s + x * ys[i], 0);
      const sumX2 = xs.reduce((s, x) => s + x * x, 0);
      const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX) || 0;
      return slope;
    };

    const receitaEma   = ema('receita_bruta');
    const lucroEma     = ema('lucro_liquido');
    const custosEma    = ema('custos_total');
    const vendasEma    = ema('total_vendas');
    const receitaSlope = tendencia('receita_bruta');
    const lucroSlope   = tendencia('lucro_liquido');

    const projecao = [];
    for (let i = 1; i <= 3; i++) {
      const d = new Date();
      d.setMonth(d.getMonth() + i);
      d.setDate(1);
      // Combina EMA com slope (tendência aplicada gradualmente)
      const receita = Math.max(0, Math.round(receitaEma + receitaSlope * i));
      const lucro   = Math.round(lucroEma + lucroSlope * i);
      projecao.push({
        periodo:        d.toISOString().slice(0, 10),
        receita_bruta:  receita,
        lucro_liquido:  lucro,
        custos_total:   Math.max(0, Math.round(custosEma)),
        total_vendas:   Math.max(0, Math.round(vendasEma)),
        tipo: 'projecao',
      });
    }

    const confianca = comDados >= 5 ? 'alta' : comDados >= 3 ? 'media' : 'baixa';

    res.json({
      historico,
      projecao,
      confianca,
      meta: {
        receita_media_6m:    Math.round(historico.reduce((s, h) => s + h.receita_bruta, 0) / 6),
        lucro_medio_6m:      Math.round(historico.reduce((s, h) => s + h.lucro_liquido, 0) / 6),
        tendencia_receita:   receitaSlope > 0 ? 'crescimento' : receitaSlope < 0 ? 'queda' : 'estavel',
        tendencia_lucro:     lucroSlope > 0 ? 'crescimento' : lucroSlope < 0 ? 'queda' : 'estavel',
        meses_com_dados:     comDados,
      },
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// POST /api/negocios/dre/recalcular — { phone, periodo: 'YYYY-MM' }
router.post('/dre/recalcular', auth, async (req, res) => {
  try {
    const { phone, periodo } = req.body;
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const mes = (periodo || new Date().toISOString().slice(0, 7)) + '-01';
    // Recalcular é POR EMPRESA — senão apagaria o snapshot das outras.
    const empId = await resolverEmpresaId(user.id, req.body.empresa_id);
    if (!empId) return res.json(null);
    await supabase.from('dre_snapshots').delete().eq('empresa_id', empId).eq('periodo', mes);
    const snap = await gerarDre(user.id, user.grupo_ativo, mes, empId);
    res.json(snap);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// EVENTOS — lista crua de vendas/refunds
// ─────────────────────────────────────────────────────────────────

// GET /api/negocios/eventos/:phone?limit=50&offset=0&tipo=venda
router.get('/eventos/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empId) return res.json({ eventos: [], total: 0 });

    const limit  = Math.min(parseInt(req.query.limit || '50'), 200);
    const offset = parseInt(req.query.offset || '0');
    let q = supabase.from('eventos_financeiros')
      .select('*', { count: 'exact' })
      .eq('empresa_id', empId)
      .order('data_evento', { ascending: false })
      .range(offset, offset + limit - 1);
    if (req.query.tipo)       q = q.eq('tipo', req.query.tipo);
    if (req.query.plataforma) q = q.eq('plataforma', req.query.plataforma);
    if (req.query.periodo) {
      const inicio = req.query.periodo + '-01';
      const fim    = new Date(inicio); fim.setMonth(fim.getMonth() + 1);
      q = q.gte('data_evento', inicio).lt('data_evento', fim.toISOString().slice(0, 10));
    }
    const { data, error, count } = await q;
    if (error) throw error;
    res.json({ eventos: data || [], total: count || 0 });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// CUSTOS — CRUD
// ─────────────────────────────────────────────────────────────────

router.get('/custos/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const mes = req.query.periodo || new Date().toISOString().slice(0, 7);
    const inicio = mes + '-01';
    const fim = new Date(inicio); fim.setMonth(fim.getMonth() + 1);
    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empId) return res.json([]);

    // ⚠️ A LEITURA DEGRADA PRO LADO DE MOSTRAR. Trocar o filtro de `user_id`
    // por `empresa_id` faria as linhas órfãs SUMIREM da tela de quem as
    // lançou — e elas existem (3 na base, criadas depois da 090 pelo POST
    // que não gravava a coluna). O ramo legado devolve as do próprio dono.
    // A 174 backfilla as que dá pra atribuir sem adivinhar; este ramo cobre
    // as que ficarem (dono com várias empresas).
    const { data, error } = await supabase
      .from('custos_negocio')
      .select('*')
      .or(`empresa_id.eq.${empId},and(empresa_id.is.null,user_id.eq.${user.id})`)
      .gte('data', inicio).lt('data', fim.toISOString().slice(0, 10))
      .order('data', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

router.post('/custos', auth, async (req, res) => {
  try {
    const { phone, categoria, descricao, valor, data, fornecedor, recorrente, recorrencia, observacao } = req.body;
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    // ⚠️ O INSERT NUNCA GRAVOU `empresa_id` — é por isso que as 3 linhas de
    // custo da base estão órfãs (medido em 25/09/2026, 3 de 3). Não era só o
    // backfill da 090 ter passado longe: toda linha nova nascia assim, e o
    // custo ficava fora do escopo por empresa para sempre.
    const empId = await resolverEmpresaId(user.id, req.body.empresa_id);
    if (!empId) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    const valorCentavos = typeof valor === 'number' && valor > 10000 ? valor : Math.round((parseFloat(valor) || 0) * 100);
    const { data: row, error } = await supabase.from('custos_negocio').insert({
      user_id: user.id,
      grupo_id: user.grupo_ativo,
      empresa_id: empId,
      categoria,
      descricao,
      valor: valorCentavos,
      data: data || new Date().toISOString().slice(0, 10),
      fornecedor: fornecedor || null,
      recorrente: !!recorrente,
      recorrencia: recorrencia || null,
      observacao: observacao || null,
    }).select().single();
    if (error) throw error;

    // Invalida snapshot do mês (da EMPRESA, não do usuário — ver o helper)
    const mes = row.data.slice(0, 7) + '-01';
    await invalidarSnapshot(row, mes);

    res.json({ ok: true, custo: row });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ⚠️ TERCEIRA ROTA SEM DONO (achada na mesma varredura): ela lia a linha só
// pra invalidar o snapshot e apagava por id, sem comparar com ninguém —
// qualquer conta logada apagava o custo de qualquer outra.
router.delete('/custos/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const row = await linhaAlcancada(user.id, 'custos_negocio', req.params.id);
    if (!row) return res.status(404).json({ erro: 'Custo não encontrado.' });

    const { error } = await supabase.from('custos_negocio').delete().eq('id', req.params.id);
    if (error) throw error;
    const mes = row.data.slice(0, 7) + '-01';
    await invalidarSnapshot(row, mes);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// CENTROS DE CUSTO (migration 105) — "qual parte do negócio consumiu isto".
// Sem eles o dono vê "gastei 4.000 em fornecedor" e não sabe quanto foi da
// loja e quanto foi do online.
// ─────────────────────────────────────────────────────────────────
router.get('/centros-custo/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const empresa = await empresaDoUsuario(user.id, req.query.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    const { data, error } = await supabase.from('centros_custo')
      .select('*').eq('empresa_id', empresa.id).eq('ativo', true)
      .order('nome', { ascending: true });
    // Tolerante: migration 105 pendente → lista vazia, painel segue funcionando.
    if (error) return res.json([]);
    res.json(data || []);
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

router.post('/centros-custo', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const b = req.body || {};
    const empresa = await empresaDoUsuario(user.id, b.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });
    const nome = String(b.nome || '').trim();
    if (!nome) return res.status(400).json({ erro: 'Dê um nome ao centro de custo.' });

    const { data, error } = await supabase.from('centros_custo')
      .insert({ empresa_id: empresa.id, nome, cor: b.cor || null })
      .select().single();
    if (error) {
      if (/uq_centros_custo/.test(error.message || '')) {
        return res.status(409).json({ erro: `Você já tem um centro de custo chamado "${nome}".` });
      }
      if (/centros_custo/.test(error.message || '')) {
        console.warn('[negócios] migration 105 pendente');
        return res.status(503).json({ erro: 'Este recurso ainda está sendo liberado. Tente de novo em alguns minutos.' });
      }
      throw error;
    }
    res.json({ ok: true, centro: data });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

router.put('/centros-custo/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });

    // Anti-IDOR: o centro tem de ser de uma empresa DESTE usuário.
    const { data: alvo } = await supabase.from('centros_custo')
      .select('id, empresa_id').eq('id', req.params.id).maybeSingle();
    if (!alvo || !(await empresaDoUsuario(user.id, alvo.empresa_id))) {
      return res.status(404).json({ erro: 'Centro de custo não encontrado.' });
    }
    const patch = {};
    if (req.body?.nome !== undefined) patch.nome = String(req.body.nome).trim();
    if (req.body?.cor  !== undefined) patch.cor  = req.body.cor || null;

    const { data, error } = await supabase.from('centros_custo')
      .update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ ok: true, centro: data });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// Arquiva (não apaga): lançamento antigo continua apontando pro centro, e o
// histórico do relatório não muda de valor retroativamente.
router.delete('/centros-custo/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const { data: alvo } = await supabase.from('centros_custo')
      .select('id, empresa_id').eq('id', req.params.id).maybeSingle();
    if (!alvo || !(await empresaDoUsuario(user.id, alvo.empresa_id))) {
      return res.status(404).json({ erro: 'Centro de custo não encontrado.' });
    }
    await supabase.from('centros_custo').update({ ativo: false }).eq('id', req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ─────────────────────────────────────────────────────────────────
// GET /api/negocios/indicadores/:phone?empresa_id=&mes=YYYY-MM
//
// TODOS os números do painel da loja física num round-trip só. Em chamadas
// separadas seriam quatro idas ao Render (free tier em Oregon, Supabase em
// Ohio) só pra desenhar uma tela. Aqui é UMA leitura de 6 meses + os pendentes,
// agregado em memória.
//
// ⚠️ CENTAVOS de ponta a ponta (é como `lancamentos_negocio` grava). Converter
// no meio do caminho é de onde saem os erros de 100×.
// ─────────────────────────────────────────────────────────────────
router.get('/indicadores/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const empresa = await empresaDoUsuario(user.id, req.query.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const mes = /^\d{4}-\d{2}$/.test(req.query.mes || '') ? req.query.mes : hoje.slice(0, 7);
    const desloca = (ym, n) => {
      const [a, m] = ym.split('-').map(Number);
      const d = new Date(Date.UTC(a, m - 1 + n, 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };

    // Janela de 6 meses = o gráfico de evolução.
    const inicioJanela = `${desloca(mes, -5)}-01`;
    const fimExcl      = `${desloca(mes, 1)}-01`;

    const [{ data: doPeriodo }, { data: pendentes }] = await Promise.all([
      supabase.from('lancamentos_negocio')
        .select('tipo, categoria, valor, data, status, forma_pagamento, contraparte, descricao')
        .eq('empresa_id', empresa.id).gte('data', inicioJanela).lt('data', fimExcl),
      // Pendente vence FORA do período consultado → busca própria.
      supabase.from('lancamentos_negocio')
        .select('tipo, valor, vencimento, descricao, contraparte')
        .eq('empresa_id', empresa.id).eq('status', 'pendente'),
    ]);

    // ⚠️ Movimentação (transferência/aplicação vinda da conta do banco
    // vinculada, migration 189) fica fora de receita/despesa/gráficos — ela só
    // mexe no SALDO das contas, que é calculado mais abaixo com tudo.
    const linhas = (doPeriodo || []).filter((r) => !ehMovimentacao(r));
    const ym   = (d) => String(d || '').slice(0, 7);
    const soma = (arr) => arr.reduce((s, r) => s + (Number(r.valor) || 0), 0);
    // Só o que foi PAGO é realizado — pendente é promessa, não caixa.
    const doMes = (alvo) => linhas.filter((r) => ym(r.data) === alvo && r.status === 'pago');

    const resumoDe = (alvo) => {
      const ls = doMes(alvo);
      const receita = soma(ls.filter((r) => r.tipo === 'entrada'));
      const despesa = soma(ls.filter((r) => r.tipo === 'saida'));
      const lucro   = receita - despesa;
      return { receita, despesa, lucro, margem: receita > 0 ? Math.round((lucro / receita) * 1000) / 10 : 0 };
    };

    const atual    = resumoDe(mes);
    const anterior = resumoDe(desloca(mes, -1));
    const variacao = (a, b) => (b === 0 ? (a > 0 ? 100 : 0) : Math.round(((a - b) / Math.abs(b)) * 1000) / 10);

    // Ticket médio só de VENDA: incluir aporte de sócio ou empréstimo recebido
    // distorceria justamente o número que o lojista usa pra formar preço.
    const vendas = doMes(mes).filter((r) => r.tipo === 'entrada' && (!r.categoria || r.categoria === 'vendas'));

    const evolucao = [];
    for (let i = 5; i >= 0; i--) {
      const alvo = desloca(mes, -i);
      const r = resumoDe(alvo);
      evolucao.push({ mes: alvo, receita: r.receita, despesa: r.despesa, lucro: r.lucro });
    }

    const porDiaMap = new Map();
    for (const r of doMes(mes)) {
      const dia = String(r.data).slice(0, 10);
      const acc = porDiaMap.get(dia) || { dia, entrada: 0, saida: 0 };
      acc[r.tipo === 'entrada' ? 'entrada' : 'saida'] += Number(r.valor) || 0;
      porDiaMap.set(dia, acc);
    }

    const agrupar = (ls, chave, rotulo) => {
      const m = new Map();
      for (const r of ls) m.set(r[chave] || 'outros', (m.get(r[chave] || 'outros') || 0) + (Number(r.valor) || 0));
      return [...m.entries()].map(([k, valor]) => ({ [rotulo]: k, valor })).sort((a, b) => b.valor - a.valor);
    };

    const abertos = pendentes || [];
    const bucket = (tipo) => {
      const ls = abertos.filter((r) => r.tipo === tipo);
      const venc = (r) => String(r.vencimento || '').slice(0, 10);
      const vencidos = ls.filter((r) => r.vencimento && venc(r) < hoje);
      return {
        total: soma(ls), qtd: ls.length,
        vencido: soma(vencidos), vencido_qtd: vencidos.length,
        proximos: ls.filter((r) => r.vencimento)
          .sort((a, b) => venc(a).localeCompare(venc(b))).slice(0, 5)
          .map((r) => ({
            descricao: r.descricao || r.contraparte || 'Sem descrição',
            valor: Number(r.valor) || 0, vencimento: venc(r), vencido: venc(r) < hoje,
          })),
      };
    };

    // Saldo por conta = saldo inicial + entradas pagas − saídas pagas.
    let contas = [];
    try {
      // `select('*')`: `wallet_id` é da 189 — pedi-la por nome derrubaria o
      // card de contas inteiro enquanto a migration não roda.
      const [{ data: cs }, { data: todos }] = await Promise.all([
        supabase.from('contas_negocio').select('*')
          .eq('empresa_id', empresa.id).eq('ativa', true),
        supabase.from('lancamentos_negocio').select('conta_id, tipo, valor')
          .eq('empresa_id', empresa.id).eq('status', 'pago'),
      ]);
      // ⚠️ Conta VINCULADA ao banco mostra o saldo DO BANCO: o caixa só traz as
      // movimentações a partir do vínculo, então a soma local não chega no
      // saldo de verdade (a mesma regra de ouro da conta conectada no pessoal).
      const ids = (cs || []).map((c) => c.wallet_id).filter(Boolean);
      const saldoBanco = new Map();
      let reservas = new Map();
      if (ids.length) {
        const { data: ws } = await supabase.from('wallets').select('id, saldo, grupo_id, of_conta_id').in('id', ids);
        for (const w of ws || []) saldoBanco.set(w.id, Math.round((Number(w.saldo) || 0) * 100));
        reservas = await reservasDasCarteiras(ws || []);
      }
      contas = (cs || []).map((c) => {
        const mov = (todos || []).filter((r) => r.conta_id === c.id);
        const doBanco = c.wallet_id && saldoBanco.has(c.wallet_id);
        const r = c.wallet_id ? reservas.get(String(c.wallet_id)) : null;
        return {
          id: c.id, nome: c.nome, tipo: c.tipo,
          vinculada_banco: !!c.wallet_id,
          // ⚠️ À PARTE do saldo: a reserva não está no saldo da conta (o banco a
          // separa). Somá-la em `saldo` mudaria o "saldo em contas" de sempre.
          reservas: r ? r.total : 0,
          saldo: doBanco ? saldoBanco.get(c.wallet_id)
            : (Number(c.saldo_inicial) || 0)
              + soma(mov.filter((r) => r.tipo === 'entrada'))
              - soma(mov.filter((r) => r.tipo === 'saida')),
        };
      });
    } catch { contas = []; } // migration 095 pendente → painel sem o card de contas

    res.json({
      mes,
      receita: atual.receita, despesa: atual.despesa, lucro: atual.lucro, margem: atual.margem,
      ticket_medio: vendas.length ? Math.round(soma(vendas) / vendas.length) : 0,
      vendas_qtd: vendas.length,
      lancamentos_qtd: doMes(mes).length,
      comparativo: {
        receita: variacao(atual.receita, anterior.receita),
        despesa: variacao(atual.despesa, anterior.despesa),
        lucro:   variacao(atual.lucro,   anterior.lucro),
        anterior,
      },
      a_receber: bucket('entrada'),
      a_pagar:   bucket('saida'),
      saldo_contas: contas.reduce((s, c) => s + c.saldo, 0),
      reservas_contas: contas.reduce((s, c) => s + (c.reservas || 0), 0),
      contas,
      evolucao,
      por_dia: [...porDiaMap.values()].sort((a, b) => a.dia.localeCompare(b.dia)),
      por_categoria: agrupar(doMes(mes).filter((r) => r.tipo === 'saida'), 'categoria', 'categoria').slice(0, 5),
      por_forma:     agrupar(doMes(mes).filter((r) => r.tipo === 'entrada'), 'forma_pagamento', 'forma'),
    });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ─────────────────────────────────────────────────────────────────
// CONTAS DO NEGÓCIO (caixas nomeadas por empresa) — migration 095
// Cada lançamento pode apontar pra uma conta; saldo por conta é calculado
// no frontend (saldo_inicial + entradas pagas − saídas pagas).
// ─────────────────────────────────────────────────────────────────
router.get('/contas/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const empresa = await empresaDoUsuario(user.id, req.query.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });

    const { data, error } = await supabase.from('contas_negocio')
      .select('*').eq('empresa_id', empresa.id).eq('ativa', true)
      .order('created_at', { ascending: true });
    if (error) {
      // Tolerante: tabela ainda não existe (migration 095 não rodou) → lista vazia.
      if (/contas_negocio/i.test(error.message || '')) return res.json([]);
      throw error;
    }
    // Conta ligada ao banco (189): nome e saldo DO BANCO (em centavos, como o
    // resto do Negócios) — é o saldo de verdade; a soma do caixa só cobre o
    // período desde o vínculo.
    const contas = data || [];
    const ids = contas.map((c) => c.wallet_id).filter(Boolean);
    if (ids.length) {
      const { data: ws } = await supabase.from('wallets').select('id, nome, saldo, grupo_id, of_conta_id').in('id', ids);
      const porId = new Map((ws || []).map((w) => [w.id, w]));
      // Reservas (caixinhas) da conta do banco — o dinheiro que o banco separa
      // e que NÃO está no saldo dela. Centavos, como o resto.
      const reservas = await reservasDasCarteiras(ws || []);
      for (const c of contas) {
        const w = c.wallet_id && porId.get(c.wallet_id);
        if (w) {
          c.wallet_nome = w.nome; c.saldo_banco = Math.round((Number(w.saldo) || 0) * 100);
          const r = reservas.get(String(w.id));
          if (r) c.reservas = r;
        }
      }
    }
    res.json(contas);
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

router.post('/contas', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const b = req.body || {};
    const empresa = await empresaDoUsuario(user.id, b.empresa_id);
    if (!empresa) return res.status(404).json({ erro: 'Empresa não encontrada.' });
    if (!b.nome || !String(b.nome).trim()) return res.status(400).json({ erro: 'Dê um nome pra conta.' });
    const tipo = ['dinheiro', 'banco', 'cartao', 'outro'].includes(b.tipo) ? b.tipo : 'dinheiro';

    const { data, error } = await supabase.from('contas_negocio').insert({
      empresa_id:    empresa.id,
      user_id:       user.id,
      nome:          String(b.nome).trim().slice(0, 40),
      tipo,
      saldo_inicial: Math.round(Number(b.saldo_inicial) || 0),
      cor:           b.cor || null,
    }).select().single();
    if (error) throw error;
    res.json({ ok: true, conta: data });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

router.put('/contas/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const b = req.body || {};
    const patch = {};
    if (b.nome !== undefined) patch.nome = String(b.nome).trim().slice(0, 40);
    if (b.tipo !== undefined && ['dinheiro', 'banco', 'cartao', 'outro'].includes(b.tipo)) patch.tipo = b.tipo;
    if (b.saldo_inicial !== undefined) patch.saldo_inicial = Math.round(Number(b.saldo_inicial) || 0);
    if (b.cor !== undefined) patch.cor = b.cor || null;

    if (!(await linhaAlcancada(user.id, 'contas_negocio', req.params.id))) {
      return res.status(404).json({ erro: 'Conta não encontrada.' });
    }

    const { data, error } = await supabase.from('contas_negocio')
      .update(patch).eq('id', req.params.id).select().maybeSingle();
    if (error) throw error;
    res.json({ ok: true, conta: data });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

router.delete('/contas/:id', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const conta = await linhaAlcancada(user.id, 'contas_negocio', req.params.id);
    if (!conta) return res.status(404).json({ erro: 'Conta não encontrada.' });

    // ⚠️ Conta ligada ao banco: apagar = DESVINCULAR antes. Sem isto as
    // transações da carteira ficavam marcadas "da empresa" pra sempre — fora
    // do pessoal e sem caixa nenhum mostrando — e a carteira seguia presa ao
    // índice único do vínculo. O que já entrou no caixa fica (é histórico).
    const patch = { ativa: false };
    if (conta.wallet_id) {
      await aplicarForaDoPessoal(conta.id, false);
      patch.wallet_id = null;
    }
    // Soft delete (ativa=false) — não perde o vínculo dos lançamentos históricos.
    const { error } = await supabase.from('contas_negocio')
      .update(patch).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ─────────────────────────────────────────────────────────────────
// CONTA DA EMPRESA ↔ CONTA DO BANCO (Open Finance) — migration 189
// As movimentações da conta do banco entram no caixa da empresa
// (services/espelhoContaEmpresa.js). Pedido do Robert, out/2026.
//
// ⚠️ SÓ O DONO DA EMPRESA VINCULA, e só carteira do GRUPO DA EMPRESA. O
// Negócios aceita membros convidados de outros grupos (migration 173): um
// admin convidado puxar a conta bancária do dono pro caixa exporia o extrato
// dele a todos os membros. Ler o caixa continua valendo pros membros.
// ─────────────────────────────────────────────────────────────────

async function empresaDoDono(userId, empresaId) {
  if (!empresaId) return null;
  const { data } = await supabase.from('empresas')
    .select('id, user_id, grupo_id').eq('id', empresaId).maybeSingle();
  return data && data.user_id === userId ? data : null;
}

// Contas do banco que podem alimentar esta empresa.
router.get('/contas-banco/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const empresa = await empresaDoDono(user.id, req.query.empresa_id);
    if (!empresa) return res.json({ contas: [], dono: false });

    const { data: ws, error } = await supabase.from('wallets')
      .select('id, nome, tipo, moeda, of_conta_id, saldo')
      .eq('grupo_id', empresa.grupo_id).not('of_conta_id', 'is', null).order('nome');
    if (error) throw error;
    // Quais já alimentam alguma conta (de qualquer empresa). Sem a 189 a coluna
    // não existe: devolve a lista sem marcação e o vínculo responde o motivo.
    let ocupadas = new Map();
    const { data: vs } = await supabase.from('contas_negocio')
      .select('id, wallet_id, empresa_id').in('wallet_id', (ws || []).map((w) => w.id)).eq('ativa', true);
    for (const v of vs || []) ocupadas.set(v.wallet_id, v);

    res.json({
      dono: true,
      contas: (ws || []).map((w) => ({
        id: w.id, nome: w.nome, tipo: w.tipo, saldo: Number(w.saldo) || 0,
        motivo: motivoInelegivel(w),
        vinculada_a: ocupadas.get(w.id)?.id || null,
      })),
    });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

router.post('/contas/:id/vincular-banco', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const conta = await linhaAlcancada(user.id, 'contas_negocio', req.params.id, 'admin');
    if (!conta || !conta.ativa) return res.status(404).json({ erro: 'Conta não encontrada.' });
    const empresa = await empresaDoDono(user.id, conta.empresa_id);
    if (!empresa) return res.status(403).json({ erro: 'Só o dono da empresa pode vincular uma conta do banco.' });

    const walletId = (req.body || {}).wallet_id;
    const { data: wallet } = await supabase.from('wallets')
      .select('id, grupo_id, nome, tipo, moeda, of_conta_id').eq('id', walletId || '').maybeSingle();
    if (!wallet || wallet.grupo_id !== empresa.grupo_id) return res.status(404).json({ erro: 'Conta do banco não encontrada.' });
    const motivo = motivoInelegivel(wallet);
    if (motivo) return res.status(400).json({ erro: motivo });

    // Passo B (migration 192): "esta conta é só da empresa" — padrão SIM. Quem
    // usa uma conta mista (pessoal e empresa) desmarca, e ela continua contando
    // nas finanças pessoais.
    const foraDoPessoal = (req.body || {}).fora_do_pessoal !== false;
    const vinculo = { wallet_id: wallet.id, importar_desde: inicioDoMesSP(), tipo: 'banco' };
    let { error } = await supabase.from('contas_negocio')
      .update({ ...vinculo, fora_do_pessoal: foraDoPessoal }).eq('id', conta.id);
    if (error && /fora_do_pessoal/i.test(error.message || '')) {
      ({ error } = await supabase.from('contas_negocio').update(vinculo).eq('id', conta.id));
    }
    if (error) {
      if (error.code === '23505') {
        return res.status(409).json({ erro: 'Esta conta do banco já alimenta outra conta da empresa.' });
      }
      if (/wallet_id|importar_desde/i.test(error.message || '')) {
        console.warn('[negócios] migration 189 pendente');
        return res.status(503).json({ erro: 'Este recurso ainda está sendo liberado. Tente de novo em alguns minutos.' });
      }
      throw error;
    }
    // Traz já o que existe desde o 1º do mês — sem esperar o próximo sync.
    const r = await espelharConta(conta.id);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// Desvincular: para de trazer. O que já entrou no caixa FICA (é histórico da
// empresa, e pode ter sido classificado à mão).
router.delete('/contas/:id/vincular-banco', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const conta = await linhaAlcancada(user.id, 'contas_negocio', req.params.id, 'admin');
    if (!conta) return res.status(404).json({ erro: 'Conta não encontrada.' });
    if (!(await empresaDoDono(user.id, conta.empresa_id))) {
      return res.status(403).json({ erro: 'Só o dono da empresa pode desvincular.' });
    }
    // Passo B: o que a conta trouxe volta a contar nas finanças pessoais —
    // ANTES de soltar o vínculo, enquanto ainda dá pra saber quais são.
    const devolvidas = await aplicarForaDoPessoal(conta.id, false);
    const { error } = await supabase.from('contas_negocio').update({ wallet_id: null }).eq('id', conta.id);
    if (error) throw error;
    res.json({ ok: true, devolvidas });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/contas/:id/trazer-desde { mes: 'YYYY-MM' } — traz pro
// caixa os meses ANTERIORES ao vínculo (o histórico que o banco já mandou).
// Só o dono; só recua; até 12 meses. Os meses afetados têm o DRE recalculado
// (o snapshot de mês fechado não enxergaria os lançamentos novos).
router.post('/contas/:id/trazer-desde', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Recurso do plano Platinum.' });
    const conta = await linhaAlcancada(user.id, 'contas_negocio', req.params.id, 'admin');
    if (!conta || !conta.ativa) return res.status(404).json({ erro: 'Conta não encontrada.' });
    if (!conta.wallet_id) return res.status(400).json({ erro: 'Esta conta não está ligada a uma conta do banco.' });
    if (!(await empresaDoDono(user.id, conta.empresa_id))) {
      return res.status(403).json({ erro: 'Só o dono da empresa pode trazer meses anteriores.' });
    }
    const v = validarTrazerDesde((req.body || {}).mes, conta.importar_desde);
    if (v.erro) return res.status(400).json({ erro: v.erro });

    const { error } = await supabase.from('contas_negocio').update({ importar_desde: v.desde }).eq('id', conta.id);
    if (error) throw error;
    const r = await espelharConta(conta.id);
    // DRE: só os meses FECHADOS que ganharam movimento (o mês em curso é
    // sempre recalculado). Falhar aqui não desfaz a cópia — o "Atualizar" do
    // DRE recalcula do mesmo jeito.
    try {
      await supabase.from('dre_snapshots').delete()
        .eq('empresa_id', conta.empresa_id).gte('periodo', v.desde).lt('periodo', inicioDoMesSP());
    } catch (e) { console.warn('[negócios] trazer-desde: snapshot', e.message); }
    res.json({ ok: true, desde: v.desde, ...r });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/contas/:id/fora-do-pessoal { ativo } — muda "esta conta é
// só da empresa" e aplica à CONTA INTEIRA (passo B, migration 192): todas as
// transações da carteira saem (ou voltam) das finanças pessoais.
router.post('/contas/:id/fora-do-pessoal', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const conta = await linhaAlcancada(user.id, 'contas_negocio', req.params.id, 'admin');
    if (!conta) return res.status(404).json({ erro: 'Conta não encontrada.' });
    if (!(await empresaDoDono(user.id, conta.empresa_id))) {
      return res.status(403).json({ erro: 'Só o dono da empresa muda isso.' });
    }
    const ativo = (req.body || {}).ativo !== false;
    const { error } = await supabase.from('contas_negocio').update({ fora_do_pessoal: ativo }).eq('id', conta.id);
    if (error) {
      if (/fora_do_pessoal/i.test(error.message || '')) {
        console.warn('[negócios] migration 192 pendente: fora_do_pessoal');
        return res.status(503).json({ erro: 'Este recurso ainda está sendo liberado. Tente de novo em alguns minutos.' });
      }
      throw error;
    }
    const mudaram = conta.wallet_id ? await aplicarForaDoPessoal(conta.id, ativo) : 0;
    res.json({ ok: true, fora_do_pessoal: ativo, mudaram });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /api/negocios/contas/:id/reservas-no-pessoal { ativo } — mostrar as
// reservas (caixinhas) desta conta TAMBÉM na aba Investimentos pessoal
// (migration 193). Padrão: não — elas ficam só no Negócios. É só VISUAL: o
// total pessoal de caixinhas nunca as soma, a tela as mostra num bloco à parte.
router.post('/contas/:id/reservas-no-pessoal', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const conta = await linhaAlcancada(user.id, 'contas_negocio', req.params.id, 'admin');
    if (!conta) return res.status(404).json({ erro: 'Conta não encontrada.' });
    if (!(await empresaDoDono(user.id, conta.empresa_id))) {
      return res.status(403).json({ erro: 'Só o dono da empresa muda isso.' });
    }
    const ativo = (req.body || {}).ativo === true;
    const { error } = await supabase.from('contas_negocio').update({ reservas_no_pessoal: ativo }).eq('id', conta.id);
    if (error) {
      if (/reservas_no_pessoal/i.test(error.message || '')) {
        console.warn('[negócios] migration 193 pendente: reservas_no_pessoal');
        return res.status(503).json({ erro: 'Este recurso ainda está sendo liberado. Tente de novo em alguns minutos.' });
      }
      throw error;
    }
    res.json({ ok: true, reservas_no_pessoal: ativo });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// Trazer agora (botão "Atualizar" da conta vinculada).
router.post('/contas/:id/espelhar', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const conta = await linhaAlcancada(user.id, 'contas_negocio', req.params.id, 'operador');
    if (!conta) return res.status(404).json({ erro: 'Conta não encontrada.' });
    res.json({ ok: true, ...(await espelharConta(conta.id)) });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ─────────────────────────────────────────────────────────────────
// CONFIG — regime tributário, alíquotas
// ─────────────────────────────────────────────────────────────────

router.get('/config/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    const { data } = empId
      ? await supabase.from('config_negocio').select('*').eq('empresa_id', empId).maybeSingle()
      : { data: null };
    res.json(data || {
      user_id: user.id,
      empresa_id: empId,
      grupo_id: user.grupo_ativo,
      regime_tributario: 'mei',
      aliquota_simples: 6.0,
      // Imposto reservado é OPT-IN (default OFF): loja simples não deve ter
      // desconto automático no DRE sem pedir. Quem quiser liga na config.
      reservar_imposto: false,
      pct_reserva_imposto: 6.0,
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

router.put('/config', auth, async (req, res) => {
  try {
    const { phone, ...payload } = req.body;
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    // ⚠️ Mudar regime/alíquota muda o DRE da empresa inteira → exige 'admin'.
    const empId = await resolverEmpresaId(user.id, payload.empresa_id);
    if (!empId || !(await podeNaEmpresa(user.id, empId, 'admin'))) {
      return res.status(404).json({ erro: 'Empresa não encontrada.' });
    }

    const upd = {
      user_id: user.id,
      grupo_id: user.grupo_ativo,
      ...payload,
      empresa_id: empId,
      updated_at: new Date().toISOString(),
    };
    // ⚠️ `onConflict` É `empresa_id`: a migration 090 §4 trocou a PK de
    // `user_id` pra `empresa_id`, e o upsert ficou apontando pra chave que
    // não existe mais. Com uma empresa só ninguém percebeu (1 linha na base);
    // com duas, a config da segunda colidiria com a da primeira.
    const { data, error } = await supabase
      .from('config_negocio').upsert(upd, { onConflict: 'empresa_id' }).select().single();
    if (error) throw error;

    // Invalida snapshot do mês corrente (mudança de alíquota muda DRE)
    const mes = new Date().toISOString().slice(0, 7) + '-01';
    await invalidarSnapshot({ empresa_id: empId }, mes);

    res.json(data);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// INSIGHTS / ALERTAS
// ─────────────────────────────────────────────────────────────────

router.get('/insights/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const empId = await resolverEmpresaId(user.id, req.query.empresa_id);
    if (!empId) return res.json([]);

    const { data, error } = await supabase
      .from('insights_negocio')
      .select('*')
      .eq('empresa_id', empId)
      .eq('dispensado', false)
      .order('created_at', { ascending: false })
      .limit(20);
    if (error) throw error;
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ⚠️ As duas abaixo também atualizavam por id SEM conferir dono — estrago
// pequeno (marcar como visto/dispensado), mas a mesma família das três
// rotas de dinheiro corrigidas acima, então fecham juntas.
router.post('/insights/:id/visto', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!(await linhaAlcancada(user.id, 'insights_negocio', req.params.id, 'leitura'))) {
      return res.status(404).json({ erro: 'Insight não encontrado.' });
    }
    await supabase.from('insights_negocio').update({ visto: true }).eq('id', req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

router.post('/insights/:id/dispensar', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!(await linhaAlcancada(user.id, 'insights_negocio', req.params.id))) {
      return res.status(404).json({ erro: 'Insight não encontrado.' });
    }
    await supabase.from('insights_negocio').update({ dispensado: true }).eq('id', req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// GET /api/negocios/wrapped/:phone?periodo=YYYY-MM
// Retorna pacote de dados curado pros slides do Wrapped
router.get('/wrapped/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    const mesParam = req.query.periodo || new Date().toISOString().slice(0, 7);
    const inicio = `${mesParam}-01`;
    const fimDate = new Date(inicio); fimDate.setMonth(fimDate.getMonth() + 1);
    const fim = fimDate.toISOString().slice(0, 10);

    // Snapshot DRE (por empresa)
    const empWrap = await resolverEmpresaId(user.id, req.query.empresa_id);
    let { data: snap } = await supabase
      .from('dre_snapshots').select('*').eq('empresa_id', empWrap).eq('periodo', inicio).maybeSingle();
    if (!snap) snap = await gerarDre(user.id, user.grupo_ativo, inicio, empWrap);

    // Mês anterior pra comparação
    const dAnt = new Date(inicio); dAnt.setMonth(dAnt.getMonth() - 1);
    const periodoAnt = dAnt.toISOString().slice(0, 10);
    // ⚠️ Por EMPRESA, igual ao snapshot do mês atual logo acima. Estava por
    // usuário e, com duas empresas, o `maybeSingle()` batia em duas linhas do
    // mesmo período — o Wrapped comparava com a empresa errada, ou nem vinha.
    const { data: snapAnt } = await supabase
      .from('dre_snapshots').select('*').eq('empresa_id', empWrap).eq('periodo', periodoAnt).maybeSingle();

    // Melhor dia do mês (maior receita)
    const { data: eventos } = await supabase
      .from('eventos_financeiros')
      .select('data_evento, valor_bruto, tipo, plataforma, comprador_nome, comprador_email')
      .eq('empresa_id', empWrap)
      .gte('data_evento', inicio).lt('data_evento', fim)
      .in('tipo', ['venda', 'assinatura_renovacao']);

    const porDia = {};
    const compradoresUnicos = new Set();
    for (const e of eventos || []) {
      const dia = e.data_evento.slice(0, 10);
      porDia[dia] = (porDia[dia] || 0) + e.valor_bruto;
      if (e.comprador_email) compradoresUnicos.add(e.comprador_email);
    }
    const dias = Object.entries(porDia).sort((a, b) => b[1] - a[1]);
    const melhorDia = dias[0]
      ? { data: dias[0][0], valor: dias[0][1] }
      : null;

    // Hora pico (qual hora do dia mais vendeu)
    const porHora = Array(24).fill(0);
    for (const e of eventos || []) {
      const h = new Date(e.data_evento).getHours();
      porHora[h]++;
    }
    const horaPico = porHora.indexOf(Math.max(...porHora));

    // Delta vs anterior
    const deltaLucro = snapAnt?.lucro_liquido
      ? ((snap.lucro_liquido - snapAnt.lucro_liquido) / Math.abs(snapAnt.lucro_liquido)) * 100
      : null;
    const deltaVendas = snapAnt?.total_vendas
      ? ((snap.total_vendas - snapAnt.total_vendas) / snapAnt.total_vendas) * 100
      : null;

    res.json({
      periodo: inicio,
      receita_bruta:  snap.receita_bruta,
      lucro_liquido:  snap.lucro_liquido,
      margem_pct:     snap.margem_pct,
      total_vendas:   snap.total_vendas,
      ticket_medio:   snap.ticket_medio,
      mrr:            snap.mrr,
      compradores_unicos: compradoresUnicos.size,
      delta_lucro_pct:    deltaLucro,
      delta_vendas_pct:   deltaVendas,
      produto_top:        (snap.por_produto    || [])[0] || null,
      plataforma_top:     (snap.por_plataforma || [])[0] || null,
      melhor_dia:         melhorDia,
      hora_pico:          horaPico,
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// POST /api/negocios/insights/gerar — { phone } — força regeneração agora
router.post('/insights/gerar', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    if (!exigirNegocios(user)) return res.status(403).json({ erro: 'Disponível no plano Platinum.' });

    const insights = await gerarInsights(user.id, user.grupo_ativo);
    res.json({ ok: true, gerados: insights.length, insights });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// CONCILIAÇÃO
// ─────────────────────────────────────────────────────────────────

router.get('/conciliacao/sugerir/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    const sugestoes = await sugerirConciliacao(user.id, user.grupo_ativo);

    // Hidrata cada par com dados pra UI (nomes, valores, datas)
    const hidratado = [];
    for (const s of sugestoes) {
      const [{ data: ev }, { data: tr }] = await Promise.all([
        supabase.from('eventos_financeiros')
          .select('id, plataforma, produto_nome, comprador_nome, valor_liquido, data_evento')
          .eq('id', s.evento_id).maybeSingle(),
        supabase.from('transacoes')
          .select('id, descricao, observacao, valor, data, carteira_nome')
          .eq('id', s.transacao_id).maybeSingle(),
      ]);
      if (ev && tr) hidratado.push({ ...s, evento: ev, transacao: tr });
    }
    res.json(hidratado);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// GET /api/negocios/conciliacao/conciliadas/:phone — já conciliados
router.get('/conciliacao/conciliadas/:phone', auth, async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const { data, error } = await supabase
      .from('conciliacao_negocio')
      .select(`
        id, match_tipo, confianca, conciliado_em,
        evento:eventos_financeiros (id, plataforma, produto_nome, comprador_nome, valor_liquido, data_evento),
        transacao:transacoes (id, descricao, observacao, valor, data, carteira_nome)
      `)
      // ⚠️ AQUI O ESCOPO CONTINUA POR `user_id`, DE PROPÓSITO — é a única
      // rota da aba que NÃO virou por empresa. A conciliação casa evento do
      // negócio com `transacoes`, que é o extrato PESSOAL de quem conciliou.
      // Abrir por empresa entregaria a conta bancária pessoal do dono ao
      // funcionário do financeiro, que é exatamente o motivo de a equipe de
      // empresa não reusar o grupo pessoal (ver o cabeçalho da 173).
      .eq('user_id', user.id)
      .order('conciliado_em', { ascending: false })
      .limit(50);
    if (error) throw error;
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// DELETE /api/negocios/conciliacao/:id — desfaz conciliação
router.delete('/conciliacao/:id', auth, async (req, res) => {
  try {
    // ⚠️ Também apagava por id sem dono. Aqui a checagem é por `user_id` (e
    // não por empresa) pelo mesmo motivo do GET acima: a conciliação é do
    // extrato pessoal de quem a fez.
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });

    const { data: row } = await supabase
      .from('conciliacao_negocio').select('evento_id, user_id').eq('id', req.params.id).maybeSingle();
    if (!row || row.user_id !== user.id) {
      return res.status(404).json({ erro: 'Conciliação não encontrada.' });
    }
    await supabase.from('conciliacao_negocio').delete().eq('id', req.params.id);
    await supabase.from('eventos_financeiros')
      .update({ conciliado: false, transacao_id: null })
      .eq('id', row.evento_id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

router.post('/conciliacao', auth, async (req, res) => {
  try {
    const { phone, evento_id, transacao_id, match_tipo } = req.body;
    const user = await getUser(req);
    if (!user?.grupo_ativo) return res.status(404).json({ erro: 'Usuário não encontrado.' });
    await supabase.from('conciliacao_negocio').insert({
      user_id: user.id, evento_id, transacao_id, match_tipo: match_tipo || 'manual',
    });
    await supabase.from('eventos_financeiros')
      .update({ conciliado: true, transacao_id })
      .eq('id', evento_id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// Util
// ─────────────────────────────────────────────────────────────────

function gerarSecret() {
  return Array.from({ length: 32 }, () =>
    Math.floor(Math.random() * 16).toString(16)
  ).join('');
}

module.exports = router;
