const { extrairTermoParcela } = require('../services/consultaParcela');
const { categorizarDescricao } = require('../services/categorizar');
const { detectarAPagar } = require('../services/aPagarPeriodo');
const { detectarAReceber } = require('../services/aReceberPeriodo');
// "altera a transacao ab12cd pra 50" — parser local-first, sem IA.
const { detectarAlteracao } = require('../services/alterarTexto');

// Detecta categoria pelo texto da mensagem
function detectarCategoria(msg) {
  // Tira acentos pra casar "farmácia"/"ração"/"água" com os keywords ASCII.
  const m = msg.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  // Marketplaces ANTES de "mercado" — senão "mercado livre" cairia em supermercado.
  if (m.match(/(shopee|shein|aliexpress|amazon|mercado\s*livre|mercadolivre|magalu|magazine\s*luiza|americanas|submarino|temu|tiktok\s*shop)/i)) return 'Encomendas';
  if (m.includes('mercado') || m.includes('supermercado')) return 'Mercado';
  // Combustível ANTES de Transporte (senão "gasolina" cairia em Transporte).
  // "posto" exclui "posto de saúde".
  if (m.match(/(gasolina|combustivel|etanol|diesel|\bposto\b(?!\s+de\s+sa)|ipiranga|petrobras|\bshell\b)/i)) return 'Combustível';
  if (m.match(/(uber|99|onibus|metro|cabify|taxi|pedagio|estacionamento)/i)) return 'Transporte';
  if (m.match(/(pizza|lanche|restaurante|janta|almoco|jantar|ifood|delivery|hamburguer|marmita)/i)) return 'Alimentação';
  if (m.match(/(netflix|spotify|prime|hbo|disney|globo|iptv)/i)) return 'Assinaturas';
  // SAÚDE — ordem importa (do mais específico pro geral):
  //   1. Autocuidado: dentista, dermato, estética/plástica (exceções pedidas)
  //   2. Plano de Saúde (subcategoria de Saúde): unimed, amil, hapvida…
  //   3. Nutricionista → Saúde geral (exceção pedida)
  //   4. Médico (subcategoria de Saúde): o restante dos médicos
  //   5. Saúde geral: farmácia, ótica, psicólogo…
  // Produtos de cuidado pessoal: "creme" só NÃO conta em "creme de leite/avelã".
  if (m.match(/(dentista|odonto|ortodontia|dermatolog|esteticista|estetica|cirurgia plastica|botox|harmoniza|preenchimento facial|depilacao|manicure|pedicure|salao|cabeleireiro|barbeiro|corte de cabelo|\bspa\b|massagem)/i)) return 'Autocuidado';
  if (m.match(/(creme(?!\s+de\s+(leite|avela|avel))|perfume|pomada|hidratante|shampoo|xampu|condicionador|sabonete|desodorante|protetor solar|maquiagem|batom|cosmetic|skincare|esmalte|barbeador|gilete|creme dental|fio dental|enxaguante)/i)) return 'Autocuidado';
  if (m.match(/(unimed|amil|hapvida|notredame|paz eterna|sulamerica|sul america|golden cross|prevent senior|porto seguro saude|bradesco saude|plano de saude)/i)) return 'Plano de Saúde';
  if (m.match(/(nutricionista|nutrolog)/i)) return 'Saúde';
  if (m.match(/(medico|medica|otorrino|fisioterap|cardiolog|ortoped|pediatra|ginecolog|urolog|oftalmo|neurolog|psiquiatra|endocrino|reumatolog|clinico geral|consulta|exame|hospital|laboratorio)/i)) return 'Médico';
  if (m.match(/(farmacia|drogaria|remedio|clinica|psicolog|terapia|vacina|otica|oculos)/i)) return 'Saúde';
  // Categorias novas (072) — auto-categorização pedida.
  if (m.match(/(financiamento|consorcio)/i)) return 'Financiamento';
  if (m.match(/\bseguro\b/i)) return 'Seguro';
  if (m.match(/(presente|lembrancinha|\bgift\b)/i)) return 'Presente';
  if (m.match(/(fralda|creche|bercario|mesada|escolinha)/i)) return 'Filhos';
  if (m.includes('aluguel')) return 'Aluguel';
  if (m.match(/(padaria|pao|cafe da manha)/i)) return 'Padaria';
  if (m.match(/(internet|wifi|vivo|claro|tim|oi |banda larga)/i)) return 'Internet';
  // "cachorro quente" (hot dog) NÃO é Pet — deixa cair no motor de comida abaixo.
  if (m.match(/(\bpet\b|petshop|pet\s+shop|racao|veterinari|tosa|banho e tosa|cachorro(?![\s-]*quente)|\bcao\b|\bgato\b)/i)) return 'Pet';
  if (m.match(/(lazer|cerveja|breja|balada|cinema|show)/i)) return 'Lazer e Entretenimento';
  if (m.match(/(escola|faculdade|curso|livro|material)/i)) return 'Educação';
  if (m.match(/(luz|agua|gas|condominio|iptu)/i)) return 'Casa';
  if (m.match(/(roupa|tenis|calcado|camiseta|calca|vestido)/i)) return 'Vestuário';
  if (m.match(/(viagem|passagem|hotel|airbnb|hospedagem)/i)) return 'Viagem';
  if (m.includes('pix')) return 'Transferências';
  // Fallback: motor de descrição compartilhado (mesma engine do OFX/Pluggy) —
  // cobre centenas de itens do dia a dia (coxinha, pastel, suco, refri, etc.).
  const sug = categorizarDescricao(msg);
  if (sug) return sug;
  return 'Outros';
}

// Normaliza valor: "50,90" → 50.90  |  "1.000,50" → 1000.50
function parseValor(str) {
  return parseFloat(str.replace(/\./g, '').replace(',', '.'));
}

// ─────────────────────────────────────────────────────────────────────────────
// COMPRA PARCELADA — como a pessoa REALMENTE fala
//
// ⚠️ ESTE BLOCO NASCEU DE UM RELATO EM PRODUÇÃO (set/2026): "não salva compra
// parcelada nem por texto nem por áudio". Medido no parser antigo, com a frase
// do relato e variações naturais, 8 de 10 falhavam — e o pior modo de falha era
// SILENCIOSO: a frase escapava da regra de parcelamento e caía na regra
// genérica de gasto, registrando UMA despesa no valor da PARCELA. A pessoa
// achava que tinha lançado 3x de 79,80 e tinha lançado 79,80 avulso.
//
// Os quatro defeitos do regex antigo
// (`comprei (.+?) (?:no|na|pelo) ([\w\s]+?…) em (\d+)x de (\d[\d.,]*)`):
//   1. `[\w\s]` NÃO casa acento — "itaú crédito" não existia pra ele e a frase
//      inteira caía fora. Sem acento ("itau credito") funcionava. Foi o relato.
//   2. `(\d+)x` exige o "x" colado: "3 x", "3 vezes" e "3 parcelas" morriam.
//   3. exigia `de <valor>`: "em 10x" com o total dito antes não casava.
//   4. exigia o cartão ANTES do "em Nx": "em 12x de 250 no itaú" não casava, e
//      "parcelado em 4x" (palavra no meio) também não.
// ─────────────────────────────────────────────────────────────────────────────

// Tira acento SEM MUDAR O COMPRIMENTO — 1 caractere entra, 1 caractere sai. É
// isso que deixa casar a regex no texto achatado e depois fatiar o texto
// ORIGINAL pelos MESMOS índices, preservando "itaú"/"sofá" no nome do cartão e
// na descrição.
// ⚠️ `normalize('NFD')` NÃO serve aqui: ele decompõe "á" em dois code points e
// desalinha todo índice seguinte — a fatia sairia deslocada.
const MAPA_ACENTO = {
  á: 'a', à: 'a', â: 'a', ã: 'a', ä: 'a', é: 'e', è: 'e', ê: 'e', ë: 'e',
  í: 'i', ì: 'i', î: 'i', ï: 'i', ó: 'o', ò: 'o', ô: 'o', õ: 'o', ö: 'o',
  ú: 'u', ù: 'u', û: 'u', ü: 'u', ç: 'c', ñ: 'n',
};
function achatar(s) {
  return String(s || '').replace(/[áàâãäéèêëíìîïóòôõöúùûüçñ]/gi, (c) => {
    const base = MAPA_ACENTO[c.toLowerCase()];
    if (!base) return c;
    return c === c.toLowerCase() ? base : base.toUpperCase();
  });
}

// Quantidade de parcelas escrita por extenso. Vai até 24 de propósito: acima
// disso ninguém escreve por extenso, e alternativa maior só aumenta a chance de
// casar besteira.
const QTD_EXTENSO = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6,
  sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, treze: 13,
  quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezessete: 17,
  dezoito: 18, dezenove: 19, vinte: 20, 'vinte e quatro': 24,
};
// Mais longo primeiro: senão "vinte" casaria antes de "vinte e quatro".
const QTD_ALT = Object.keys(QTD_EXTENSO)
  .sort((a, b) => b.length - a.length).join('|');

/**
 * Acha a CLÁUSULA DE PARCELAMENTO na frase.
 *
 * Cobre: "em 3x de 79,80" · "em 3 x de 150" · "em 6 vezes de 300" ·
 *        "em 3 parcelas de 100" · "parcelado em 4x de 99,90" ·
 *        "dividir em duas parcelas" · "dividido em 12x".
 *
 * @returns {{n:number, valorParcela:number|null, ini:number, fim:number}|null}
 *          `ini`/`fim` são índices na string ORIGINAL (ver `achatar`), pra quem
 *          chama conseguir RECORTAR a cláusula e ler o resto da frase.
 *
 * ⚠️ EXIGE a unidade (x | vezes | parcelas). Sem ela, "em 3 meses" e "em 2
 * lojas" virariam parcelamento — "em <número>" sozinho é ambíguo demais.
 *
 * ⚠️ n >= 2. "em 1x" é compra à vista, não parcelamento: tratá-la como
 * parcelamento criaria uma transação não-paga numa fatura futura por engano.
 */
function acharParcelamento(msg) {
  const plano = achatar(msg);
  const re = new RegExp(
    '\\b(?:parcelad[oa]s?\\s+em|divid(?:ir|ido|ida|indo)\\s+em|em)\\s+' +
    `(\\d{1,2}|${QTD_ALT})\\s*` +
    '(?:x\\b|vezes?\\b|parcelas?\\b)' +
    '(?:\\s+(?:de|a)\\s+(?:r\\$\\s*)?(\\d[\\d.,]*))?',
    'i',
  );
  const m = plano.match(re);
  if (!m) return null;
  const bruto = String(m[1]).toLowerCase();
  const n = /^\d+$/.test(bruto) ? parseInt(bruto, 10) : QTD_EXTENSO[bruto];
  if (!(n >= 2 && n <= 60)) return null;
  return {
    n,
    valorParcela: m[2] ? parseValor(m[2]) : null,
    ini: m.index,
    fim: m.index + m[0].length,
  };
}

/**
 * O valor TOTAL dito FORA da cláusula de parcelamento.
 *
 * Serve pro formato "comprei celular de 3000 no itaú crédito em 10x" e pro
 * "comprei 50 reais em roupas dividir em duas parcelas": o número é o total e a
 * parcela sai da divisão.
 *
 * ⚠️ A ORDEM DE PREFERÊNCIA EXISTE POR CAUSA DE "2 CAMISAS DE 30". Pegar o
 * primeiro número da frase acharia a QUANTIDADE (2) e lançaria R$ 2,00. Então:
 * primeiro o número marcado como dinheiro (R$ / "reais"), depois o precedido de
 * "de", e só então o MAIOR — que é o desempate certo nesse exemplo (30 > 2).
 */
function acharValorTotalFora(msg, ini, fim) {
  const plano = achatar(msg);
  const fora = plano.slice(0, ini) + ' '.repeat(fim - ini) + plano.slice(fim);
  const cands = [];
  const re = /(r\$\s*)?(\d[\d.,]*)(\s*reais)?/gi;
  let m;
  while ((m = re.exec(fora)) !== null) {
    const v = parseValor(m[2]);
    if (!Number.isFinite(v) || v <= 0) continue;
    const antes = fora.slice(Math.max(0, m.index - 4), m.index).toLowerCase();
    cands.push({ v, dinheiro: !!(m[1] || m[3]), aposDe: /\bde\s*$/.test(antes) });
  }
  if (!cands.length) return null;
  const marcado = cands.filter((c) => c.dinheiro);
  if (marcado.length) return Math.max(...marcado.map((c) => c.v));
  const comDe = cands.filter((c) => c.aposDe);
  if (comDe.length) return Math.max(...comDe.map((c) => c.v));
  return Math.max(...cands.map((c) => c.v));
}

// Detecta o período de uma pergunta de resumo ("quanto gastei HOJE / ESSA
// SEMANA / MÊS PASSADO"). Ordem importa: "semana passada" antes de "semana".
function detectarPeriodo(texto) {
  const t = ' ' + (texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '') + ' ';
  if (/\bhoje\b/.test(t)) return 'hoje';
  if (/\bontem\b/.test(t)) return 'ontem';
  if (/\b(semana\s+passada|ultima\s+semana|semana\s+retrasada)\b/.test(t)) return 'semana_passada';
  if (/\bsemana\b/.test(t)) return 'semana';
  if (/\b(mes\s+passado|ultimo\s+mes|mes\s+anterior|mes\s+retrasado)\b/.test(t)) return 'mes_passado';
  if (/\bano\b/.test(t)) return 'ano';
  if (/\bmes\b/.test(t)) return 'mes';
  return null;
}

// ── PERÍODO POR EXTENSO ─────────────────────────────────────────────────────
//
// "em setembro", "nos últimos 3 meses", "em julho e agosto". O `detectarPeriodo`
// acima resolve os relativos ("hoje", "esse mês", "mês passado") e devolve um
// RÓTULO; este resolve os que não cabem num rótulo fixo e devolve as DATAS.
//
// ⚠️ SEMPRE PRA TRÁS. "quanto gastei em dezembro" em setembro é dezembro do ano
// PASSADO — perguntar quanto se gastou num mês que ainda não chegou não é uma
// pergunta que alguém faz, e devolver R$ 0,00 seria uma resposta boba pra uma
// pergunta que na verdade era sobre o passado.
const MESES_PT = [
  'janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
];
// ⚠️ ABREVIAÇÃO SÓ DEPOIS DE PREPOSIÇÃO — E "mar"/"dez" FICAM DE FORA.
//
// A preposição sozinha NÃO resolve, e o eval provou: "quanto gastei no mar"
// e "quanto gastei com passeio de mar" casavam `no|de + mar` e viravam um
// filtro de MARÇO. "mar" (o mar) e "dez" (o número) são palavras comuns em
// português; as outras dez abreviações não são, e com preposição na frente a
// intenção fica inequívoca.
//
// Quem escrever "em mar" querendo março cai na IA, que lê a frase inteira —
// que é o certo: regex não pode chutar entre "o mar" e "março".
const ABREV_PT = ['jan', 'fev', null, 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', null];
// A lista acima é SEM ACENTO porque é ela que casa com o texto já
// normalizado; esta é a que aparece pro usuário.
const MESES_EXIBE = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

// ─── CONSULTA DE FATURA: qual cartão e qual competência ─────────────────────
//
// ⚠️ SEPARADO do `parsePeriodoExtenso` DE PROPÓSITO. Aquele resolve mês
// nomeado SEMPRE PRA TRÁS ("em dezembro", em setembro, é dezembro do ano
// passado) — o que está certo pra gasto que já aconteceu e ERRADO pra fatura:
// fatura de mês futuro EXISTE (é onde caem as parcelas). Foi exatamente o
// pedido do relato: "fatura ... do mês de outubro", com outubro sendo o mês
// QUE VEM. Aqui a escolha é o mês MAIS PRÓXIMO, podendo ser à frente.
const MESES_FATURA = [
  'janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
];

/**
 * Competência ('YYYY-MM') pedida na frase, ou null pra "a atual".
 * Entende mês por nome, "mês que vem"/"próxima" e "mês passado"/"anterior".
 */
function competenciaPedida(texto) {
  const t = ' ' + String(texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '') + ' ';
  const [Y, M] = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
    .split('-').map(Number);

  const desloca = (n) => {
    const d = new Date(Date.UTC(Y, M - 1 + n, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };

  if (/\b(mes\s+que\s+vem|proxim[ao]\s+(mes|fatura)|fatura\s+que\s+vem)\b/.test(t)) return desloca(1);
  if (/\b(mes\s+passado|mes\s+anterior|fatura\s+passada|fatura\s+anterior)\b/.test(t)) return desloca(-1);

  for (let i = 0; i < 12; i++) {
    if (!new RegExp(`\\b${MESES_FATURA[i]}\\b`).test(t)) continue;
    // ⚠️ O MÊS MAIS PRÓXIMO, à frente ou atrás. Em setembro, "outubro" é o mês
    // que vem (+1) e "agosto" é o passado (−1); "janeiro" resolve pro janeiro
    // mais perto (+4 → próximo ano) em vez do de 8 meses atrás.
    const dist = ((i + 1) - M + 12) % 12;        // 0..11 pra frente
    const n = dist <= 6 ? dist : dist - 12;      // >6 meses à frente = passado
    return desloca(n);
  }
  return null;                                    // sem mês dito → a atual
}

/**
 * O nome do cartão citado numa pergunta de fatura, ou null.
 *
 * Devolve o TERMO cru — quem casa com a carteira real é o
 * `resolverCarteiraReal` (fuzzy, canônico do projeto). Aqui só se tira o que
 * com certeza não é nome de cartão: o verbo, a palavra "fatura/extrato", o
 * mês e o ruído de pergunta.
 */
function termoDoCartao(texto) {
  let t = ' ' + String(texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '') + ' ';
  t = t
    .replace(/\b(relatorio|resumo|extrato|detalhe[s]?|fatura[s]?)\b/g, ' ')
    .replace(/\b(quanto|qual|quais|como|esta|ta|e|sera|me|da|do|de|dos|das|no|na|nos|nas|em|a|o|as|os|um|uma|meu|minha|meus|minhas)\b/g, ' ')
    .replace(/\b(mostr\w+|exib\w+|ver|vejo|veja|ve|traz\w*|trag\w+|list\w+|abrir|abre|manda|envia|pux\w+|quero|gostaria|poderia|pode)\b/g, ' ')
    .replace(/\b(cartao|cartoes|credito|conta|banco)\b/g, ' ')
    .replace(/\b(mes|mês|ano|periodo|atual|passad[ao]|anterior|proxim[ao]|que\s+vem|vem)\b/g, ' ')
    .replace(new RegExp(`\\b(${MESES_FATURA.join('|')})\\b`, 'g'), ' ')
    .replace(/[?!.,;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Sobrou nada → é pergunta genérica ("qual minha fatura?"), não sobre um
  // cartão específico: deixa passar pra quem trata o caso geral.
  return t.length >= 2 ? t : null;
}

/** Data (UTC) da meia-noite de São Paulo no 1º dia de `ano`/`mes` (1..12). */
function primeiroDiaSP(ano, mes) {
  const y = ano + Math.floor((mes - 1) / 12);
  const m = ((mes - 1) % 12 + 12) % 12;
  return new Date(Date.UTC(y, m, 1, 3, 0, 0));
}

/**
 * Resolve o período por extenso de uma pergunta.
 *
 * @returns {{inicio: Date, fim: Date, label: string, casou: string[]}|null}
 *          `casou` = os trechos consumidos, pra quem monta o TERMO poder
 *          removê-los (senão "mercado livre em setembro" vira o termo buscado).
 */
function parsePeriodoExtenso(texto) {
  const t = ' ' + String(texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '') + ' ';
  const [Y, M] = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
    .split('-').map(Number);

  // ── "últimos N meses" ─────────────────────────────────────────────────────
  // Inclui o mês CORRENTE: "nos últimos 3 meses" em setembro é jul+ago+set. É
  // como se fala — quem quer só os fechados diz "nos 3 meses passados", e essa
  // forma não é reconhecida aqui de propósito (na dúvida, vai pra IA).
  const mUlt = t.match(/\b(?:ultim[oa]s|nos\s+ultimos)\s+(\d{1,2})\s+(mes|meses)\b/);
  if (mUlt) {
    const n = Math.min(24, Math.max(1, parseInt(mUlt[1], 10)));
    return {
      inicio: primeiroDiaSP(Y, M - (n - 1)),
      fim: primeiroDiaSP(Y, M + 1),
      label: `NOS ÚLTIMOS ${n} MESES`,
      casou: [mUlt[0].trim()],
    };
  }

  // ── Meses nomeados ────────────────────────────────────────────────────────
  // Varre a frase inteira e guarda cada mês citado com a POSIÇÃO, pra "julho e
  // agosto" virar um intervalo só e não dois pedaços soltos.
  const achados = [];
  for (let i = 0; i < 12; i += 1) {
    const cheio = new RegExp(`\\b${MESES_PT[i]}\\b`, 'g');
    let m;
    while ((m = cheio.exec(t)) !== null) achados.push({ mes: i + 1, trecho: m[0], pos: m.index });
    // A abreviação exige preposição colada antes — e nem toda mês tem uma
    // (ver ABREV_PT: "mar" e "dez" são `null` de propósito).
    if (!ABREV_PT[i]) continue;
    const abrev = new RegExp(`\\b(?:em|de|do|no|entre)\\s+(${ABREV_PT[i]})\\b`, 'g');
    while ((m = abrev.exec(t)) !== null) achados.push({ mes: i + 1, trecho: m[1], pos: m.index });
  }
  if (!achados.length) return null;

  // Cada mês citado vira o ano da OCORRÊNCIA MAIS RECENTE que já passou.
  const resolvidos = achados.map((a) => ({
    ...a,
    ano: a.mes > M ? Y - 1 : Y,
  }));

  const chaves = resolvidos.map((r) => r.ano * 12 + r.mes);
  const menor = Math.min(...chaves);
  const maior = Math.max(...chaves);

  const anoIni = Math.floor((menor - 1) / 12);
  const mesIni = ((menor - 1) % 12) + 1;
  const anoFim = Math.floor((maior - 1) / 12);
  const mesFim = ((maior - 1) % 12) + 1;

  const nomes = [...new Set(resolvidos
    .sort((a, b) => (a.ano * 12 + a.mes) - (b.ano * 12 + b.mes))
    .map((r) => MESES_EXIBE[r.mes - 1]))];
  const rotulo = nomes.length === 1
    ? `EM ${nomes[0].toUpperCase()}`
    : `EM ${nomes.slice(0, -1).join(', ').toUpperCase()} E ${nomes[nomes.length - 1].toUpperCase()}`;

  return {
    inicio: primeiroDiaSP(anoIni, mesIni),
    fim: primeiroDiaSP(anoFim, mesFim + 1),
    label: rotulo,
    casou: [...new Set(resolvidos.map((r) => r.trecho))],
  };
}

// Detecta a data de uma transação no texto (interpretação pro PASSADO).
// "ontem", "anteontem", "3 dias atrás", "dia 5", "15/06", "segunda".
// Retorna { iso:'YYYY-MM-DD', matched:'...' } ou null (= hoje).
function parseDataGasto(texto) {
  const t = ' ' + (texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '') + ' ';
  // "hoje" no fuso de São Paulo (YYYY-MM-DD) → âncora ao meio-dia UTC pra
  // aritmética de data estável (sem off-by-one por fuso/DST).
  const [Y, M, D] = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).split('-').map(Number);
  const base = new Date(Date.UTC(Y, M - 1, D, 12));
  const isoOf = d => d.toISOString().slice(0, 10);
  const menos = n => { const d = new Date(base); d.setUTCDate(d.getUTCDate() - n); return d; };
  let m;
  if (/\bhoje\b/.test(t)) return { iso: isoOf(base), matched: 'hoje' };
  if (/\b(anteontem|antes\s+de\s+ontem)\b/.test(t)) return { iso: isoOf(menos(2)), matched: (t.match(/anteontem|antes\s+de\s+ontem/) || [])[0] };
  if (/\bontem\b/.test(t)) return { iso: isoOf(menos(1)), matched: 'ontem' };
  if (m = t.match(/\b(\d{1,2})\s*dias?\s+atras\b/)) return { iso: isoOf(menos(+m[1])), matched: m[0].trim() };
  if (/\bsemana\s+passada\b/.test(t)) return { iso: isoOf(menos(7)), matched: 'semana passada' };
  // DD/MM ou DD/MM/AAAA
  if (m = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/)) {
    const dd = +m[1], mo = +m[2] - 1, yy = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : Y;
    let d = new Date(Date.UTC(yy, mo, dd, 12));
    if (!m[3] && d > base) d = new Date(Date.UTC(yy - 1, mo, dd, 12)); // futura sem ano → ano passado
    return { iso: isoOf(d), matched: m[0].trim() };
  }
  // "dia 5"
  if (m = t.match(/\bdia\s+(\d{1,2})\b/)) {
    const dd = +m[1]; let d = new Date(Date.UTC(Y, M - 1, dd, 12));
    if (d > base) d = new Date(Date.UTC(Y, M - 2, dd, 12)); // futura → mês passado
    return { iso: isoOf(d), matched: m[0].trim() };
  }
  // dia da semana → ocorrência passada mais recente
  const dias = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'], abbr = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'];
  for (let i = 0; i < 7; i++) {
    const re = new RegExp(`\\b(${dias[i]}(?:-feira)?|${abbr[i]})\\b`);
    const mm = t.match(re);
    if (mm) { const delta = (base.getUTCDay() - i + 7) % 7 || 7; return { iso: isoOf(menos(delta)), matched: mm[0] }; }
  }
  return null;
}

// Deixa só o ITEM na descrição. A frase natural traz a LOJA/lugar ("uma resistência
// NO MERCADO LIVRE") e prefixos/artigos ("UMA resistência", "COMPRA DE coberta") que
// não devem virar descrição. A categoria é detectada ANTES, com a frase inteira —
// então tirar a loja daqui NÃO perde o "Mercado Livre".
//   "uma resistência no mercado livre" → "resistência"
//   "compra de coberta no mercado livre" → "coberta"
function limparDescricao(txt) {
  let d = (txt || '').trim();
  // 1) corta o lugar/loja: primeiro "no/na/nos/nas/em" seguido de algo.
  const lugar = d.match(/^(.*?)\s+(?:n[oa]s?|em)\s+.+$/i);
  if (lugar && lugar[1].trim()) d = lugar[1].trim();
  // 2) tira prefixo "compra/gasto/pagamento/despesa de|com".
  d = d.replace(/^(?:compra|gasto|pagamento|despesa)\s+(?:de|do|da|com)\s+/i, '').trim();
  // 3) tira artigo/quantificador do começo.
  d = d.replace(/^(?:um|uma|uns|umas|o|a|os|as)\s+/i, '').trim();
  // 4) sobrou só o lugar ("no mercado") → tira a preposição.
  d = d.replace(/^(?:n[oa]s?|em)\s+/i, '').trim();
  return d || (txt || '').trim();
}

// Tenta interpretar a mensagem sem chamar a IA (mais rápido e grátis)
function interpretarRapido(message) {
  // Remove a unidade de moeda logo após o número ("10 reais" → "10"), pra
  // não virar descrição. Ajuda especialmente áudios ("gastei 10 reais na...").
  // ⚠️ TIRA O PREFIXO "R$" ANTES DE QUALQUER REGRA — É O CONSERTO DO ÁUDIO.
  //
  // A normalização abaixo já tirava a moeda DEPOIS do número ("10 reais" →
  // "10"), mas nada tratava o PREFIXO. E o Whisper, ao transcrever fala, é
  // exatamente quem escreve o valor assim: "três reais" vira "R$ 3,00".
  //
  // Sem esta linha, "Gastei R$ 3,00 no mercado" não casava a regra de SALVAR
  // (que espera número nu) e caía numa regra de CONSULTA — o cliente recebia
  // "Nenhum gasto encontrado para mercado". Medido em 11 formatos de fala:
  // NOVE não viravam lançamento, caindo de três jeitos diferentes (buscar,
  // resumo e null). Por TEXTO funcionava, porque ninguém digita "R$" — daí a
  // queixa ser só de áudio.
  //
  // ⚠️ É aqui, na normalização, e não em cada regra: são dezenas de regexes
  // esperando número nu, e remendar uma por uma deixaria as outras quebradas.
  //
  // ⚠️ O lookahead de dígito é o que impede estrago: só remove quando há um
  // NÚMERO depois. Sem ele, um "$" solto em qualquer frase seria apagado.
  //
  // `parseValor` já cuida do resto do formato BR (tira o ponto de milhar e
  // troca a vírgula decimal), então "R$ 1.250,00" chega como 1250, não 1,25.
  //
  // ⚠️ E É QUALQUER MOEDA DO CATÁLOGO, não só o real (migration 168). O regex
  // antigo era `r?\$`: tirava o cifrão e COLAVA a letra no número —
  // "gastei US$ 50 no mercado" virava "gastei us50 no mercado", não casava a
  // regra de salvar e caía em BUSCAR ("nenhum gasto encontrado para mercado").
  // Exatamente o modo de falha do bug do áudio de set/2026. E o "kr" da coroa
  // nem cifrão tem pra casar.
  //
  // ⚠️ A MOEDA DEPOIS DO NÚMERO ERA PIOR QUE O PREFIXO: medido,
  // "gastei 50 dólares no mercado" saía com observação "dólares",
  // categoria "Outros" e **carteira_nome "mercado"** — uma conta que não
  // existe, a família do bug da conta-fantasma. O VALOR já estava certo nos
  // dois casos (50), então esta linha não muda número nenhum: conserta
  // descrição, categoria e conta.
  //
  // ⚠️ Não é decisão de moeda, é limpeza de ruído: o número dito continua
  // sendo NATIVO da carteira onde a transação cai (`camposTransacao` em
  // services/moeda.js). O símbolo nunca disse a moeda do lançamento — "R$" e
  // "reais" já eram descartados assim.
  //
  // ⚠️ ESPELHA `MOEDAS` de services/moeda.js — moeda nova entra aqui também.
  //    `eval:moeda-base` §10 trava isso símbolo por símbolo. Não dá pra
  //    importar o catálogo: services/moeda.js instancia o cliente do Supabase
  //    no import, e este arquivo é de propósito sem dependência de banco.
  //
  // ⚠️ "peso(s)" e "franco(s)" ficam DE FORA da lista de sufixo: são palavras
  //    comuns em português ("50 pesos" × "o peso do saco") e MXN/ARS/CLP/CHF
  //    não estão no MVP. Os SÍMBOLOS delas seguem sendo tirados — MX$ e CHF
  //    não são ambíguos.
  //
  // Medido em 24.366 observações da base: ZERO casam /\b(kr|chf)\s*\d/, então
  // tirar essas duas antes de um número não atrapalha quem já usa.
  const msg = message.toLowerCase().trim()
    .replace(/(?:\b(?:us|ar|mx|clp|c|a|r)\s*)?\$\s*(?=\d)/g, '')
    .replace(/\b(?:chf|kr)\s*(?=\d)/g, '')
    .replace(/[€£¥]\s*(?=\d)/g, '')
    .replace(/(\d)\s+(?:reais|real|conto|contos|pila|pilas|mango|mangos|pau|paus|prata|pratas|din[\s-]?din|dinheiro|d[oó]lar|d[oó]lares|usd|coroa|coroas|kr|nok|euro|euros|eur|libra|libras|gbp|iene|ienes|jpy)\b/gi, '$1');

  let m;

  // --- O QUE TENHO PRA PAGAR <período> ---
  // Antes de TUDO: "o que tenho pra pagar essa semana" tem "pagar" e "semana",
  // e várias regras abaixo (pagar fatura/dívida, resumo da semana) pegariam um
  // pedaço da frase. O detector exige PERGUNTA e recusa frase com valor ou com
  // "paguei" — lançamento nunca cai aqui (travado em eval:a-pagar).
  const aPagar = detectarAPagar(message);
  if (aPagar) return aPagar;

  // --- QUANTO TENHO A RECEBER <período> --- (espelho do "a pagar")
  // Antes não existia: a frase caía na IA e virava a lista de receitas FIXAS,
  // sem as entradas previstas (13º). Mesmas travas: exige pergunta + "receber",
  // recusa "recebi" e frase com valor (travado em eval:a-receber).
  const aReceber = detectarAReceber(message);
  if (aReceber) return aReceber;

  // --- CANCELAR PLANO / ASSINATURA (orienta a cancelar pela Stripe) ---
  // Específico de plano/assinatura — não conflita com "cancelar recorrência X"
  // nem "cancelar lembrete", que têm keywords próprias mais abaixo.
  if (/\b(cancelar|cancela|encerrar|desativar|suspender|parar(?:\s+de\s+pagar)?)\s+(?:o\s+|a\s+|meu\s+|minha\s+)?(plano|assinatura|inscri[cç][aã]o|mensalidade|premium|platinum|b[aá]sico|sora)\b/i.test(msg)
      || /\b(quero|gostaria de|preciso|como (?:fa[cç]o|posso|que faz)|posso)\s+(?:para\s+)?cancelar\b/i.test(msg)
      || /\bn[aã]o\s+quero\s+mais\s+(?:pagar|assinar|a\s+sora|o\s+plano|continuar)\b/i.test(msg)
      || /\b(cancelar|encerrar)\s+pagamento\b/i.test(msg))
    return { acao: 'cancelar_plano' };

  // --- RESUMOS PROATIVOS (liga/desliga) ---
  if (/\b(desativar|desligar|parar|cancelar|silenciar)\s+(os\s+)?resumos?\b/i.test(msg)
      || /\bn[aã]o\s+quero\s+(mais\s+)?(receber\s+)?(os\s+)?resumos?\b/i.test(msg)
      || /\bchega\s+de\s+resumos?\b/i.test(msg))
    return { acao: 'config_resumos', valor: false };
  if (/\b(ativar|ligar|reativar|quero)\s+(os\s+)?resumos?\b/i.test(msg))
    return { acao: 'config_resumos', valor: true };

  // --- SUPORTE / BUG / FALAR COM HUMANO ---
  if (/\b(suporte|atendente|atendimento|central de ajuda|fal[ae]r?\s+com\s+(?:o\s+|a\s+|um\s+|uma\s+)?(?:algu[eé]m|humano|pessoa|atendente|voc[eê]s|time|equipe|respons[aá]vel))\b/i.test(msg)
      || /\b(relatar|reportar|achei|encontrei|tem|t[aá]\s+com|deu)\s+(?:um\s+)?(bug|erro|problema|falha)\b/i.test(msg)
      || /\b(n[aã]o\s+(?:est[aá]\s+|ta\s+|t[aá]\s+)?(?:funciona|funcionando)|parou\s+de\s+funcionar|n[aã]o\s+abre|n[aã]o\s+carrega)\b/i.test(msg)
      || /\b(reclama[cç][aã]o|reclamar|quero\s+falar\s+com\s+algu[eé]m)\b/i.test(msg))
    return { acao: 'suporte' };

  // --- GRUPOS ---
  if ((m = msg.match(/criar\s+grupo\s+(.+)/i)))
    return { acao: 'criar_grupo', nome: m[1].trim() };

  if (/convidar\s+grupo/i.test(msg))
    return { acao: 'convidar_grupo' };

  if ((m = msg.match(/entrar\s+grupo\s+([A-Z0-9]{4,8})/i)))
    return { acao: 'entrar_grupo', codigo: m[1].toUpperCase() };

  if (/meus\s+grupos/i.test(msg))
    return { acao: 'meus_grupos' };

  if ((m = msg.match(/trocar\s+grupo\s+(.+)/i)))
    return { acao: 'trocar_grupo', nome: m[1].trim() };

  if (/\bmembros\b/i.test(msg))
    return { acao: 'listar_membros' };

  if ((m = msg.match(/remover\s+membro\s+(.+)/i)))
    return { acao: 'remover_membro', nome: m[1].trim() };

  // --- CONFIRMAR PREVISTO (conta variável): "confirmar luz 243" / "confirma agua 89,90" ---
  // A conta variável vira um "previsto" pendente no dia do vencimento; o usuário
  // confirma o valor real por aqui (por nome ou pelo ID: "confirmar A1B2C3 243").
  if ((m = msg.match(/^confirm\w*\s+(.+?)\s+(?:r?\$?\s*)?(\d[\d.,]*)$/i)))
    return { acao: 'confirmar_previsto', termo: m[1].trim(), valor: parseValor(m[2]) };

  // --- RECORRÊNCIA ---
  if ((m = msg.match(/todo\s+m[eê]s\s+(\d[\d.,]*)\s+(.+?)\s+dia\s+(\d{1,2})/i)))
    return { acao: 'set_recorrente', valor: parseValor(m[1]), descricao: m[2].trim(), dia: parseInt(m[3]) };

  if ((m = msg.match(/(cancelar|parar)\s+recorr[eê]ncia\s+(.+)/i)))
    return { acao: 'cancelar_recorrencia', descricao: m[2].trim() };

  // --- LISTAR RECORRÊNCIAS: "quais meus gastos fixos desse mês?" ------------
  // Vem DEPOIS de set_recorrente/cancelar de propósito: aquelas são comandos
  // com valor e dia; esta é a CONSULTA. Trocar a ordem faria "todo mês 1000
  // aluguel dia 5" cair aqui e virar listagem em vez de cadastro.
  //
  // ⚠️ Ancorado (^…$) e sem número: a frase é só a pergunta. Sem isso,
  // "paguei o aluguel, que é meu maior gasto fixo" viraria listagem — e a
  // regra da casa é que o regex NUNCA chuta (quando não bate, a IA decide).
  {
    const alvo = String(msg).trim()
      // "desse mês", "do mês", "deste mês", "esse mês" no fim são ruído aqui:
      // recorrência é mensal por definição, então o mês é sempre o atual.
      // ⚠️ Lista EXPLÍCITA: a versão "esperta" (`d?es?t?[ae]`) não casava com
      // "desse" (dois esses) — a frase inteira escapava e caía na regra
      // genérica de "gastos", virando resumo do mês em vez da listagem.
      .replace(/\s+(?:desse|deste|dessa|desta|nesse|neste|nessa|nesta|do|no|esse|este|essa|esta)\s+m[eê]s\s*\??$/i, '')
      .replace(/\?+$/, '').trim();

    const ABRE = '(?:quais|quais\\s+s[ãa]o|que|me\\s+mostra|mostra[r]?|ver|listar?|lista|tenho|quero\\s+ver)';
    const POSSE = '(?:meus|minhas|os|as|meu|minha)';

    // Gastos fixos / contas fixas → só despesas.
    if (new RegExp(`^(?:${ABRE}\\s+)?(?:${POSSE}\\s+)?(?:gastos?|contas?|despesas?)\\s+fix[oa]s?$`, 'i').test(alvo))
      return { acao: 'listar_recorrencias', filtro: 'Gasto' };

    // Receitas fixas / entradas fixas → só receitas.
    if (new RegExp(`^(?:${ABRE}\\s+)?(?:${POSSE}\\s+)?(?:receitas?|entradas?|ganhos?|sal[áa]rios?)\\s+fix[oa]s?$`, 'i').test(alvo))
      return { acao: 'listar_recorrencias', filtro: 'Receita' };

    // Recorrências (sem qualificar) → tudo.
    if (new RegExp(`^(?:${ABRE}\\s+)?(?:${POSSE}\\s+)?recorr[eê]ncias?$`, 'i').test(alvo))
      return { acao: 'listar_recorrencias', filtro: null };
  }

  // --- PARCELAMENTO SEM CARTÃO → vira um parcelamento em Dívidas ---
  // ANTES do parcelado de cartão. Gatilhos EXPLÍCITOS (não chuta): "sem cartão"
  // OU "parcelei ... com <pessoa>". Sempre exige "em Nx de Y"; senão vai pra IA.
  // A cada vencimento o usuário escolhe de qual conta pagar (fluxo de dívida).
  {
    const semCartao = /\bsem\s+cart[ãa]o\b/i.test(msg);
    const diaM = msg.match(/\bdia\s+(\d{1,2})\b/i);
    const diaVenc = diaM ? parseInt(diaM[1]) : null;
    // Tira artigo do começo ("um celular" → "celular"; "o notebook" → "notebook").
    const limpaArtigo = (s) => (s || '').trim().replace(/^(um|uma|uns|umas|o|a|os|as|meu|minha|meus|minhas)\s+/i, '').trim();

    // "parcelei <coisa> com <pessoa> em Nx de Y [dia D]"
    let mm = msg.match(/parcelei\s+(.+?)\s+com\s+(.+?)\s+em\s+(\d+)\s*x\s+de\s+(\d[\d.,]*)/i);
    if (mm) {
      const n = parseInt(mm[3]), vp = parseValor(mm[4]);
      const credor = mm[2].trim().replace(/^(o|a|os|as|meu|minha|meus|minhas|seu|sua)\s+/i, '').trim();
      const titulo = limpaArtigo(mm[1]);
      return { acao: 'criar_divida', tipo: 'parcelamento',
        titulo: titulo || mm[1].trim(), credor: credor || mm[2].trim(),
        valor_total: n * vp, valor_parcela: vp, parcelas_total: n, dia_vencimento: diaVenc };
    }
    // "comprei/parcelei <coisa> em Nx de Y" + tem "sem cartão" na mensagem
    mm = msg.match(/(?:comprei|parcelei|fiz uma compra de)\s+(.+?)\s+em\s+(\d+)\s*x\s+de\s+(\d[\d.,]*)/i);
    if (mm && semCartao) {
      const n = parseInt(mm[2]), vp = parseValor(mm[3]);
      const titulo = limpaArtigo(mm[1].replace(/\bsem\s+cart[ãa]o\b/i, '').replace(/\s+/g, ' '));
      return { acao: 'criar_divida', tipo: 'parcelamento',
        titulo: titulo || 'Compra parcelada', credor: null,
        valor_total: n * vp, valor_parcela: vp, parcelas_total: n, dia_vencimento: diaVenc };
    }
  }

  // --- PARCELAS (compra parcelada no cartão) ---
  //
  // Duas formas de dizer o dinheiro, e elas significam COISAS DIFERENTES:
  //   "em 3x de 79,80"                      → 79,80 é a PARCELA (total 239,40)
  //   "comprei de 3000 … em 10x"            → 3000  é o TOTAL   (parcela 300)
  //   "comprei 50 reais … em duas parcelas" → 50    é o TOTAL   (parcela 25)
  // ⚠️ Trocar uma pela outra multiplica ou divide o lançamento por N — o erro
  // mais caro possível aqui. Por isso a regra é literal: tem "de <valor>" na
  // cláusula ⇒ aquilo é a parcela; não tem ⇒ o valor solto da frase é o total.
  {
    const p = acharParcelamento(msg);
    if (p) {
      // Recorta a cláusula e lê o que sobrou — assim o cartão é reconhecido
      // tanto ANTES ("no itaú crédito em 3x de 79,80") quanto DEPOIS
      // ("em 12x de 250 no itaú crédito") dela.
      const resto = (msg.slice(0, p.ini) + ' ' + msg.slice(p.fim))
        .replace(/\s+/g, ' ').trim();
      const mResto = achatar(resto).match(
        /^(?:comprei|compra\s+de|parcelei|fiz\s+uma\s+compra\s+de|paguei)\s+(.*)$/i,
      );
      if (mResto) {
        const corpo = resto.slice(resto.length - mResto[1].length);
        const corpoPlano = achatar(corpo);

        // Separa "descrição" de "cartão" no ÚLTIMO conectivo: "fone do trabalho
        // no nubank crédito" tem dois, e o cartão é sempre o do fim.
        let descricao = corpo;
        let carteira = null;
        const reConect = /\s(?:no|na|nos|nas|pelo|pela|com|usando|cartao|cartão)\s+/gi;
        let mc; let ultimo = null;
        while ((mc = reConect.exec(corpoPlano)) !== null) ultimo = mc;
        if (ultimo) {
          descricao = corpo.slice(0, ultimo.index).trim();
          carteira = corpo.slice(ultimo.index + ultimo[0].length).trim();
        }

        // ⚠️ Tira o "de" das DUAS pontas: "comprei celular de 3000 … em 10x"
        // deixa "celular de" pendurado quando o valor sai do meio da frase.
        const limpa = (s) => (s || '')
          .replace(/^(?:de|da|do)\s+/i, '')
          .replace(/[,.;:]+$/, '')
          .replace(/\s+(?:de|da|do|por)$/i, '')
          .replace(/\s+/g, ' ').trim();
        descricao = limpa(descricao);
        carteira = limpa(carteira);

        // Tira o valor da descrição ("50 reais em roupas" → "roupas"), senão
        // ele vira parte do nome do lançamento.
        // ⚠️ `limpa` DE NOVO depois: tirar o número do MEIO da frase deixa a
        // preposição órfã ("celular de 3000" → "celular de").
        descricao = limpa(descricao
          .replace(/\b(?:r\$\s*)?\d[\d.,]*\s*(?:reais|conto|pila)?\s*(?:em|de)?\s*/i, '')
          .replace(/\s+/g, ' ').trim());

        const numParcelas = p.n;
        let valorParcela = p.valorParcela;
        let valorTotal;
        if (valorParcela != null) {
          valorTotal = Math.round(numParcelas * valorParcela * 100) / 100;
        } else {
          const total = acharValorTotalFora(msg, p.ini, p.fim);
          // Sem valor nenhum não dá pra lançar — vai pra IA em vez de chutar.
          if (!Number.isFinite(total) || total <= 0) return null;
          valorTotal = Math.round(total * 100) / 100;
          valorParcela = Math.round((valorTotal / numParcelas) * 100) / 100;
        }

        // Data da compra (ontem/dia 5/15-06) → base da 1ª parcela; some da
        // descrição pra não virar nome do lançamento.
        const dInfo = parseDataGasto(msg);
        if (dInfo) {
          const alvo = dInfo.matched.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          descricao = descricao
            .replace(new RegExp(`\\b${alvo}\\b`, 'i'), '')
            .replace(/\s+/g, ' ').trim();
        }

        return {
          acao: 'compra_parcelada',
          descricao: descricao || 'Compra parcelada',
          // `null` = a pessoa não disse o cartão. O handler PERGUNTA em vez de
          // adivinhar — parcelamento mora sempre num cartão específico.
          carteira: carteira || null,
          numParcelas,
          valorParcela,
          valorTotal,
          dataTx: dInfo ? dInfo.iso : null,
          categoria: detectarCategoria(descricao || msg),
        };
      }
    }
  }

  // Antecipar/pagar parcela: "antecipar parcela do fone", "pagar parcela fone",
  // "quitar parcelas da tv" (quitar/todas = marca todas as parcelas em aberto).
  if ((m = msg.match(/(antecipar|pagar|quitar)\s+(?:as\s+|a\s+)?parcelas?\s+(?:d[aeo]s?\s+)?(.+)/i))) {
    const todas = /\b(quitar|todas)\b/i.test(msg);
    return { acao: 'antecipar_parcela', termo: m[2].trim(), todas };
  }

  // CONSULTAR UMA COMPRA PARCELADA: "parcelas do presente da juliana",
  // "quantas parcelas faltam do celular", "valor da parcela da tv". É o MESMO
  // `listar_parcelas`, com um termo — ver services/consultaParcela.js.
  // Vem ANTES da regra de listar todas (senão "quantas parcelas faltam do
  // celular" listaria tudo e ignoraria o celular) e DEPOIS de registrar,
  // antecipar e quitar parcela, que continuam ganhando.
  {
    const termoParcela = extrairTermoParcela(msg);
    if (termoParcela) return { acao: 'listar_parcelas', termo: termoParcela };
  }

  // LISTAR compras parceladas em aberto: "parcelas", "minhas parcelas",
  // "como estão minhas parcelas", "quantas parcelas tenho pra pagar",
  // "compras parceladas", "parcelas em aberto". (Registro "em 3x" e
  // pagar/antecipar parcela já retornaram acima.)
  if (/^(?:minhas\s+|as\s+|ver\s+|listar\s+|mostrar\s+)?parcelas?(?:\s+(?:em\s+)?abert[oa]s?|\s+a\s+pagar|\s+pendentes?)?$/i.test(msg)
      || /\bcompras?\s+parcelad(?:a|as|o|os)\b/i.test(msg)
      || /\bparcelamentos?\b/i.test(msg)
      || /\bcomo\s+(?:est[ãa]o|t[ãa]o)\s+(?:as\s+|minhas\s+)?parcelas?\b/i.test(msg)
      || /\bquantas?\s+parcelas?\b/i.test(msg)
      || /\bparcelas?\s+(?:eu\s+)?(?:tenho|falta|faltam|restam?|devo)\b/i.test(msg)) {
    return { acao: 'listar_parcelas' };
  }

  if ((m = msg.match(/definir\s+fatura\s+dia\s+(\d{1,2})/i)))
    return { acao: 'set_fatura_dia', dia: parseInt(m[1]) };

  // PAGAR FATURA (aberta / fechada), inclusive PARCIAL e no passado:
  //   "pagar/quitar/paguei/quitei [a/minha] fatura [fechada] [do X]"  → paga tudo
  //   "paguei 100 [reais] da fatura [do X]"                           → parcial (R$100)
  // Cartão é OPCIONAL — sem ele, o handler usa o único cartão ou pergunta qual.
  // Vem ANTES do gasto genérico ("paguei 100 ...") pra não virar despesa solta.
  if ((m = msg.match(/^(?:pag(?:uei|o|ar|a)|quit(?:ei|ar|o))\s+(?:(\d[\d.,]*)(?:\s*(?:reais|conto?s?|pila|r\$))?\s+)?(?:d[ae]\s+|a\s+|minha\s+|toda\s+a\s+|o\s+)?fatura\b(.*)$/i))) {
    const valor = m[1] ? parseValor(m[1]) : null;
    const resto = (m[2] || '').trim();
    const fechada = /\b(fechada|anterior|passada|vencida|vencendo|atrasada)\b/i.test(resto) || /\bm[êe]s\s+passado\b/i.test(resto);
    const termo = resto
      .replace(/\b(fechada|anterior|passada|vencida|vencendo|atrasada|do\s+m[êe]s\s+passado|m[êe]s\s+passado)\b/gi, '')
      .replace(/^\s*d[oae]\s+/i, '').replace(/\s+/g, ' ').trim();
    return { acao: 'pagar_fatura', termo, fechada, valor };
  }

  // --- DÍVIDAS ---
  // "minhas dividas" / "listar dividas" / "dividas"
  if (/^(minhas\s+d[ií]vidas|listar\s+d[ií]vidas|d[ií]vidas)$/i.test(msg))
    return { acao: 'listar_dividas' };

  // "criar divida [tipo opcional] [nome/credor] [valor] em [N]x dia [D]"
  // Ex: "criar divida emprestimo nubank 5000 em 10x dia 15"
  if ((m = msg.match(/(?:criar|nova|adicionar)\s+d[ií]vida\s+(?:(emprestimo|empr[eé]stimo|financiamento|crediario|crediário|consignado|fies|rotativo|cheque\s+especial)\s+)?(.+?)\s+(\d[\d.,]*)(?:\s+em\s+(\d+)\s*x)?(?:\s+dia\s+(\d{1,2}))?$/i))) {
    const tipo = m[1]
      ? (/financiamento/i.test(m[1]) ? 'financiamento'
       : /crediario|crediário/i.test(m[1]) ? 'crediario'
       : /consignado/i.test(m[1]) ? 'consignado'
       : /fies/i.test(m[1]) ? 'fies'
       : /rotativo/i.test(m[1]) ? 'cartao_rotativo'
       : /cheque/i.test(m[1]) ? 'cheque_especial'
       : 'emprestimo')
      : 'emprestimo';
    const nome = m[2].trim();
    return {
      acao: 'criar_divida',
      titulo: nome, credor: nome, tipo,
      valor_total: parseValor(m[3]),
      parcelas_total: m[4] ? parseInt(m[4]) : null,
      dia_vencimento: m[5] ? parseInt(m[5]) : null,
    };
  }

  // "pagar divida nubank 250" / "pagar parcela divida nubank 250"
  if ((m = msg.match(/pagar\s+(?:parcela\s+)?d[ií]vida\s+(.+?)(?:\s+(\d[\d.,]*))?$/i))) {
    return { acao: 'pagar_divida', termo: m[1].trim(), valor: m[2] ? parseValor(m[2]) : null, tipo: 'parcela' };
  }

  // "antecipar divida nubank 500"
  if ((m = msg.match(/antecipar\s+d[ií]vida\s+(.+?)(?:\s+(\d[\d.,]*))?$/i))) {
    return { acao: 'pagar_divida', termo: m[1].trim(), valor: m[2] ? parseValor(m[2]) : null, tipo: 'antecipacao' };
  }

  // "quitar divida nubank" / "quitar divida nubank 1500"
  if ((m = msg.match(/quitar\s+d[ií]vida\s+(.+?)(?:\s+(\d[\d.,]*))?$/i))) {
    return { acao: 'quitar_divida', termo: m[1].trim(), valor: m[2] ? parseValor(m[2]) : null };
  }

  // "cancelar lembrete dividas" (global) / "cancelar lembrete divida nubank"
  // "parar lembrete(s) divida(s)" / "desativar lembrete divida nubank"
  if ((m = msg.match(/(?:cancelar|parar|desativar|desligar)\s+lembretes?\s+(?:d[ae]s?\s+)?d[ií]vidas?(?:\s+(.+))?$/i))) {
    return { acao: 'cancelar_lembrete_divida', termo: m[1]?.trim() || null };
  }

  // "ativar lembrete divida nubank" / "ativar lembretes dividas"
  if ((m = msg.match(/(?:ativar|reativar|ligar)\s+lembretes?\s+(?:d[ae]s?\s+)?d[ií]vidas?(?:\s+(.+))?$/i))) {
    return { acao: 'ativar_lembrete_divida', termo: m[1]?.trim() || null };
  }

  // --- ALTERAR UMA TRANSACAO ---
  //
  // Pedido de cliente (Fabio, 05/10/2026): poder ALTERAR o lancamento, nao
  // so excluir.
  //
  // ⚠️ RODA ANTES DA REGRA DE SALDO, e isso e MEDICAO, nao preferencia.
  // A regra de "ajustar/corrigir <algo> <numero>" logo abaixo sequestrava
  // "corrige o ultimo lancamento para 80" e devolvia alterar_saldo com
  // nome "ultimo lancamento" — a Sora ia acertar o saldo de uma conta que
  // nao existe. Medido antes de escrever: das 8 frases de alteracao, 7
  // caiam na IA e morriam la, e essa 1 era sequestrada.
  //
  // ⚠️ O detector recebe a mensagem ORIGINAL, nao a normalizada: e dela
  // que sai a descricao com a grafia que a pessoa escreveu ("Corrida de
  // Uber"), que e a sugestao 003 do mesmo cliente.
  const alteracaoTx = detectarAlteracao(message);
  if (alteracaoTx) return alteracaoTx;

  // --- CONTAS BANCÁRIAS ---
  // "deletar conta nubank"
  if ((m = msg.match(/deletar\s+conta\s+(.+)/i)))
    return { acao: 'deletar_conta', nome: m[1].trim() };

  // "adicionar 200 no inter"  ← bug corrigido
  if ((m = msg.match(/adicionar\s+(\d[\d.,]*)\s+(?:no|na)\s+(.+)/i)))
    return { acao: 'adicionar_saldo', nome: m[2].trim(), valor: parseValor(m[1]) };

  // "mude meu saldo do nubank pra 2000"  ← bug corrigido
  if ((m = msg.match(/(?:mude|altere|muda|muda)\s+(?:meu\s+)?saldo\s+d[oa]\s+(.+?)\s+(?:pra|para)\s+(\d[\d.,]*)/i)))
    return { acao: 'alterar_saldo', nome: m[1].trim(), valor: parseValor(m[2]) };

  // "ajustar nubank 850" / "ajustar mercado pago para 700" / "ajusta o saldo do inter pra 300"
  // AJUSTAR = conta que JÁ existe → alterar_saldo (com rastro de Ajuste). Sem essa
  // regra a frase caía na IA, que respondia set_wallet ("conta criada") e o saldo
  // mudava sem transação nenhuma. O "saldo"/"o"/"do" são opcionais.
  if ((m = msg.match(/^(?:ajustar|ajusta|corrigir|corrige)\s+(?:o\s+)?(?:saldo\s+(?:d[oa]\s+)?)?(.+?)\s+(?:pra|para|em|=)?\s*(\d[\d.,]*)\s*$/i)))
    return { acao: 'alterar_saldo', nome: m[1].trim(), valor: parseValor(m[2]) };

  // "transferir 200 do nubank pro inter"  ← bug corrigido
  if ((m = msg.match(/transferir\s+(\d[\d.,]*)\s+d[oa]\s+(.+?)\s+(?:pro|para|pra)\s+(?:[oa]\s+)?(.+)/i)))
    return { acao: 'transferir', valor: parseValor(m[1]), origem: m[2].trim(), destino: m[3].trim() };

  // --- REFEIÇÃO (nutrição/macros) → roteia pro Grow/Saúde ---
  // "comi 2 ovos e pão", "almocei arroz feijão e frango", "jantei...".
  // O cálculo (multi-alimentos, sem pontuação) é feito no handler via IA.
  if (/^(?:comi|almocei|jantei|lanchei|caf[eé]\s+da\s+manh[ãa])\s+\S/i.test(msg))
    return { acao: 'grow_refeicao' };

  // --- GASTOS ---
  // carteira_nome fica NULL quando o usuário não cita banco — assim o handler
  // roda a lógica inteligente (wallet padrão / conta única / perguntar qual).
  // ⚠️ "usando" / "via" / "através de" entram como separadores de CONTA.
  // Antes só valiam `no|na|pelo|pela|com`, então "gastei 3 no mercado USANDO a
  // conta inter" não achava banco nenhum: a frase inteira virava descrição e
  // `carteira_nome` saía null. Sem conta citada, o handler usa a conta PADRÃO
  // — e o usuário via o gasto cair no banco errado sem entender por quê
  // (relato real: "registrou a conta como mercado pago").
  if ((m = msg.match(/(gastei|paguei|comprei)\s+(\d[\d.,]*)\s+(?:em\s+|no\s+|na\s+|de\s+|com\s+|pra\s+|para\s+|pelo\s+|pela\s+)?(.+?)(?:\s+(?:no|na|pelo|pela|com|usando|via|atrav[eé]s\s+de)\s+(.+))?$/i))) {
    let descricao  = m[3].trim();
    let carteira   = m[4] ? m[4].trim() : null;
    // "loja, banco" — vírgula separa descrição do banco quando o usuário não
    // disse "no/na/com" (comum em áudio: "gastei 10 na Shopee, Nubank Crédito").
    if (!carteira && descricao.includes(',')) {
      const partes = descricao.split(',');
      descricao = partes[0].trim();
      carteira  = partes.slice(1).join(',').trim() || null;
    }
    descricao = descricao.replace(/[,;]+$/, '').trim();
    // ⚠️ A PONTUAÇÃO FINAL DA CARTEIRA — É O DEFEITO DO ÁUDIO.
    //
    // A linha acima limpava só a DESCRIÇÃO, e só `,` e `;`. Mas o Whisper
    // termina a frase com PONTO ("...no mercado com Inter."), e o ponto ficava
    // colado no nome: `carteira_nome: "inter."`. Aí `resolverCarteiraReal` não
    // casava com a conta "Inter" e a Sora perguntava de qual conta foi — mesmo
    // o usuário tendo dito o banco. Relato real de 03/09/2026, e por texto
    // nunca aparecia, porque ninguém digita ponto no fim de "com inter".
    //
    // O artigo sai junto porque "usando A conta inter" captura "a conta inter".
    if (carteira) {
      carteira = carteira
        .replace(/[.,;:!?]+$/, '')
        .replace(/^(?:[ao]s?|um|uma)\s+/i, '')
        .trim() || null;
    }
    // Data da transação (ontem/dia 5/15-06/segunda) → remove da descrição e conta.
    const dInfo = parseDataGasto(msg);
    if (dInfo) {
      const re = new RegExp(`\\b${dInfo.matched.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      descricao = descricao.replace(re, '').replace(/\s+/g, ' ').replace(/[,;]+$/, '').trim();
      if (carteira) carteira = (carteira.replace(re, '').replace(/\s+/g, ' ').trim() || null);
    }
    return {
      acao: 'salvar', tipo: 'Gasto',
      valor: parseValor(m[2]),
      dataTx: dInfo ? dInfo.iso : null,
      categoria: detectarCategoria(descricao),
      observacao: limparDescricao(descricao),   // só o item (ex: "padaria"), sem artigo/loja
      carteira_nome: carteira || null
    };
  }

  // Gasto com o VALOR NO FIM (introduzido por "por/de"): a forma natural
  // "comprei um hambúrguer no ifood POR 8,29", "paguei o almoço DE 25".
  // (o padrão acima só pega valor logo após o verbo: "gastei 50 no mercado").
  // Só casa se o "por/de" for seguido de número → não pega "paguei a conta de luz".
  if ((m = msg.match(/(gastei|paguei|comprei)\s+(.+?)\s+(?:por|de)\s+(?:r\$\s*)?(\d[\d.,]*)\s*$/i))) {
    let trecho = m[2].trim().replace(/[,;]+$/, '');
    const dInfo = parseDataGasto(msg);
    if (dInfo) {
      const re = new RegExp(`\\b${dInfo.matched.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      trecho = trecho.replace(re, '').replace(/\s+/g, ' ').replace(/[,;]+$/, '').trim();
    }
    return {
      acao: 'salvar', tipo: 'Gasto',
      valor: parseValor(m[3]),
      dataTx: dInfo ? dInfo.iso : null,
      // Categoria pela frase TODA (a loja é quem define: "no mercado livre");
      // descrição só com o item ("uma resistência no mercado livre" → "resistência").
      categoria: detectarCategoria(trecho),
      observacao: limparDescricao(trecho),
      carteira_nome: null,   // valor no fim → sem banco citado; handler usa a conta padrão
    };
  }

  // --- RECEITAS ---
  if ((m = msg.match(/(ganhei|recebi|caiu|depositaram|entrou)\s+(\d[\d.,]*)(?:\s+(?:no|na|pelo|de)\s+(.+))?/i))) {
    const dInfo = parseDataGasto(msg);
    let obs = m[3] ? m[3].trim() : '';
    if (dInfo && obs) obs = obs.replace(new RegExp(`\\b${dInfo.matched.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'), '').replace(/\s+/g, ' ').trim();
    return {
      acao: 'salvar', tipo: 'Recebimento',
      valor: parseValor(m[2]),
      dataTx: dInfo ? dInfo.iso : null,
      categoria: 'Recebimento',
      observacao: obs,   // descrição curta, não a frase inteira
      carteira_nome: null
    };
  }

  // --- APORTE EM META (poupança): "guardar 500 na meta viagem" ---
  if ((m = msg.match(/^(?:guardar|aplicar|aportar|colocar|poupar|separar|depositar|juntar)\s+(\d[\d.,]*)\s+(?:n[ao]\s+|pra\s+|para\s+(?:a\s+|o\s+)?|em\s+|d[ao]\s+)?meta\s+(.+)$/i)))
    return { acao: 'aporte_meta', valor: parseValor(m[1]), termo: m[2].trim() };

  // --- CRIAR CONTA BANCÁRIA / CARTÃO: "nubank 1000" ou "nubank crédito 5000" ---
  if ((m = msg.match(/^(nubank|inter|ita[uú]|bradesco|santander|caixa|c6\s*bank|mercado\s*pago|picpay|banco\s*do\s*brasil|safra)(\s+cr[eé]dito)?\s+(\d[\d.,]*)$/i))) {
    // Com "crédito" → cartão (set_cartao dispara o wizard de fechamento/vencimento/bandeira)
    if (m[2]) {
      return { acao: 'set_cartao', nome: m[1].trim(), limite: parseValor(m[3]),
               dia_fechamento: null, dia_vencimento: null, bandeira: null };
    }
    // Sem "crédito" → conta bancária comum (saldo)
    return { acao: 'set_wallet', nome: m[1].trim(), valor: parseValor(m[3]) };
  }

  // --- LIMITES ---
  if ((m = msg.match(/^limite\s+(?:geral\s+)?(\d[\d.,]*)$/i)))
    return { acao: 'set_meta', valor: parseValor(m[1]) };

  if ((m = msg.match(/limite\s+([a-zà-ú\s]+?)\s+(\d[\d.,]*)$/i)))
    return { acao: 'set_limite', categoria: m[1].trim(), valor: parseValor(m[2]) };

  if (/meus\s+limites/i.test(msg))
    return { acao: 'meus_limites' };

  // --- LEMBRETES ---
  if ((m = msg.match(/(lembrar|lembrete)\s+(pagar|receber)\s+(.+?)\s+dia\s+(\d{1,2})\/(\d{1,2})(?:\s+valor\s+(\d[\d.,]*))?/i)))
    return {
      acao: 'criar_lembrete',
      tipo: m[2], descricao: m[3].trim(),
      dia: parseInt(m[4]), mes: parseInt(m[5]) - 1,
      valor: m[6] ? parseValor(m[6]) : 0
    };

  // --- OFX / IMPORTAR EXTRATO → orienta usar o painel ---
  // Importação de OFX/CSV só existe no painel web; se o usuário pedir
  // pelo WhatsApp, orienta sem gastar IA.
  if (/\b(ofx|importar?\s+(extrato|ofx|csv|planilha)|extrato\s+(banc|ofx)|sincroniz\w*\s+extrato)\b/i.test(msg)) {
    return {
      acao: 'conversa',
      resposta:
        '📄 A importação de extrato (OFX/CSV) é feita pelo painel web, que mostra um preview pra você revisar antes de importar:\n\n' +
        '👉 forsora.com/transacoes → botão *Importar*\n\n' +
        'No app do seu banco: abra o extrato → *Exportar/Compartilhar* → escolha *OFX*.\n\n' +
        '💡 Aqui no WhatsApp você pode mandar *foto da nota/comprovante* que eu registro na hora!',
    };
  }

  // Pedido de LEMBRETE com data ("me lembra que amanhã tenho que X") NÃO pode
  // cair nos comandos simples só porque a frase menciona "painel/saldo/resumo".
  // Retorna null → o webhook roteia pro parser de agenda (cria o compromisso).
  if (/\b(me\s+)?lembr\w+\b/i.test(msg)
      && /\b(amanh[ãa]|hoje|depois\s+de\s+amanh|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado|domingo|semana|m[êe]s|dia\s+\d|\d{1,2}\/\d{1,2}|[àa]s?\s+\d{1,2}|\d{1,2}\s*h|daqui)\b/i.test(msg))
    return null;

  // ── CONSULTAR A FATURA DE UM CARTÃO ──────────────────────────────────────
  //
  // "fatura do nubank" · "relatório da fatura do mercado pago de outubro" ·
  // "extrato do cartão c6" · "quanto está a fatura do inter"
  //
  // ⚠️ VEM ANTES DO `resumo`, e é por isso que ela existe. Relato de set/2026:
  // "Relatório da fatura do mercado pago credito do mês de outubro" devolvia o
  // RESUMO GERAL do mês corrente — a regra ampla de `resumo|relat[oó]rio` logo
  // abaixo é um CATCH-ALL e engolia a frase inteira, perdendo o cartão E o mês.
  // Mesma família do catch-all de "gasto" já corrigido em set/2026.
  //
  // ⚠️ `pagar_fatura` roda MUITO antes (linha ~696) porque é AÇÃO, não
  // consulta — "paguei a fatura do nubank" nunca chega aqui.
  //
  // ⚠️ CONFIGURAR NÃO É CONSULTAR — e esta guarda conserta uma REGRESSÃO que
  // a regra acima introduziu em set/2026. Medido contra a versão anterior
  // (`git show <commit>^`):
  //
  //     "fatura do nubank fecha dia 5"
  //        antes  -> null  (ia pra IA, que configura o fechamento)
  //        depois -> fatura_cartao, termo "nubank fecha dia 5"
  //
  // Ou seja: quem tentava AJUSTAR a data de fechamento recebia um relatório,
  // e o cartão continuava com a data errada. Achado numa auditoria que
  // comparou as ações do webhook com o que a Central anuncia.
  //
  // ⚠️ A guarda é de FORMA, não de palavra: "fecha/vence dia N". Barrar
  // "fecha" solto quebraria "qual a fatura que fecha esse mês?", que é
  // consulta legítima — o que distingue é o DIA explícito.
  //
  // ⚠️ `set_fatura_dia` continua ESTREITO (só casa "definir fatura dia N"),
  // então a frase volta a cair na IA, que é exatamente o comportamento de
  // antes. Restaurar, não inventar: ampliar o parser de configuração é outro
  // trabalho, com eval próprio.
  const configurandoData = /\b(?:fecha|fechamento|vence|vencimento|venc)\s*(?:no|em|para|pro|pra)?\s*(?:o\s+)?dia\s*\d{1,2}\b/i.test(msg);

  if (/\bfatura\b|\bextrato\b/i.test(msg) && !/\bfaturamento\b/i.test(msg) && !configurandoData) {
    const termo = termoDoCartao(msg);
    // "extrato" sem falar em fatura nem cartão é da CONTA (handlers/extratoConta.js).
    const extratoConta = !/\bfaturas?\b|\bcart(?:ao|ão|oes|ões)(?![a-zà-ú])|\bcr[eé]dito\b/i.test(msg);
    if (termo) return { acao: 'fatura_cartao', termo, competencia: competenciaPedida(msg), ...(extratoConta ? { extratoConta } : {}) };
  }

  // --- COMANDOS SIMPLES ---
  // "painel" só vira comando em mensagem curta (ex.: "painel", "abrir painel") —
  // não quando a palavra aparece no meio de uma frase ("...da aba de estudos do painel").
  if (/\bpainel\b/i.test(msg) && msg.trim().split(/\s+/).length <= 5) return { acao: 'painel' };
  if (/\bsaldo\b/i.test(msg))          return { acao: 'ver_saldos' };
  if (/\b(resumo|relat[oó]rio)\b/i.test(msg)) return { acao: 'resumo', periodo: detectarPeriodo(msg) || 'mes' };
  if (/\banalisar\b/i.test(msg))       return { acao: 'analisar' };
  if (/\b(ajuda|help|menu)\b/i.test(msg)) return { acao: 'ajuda' };
  if (/\bdividendos\b|\bproventos\b/i.test(msg)) return { acao: 'ver_dividendos' };

  // Normaliza sem acento — o \b do regex não casa antes de "última" (ú não
  // é word char ASCII), então testamos no texto sem acento.
  const semAcento = msg.normalize('NFD').replace(/[̀-ͯ]/g, '');

  // "cancela" / "cancelar" SOZINHO (ou "cancela isso/esse gasto/o último") = DESFAZER
  // o último lançamento — é o que a pessoa quer logo depois de lançar errado.
  // NÃO é cancelar plano/assinatura/recorrência/lembrete/resumo: essas têm regras
  // próprias ACIMA (exigem a palavra-chave) e já retornaram. A lista abaixo é trava
  // extra pra nunca virar "apagar" quando o alvo do cancelamento é outra coisa.
  if (/^\s*cancela(r)?\b/i.test(semAcento)
      && msg.trim().split(/\s+/).length <= 4
      && !/\b(plano|assinatura|mensalidade|inscricao|premium|platinum|basico|sora|recorren|lembrete|divida|fatura|resumo|conta|cartao|cartoes)/i.test(semAcento))
    return { acao: 'apagar' };

  if (/(excluir|apagar|deletar|desfazer)/i.test(semAcento)) {
    // "última"/"último"/"desfazer último lançamento" → apaga a última
    if (/(ultim|desfaz)/i.test(semAcento)) return { acao: 'apagar' };
    // Pega o ÚLTIMO trecho de 6 alfanuméricos — o id fica no fim da frase.
    // Evita capturar "exclui" (de "excluir") como id.
    const ids = semAcento.match(/[a-z0-9]{6}/gi);
    const idCurto = ids && ids.length ? ids[ids.length - 1].toUpperCase() : null;
    return { acao: 'apagar', idCurto };
  }

  // Consultas de gasto: "gastos com alimentação" (assunto) vs "quanto gastei esse
  // mês / hoje" (total). Só vira BUSCA quando há um assunto EXPLÍCITO depois de
  // preposição (com/de/em/no/na/sobre); senão é RESUMO do período. Frases de
  // análise ("no que gasto mais", "onde tô gastando demais") caem no resumo, que
  // já mostra o ranking por categoria — e o que fugir do padrão vai pra IA.
  // (Registros "gastei 50 no mercado" já retornaram lá em cima.)
  // GASTOS POR CARTÃO / CONTA (visão agregada): "gastos dos meus cartões",
  // "quanto gastei nas contas", "gastos por cartão e conta". Registro de gasto
  // ("gastei 50 no cartão nubank") já retornou lá em cima (tem valor). Só entra
  // aqui a PERGUNTA genérica sobre cartões/contas (não "conta de luz").
  // ═══════════════════════════════════════════════════════════════════════════
  // ⚠️ AS REGRAS DE GASTO ABAIXO SÓ VALEM SE A FRASE FOR PERGUNTA.
  //
  // Antes elas eram um CATCH-ALL: qualquer frase contendo
  // "gasto/gastei/gastar" que chegasse aqui virava `buscar` ou `resumo` —
  // nunca `null`, então nunca alcançava a IA. Medido em 24 frases: as 10
  // consultas legítimas acertavam, e TODAS as 14 outras intenções eram
  // sequestradas. "quero cadastrar um gasto fixo" virava resumo do mês,
  // "apaga o gasto do mercado" virava BUSCA, "o que é um gasto fixo" virava
  // resumo.
  //
  // A inversão é o ponto: em vez de aceitar tudo que tem "gasto" e tentar
  // excluir as exceções (lista infinita), agora se EXIGE um sinal de
  // pergunta. O que não tiver sinal devolve `null` e segue pra IA, que
  // entende a frase inteira — é a regra "nunca deixe o regex chutar".
  //
  // Os sinais, e por que cada um está aqui:
  //  · `?` ou palavra interrogativa (quanto/qual/quais/quando/onde/quem);
  //  · "no que / em que" — cobre "no que gasto mais";
  //  · verbo de EXIBIR (mostra/lista/ver/traz/resume/total);
  //  · a frase COMEÇAR falando de gastos ("meus gastos", "gastos com X") —
  //    frase nominal sem verbo é pergunta por natureza. Registro que começa
  //    com "gastei 50..." já retornou muito antes daqui, porque tem VALOR;
  //  · "gast* mais/demais/muito" — as frases de análise.
  //
  // ⚠️ NÃO é uma lista de exclusão de verbos ("cadastrar", "editar", …). Essa
  // foi a tentação: ela cresce pra sempre e erra em "quero VER meus gastos",
  // que tem "quero" e é pergunta de verdade.
  // ═══════════════════════════════════════════════════════════════════════════
  const PERGUNTA_DE_GASTO = new RegExp([
    String.raw`\?`,
    String.raw`\b(?:quanto|quantos|quanta|quantas|qual|quais|quando|onde|quem)\b`,
    String.raw`\b(?:n[oa]|em)\s+que\b`,
    String.raw`\b(?:mostr\w+|exib\w+|list\w+|ver|vejo|veja|v[eê]|traz\w*|trag\w+|resum\w+|total|extrato)\b`,
    String.raw`^\s*(?:os\s+|as\s+|meus\s+|minhas\s+)?gast\w+`,
    String.raw`\bgast\w*\s+(?:mais|demais|muito|bastante)\b`,
  ].join('|'), 'i');
  const ehPerguntaDeGasto = PERGUNTA_DE_GASTO.test(msg);

  if (ehPerguntaDeGasto && /\bgast\w+/i.test(msg)
      && (/\bcart[ãa]o\b|\bcart[õo]es\b|\bcontas\b|\bconta\s+banc\w*/i.test(msg))) {
    return { acao: 'gastos_carteiras' };
  }

  if (ehPerguntaDeGasto && /\bgast(?:o|os|ei|ar|ando|amos|aria)\b/i.test(msg)) {
    const mm = msg.match(/\bgast\w+\b[^?!.]*?\b(?:com|de|d[oa]s?|em|n[oa]s?|sobre)\s+(.+)$/i);
    if (mm) {
      // ⚠️ O PERÍODO SAI DE DENTRO DO TERMO. "quanto gastei com mercado livre
      // EM SETEMBRO" casava o termo até o fim da frase e ia buscar por
      // "mercado livre em setembro" — nome que não existe em transação
      // nenhuma, então a resposta era "nenhum gasto encontrado". O mês tem de
      // sair do termo E virar filtro de data.
      const extenso = parsePeriodoExtenso(msg);

      // Sobra a categoria/lugar: filtro por PALAVRA INTEIRA (não usa \b, que em JS
      // corta vogal acentuada — "alimentação" viraria "alimentaçã").
      const STOP = new Set(['o','a','os','as','um','uma','meu','minha','meus','minhas',
        'esse','essa','este','esta','mes','mês','semana','hoje','ontem','ano','dia',
        'passado','passada','atual','geral',
        // Preposições e ligações que sobram quando o período sai do meio da
        // frase ("mercado livre EM setembro", "iFood NOS ÚLTIMOS 3 meses").
        'em','no','na','nos','nas','de','do','da','dos','das','e','entre','ultimo','ultimos',
        'último','últimos','ultima','ultimas','última','últimas','meses']);

      // Tira do termo os trechos que o parser já consumiu (o nome do mês, o
      // "últimos 3 meses"), comparando sem acento pra "março" bater com "marco".
      const semAcento = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const consumidos = new Set((extenso?.casou || []).map(semAcento));

      const termo = mm[1].replace(/[?!.,;:]+/g, ' ').trim()
        .split(/\s+/)
        .filter((w) => w && !STOP.has(w.toLowerCase()) && !consumidos.has(semAcento(w))
          && !/^\d{1,2}$/.test(w))
        .join(' ').trim();

      if (termo) {
        return {
          acao: 'buscar',
          termo,
          periodo: detectarPeriodo(msg) || undefined,
          // ⚠️ Vai como DATAS, não como rótulo: "julho e agosto" e "últimos 3
          // meses" não cabem no enum de `intervaloPeriodo`, e inventar rótulo
          // novo pra cada combinação de mês seria uma lista sem fim.
          ...(extenso ? { intervalo: { inicio: extenso.inicio.toISOString(), fim: extenso.fim.toISOString(), label: extenso.label } } : {}),
        };
      }
    }
    return { acao: 'resumo', periodo: detectarPeriodo(msg) || 'mes' };
  }

  // Não reconheceu → vai para a IA (linguagem natural / perguntas soltas)
  return null;
}

module.exports = { interpretarRapido, detectarCategoria, detectarPeriodo, parsePeriodoExtenso, competenciaPedida };