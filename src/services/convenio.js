// =============================================================================
// Conta convênio pelo WhatsApp (30/12/2026, a partir do caso do Ademir).
//
// O convênio é um CARTÃO MANUAL marcado (`wallets.convenio`, migration 253): as
// compras do mês somam numa conta única que vence no dia escolhido. Aqui mora
// só a decisão "esta mensagem foi no convênio X?".
//
// ⚠️ "convênio" solto é PLANO DE SAÚDE ("paguei o convênio 300"). No TEXTO a
// palavra genérica só vale com "no/pelo/via/com o/na conta do convênio" e nunca
// seguida de médico/saúde/odonto — a mesma trava de services/pagarDepois.js. Na
// LEGENDA da foto a palavra sozinha vale (legenda é instrução, não frase).
//
// ⚠️ Com dois convênios, a palavra genérica só decide se o resto do nome de UM
// deles aparece ("no convênio da farmácia" → "Convênio Farmácia"). Senão a
// resposta é `ambiguo`: quem chama PERGUNTA, nunca escolhe.
//
// ⚠️ Convênio achado pelo NOME só por causa da palavra "convênio" ("paguei o
// convênio 300" com uma conta chamada "Convênio") NÃO vale: `aceitaConvenio`
// devolve false e o gasto segue o caminho de antes (conta padrão ou pergunta).
// =============================================================================

const norm = (s) => ' ' + String(s || '').toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';

const SAUDE = '(?:medic\\w*|de saude|saude|odont\\w*|dentario|hospitalar|unimed|amil|bradesco saude|sulamerica|hapvida)';
const GENERICO_TEXTO = new RegExp(`\\b(?:no|pelo|via|com o|na conta do) convenio\\b(?!\\s+${SAUDE})`);
const GENERICO_LEGENDA = new RegExp(`\\bconvenio\\b(?!\\s+${SAUDE})`);

const VAZIAS = new Set(['convenio', 'conv', 'de', 'do', 'da', 'dos', 'das', 'e', 'o', 'a', 'no', 'na', 'conta', 'cartao']);

const temPalavra = (t, p) => !!p && new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t);

/** Palavras do nome que não são "convênio" nem conectivo: "Convênio Farmácia Zé" → [farmacia, ze]. */
function marcas(nome) {
  return norm(nome).trim().split(' ').filter((w) => w.length >= 2 && !VAZIAS.has(w));
}

/** A mensagem falou "convênio" do jeito que vale (ver o cabeçalho)? */
function citaConvenioGenerico(texto, { legenda = false } = {}) {
  return (legenda ? GENERICO_LEGENDA : GENERICO_TEXTO).test(norm(texto));
}

/**
 * Qual convênio a mensagem citou pela palavra genérica.
 * @param {string} texto  mensagem ou legenda
 * @param {{nome:string}[]} convenios  os convênios ATIVOS do grupo
 * @returns {null | { nome: string } | { ambiguo: string[] }}
 */
function convenioDaMensagem(texto, convenios, { legenda = false } = {}) {
  const lista = (convenios || []).filter((c) => c && c.nome);
  if (!lista.length || !citaConvenioGenerico(texto, { legenda })) return null;
  if (lista.length === 1) return { nome: lista[0].nome };
  const t = norm(texto);
  const comMarca = lista.filter((c) => marcas(c.nome).some((m) => temPalavra(t, m)));
  if (comMarca.length === 1) return { nome: comMarca[0].nome };
  return { ambiguo: (comMarca.length ? comMarca : lista).map((c) => c.nome) };
}

/**
 * Um convênio que o resolvedor de contas achou pelo NOME vale? Só se a
 * mensagem citou o convênio do jeito certo (palavra genérica válida) OU uma
 * palavra própria do nome dele (a "farmácia" de "Convênio Farmácia"). Nome
 * sem marca própria ("Convênio") casado com "paguei o convênio" não vale.
 */
function aceitaConvenio(texto, nomeConvenio, { legenda = false } = {}) {
  if (citaConvenioGenerico(texto, { legenda })) return true;
  const t = norm(texto);
  return marcas(nomeConvenio).some((m) => temPalavra(t, m));
}

/** A mensagem fala em convênio? (barato: decide se vale ler os convênios do banco) */
const falaConvenio = (...textos) => textos.some((x) => /conv[eê]nio/i.test(String(x || '')));

module.exports = { convenioDaMensagem, aceitaConvenio, citaConvenioGenerico, falaConvenio, marcas };
