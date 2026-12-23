// =============================================================================
// "ENTRE CONTAS PRÓPRIAS" SÓ COM O CPF DO TITULAR — regra pura.
//
// Relato do dono (22/12/2026): no Mercado Pago, Pix recebidos de OUTRAS pessoas
// ("Pix recebido Jeniffer…", "Liberação de dinheiro Venda com Pix") caíam como
// Transferência e sumiam das receitas. Causa: a Celcoin manda
// `category_ref = TRANSFER_IN_ACCOUNT_TRANSFER` ("transferência recebida entre
// contas próprias") pra Pix cujo `partie_cnpj_cpf` NÃO é o do titular, e o sync
// confiava na categoria. Medido na conta dele (01/10–22/12): 49 linhas assim,
// 23 do próprio CPF e 26 de terceiros. Na base: 39 contas com 2+ CPFs nessas
// linhas (109 linhas fora do CPF principal em 90 dias).
//
// A régua: a linha só é "entre contas próprias" se o documento da contraparte
// FOR o do titular. Contraparte com outro documento → Pix comum (receita ou
// gasto), nos DOIS sentidos.
//
// De onde vem o titular (a Celcoin não devolve o CPF no consentimento —
// conferido com `diag-polp&campos=`):
//   1) o CPF digitado ao conectar (guardado só como HASH em of_conexoes, 239);
//   2) aprendido nos próprios lançamentos, só por sinais que não deixam dúvida:
//      · movimento de saldo reservado (cofrinho/caixinha,
//        `type = TRANSFERENCIA_SALDO_RESERVADO`) — é sempre o titular;
//      · Pix cujo texto traz o NOME COMPLETO cadastrado (2+ palavras).
//      Dois documentos diferentes num sinal, ou sinais que discordam → não
//      aprende (fica como hoje, confiando no banco).
// ⚠️ Sem titular conhecido NADA muda — é a regra antiga. E conexão de EMPRESA
// (CNPJ) fica de fora: o titular é a empresa, e o CPF digitado é do operador.
//
// eval: npm run eval:titular-conta
// =============================================================================
const crypto = require('crypto');

const dig = (s) => String(s || '').replace(/\D/g, '');

/** Segredo do hash. Trocar o segredo só faz o titular ser reaprendido. */
function segredo() {
  return process.env.OF_DOC_PEPPER || process.env.API_SECRET_TOKEN || 'sora-of-doc';
}

/** HMAC do CPF/CNPJ (só dígitos). Nunca guardamos o número. */
function hashDoc(doc, pepper = segredo()) {
  const d = dig(doc);
  if (d.length !== 11 && d.length !== 14) return null;
  return crypto.createHmac('sha256', pepper).update(d).digest('hex');
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const PARTICULAS = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);
const palavras = (s) => norm(s).split(' ').filter((t) => t.length > 1 && !PARTICULAS.has(t));

/**
 * Descobre o documento do titular pelos lançamentos da conta.
 * @param txs          transações CRUAS da Celcoin (com partie_cnpj_cpf, type)
 * @param nomeUsuario  nome cadastrado na Sora (só conta com 2+ palavras)
 * @returns dígitos do documento, ou null quando não dá pra ter certeza
 */
function aprenderTitular(txs, nomeUsuario) {
  const porReserva = new Set();
  const porNome = new Set();
  const meu = palavras(nomeUsuario);
  for (const t of txs || []) {
    const d = dig(t && t.partie_cnpj_cpf);
    if (d.length !== 11) continue;
    if (t.type === 'TRANSFERENCIA_SALDO_RESERVADO') porReserva.add(d);
    if (meu.length >= 2) {
      const tx = new Set(palavras(t.transaction_name));
      if (meu.every((p) => tx.has(p))) porNome.add(d);
    }
  }
  if (porReserva.size > 1 || porNome.size > 1) return null;
  const r = [...porReserva][0] || null;
  const n = [...porNome][0] || null;
  if (r && n && r !== n) return null;
  return r || n || null;
}

const PROPRIA = new Set(['TRANSFER_IN_ACCOUNT_TRANSFER', 'TRANSFER_OUT_ACCOUNT_TRANSFER']);

/**
 * A linha que o banco chamou de "entre contas próprias" é de outra pessoa?
 * true só quando há certeza: categoria própria, documento da contraparte
 * presente, titular conhecido e documentos diferentes.
 */
function ehDeTerceiro(tx, titularHash, pepper = segredo()) {
  if (!tx || !titularHash || !PROPRIA.has(tx.category_ref)) return false;
  // Cofrinho/caixinha é sempre do titular, mesmo se o banco mandar outro doc.
  if (tx.type === 'TRANSFERENCIA_SALDO_RESERVADO') return false;
  const h = hashDoc(tx.partie_cnpj_cpf, pepper);
  return !!h && h !== titularHash;
}

/**
 * O `category_ref` que a linha teria sem o engano do banco: Pix comum
 * recebido/enviado por app. Serve pra categorizar como as outras.
 */
function refSemEngano(tx) {
  return tx.category_ref === 'TRANSFER_OUT_ACCOUNT_TRANSFER'
    ? 'TRANSFER_OUT_TRANSFER_OUT_FROM_APPS' : 'TRANSFER_IN_TRANSFER_IN_FROM_APPS';
}

module.exports = { hashDoc, aprenderTitular, ehDeTerceiro, refSemEngano, segredo, _dig: dig };
