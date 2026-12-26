// =============================================================================
// Taxas diárias do CDI e da Selic, do Banco Central (SGS, sem chave).
//
//   série 12 = CDI   (% ao DIA, só dias úteis)
//   série 11 = Selic (% ao DIA, só dias úteis)
//
// ⚠️ A TAXA DO DIA D RENDE DE D PARA O PRÓXIMO DIA ÚTIL. Quem aplicou no dia D
// ganha a taxa de D; fim de semana e feriado não têm linha (e não rendem).
// ⚠️ Faixa sem nenhum dia útil responde 404 "Value(s) not found": não é erro,
// é lista vazia. Qualquer outra falha estoura — quem chama não pode confundir
// "o BC caiu" com "não rendeu nada".
// =============================================================================

const SERIE = { cdi: 12, selic: 11 };
const DEZ_ANOS = 3650 * 86400000;

const paraBr = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const deBr = (br) => `${br.slice(6, 10)}-${br.slice(3, 5)}-${br.slice(0, 2)}`;

/** Pura: a resposta do SGS em [{ data: 'AAAA-MM-DD', valor: número }]. Estoura com dado estranho. */
function lerSerie(json) {
  if (!Array.isArray(json)) throw new Error('resposta do Banco Central fora do formato');
  return json.map((l) => {
    const valor = Number(l?.valor);
    const data = /^\d{2}\/\d{2}\/\d{4}$/.test(l?.data || '') ? deBr(l.data) : null;
    // Taxa DIÁRIA: 1% ao dia seria 1.100% ao ano. Acima disso é dado quebrado.
    if (!data || !Number.isFinite(valor) || valor < 0 || valor >= 1) throw new Error(`taxa diária inválida: ${JSON.stringify(l)}`);
    return { data, valor };
  }).sort((a, b) => a.data.localeCompare(b.data));
}

/** As taxas de `desde` a `ate` (inclusive). O SGS aceita no máximo 10 anos por pedido. */
async function taxasDiarias(indice, desde, ate, { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const serie = SERIE[indice];
  if (!serie) throw new Error(`índice sem série: ${indice}`);
  let de = desde;
  if (Date.parse(ate) - Date.parse(de) > DEZ_ANOS) de = new Date(Date.parse(ate) - DEZ_ANOS).toISOString().slice(0, 10);
  const url = `https://api.bcb.gov.br/dados/serie/bcdata.sgs.${serie}/dados?formato=json&dataInicial=${paraBr(de)}&dataFinal=${paraBr(ate)}`;
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
  const texto = await r.text();
  if (r.status === 404 && /not found/i.test(texto)) return [];
  if (!r.ok) throw new Error(`Banco Central respondeu ${r.status}`);
  return lerSerie(JSON.parse(texto));
}

module.exports = { taxasDiarias, lerSerie, SERIE };
