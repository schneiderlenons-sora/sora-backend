// =====================================================================
// Quem pode usar o Open Finance — e quantos bancos pode conectar.
//
// Era allowlist de e-mails (teste fechado com a Polp). Agora está ABERTO pra
// quem tem ASSINATURA RECORRENTE: Básico = 1, Premium = 3, Platinum = 5.
// Vitalício NÃO entra: pagou uma vez e cada conexão nos custa mensalidade no
// agregador. Acima do limite: +R$6/mês por conexão avulsa (add-on real no
// Stripe), que QUALQUER plano pode contratar.
//
// ⚠️ Espelha `temOpenFinance` / `LIMITES.conexoes_of` do frontend
// (sora-frontend/lib/plans.ts). Mudou lá, mude aqui: se a tela liberar o que a
// API recusa, o usuário escolhe o banco, digita o CPF e só então toma 403.
//
// A allowlist continua valendo como ATALHO de teste (dono + convidados), pra
// validar banco novo sem depender do plano da conta.
// =====================================================================
const supabase = require('../db/supabase');

const EMAILS = [
  // Conta de testes da Sora, a MESMA que a revisão da Apple usa (é vitalícia, e
  // vitalício não tem Open Finance): sem ela o revisor achava a aba anunciada
  // na loja trancada. Recusa 5.6, dez/2026.
  'comercialsora@gmail.com',
  'schneider.lenon.s@gmail.com',
  'schineiderlenon@gmail.com',
  'anamarinalima891@gmail.com',
];
const PHONES = [];

// Planos com direito ao recurso × quantas conexões cada um leva.
const LIMITE_CONEXOES = { basico: 1, premium: 3, platinum: 5 };

const normPhone = (p) => (p || '').replace(/\D/g, '');

function naAllowlist(user) {
  const email = (user?.email || '').trim().toLowerCase();
  const phone = normPhone(user?.phone);
  return (!!email && EMAILS.includes(email)) || (!!phone && PHONES.includes(phone));
}

/**
 * Acesso ao Open Finance + limite de conexões do plano.
 * Devolve `{ liberado, limite, plano, motivo }`; `motivo` explica a recusa
 * ('plano' | 'vitalicio' | 'sem_usuario') pra tela dar a mensagem certa.
 */
async function acessoOpenFinance(userId) {
  if (!userId) return { liberado: false, limite: 0, plano: null, motivo: 'sem_usuario' };

  const { data } = await supabase.from('users')
    .select('email, phone, plano, vitalicio').eq('id', userId).maybeSingle();
  if (!data) return { liberado: false, limite: 0, plano: null, motivo: 'sem_usuario' };

  // ⚠️ `of_conexoes_pagas` (migration 111) em query SEPARADA e tolerante: se a
  // coluna ainda não existir, um select único falharia e o Open Finance sairia
  // do ar pra TODO MUNDO. É a regra do projeto sobre coluna nova em caminho
  // crítico — já derrubou o Grow uma vez.
  //
  // ⚠️ E A VALIDADE (`of_conexoes_pagas_ate`, migration 180) VAI NUMA TENTATIVA
  // PRÓPRIA, COM REFAZ SEM ELA. Um `select` que erra devolve `data: null`, e o
  // `Number(undefined) || 0` logo abaixo transformaria isso em "pagas = 0" —
  // ou seja, entre o deploy e a migration rodar à mão, TODO cliente que paga
  // conexão perderia o Open Finance. A segunda tentativa é o que impede isso.
  let pagas = 0;
  try {
    let { data: extra, error } = await supabase.from('users')
      .select('of_conexoes_pagas, of_conexoes_pagas_ate').eq('id', userId).maybeSingle();
    if (error) {
      // migration 180 pendente → lê só a coluna que existe desde a 111
      ({ data: extra } = await supabase.from('users')
        .select('of_conexoes_pagas').eq('id', userId).maybeSingle());
    }
    pagas = Number(extra?.of_conexoes_pagas) || 0;

    // ⚠️ NULL = SEM PRAZO, e é o que a base inteira tem. Só expira quem tem
    // data gravada: é o caso do período pago cuja assinatura já foi cancelada
    // (anual), onde não virá evento nenhum do Stripe pra encerrar sozinho.
    // Data ilegível NÃO expira — na dúvida, mantém o que o cliente pagou.
    const ate = extra?.of_conexoes_pagas_ate ? Date.parse(extra.of_conexoes_pagas_ate) : null;
    if (Number.isFinite(ate) && Date.now() > ate) pagas = 0;
  } catch { pagas = 0; }

  const plano = data.plano || 'inativo';

  // Atalho de teste: entra com o limite do Premium, seja qual for o plano.
  if (naAllowlist(data)) {
    return { liberado: true, limite: LIMITE_CONEXOES.premium, franquia: LIMITE_CONEXOES.premium, pagas, plano, motivo: null };
  }

  // VITALÍCIO não tem franquia: pagou uma vez e cada banco conectado custa
  // mensalidade nossa no agregador. Mas pode contratar conexão avulsa — e aí o
  // limite dele é exatamente o que ele paga.
  if (data.vitalicio) {
    return pagas > 0
      ? { liberado: true, limite: pagas, franquia: 0, pagas, plano, motivo: null }
      : { liberado: false, limite: 0, franquia: 0, pagas: 0, plano, motivo: 'vitalicio' };
  }

  // Assinante: franquia do plano + o que contratar além dela.
  const franquia = LIMITE_CONEXOES[plano] || 0;
  const limite = franquia + pagas;
  return { liberado: limite > 0, limite, franquia, pagas, plano, motivo: limite > 0 ? null : 'plano' };
}

/** Compat: só o booleano (onde o limite não importa). */
async function liberadoOpenFinance(userId) {
  return (await acessoOpenFinance(userId)).liberado;
}

module.exports = { acessoOpenFinance, liberadoOpenFinance, LIMITE_CONEXOES };
