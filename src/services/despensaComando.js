// =============================================================================
// DESPENSA por mensagem — só LEITURA da frase (sem banco, sem IA).
//
// ⚠️ RODA ANTES DO INTERPRETADOR DE FINANÇAS, então tem de ser estrito: "usei
// 50 no mercado", "peguei um uber" e "usei 200 do cartão" são dinheiro. Duas
// travas: frase com cara de dinheiro nunca é despensa; e, sem a palavra
// "despensa", só vale se o item EXISTIR na despensa da pessoa (`fraca`).
// =============================================================================
const { lerNumero, arred, unidadeDe } = require('./despensa');

const POR_EXTENSO = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10,
  onze: 11, doze: 12, quinze: 15, vinte: 20, 'meia duzia': 6, 'uma duzia': 12, meio: 0.5, meia: 0.5,
};
const NUM = `(\\d+(?:[.,]\\d+)?|${Object.keys(POR_EXTENSO).sort((a, b) => b.length - a.length).join('|')})`;
const DINHEIRO = /r\$|\b(reais|real|centavos?|pix|cartao|credito|debito|dinheiro|conta|saldo|emprestad\w*|limite|fatura|boleto)\b|\bpor \d/;
const PREPOSICAO = /^(?:no|na|nos|nas|num|numa|em|pra|para|com|pro|ao|do meu|da minha)\b/;

const limpar = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/^\s*sora[,!.:\s]+/, '').replace(/[!?.…]+\s*$/, '').replace(/\s+/g, ' ').trim();
const numero = (s) => (s == null ? null : (POR_EXTENSO[s] ?? lerNumero(s)));

// "2 pacotes de arroz", "1,5 kg de feijão": a medida sai do nome.
const MEDIDAS = [
  [/^(?:kgs?|quilos?|kilos?)\s+(?:de\s+)?/, 'kg', 1], [/^(?:gramas?|grs?|g)\s+(?:de\s+)?/, 'g', 1],
  [/^(?:litros?|l)\s+(?:de\s+)?/, 'L', 1], [/^ml\s+(?:de\s+)?/, 'ml', 1],
  [/^(?:pacotes?|pcts?)\s+(?:de\s+)?/, 'pct', 1], [/^(?:caixas?|cx)\s+(?:de\s+)?/, 'cx', 1],
  [/^(?:unidades?|uns?)\s+(?:de\s+)?/, 'un', 1],
];
function separarMedida(resto) {
  for (const [re, unidade] of MEDIDAS) if (re.test(resto)) return { unidade, nome: resto.replace(re, '').trim() };
  return { unidade: null, nome: resto };
}

/** Uma parte: "2 pastas de dente" → { qtd, unidade, nome }. Null se não houver nome. */
function lerParte(txt, { exigeNumero = false } = {}) {
  let s = txt.trim(), tudo = false;
  const m = s.match(new RegExp(`^(?:mais |so |ainda )?${NUM}\\s*(?=[a-z])(.*)$`));
  let qtd = null;
  if (m) { qtd = numero(m[1]); s = m[2].trim(); }
  else {
    if (exigeNumero) return null;
    const u = s.match(/^(?:o |a |os |as )?ultim[oa]s? (.+)$/);
    if (u) { tudo = true; s = u[1]; }
    s = s.replace(/^(?:os?|as?|mais)\s+/, '');
  }
  if (Number.isNaN(qtd) || qtd === 0 || PREPOSICAO.test(s)) return null;
  const medida = qtd === null ? { unidade: null, nome: s } : separarMedida(s);
  const nome = medida.nome.replace(/^d[eoa]s?\s+/, '').trim();
  if (nome.length < 2 || nome.length > 60 || /\d/.test(nome)) return null;
  return { qtd, unidade: medida.unidade, nome, ...(tudo ? { tudo: true } : {}) };
}

/** "2 ovos e 1 leite" → duas partes; "pasta de dente e gengiva" → uma só. */
function lerPartes(txt, opts) {
  // A vírgula de "1,5 kg" não separa nada (só vale se não houver dígito antes).
  const pedacos = txt.split(new RegExp(`(?:(?<!\\d),\\s*(?:e\\s+)?|\\s+e\\s+)(?=(?:${NUM.slice(1, -1)})\\s*[a-z])`));
  const partes = pedacos.map((p) => lerParte(p, opts));
  return partes.length && partes.length <= 8 && partes.every(Boolean) ? partes : null;
}

/**
 * → { acao: 'usar'|'somar'|'definir'|'consultar', itens, fraca } ou null.
 * `fraca`: a frase não fala em despensa; só vale se o item já existir lá.
 */
function lerComandoDespensa(texto) {
  if (/\n/.test(String(texto || '').trim())) return null;
  const t = limpar(texto);
  if (!t || t.length > 140 || DINHEIRO.test(t)) return null;

  const NA = '(?:n|d)a (?:minha |nossa )?despensa';
  let m;
  if ((m = t.match(new RegExp(`^(?:eu )?(?:ja )?(?:usei|peguei|consumi|abri|gastei|acabei de (?:usar|pegar|abrir))\\s+(.+?)(\\s+${NA})?$`)))) {
    // "gastei" sozinho é dinheiro: só com a despensa na frase.
    if (/^(?:eu )?(?:ja )?gastei/.test(t) && !m[2]) return null;
    const itens = lerPartes(m[1]);
    // "usei 2 ovos no bolo": o "no bolo" não é nome. Só em usei/consumi:
    // "peguei leite no mercado" é compra.
    if (itens && /\b(usei|consumi|acabei de usar)\b/.test(t)) {
      for (const p of itens) {
        const curto = p.nome.replace(/\s+(?:nos?|nas?|num|numa|pra|para|pro|hoje|ontem|agora)\b.*$/, '');
        if (curto !== p.nome) p.curto = curto;
      }
    }
    return itens && { acao: 'usar', itens, fraca: !m[2] };
  }
  if ((m = t.match(new RegExp(`^(?:tira|tirar|tire|tirei|retira|retirei|remove|remover|baixa|da baixa (?:em|de|no|na)|dar baixa (?:em|de|no|na)|dei baixa (?:em|de|no|na))\\s+(.+?)(\\s+${NA})?$`)))) {
    if (!m[2] && !/\bbaixa\b/.test(t)) return null;
    const itens = lerPartes(m[1]);
    return itens && { acao: 'usar', itens, fraca: !m[2] };
  }
  if ((m = t.match(/^(?:coloca|colocar|coloque|coloquei|bota|botar|botei|adiciona|adicionar|adicione|adicionei|guarda|guardar|guardei|poe|por|pus|acrescenta|acrescentar|acrescentei)\s+(.+?)\s+na (?:minha |nossa )?despensa$/))) {
    const itens = lerPartes(m[1]);
    return itens && { acao: 'somar', itens, fraca: false };
  }
  // "comprei 5 pastas de dente pra despensa": sem isto virava despesa de R$ 5.
  // ⚠️ "comprei 50 de arroz pra despensa" é valor (50 DE arroz): fica pras finanças.
  if ((m = t.match(/^(?:eu )?(?:ja )?(?:comprei|compramos|trouxe|repus|repor|repoe|reponha|chegou|chegaram)\s+(.+?)\s+(?:na|pra|para|para a|pra a) (?:minha |nossa )?despensa$/))) {
    if (new RegExp(`(?:^|,|\\se)\\s*${NUM}\\s+d[eoa]s?\\s`).test(m[1])) return null;
    const itens = lerPartes(m[1]);
    return itens && { acao: 'somar', itens, fraca: false };
  }
  if ((m = t.match(/^(?:eu |a gente |nos )?(?:ainda )?(?:tenho|temos|tem)\s+(.+?)\s+(na (?:minha |nossa )?despensa|em casa)$/))) {
    const itens = lerPartes(m[1], { exigeNumero: true });
    return itens && { acao: 'definir', itens, fraca: m[2] === 'em casa' };
  }
  if ((m = t.match(/^quant[oa]s?\s+(?:de\s+)?(.+?)\s+(?:ainda )?(?:eu |a gente |nos )?(?:ainda )?(?:tenho|temos|tem|sobrou|sobraram|resta|restam)(\s+(?:na (?:minha |nossa )?despensa|em casa))?$/))) {
    const p = lerParte(m[1]);
    return p && { acao: 'consultar', itens: [p], fraca: !/despensa/.test(m[2] || '') };
  }
  return null;
}

// ── Achar o item pelo nome ───────────────────────────────────────────────────
const VAZIAS = new Set(['de', 'do', 'da', 'dos', 'das', 'com', 'para', 'pra', 'o', 'a', 'os', 'as', 'e', 'em']);
const singular = (p) => (p.length <= 3 ? p
  : /(oes|aes|aos)$/.test(p) ? `${p.slice(0, -3)}ao`
    : /[aeiou]is$/.test(p) && p.length > 4 ? `${p.slice(0, -2)}l`
      : /ns$/.test(p) ? `${p.slice(0, -2)}m`
        : /[rz]es$/.test(p) ? p.slice(0, -2)
          : /s$/.test(p) && !/ss$/.test(p) ? p.slice(0, -1) : p);
const palavras = (nome) => limpar(nome).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
  .filter((p) => p && !VAZIAS.has(p)).map(singular);
const chaveNome = (nome) => palavras(nome).join(' ');

/** Itens da despensa que a pessoa pode ter querido dizer: nome igual vence. */
function acharItens(despensa, nome) {
  const alvo = palavras(nome);
  if (!alvo.length) return [];
  const lista = (despensa || []).map((d) => ({ d, p: palavras(d.nome) })).filter((x) => x.p.length);
  const iguais = lista.filter((x) => x.p.length === alvo.length && x.p.join(' ') === alvo.join(' '));
  if (iguais.length) return iguais.map((x) => x.d);
  // ⚠️ Só neste sentido: "leite" acha "Leite integral", mas "leite condensado"
  // NÃO pode dar baixa em "Leite".
  return lista.filter((x) => alvo.every((p) => x.p.includes(p))).map((x) => x.d);
}

/** O nome como a pessoa escreveu ("Café"), pra cadastrar com acento. */
function nomeEscrito(texto, nome) {
  const orig = String(texto || '').normalize('NFC').replace(/\s+/g, ' ');
  const plano = [...orig].map((c) => c.normalize('NFD')[0].toLowerCase()).join('');
  const i = plano.length === orig.length ? plano.lastIndexOf(nome) : -1;
  const s = i >= 0 ? orig.slice(i, i + nome.length) : nome;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "Pastas de dente" → "Pasta de dente". Só a 1ª palavra e só no caso simples. */
function nomeNoSingular(nome) {
  const [p, ...resto] = nome.split(' ');
  if (resto.length && !/^(d[eoa]s?|para|pra|com|sem|em)$/i.test(resto[0])) return nome;
  const s = p.length <= 3 ? p : /(ões|ães|ãos)$/i.test(p) ? `${p.slice(0, -3)}ão` : /[aeoáéóâêô]s$/i.test(p) ? p.slice(0, -1) : p;
  return [s, ...resto].join(' ');
}

/** Pro exemplo "tenho 5 pastas de dente": nome curto terminado em vogal. Na dúvida, fica como está. */
function nomeNoPlural(nome) {
  const [p, ...resto] = String(nome || '').toLowerCase().split(' ');
  if (!/[aeoáéóâêô]$/.test(p) || /ão$/.test(p) || (resto.length && !/^(d[eoa]s?|para|pra|com|sem|em)$/.test(resto[0]))) return [p, ...resto].join(' ');
  return [`${p}s`, ...resto].join(' ');
}

/** "o que está acabando?", "minha despensa": ver a lista, sem gastar IA (ia parar em contas a pagar). */
const ehVerDespensa = (texto) => /^(?:(?:ver |mostra |mostrar |abrir )?(?:a |minha |a minha )?despensa|o que (?:ta|esta|tem) (?:acabando|na despensa)(?: em casa)?|(?:o )?que falta em casa)$/.test(limpar(texto));

const FAMILIA = { kg: ['massa', 1000], g: ['massa', 1], L: ['volume', 1000], ml: ['volume', 1] };
/** Converte a medida da frase pra do item (300 g num item em kg = 0,3). Null = não dá. */
function converter(qtd, de, para) {
  const p = unidadeDe(para);
  if (!de || de === p) return qtd;
  const a = FAMILIA[de], b = FAMILIA[p];
  if (a && b && a[0] === b[0]) return arred(qtd * a[1] / b[1]);
  // pacote/caixa/unidade são todos "um de cada"; peso contra unidade não dá.
  return a || b ? null : qtd;
}

module.exports = { lerComandoDespensa, acharItens, chaveNome, nomeEscrito, nomeNoSingular, nomeNoPlural, ehVerDespensa, converter, limpar };
