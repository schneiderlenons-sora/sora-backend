// "Amanhã" dito às 22h30. O servidor roda em UTC e, depois das 21h de São Paulo,
// a Agenda do WhatsApp marcava um dia a mais (dez/2026). Rodar: npm run eval:agenda-noite
process.env.TZ = 'UTC';
const R = Date, T = R.parse('2026-10-06T01:30:00Z'); // segunda, 05/10/2026, 22h30 em SP
global.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } };
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'x';
const { parseDataPt } = require('../src/handlers/grow');
let falhas = 0;
for (const [frase, dia] of [
  ['dentista hoje 23h', '2026-10-05'], ['dentista amanhã 9h', '2026-10-06'], ['dentista depois de amanhã', '2026-10-07'],
  ['dentista segunda 23h', '2026-10-05'], ['dentista terça 9h', '2026-10-06'], ['dentista dia 5 às 23h', '2026-10-05'],
  ['dentista dia 4', '2026-11-04'], ['dentista dia 5 de outubro', '2026-10-05'],
]) {
  const veio = parseDataPt(frase)?.iso;
  if (veio !== dia) { falhas++; console.log(`✗ ${frase}: esperado ${dia}, veio ${veio}`); }
}
console.log(falhas ? `${falhas} falha(s)` : '✅ 8 verificações');
process.exit(falhas ? 1 : 0);
