const express  = require('express');
const { limparInvisiveis } = require('../services/textoEntrada');
const router   = express.Router();
const supabase = require('../db/supabase');
const { semAcesso } = require('../config/planos');
const { enviarTexto, enviarMenu, enviarLink, enviarBotaoLink, enviarImagem } = require('../services/mensageiro');
const { responderFaq } = require('../services/faq');
const { emRecuperacao, RECUPERACAO_TEXT, linkRecuperacao } = require('../services/recuperacaoPagamento');
const { emRecuperacaoCadastro, respostaRecuperacaoCadastro, notaIaRecuperacaoCadastro } = require('../services/recuperacaoSignup');
const APP_URL_WH = process.env.NEXT_PUBLIC_APP_URL || 'https://forsora.com';
const SORA_CAPA = process.env.SORA_CAPA_URL || `${APP_URL_WH}/sora-capa.png`;
const { interpretarMensagem, classificarIntencao } = require('../services/ia');
const { transcreverAudio }        = require('../services/whisper');
const { lerNotaFiscal }           = require('../services/ocr');
const { analisarFotoComida }      = require('../services/nutricao');
const { interpretarRapido }       = require('../handlers/interpretador');
const { buscarPendente }          = require('../services/pendentes');
const { resolverPendente }        = require('../handlers/pendentes');
const { salvarArquivoDrive, buscarArquivosDrive, urlAssinada, intentoBuscaArquivo } = require('../services/drive');

// Verifica acesso ao Grow BASE (hábitos, tarefas, bem-estar, lista de compras,
// agenda). Modelo novo: TODOS os planos têm o Grow base. Saúde/Estudos/Casa-
// avançada são Premium+ e ficam gated dentro do handler (temGrowPremium).
function temAcessoGrow(user) {
  if (!user) return false;
  if (['basico', 'premium', 'platinum'].includes(user.plano)) return true;
  if (['grow_basico', 'grow_premium'].includes(user.plano_grow)) return true;
  if (user.plano_grow === 'trial' && user.grow_trial_fim && new Date(user.grow_trial_fim) > new Date()) return true;
  return false;
}

// Textos fixos
const HELP_TEXT = `💬 *Sora — comandos principais*

_Fala em texto ou áudio, em linguagem natural_ 😉

💸 *Lançar*
• "gastei 50 no mercado"
• "recebi 3500 de salário"
• "apagar último"

🏦 *Contas & cartões*
• "saldo"  ·  "fatura nubank"
• "pagar fatura nubank"
• "transferir 200 do nubank pro inter"

📊 *Resumo & metas*
• "resumo"  ·  "analisar"
• "limite 2000"  ·  "minhas dívidas"

📅 *Agenda*
• "marca dentista terça 15h"
• "tenho reunião amanhã às 19, me lembra?"

🌱 *Sora Grow*
• "grow hábitos"  ·  "grow tarefas"
• "comi 2 ovos e café" → registra a refeição
• "grow" → menu completo do Grow

🌐 "painel" → abrir o app

━━━━━━━━━━━━━━━━
✨ *Quer ver TODOS os comandos?*
Acesse a aba *Comandos* no app 👉
www.forsora.com/central-sora`;

// ⚠️ O `WELCOME_TEXT` daqui foi REMOVIDO junto com o cadastro por WhatsApp
// (ver o bloco "número que a Sora não conhece" mais abaixo): ele só era usado
// para saudar a conta que aquele fluxo criava, e essa conta nascia sem e-mail
// — ninguém conseguia logar nela.
//
// As boas-vindas de verdade vivem em `services/welcome.js`, disparadas quando
// a pessoa VINCULA o WhatsApp a uma conta que já existe.

// ── PRÉ-VENDA: lead (sem plano pago) perguntando sobre testar/comprar/preço ──
// Local-first (sem IA): responde como vendedora — demo ao vivo no site + planos
// + cadastro. Antes disso, a Sora caía na "conversa" genérica da IA (papo de
// e-commerce sem contexto), perdendo o lead no momento mais quente do funil.
function pareceVenda(msg) {
  const t = (msg || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return /\b(testar|teste|experimentar|demonstrac|demo|antes de comprar|quero comprar|vou comprar|como (comprar|assinar|funciona|contrat)|assinar|assinatura|contratar|adquirir|preco|precos|quanto custa|qual o valor|mensalidade|mensalidades|plano|planos|e gratis|gratis|gratuit|trial|periodo de teste|vale a pena|o que (voce|vc) faz|o que e a sora|pra que serve|como (voce|vc) funciona)\b/.test(t);
}

const VENDAS_TEXT = (nome) => `${nome ? `Oi, ${nome}! ` : 'Oi! '}Que bom que você quer conhecer a Sora antes de assinar 💚

Eu sou sua *assistente financeira no WhatsApp*: você me fala em texto ou áudio — tipo *"gastei 50 no mercado"* ou *"recebi 3000 de salário"* — e eu organizo tudo sozinha: gastos, contas, cartões, metas e relatórios. 📊

🎬 *Quer me ver funcionando agora, de graça?*
Tem uma demonstração ao vivo no site (o *Test Drive*) — você digita e vê na hora como eu respondo, sem compromisso:
👉 forsora.com

💚 *Planos a partir de R$ 19,90/mês* — sem fidelidade, cancela quando quiser:
👉 forsora.com/planos

Pode me perguntar o que quiser sobre os planos ou sobre o que eu faço! 😉`;

// Mostrado quando um lead (sem plano) tenta USAR uma função (lançar, saldo…).
const PAYWALL_TEXT = `🔒 Pra organizar suas finanças comigo de verdade — lançar gastos, ver saldo, metas, relatórios — você precisa de um plano ativo.

🎬 Mas pode me ver funcionando agora, de graça, na demo ao vivo: 👉 forsora.com
💚 Planos a partir de *R$ 19,90/mês*, sem fidelidade: 👉 forsora.com/planos

Qualquer dúvida sobre os planos, é só perguntar! 😉`;

// Suporte humano — usado quando o usuário pede ajuda, relata bug ou a Sora
// não entende a mensagem.
const SUPORTE_TEXT = `Quer falar com a gente? Tô aqui pra ajudar 💚

Pra dúvidas, problemas ou pra relatar um bug, é só chamar o nosso suporte:

📧 *E-mail:* contato@forsora.com

Manda o que aconteceu com o máximo de detalhes que o time te responde rapidinho! 🙌`;

// Cancelamento — orienta a cancelar pela Stripe (portal seguro), de forma
// gentil e fácil de seguir.
const CANCELAR_TEXT = `Poxa, que pena que você quer cancelar 😢 Mas fica tranquilo: você mesmo faz em menos de 1 minutinho, na hora que quiser.

A sua assinatura é cuidada pela *Stripe* (nosso sistema de pagamento seguro). Pra cancelar:

1️⃣ Acesse *forsora.com* e entre na sua conta
2️⃣ Vá em *Configurações → Plano e Cobrança*
3️⃣ Toque em *Gerenciar assinatura* (abre o portal da Stripe)
4️⃣ Escolha *Cancelar plano* e confirme

Pronto! ✅ Você continua com acesso até o fim do período que já pagou e não recebe mais nenhuma cobrança.

Se tiver qualquer dificuldade, é só chamar o suporte: 📧 contato@forsora.com`;

// Normaliza telefone (remove tudo que não é dígito)
const norm = (p) => p ? p.replace(/\D/g, '') : p;

// Formata a resposta da análise de foto de comida (macros).
function formatarMacrosFoto(r) {
  const t = r.totais;
  const lista = r.itens.map(i => `• ${i.nome}${i.gramas ? ` (~${i.gramas}g)` : ''}`).join('\n');
  const conf = r.confianca === 'alta' ? 'alta' : r.confianca === 'baixa' ? 'baixa' : 'média';
  return [
    '🍽️ *Análise da sua refeição*',
    '',
    'Identifiquei:',
    lista,
    '',
    '📊 *Totais estimados:*',
    `🔥 ${t.calorias} kcal`,
    `🥩 Proteínas: ${t.proteinas_g} g`,
    `🍞 Carboidratos: ${t.carboidratos_g} g`,
    `🧈 Gorduras: ${t.gorduras_g} g`,
    '',
    `_Estimativa pela foto (confiança ${conf}) — valores aproximados._`,
  ].join('\n');
}

// Retorna variantes do número para busca:
// Z-API envia sem o 9º dígito (12 dígitos) mas usuários podem cadastrar
// com ele (13 dígitos). Tenta os dois formatos.
function variantesPhone(phone) {
  const variantes = [phone];
  // 55 + DDD(2) + 9 + número(8) = 13 → remove o 9 → 12
  if (phone.length === 13 && phone.startsWith('55')) {
    variantes.push(phone.slice(0, 4) + phone.slice(5)); // remove posição 4 (o '9')
  }
  // 55 + DDD(2) + número(8) = 12 → adiciona 9 → 13
  if (phone.length === 12 && phone.startsWith('55')) {
    variantes.push(phone.slice(0, 4) + '9' + phone.slice(4));
  }
  return variantes;
}

// Busca ou cria usuário + grupo
async function obterContexto(phone) {
  const { data: user } = await supabase
    .from('users')
    .select('*, grupos!fk_users_grupo_ativo(*)')
    .eq('phone', phone)
    .single();
  return user;
}


// ─── WEBHOOK PRINCIPAL ────────────────────────────────────────────
router.post('/', async (req, res) => {
  let { phone, text, listResponseMessage, audio, image, document, fromMe } = req.body;
  phone = norm(phone);
  res.sendStatus(200); // responde imediatamente ao Z-API

  if (fromMe) return; // ignora mensagens enviadas pelo próprio bot

  let mensagem = text?.message || listResponseMessage?.title;

  // Ignora mensagens de teste injetadas pela Z-API em contas trial
  if (mensagem && (
    mensagem.includes('MENSAGEM DE TESTE') ||
    mensagem.includes('CONTA EM TRIAL') ||
    mensagem.includes('FAVOR DESCONSIDERAR') ||
    mensagem.includes('Corpo da mensagem enviada')
  )) return;

  // --- ÁUDIO ---
  if (audio?.audioUrl) {
    try {
      // Dica de vocabulário: nomes das contas do usuário → transcrição mais
      // precisa ("Nubank Crédito" em vez de "no banco de crédito").
      let vocab = '';
      try {
        const { data: u } = await supabase.from('users').select('grupo_ativo').eq('phone', phone).maybeSingle();
        if (u?.grupo_ativo) {
          const { data: ws } = await supabase.from('wallets').select('nome').eq('grupo_id', u.grupo_ativo);
          vocab = (ws || []).map(w => w.nome).filter(Boolean).join(', ');
        }
      } catch {}
      mensagem = await transcreverAudio(audio.audioUrl, phone, vocab);
      // Pressão é dado de saúde: o texto não vai pro log.
      console.log(`🎤 Áudio transcrito [${phone}]: "${/press[aã]o/i.test(mensagem) ? '(omitido)' : mensagem}"`);
    } catch {
      await enviarTexto(phone, '🎤 Não consegui entender o áudio. Pode repetir?');
      return;
    }
  }

  // --- IMAGEM (nota fiscal / comprovante) ---
  // Só guarda a URL aqui; o OCR roda depois de carregar o usuário (pra
  // checar plano e ter o contexto do grupo).
  const imageUrl = image?.url || image?.imageUrl || null;
  // Legenda da foto (pra rotear: comida → macros, vs nota fiscal → OCR, vs Drive).
  const legendaImg = String(image?.caption || mensagem || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  if (imageUrl) mensagem = '__imagem__'; // placeholder pra passar a validação abaixo

  // --- DOCUMENTO (Drive) --- Z-API manda campos variados; normalizamos aqui.
  const docInfo = document ? {
    url:      document.documentUrl || document.fileUrl || document.url || null,
    fileName: document.fileName || document.title || document.caption || 'arquivo',
    mimeType: document.mimeType || document.mime || null,
    caption:  document.caption || text?.message || '',
  } : null;
  if (docInfo?.url) mensagem = '__documento__'; // placeholder pra passar a validação

  await processarMensagem({ phone, mensagem, imageUrl, legendaImg, docInfo });
});

// ── Núcleo de processamento — COMPARTILHADO entre /webhook (Z-API) e
// /webhook/meta (Cloud API). Recebe a mensagem já normalizada pelo provedor
// (texto / áudio transcrito / URL de imagem) e roda toda a lógica da Sora.
// Envia via mensageiro — o flag WHATSAPP_PROVIDER decide Z-API ou Meta.
// Captura do último erro de processamento (diagnóstico via /webhook/meta/diag).
let lastProcessError = null;
const getLastProcessError = () => lastProcessError;
let lastTrace = [];
const getLastTrace = () => lastTrace;

async function processarMensagem({ phone, mensagem, imageUrl, legendaImg, docInfo }) {
  // Caracteres invisíveis de formatação (marca de rastreio em link do wa.me,
  // texto colado) quebravam o leitor local — ver services/textoEntrada.js.
  mensagem = limparInvisiveis(mensagem);
  legendaImg = limparInvisiveis(legendaImg);
  if (!mensagem || !phone) return;
  const TR = (x) => lastTrace.push(`${x} @${new Date().toISOString().slice(11,19)}`);
  lastTrace = [`in "${String(mensagem).slice(0, 25)}"`];

  try {
    // ── 1. Busca usuário (tenta com e sem o 9º dígito brasileiro) ──
    let user = null;
    for (const variante of variantesPhone(phone)) {
      const { data } = await supabase
        .from('users').select('*').eq('phone', variante).maybeSingle();
      if (data) { user = data; break; }
    }

    // ── Número que a Sora não conhece ────────────────────────────
    //
    // ⚠️ AQUI HAVIA UM LOOP INFINITO, e ele castigava justamente quem PAGOU.
    //
    // O código pedia o nome ("Qual é o seu nome para começarmos?") e, se a
    // resposta não parecesse um nome, pedia de novo. Para sempre. Caso real
    // (ago/2026): um cliente do Kit escreveu pedindo ajuda e ficou preso nessa
    // pergunta — ele nunca ia "sair" dela, porque não era isso que ele queria.
    //
    // A causa é estrutural: a trava do Kit lá embaixo testa `user.plano`, mas
    // ela só roda DEPOIS de achar o usuário PELO TELEFONE. E o Kit é
    // justamente o plano que não vincula WhatsApp (o onboarding dele esconde
    // esse passo de propósito) — então `phone` é NULL, ele nunca é encontrado,
    // e a trava do Kit jamais é alcançada. Medido: 4 pagantes sem telefone
    // vinculado hoje (3 Kit + 1 Platinum).
    //
    // ⚠️ E O RAMO DE CRIAR CONTA ERA PIOR AINDA. Se a pessoa respondesse um
    // nome, ele inseria uma linha NOVA em `users` só com `{ phone, name }` —
    // sem e-mail, ou seja, uma conta em que ninguém consegue LOGAR, separada
    // da conta paga dela. O cliente do Kit ficaria com o produto numa conta e
    // a conversa em outra. Medido: 0 contas assim na base — o loop, por
    // acidente, impediu o estrago. Removido junto.
    //
    // O que fica no lugar: UMA resposta útil, que cobre os dois motivos reais
    // de um número não ser reconhecido, em vez de uma pergunta que não leva a
    // lugar nenhum.
    if (!user) {
      // Lead chegando com intenção de testar/comprar/preço → pitch direto.
      if (pareceVenda(mensagem)) {
        await enviarTexto(phone, VENDAS_TEXT(null));
        console.log(`💚 [${phone}] pré-venda (número novo): "${mensagem}"`);
        return;
      }
      console.log(`❓ [${phone}] número não reconhecido: "${String(mensagem).slice(0, 40)}"`);
      await enviarBotaoLink(phone, {
        message:
          '👋 Oi! Não encontrei nenhuma conta da Sora com este número.\n\n'
          + 'Dois motivos costumam explicar isso:\n\n'
          + '1️⃣ *Você já assina, mas ainda não vinculou o WhatsApp.* '
          + 'É rápido: entre no painel em *Configurações → WhatsApp* e vincule este número. '
          + 'Depois disso eu te reconheço aqui na hora.\n\n'
          + '2️⃣ *Você tem o Kit.* Ele organiza tudo pelo *painel* — o atendimento por '
          + 'WhatsApp faz parte do plano Completo.\n\n'
          + 'Ainda não tem conta? Dá pra me ver funcionando de graça no site 💚',
        label: 'Abrir o painel',
        url: `${APP_URL_WH}/configuracoes`,
      });
      return;
    }

    // ── 2. Garante que o usuário tem grupo ativo ──────────────────
    if (!user.grupo_ativo) {
      // "Tente novamente" nunca resolvia: sem grupo, a próxima mensagem falha igual.
      const { garantirGrupoAtivo } = require('../services/grupoDoUsuario');
      const { grupoId: recuperado, criado } = await garantirGrupoAtivo(user).catch(() => ({ grupoId: null }));
      if (!recuperado) {
        await enviarTexto(phone, '⚠️ Erro ao carregar seu perfil. Tente novamente em alguns minutos.');
        return;
      }
      user.grupo_ativo = recuperado;
      if (criado) user.wallet_padrao_id = null;
    }
    const grupoId = user.grupo_ativo;

    // ── 2.1. PLANOS SEM WHATSAPP: Kit (vitalício) e Grátis (modo manual).
    //
    // Os dois organizam pelo PAINEL; o zap é do plano pago recorrente. A
    // resposta difere porque o caminho de saída é outro: o Kit já pagou e
    // faz upgrade direto no checkout; o grátis nunca pagou e vai pra /planos.
    //
    // ⚠️ O Kit vai pro `?tier=upgrade`, NÃO pra landing /kit. A landing abre
    // `?tier=completa`, e a conta Kit pagava R$ 97 em vez da diferença de R$ 50.
    // `rec=1`: a conta já existe — deslogado, o checkout manda pro login e volta.
    //
    // ⚠️ ESTE É O ÚNICO PONTO QUE SEGURA O WHATSAPP. Tudo abaixo daqui —
    // interpretador, FAQ, Grow, agentes, Watson — já assume usuário com
    // direito. Plano novo sem zap tem de entrar AQUI.
    const SEM_WHATSAPP = { kit: `${APP_URL_WH}/checkout-vitalicio?tier=upgrade&rec=1`, gratis: `${APP_URL_WH}/planos` };
    if (SEM_WHATSAPP[user.plano]) {
      const ehKit = user.plano === 'kit';
      await enviarBotaoLink(phone, {
        message: ehKit
          ? '🔒 *Usar a Sora pelo WhatsApp é do plano Completo!*\n\n'
            + 'No seu *Kit* você organiza tudo pelo painel 💚 Pra lançar por aqui — texto, áudio e até foto da nota — e desbloquear Open Finance, painel do casal e o Sora Grow, é só fazer o upgrade:'
          : '🔒 *Lançar pelo WhatsApp é dos planos pagos!*\n\n'
            + 'No *modo manual* você organiza tudo pelo painel, de graça 💚 Pra mandar "gastei 50 no mercado" por aqui — em texto, áudio ou foto da nota — e ainda destravar Open Finance, Agenda e os Agentes, escolha um plano:',
        label: ehKit ? 'Fazer upgrade' : 'Ver os planos',
        url: SEM_WHATSAPP[user.plano],
      });
      return;
    }

    // ── 2.4. PRÉ-VENDA: lead sem plano pago perguntando sobre testar/comprar/
    // preço/planos → responde como vendedora (local-first), em vez de cair na
    // "conversa" genérica da IA. Não intercepta quem já é assinante.
    if (!temAcessoGrow(user) && pareceVenda(mensagem)) {
      // Lead que já tem conta (pagamento falhou OU cadastro não finalizado) →
      // CTA pro login + cupom, em vez do pitch de criar conta.
      const txtVenda = emRecuperacao(user)        ? RECUPERACAO_TEXT(user.name, linkRecuperacao(user.vitalicio_intent, 'SORA15'))
                     : emRecuperacaoCadastro(user) ? respostaRecuperacaoCadastro(user)
                     : VENDAS_TEXT(user.name);
      await enviarTexto(phone, txtVenda);
      console.log(`💚 [${phone}] ${emRecuperacao(user) || emRecuperacaoCadastro(user) ? 'recuperação' : 'pré-venda'} (lead sem plano): "${mensagem}"`);
      return;
    }

    // Pressão arterial (frase estrita): ANTES da pergunta pendente, senão "minha
    // pressão tá 12/8" vira resposta de "qual o valor?". E antes da IA: dado íntimo.
    if (!imageUrl && !docInfo && await require('../handlers/saudeDiario').capturaPressao(mensagem, { phone, user })) return;

    // ── 2.5. Verifica se há pendente aguardando resposta ──────────
    // Se a última interação foi uma pergunta da Sora (ex.: "de qual conta?"),
    // tenta resolver com a mensagem atual antes de interpretar como nova ação.
    // ⚠️ SEM PLANO NÃO RESPONDE PENDENTE: "sim" a um lembrete antigo lançava e dava
    // baixa antes da trava 3.5, que só olha a ação interpretada lá embaixo.
    const semPlano = semAcesso(user);
    const pendente = semPlano ? null : await buscarPendente(user.id);
    if (pendente) {
      const resolvido = await resolverPendente(pendente, mensagem, {
        phone, grupoId, user,
      });
      if (resolvido) return; // consumiu a mensagem
    }

    // ── 2.55. CONSULTOR (IA): "sim"/"não" a uma proposta dele, ou "desfazer"
    // logo depois de uma mudança dele. Sem proposta aberta → segue o fluxo.
    if (!semPlano && !imageUrl && !docInfo) {
      try { if (await require('../handlers/consultorWhatsapp').respostaCurta(mensagem, { phone, user })) return; }
      catch (e) { console.error('consultor (resposta curta):', e.message); }
    }

    // ── 2.6. DRIVE — guardar arquivo pelo WhatsApp ────────────────
    // Documento sempre vai pro Drive; imagem só quando a legenda pede pra
    // guardar/salvar/arquivar (senão segue pro OCR de nota/comida abaixo).
    const querSalvarDrive = /\b(salv|guard|arquiv|drive)\w*|\bpasta\b/.test(legendaImg || '');
    if (docInfo?.url || (imageUrl && querSalvarDrive)) {
      if (!['premium', 'platinum'].includes(user.plano)) {
        await enviarBotaoLink(phone, {
          message: `📁 *Guardar arquivos no Drive* — mandar documento/foto pra Sora salvar e organizar — é do plano *Premium*.\n\nFaça o upgrade e mande seus documentos direto por aqui 💚`,
          label: 'Ver os planos',
          url: `${APP_URL_WH}/planos`,
        });
        return;
      }
      await enviarTexto(phone, '📎 Guardando no seu Drive...');
      const rDrive = await salvarArquivoDrive({
        userId:   user.id,
        fileUrl:  docInfo?.url || imageUrl,
        fileName: docInfo?.fileName || `foto-${Date.now()}.jpg`,
        mimeType: docInfo?.mimeType || (imageUrl ? 'image/jpeg' : null),
        caption:  docInfo?.caption || legendaImg || '',
      });
      if (!rDrive.ok) {
        console.error(`📁 Drive falhou [${phone}]:`, rDrive.erro, rDrive.detalhe || '');
        await enviarTexto(phone, rDrive.erro === 'grande'
          ? '😕 Esse arquivo é grande demais pra guardar por aqui (máx. 25 MB). Pelo painel dá pra enviar arquivos de até 50 MB: https://www.forsora.com/grow/dados'
          : rDrive.erro === 'cheio'
            ? `😕 ${rDrive.mensagem} Dá pra apagar arquivos ou aumentar o espaço no Drive do painel: https://www.forsora.com/grow/dados`
            : '😕 Não consegui guardar esse arquivo agora. Tenta de novo em instantes.');
        return;
      }
      await enviarBotaoLink(phone, {
        message: `✅ Salvei na pasta 📁 *${rDrive.pasta}*!\n\n_${rDrive.arquivo}_ já está no seu Drive.`,
        label: 'Abrir Drive',
        url: `${APP_URL_WH}/grow/dados`,
      });
      return;
    }

    // ── 2.6b. DRIVE — buscar arquivo por linguagem natural ────────
    if (!imageUrl && !docInfo && ['premium', 'platinum'].includes(user.plano)) {
      const termoBusca = intentoBuscaArquivo(mensagem);
      if (termoBusca) {
        const achados = await buscarArquivosDrive(user.id, termoBusca);
        if (achados.length) {
          await enviarTexto(phone, achados.length === 1 ? '🔎 Achei no seu Drive 👇' : `🔎 Achei ${achados.length} arquivos no seu Drive 👇`);
          for (const a of achados) {
            const url = await urlAssinada(a.arquivo_url);
            if (url) await enviarLink(phone, { message: `📎 ${a.arquivo_nome}`, linkUrl: url, title: a.arquivo_nome, linkDescription: a.titulo || 'Abrir arquivo' });
          }
          return;
        }
        await enviarTexto(phone, `🔎 Não achei nenhum arquivo assim no seu Drive. Dá uma olhada em ${APP_URL_WH}/grow/dados`);
        return;
      }
    }

    // ── 2.7. IMAGEM (nota fiscal / comprovante) ───────────────────
    let data = null;
    if (imageUrl) {
      if (!['premium', 'platinum'].includes(user.plano)) {
        await enviarTexto(phone, '🚫 Ler fotos (notas fiscais e fotos de comida) é exclusivo dos planos Premium e Platinum.');
        return;
      }
      // Foto de COMIDA (legenda com macros/calorias/comida…) → análise nutricional.
      const querMacros = /\b(macro|macros|caloria|calorias|kcal|nutri\w*|proteina|carboidrato|gordura|comida|refei\w*|prato|calcula)\b/.test(legendaImg);
      if (querMacros) {
        await enviarTexto(phone, '🍽️ Analisando sua refeição...');
        const r = await analisarFotoComida(imageUrl);
        if (!r.comida) {
          await enviarTexto(phone, r.erro
            ? '😕 Não consegui analisar agora. Tenta de novo em instantes.'
            : '🍽️ Não reconheci comida nessa foto. Manda uma foto mais nítida do prato (com a legenda *macros*).');
          return;
        }
        await enviarTexto(phone, formatarMacrosFoto(r));
        return;
      }
      await enviarTexto(phone, '🔍 Analisando a imagem...');
      const ocr = await lerNotaFiscal(imageUrl);
      if (!ocr || ocr.acao === 'erro_ocr' || !ocr.valor) {
        await enviarTexto(phone, '📷 Não consegui ler os dados dessa imagem. Tente uma foto mais nítida da nota/comprovante, ou registre por texto (ex: "gastei 50 no mercado").');
        return;
      }
      data = ocr; // { acao: 'salvar', tipo, valor, categoria, observacao }
      // Legenda "convênio, vence dia 10" → conta a pagar (services/pagarDepois.js).
      if (legendaImg) data.legendaPrazo = legendaImg;
      // Usa o nome do estabelecimento como contexto pra refinar categoria
      // (ex: nota da "Shein" → subcategoria Shein no handler de transações)
      if (ocr.observacao) mensagem = ocr.observacao;
    }

    // ── 3. Interpreta a mensagem ──────────────────────────────────
    // Marcador EXPLÍCITO de tarefa ("tarefa: X", "tarefa X", "todo: X") vence
    // o interpretador de finanças ANTES dele rodar. Bug real: "Tarefa
    // melhorar sistema de gastos fixos... do painel" era sequestrado pelo
    // detector de "gastos" do interpretarRapido (achava "do painel" como
    // preposição+termo e respondia "Nenhum gasto encontrado para 'painel'")
    // porque o interpretador de finanças roda PRIMEIRO e, se achar qualquer
    // ação, o Grow nem chega a ser chamado. Ninguém começa um lançamento
    // financeiro com a palavra "tarefa" — risco de colisão é zero.
    if (!data && temAcessoGrow(user) && require('../handlers/grow').temMarcadorTarefaExplicito(mensagem)) {
      const ctxG = { phone, grupoId: user.grupo_ativo, user, mensagem };
      if (await require('../handlers/grow').capturaRapida(mensagem, ctxG)) return;
    }
    // Ciclo menstrual e sintomas (frases estritas): ANTES do interpretador, da IA
    // e de qualquer log da mensagem — é dado íntimo (handlers/saudeDiario.js).
    if (!data && temAcessoGrow(user) && await require('../handlers/saudeDiario')(mensagem, { phone, user })) return;
    // Despensa ("usei 2 pastas de dente"): antes das finanças, mas só atende o
    // que a pessoa tem na despensa; o resto segue como antes (handlers/despensa.js).
    if (!data) {
      try { if (await require('../handlers/despensa')(mensagem, { phone, user })) return; }
      catch (e) { console.error('despensa:', e.message); }
    }
    if (!data) data = interpretarRapido(mensagem); // tenta regex primeiro (grátis)
    TR(`rapido:${data?.acao || 'NULL'}`);

    // Venda do negócio (local-first, sem IA): "vendi 3 bolos por 90 pra dona
    // Maria" → venda + caixa + baixa no estoque. Roda ANTES do Grow porque
    // "vendi" nunca é tarefa nem nota.
    // ⚠️ Só dispara pra quem tem empresa FÍSICA/HÍBRIDA cadastrada: em conta
    // pessoal "vendi meu celular por 500" é RECEITA, e interceptar isso
    // quebraria o fluxo de finanças pessoais.
    if (!data && !semPlano) {
      try {
        if (await require('../handlers/vendaNegocio').capturaVenda(mensagem, { phone, user })) return;
      } catch (e) { console.error('venda negócio:', e.message); }
    }

    // ORÁCULO (local-first, sem IA): "posso comprar um celular em 10x de 500?"
    // → cruza caixa, renda, contas fixas, dívidas, fatura e limite e responde
    // se cabe. Roda antes do Grow e do FAQ porque a frase é inconfundível.
    // ⚠️ O gatilho exige PERMISSÃO + verbo de compra + VALOR (ver
    // services/compraTexto). "comprei um celular por 3000" é passado e está
    // barrado lá: se essa frase caísse aqui, o LANÇAMENTO DO GASTO sumiria.
    if (!data) {
      try {
        if (await require('../handlers/oraculo').capturaOraculo(mensagem, { phone, user })) return;
      } catch (e) { console.error('oráculo:', e.message); }
    }

    // Quick-capture do Grow (local-first, sem IA): TAREFA e NOTA por linguagem
    // natural ("lembra de comprar as passagens", "anota que ...", "o que anotei
    // sobre ..."). Roda ANTES da Agenda; tarefa/nota só disparam SEM data (com
    // data é compromisso, tratado logo abaixo). Não intercepta Finanças (só roda
    // quando o interpretarRapido não achou ação).
    if (!data && temAcessoGrow(user)) {
      const ctxG = { phone, grupoId: user.grupo_ativo, user, mensagem };
      if (await require('../handlers/grow').capturaRapida(mensagem, ctxG)) return;
    }

    // Bíblia (local-first, sem IA): versículo do dia, "qual a leitura de hoje",
    // "terminei a leitura de hoje", "li João 3". Gatilhos EXCLUSIVOS (não colidem
    // com nota/tarefa/agenda/finanças). Roda antes da Agenda. Só Premium+.
    if (!data && temAcessoGrow(user)) {
      const ctxB = { phone, grupoId: user.grupo_ativo, user, mensagem };
      if (await require('../handlers/biblia').capturaBiblia(mensagem, ctxB)) return;
    }

    // Fast-path da AGENDA (determinístico, sem IA): criar ("marca X terça 15h",
    // "tenho reunião amanhã às 19, me lembra?") OU ajustar o lembrete do último
    // ("me lembra 1 dia antes"). Sem isso, a IA às vezes manda pra Finance/conversa.
    if (!data && temAcessoGrow(user) && require('../handlers/grow').pareceAgenda(mensagem)) {
      const ctx = { phone, grupoId: user.grupo_ativo, user, mensagem };
      await require('../handlers/grow')(mensagem, ctx);
      return;
    }

    // Fast-path do PESO ("peso 80", "peso 80 ontem", "peso 80 10/11"): o
    // formato é estrito, então não precisa esperar a IA classificar como Grow.
    // "novo hábito …" também vai direto.
    if (!data && temAcessoGrow(user) && (require('../services/pesoRegistro').lerComandoPeso(mensagem)
      || /^\s*(?:sora[,!.:\s]+)?(?:novo|criar|adicionar)\s+h[aá]bito\s+\S/i.test(mensagem))) {
      const ctx = { phone, grupoId: user.grupo_ativo, user, mensagem };
      await require('../handlers/grow')(mensagem, ctx);
      return;
    }

    // Detetive Watson: "tem alguma duplicada?" → investiga e lista, sem IA.
    // ANTES do FAQ porque "duplicada" é pedido de AÇÃO, não pergunta genérica.
    if (!data && !semPlano && user?.grupo_ativo) {
      const watson = require('../handlers/duplicadas');
      if (watson.ehPedidoDuplicadas(mensagem)) {
        try {
          if (await watson.responderDuplicadas(phone, user, mensagem)) {
            console.log(`🔍 [${phone}] Watson: duplicadas`);
            return;
          }
        } catch (e) { console.warn('[watson]', e.message); }   // cai pro fluxo normal
      }
    }

    // FAQ local-first: perguntas comuns (planos, painel, como funciona, suporte…)
    // respondidas na hora, sem IA. Só pega PERGUNTAS (gatilhos com "como/o que/…"),
    // nunca comandos/lançamentos. Vale pra lead também (informação é livre).
    if (!data) {
      const faqResp = responderFaq(mensagem);
      if (faqResp) {
        await enviarTexto(phone, faqResp);
        console.log(`💬 [${phone}] FAQ respondido`);
        return;
      }
    }

    // Se regex nao identificou, tenta classificar Finance vs Grow (usuarios com acesso ao Grow)
    // ⚠️ Frase com valor em dinheiro é gasto: vai direto pra IA de Finanças. Sem isso,
    // "compra na farmácia, 10 reais e 90, remédio pra pressão" virava item da lista de
    // compras (a classificação oscila). Ver services/valorNaFrase.js.
    if (!data && temAcessoGrow(user) && !require('../services/valorNaFrase').temValorEmDinheiro(mensagem)) {
      const intencao = await classificarIntencao(mensagem);
      console.log(`🧭 [${phone}] intencao classificada: ${intencao}`);
      if (intencao === 'grow') {
        const ctx = { phone, grupoId: user.grupo_ativo, user, mensagem };
        await require('../handlers/grow')(mensagem, ctx);
        return;
      }
    }

    if (!data) {
      TR('ia:call');
      console.log(`🤖 Chamando IA para: "${mensagem}"`);
      // Passa wallet_padrao_nome no contexto pra IA usar como default
      let walletPadraoNome = null;
      if (user?.wallet_padrao_id) {
        try {
          const { data: wp } = await supabase
            .from('wallets').select('nome').eq('id', user.wallet_padrao_id).single();
          walletPadraoNome = wp?.nome || null;
        } catch {}
      }
      const ctxIA = walletPadraoNome
        ? { resumo: `wallet_padrao_nome: ${walletPadraoNome}` }
        : {};
      // Lead sem plano: avisa a IA pra responder a dúvida no tom de venda.
      if (!temAcessoGrow(user)) {
        ctxIA.resumo = (ctxIA.resumo ? ctxIA.resumo + '\n' : '')
          + (emRecuperacao(user)
              ? 'OBS: este lead JÁ tem conta criada, mas o pagamento da assinatura falhou. Responda a dúvida de forma útil e SEMPRE convide a FINALIZAR a assinatura entrando em forsora.com/login (NÃO mande criar conta nova). Mencione que tem o cupom SORA15 = 15% de desconto, válido por 24h. Tom acolhedor e persuasivo.'
              : emRecuperacaoCadastro(user)
              ? notaIaRecuperacaoCadastro(user)
              : 'OBS: usuário ainda SEM plano ativo (lead). Responda a dúvida de forma útil e, se fizer sentido, convide a conhecer a demo e os planos em forsora.com.');
      }
      data = await interpretarMensagem(mensagem, ctxIA);
    }

    // Se a IA retornou uma acao do Grow, roteia direto
    // 'compra_parcelada' é do cartão (Finance), não confundir com compra_ do Grow
    if (data?.acao && /^(grow_|habito_|tarefa_|humor_|compra_(?!parcelada))/i.test(data.acao) && temAcessoGrow(user)) {
      const ctx = { phone, grupoId: user.grupo_ativo, user, mensagem };
      await require('../handlers/grow')(mensagem, ctx);
      return;
    }

    console.log(`📩 [${phone}] "${mensagem}" → ação: ${data?.acao}`);

    // ── 3.5. PAYWALL: lead sem plano pode TIRAR DÚVIDAS (conversa), mas não
    // USAR funções (lançar, saldo, etc.). Qualquer ação financeira é bloqueada
    // com convite de assinatura. 'ajuda'/'painel' também viram convite. ──────
    // 'suporte' e 'cancelar_plano' valem pra todo mundo (inclusive lead/inativo):
    // pedir ajuda ou querer cancelar não pode esbarrar no paywall.
    const ACOES_LIVRES = ['conversa', 'suporte', 'cancelar_plano', 'config_resumos'];
    if (!temAcessoGrow(user) && data?.acao && !ACOES_LIVRES.includes(data.acao)) {
      // Já tem conta (pagamento falhou ou cadastro não finalizado) → empurra
      // pro login + cupom em vez do paywall genérico de "crie sua conta".
      const txtBloqueio = emRecuperacao(user)        ? RECUPERACAO_TEXT(user.name, linkRecuperacao(user.vitalicio_intent, 'SORA15'))
                        : emRecuperacaoCadastro(user) ? respostaRecuperacaoCadastro(user)
                        : PAYWALL_TEXT;
      await enviarTexto(phone, txtBloqueio);
      console.log(`🔒 [${phone}] lead bloqueado na ação "${data.acao}"`);
      return;
    }

    // ── 4. Roteia para o handler correto ──────────────────────────
    const ctx = { phone, grupoId, user, mensagem };
    TR(`dispatch:${data?.acao}`);

    switch (data.acao) {

      case 'conversa': {
        // Consultor com IA (só liberado + com crédito + pergunta de verdade);
        // senão, a resposta de sempre.
        let atendeu = false;
        try { atendeu = await require('../handlers/consultorWhatsapp').conversar(mensagem, { phone, user, grupoId }); }
        catch (e) { console.error('consultor:', e.message); }
        if (!atendeu) await enviarTexto(phone, data.resposta);
        break;
      }

      case 'ajuda':
        await enviarMenu(phone, HELP_TEXT);
        break;

      case 'painel':
        await enviarBotaoLink(phone, {
          message: '🐳 *Seu painel da Sora*\n\nGráficos, saldos, metas e tudo organizado num lugar só.',
          label: 'Ver no painel',
          url: `${APP_URL_WH}/dashboard`,
        });
        break;

      case 'suporte':
        await enviarTexto(phone, SUPORTE_TEXT);
        break;

      case 'config_resumos':
        if (user?.id) {
          await supabase.from('users')
            .update({ resumo_semanal: data.valor, resumo_mensal: data.valor })
            .eq('id', user.id);
        }
        await enviarTexto(phone, data.valor
          ? '✅ Resumos *ativados*! Toda segunda eu te mando o resumo da semana e, no início do mês, o fechamento do mês anterior.'
          : '🔕 Resumos *desativados*. Não vou mais te mandar os resumos semanais/mensais. Quando quiser de volta, é só dizer *ativar resumos*.');
        break;

      case 'cancelar_plano':
        await enviarTexto(phone, CANCELAR_TEXT);
        break;

      // Transações
      case 'salvar':
      case 'apagar':
      case 'buscar':
      case 'resumo':
      case 'analisar':
        await require('../handlers/transacoes')(data, ctx);
        TR('handler:transacoes:done');
        break;

      // "altera a transacao ab12cd pra 50" (pedido de cliente: poder ALTERAR,
      // nao so excluir). A aritmetica do saldo e a MESMA do PUT do painel.
      case 'alterar_tx': {
        const { alterarTx } = require('../handlers/alterarTx');
        const { resolverCarteiraReal } = require('../handlers/transacoes');
        await alterarTx({
          phone, grupoId: user.grupo_ativo, data, resolverCarteiraReal,
        });
        break;
      }

      // "O que tenho pra pagar essa semana/hoje/esse mês?"
      case 'a_pagar':
        await require('../handlers/aPagar')(data, ctx);
        break;

      // "Quanto tenho a receber esse mês?" (espelho do a_pagar)
      case 'a_receber':
        await require('../handlers/aReceber')(data, ctx);
        break;

      // Contas bancárias + cartões de crédito
      case 'set_wallet':
      case 'set_cartao':
      case 'adicionar_saldo':
      case 'alterar_saldo':
      case 'ver_saldos':
      case 'gastos_carteiras':
      case 'transferir':
      case 'deletar_conta':
        await require('../handlers/wallets')(data, ctx);
        break;

      // Parcelas e fatura
      case 'compra_parcelada':
      case 'antecipar_parcela':
      case 'listar_parcelas':
      case 'set_fatura_dia':
      case 'pagar_fatura':
        await require('../handlers/parcelas')(data, ctx);
        break;

      // CONSULTAR a fatura de um cartão ("fatura do nubank de outubro").
      // Separado de `pagar_fatura` de propósito: aquilo é ação, isto é
      // leitura — e o valor sai da fonte única (`faturaVista`), não de soma
      // local, pra o zap nunca divergir do painel.
      case 'fatura_cartao': {
        // ⚠️ O MÊS É RESOLVIDO AQUI, NUNCA PELA IA. Quando a frase cai no
        // fallback de IA ela devolve só o nome do cartão: pedir a
        // competência a um LLM é aritmética de calendário, que foi
        // exatamente o que fez a Sora salvar consulta em 24/09 quando o
        // cliente disse 25/09 (ver a seção da Agenda no CLAUDE.md).
        // competenciaPedida é determinística e lê o texto original.
        const { competenciaPedida } = require('../handlers/interpretador');
        const comp = data.competencia || competenciaPedida(mensagem);
        await require('../handlers/faturaCartao')({ ...data, competencia: comp }, ctx);
        break;
      }

      // Limites e metas de gastos
      case 'set_limite':
      case 'set_meta':
      case 'meus_limites':
        await require('../handlers/limites')(data, ctx);
        break;

      // Recorrências e lembretes
      case 'set_recorrente':
      case 'cancelar_recorrencia':
      case 'listar_recorrencias':
      case 'criar_lembrete':
      case 'confirmar_previsto':
        await require('../handlers/recorrencias')(data, ctx);
        break;

      // Grupos
      case 'criar_grupo':
      case 'convidar_grupo':
      case 'entrar_grupo':
      case 'meus_grupos':
      case 'trocar_grupo':
      case 'listar_membros':
      case 'remover_membro':
        await require('../handlers/grupos')(data, ctx);
        break;

      // Dívidas
      case 'criar_divida':
      case 'listar_dividas':
      case 'pagar_divida':
      case 'quitar_divida':
      case 'cancelar_lembrete_divida':
      case 'ativar_lembrete_divida':
        await require('../handlers/dividas')(data, ctx);
        break;

      // Metas financeiras (poupança)
      case 'aporte_meta':
        await require('../handlers/metas')(data, ctx);
        break;

      // Investimentos
      case 'criar_investimento':
      case 'listar_investimentos':
      case 'registrar_aporte':
      case 'listar_aportes':
      case 'criar_meta':
      case 'listar_metas':
      case 'progresso_meta':
      case 'sugerir_alocacao':
      case 'gerar_dicas':
      case 'ver_dividendos':
        await require('../handlers/investimentos')(data, ctx);
        break;

      default:
        await enviarTexto(phone, 'Não entendi. Digite *ajuda* para ver os comandos disponíveis.');
    }

  } catch (err) {
    TR(`CATCH:${err.message}`);
    lastProcessError = {
      message: err.message,
      stack: String(err.stack || '').split('\n').slice(0, 5).join(' | '),
      em: new Date().toISOString(),
    };
    console.error('❌ Erro no webhook:', err.message);
    await enviarTexto(phone, '⚠️ Ocorreu um erro interno. Tente novamente.');
  }
}

module.exports = router;
module.exports.processarMensagem = processarMensagem;
module.exports.getLastProcessError = getLastProcessError;
module.exports.getLastTrace = getLastTrace;