// EVAL da PRESSÃO ARTERIAL: faixas, validação, médias e, principalmente, o
// comando do WhatsApp não embolar com os outros. Rodar: npm run eval:pressao
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'x';
const fs = require('fs'), path = require('path');
const P = require('../src/services/pressao');
const AGORA = new Date('2026-12-08T17:32:00Z'); // 14h32 em SP
let n = 0, f = 0;
const ok = (t, c, x) => { n++; if (!c) { f++; console.log('✗', t, x === undefined ? '' : JSON.stringify(x)); } };
const ler = (t) => P.lerComandoPressao(t, AGORA);

// ── Faixas ──
for (const [s, d, q] of [[110, 70, 'ok'], [129, 79, 'ok'], [120, 80, 'limite'], [130, 70, 'limite'], [134, 84, 'limite'], [135, 70, 'acima'], [120, 85, 'acima'], [179, 109, 'acima'],
  [180, 90, 'muito_alta'], [150, 110, 'muito_alta'], [89, 60, 'baixa'], [110, 59, 'baixa'], [90, 60, 'ok'], [140, 55, 'acima']]) ok(`faixa ${s}/${d}`, P.faixaDe(s, d) === q, P.faixaDe(s, d));

// ── Validação ──
const val = (b) => P.validarPressao(b, AGORA);
ok('12/8 vira 120/80', val({ sistolica: '12', diastolica: '8' }).linha.sistolica === 120 && val({ sistolica: 12, diastolica: 8 }).linha.diastolica === 80);
ok('12,5/8,5 vira 125/85', JSON.stringify(Object.values(val({ sistolica: '12,5', diastolica: '8,5' }).linha).slice(0, 2)) === '[125,85]');
ok('120/8 (misturado)', val({ sistolica: 120, diastolica: 8 }).linha.diastolica === 80);
for (const [t, b] of [['invertida', { sistolica: 80, diastolica: 120 }], ['iguais', { sistolica: 80, diastolica: 80 }], ['vazia', {}], ['texto', { sistolica: 'abc', diastolica: 80 }], ['absurda', { sistolica: 400, diastolica: 80 }], ['só uma', { sistolica: 120 }],
  ['pneu 32/30', { sistolica: 32, diastolica: 30 }], ['pulso 5', { sistolica: 120, diastolica: 80, pulso: 5 }], ['amanhã', { sistolica: 120, diastolica: 80, data: '2026-12-09' }], ['hoje às 20h', { sistolica: 120, diastolica: 80, hora: '20:00' }], ['30/02', { sistolica: 120, diastolica: 80, data: '2026-02-30' }]]) ok(`recusa ${t}`, !!val(b).erro, val(b));
ok('aceita hoje às 14:35 (relógio adiantado)', !val({ sistolica: 120, diastolica: 80, hora: '14:35' }).erro);
ok('aceita ontem às 23h', !val({ sistolica: 120, diastolica: 80, data: '2026-12-07', hora: '23:00' }).erro);

// ── Médias ──
const reg = (dia, s, d, hora) => ({ data: dia, sistolica: s, diastolica: d, hora, pulso: null });
const a = P.analisar([reg('2026-12-08', 140, 90, '08:00'), reg('2026-12-08', 130, 80, '20:00'), reg('2026-12-07', 135, 85, '08:00'), reg('2026-12-06', 135, 85, '07:00'), reg('2026-12-06', 140, 86, '21:00'), reg('2026-12-05', 130, 84, '19:00'), reg('2026-10-01', 200, 120, null)], '2026-12-08');
ok('média de 30 dias ignora a antiga', a.resumos[30].sistolica === 135 && a.resumos[30].medidas === 6 && a.resumos[30].dias === 4, a.resumos[30]);
ok('manhã e noite separadas', a.resumos[30].manha.sistolica === 137 && a.resumos[30].noite.sistolica === 133, a.resumos[30]);
ok('avisa pela média', /135\/85/.test(a.aviso), a.aviso);
ok('uma medida alta não gera aviso de média', P.analisar([reg('2026-12-08', 170, 100, null)], '2026-12-08').aviso === null);
ok('sem registro', P.analisar([], '2026-12-08').resumos[30] === null);

// ── WhatsApp: É medida ──
for (const [t, s, d, extra = {}] of [
  ['minha pressão tá 12/8', 120, 80, { hora: '14:32', data: '2026-12-08' }], ['Minha pressão está 12 por 8.', 120, 80], ['MINHA PRESSAO TA 12X8', 120, 80], ['pressão 130 por 85', 130, 85], ['pressão 12,5 por 8,5', 125, 85],
  ['medi a pressão, deu 14 por 9', 140, 90], ['medi minha pressão e deu 14/9', 140, 90], ['acabei de medir a pressão: 13/8', 130, 80], ['tirei a pressão agora 11 por 7', 110, 70], ['pressão arterial 128/84 ontem às 22h', 128, 84, { data: '2026-12-07', hora: '22:00' }],
  ['pressão 120/80 pulso 70', 120, 80, { pulso: 70 }], ['pressão 120 x 80, 72 bpm, às 8h', 120, 80, { pulso: 72, hora: '08:00' }], ['pressão 120/80 batimentos 65 ontem', 120, 80, { pulso: 65, data: '2026-12-07', hora: null }], ['pressão 12/8 às 7h30', 120, 80, { hora: '07:30' }],
  ['minha pressão tá doze por oito', 120, 80], ['minha pressão está dezesseis por dez', 160, 100], ['pressão 12/8 10/11', 120, 80, { data: '2026-11-10', hora: null }], ['pressão 12/8 dia 5', 120, 80, { data: '2026-12-05' }], ['hoje minha pressão tá 12/8', 120, 80], ['Oi Sora, minha pressão deu 11 por 7', 110, 70],
  ['minha pressão subiu pra 18/11', 180, 110], ['estou com a pressão 15/10', 150, 100], ['tô com pressão alta, 15 por 10', 150, 100], ['anota minha pressão 12/8', 120, 80], ['pressão 12/8 de manhã', 120, 80, { hora: null, observacao: 'de manhã' }], ['pressão 13/9 depois de correr', 130, 90, { observacao: 'depois de correr' }],
  ['estou com dor de cabeça, minha pressão tá 18/11', 180, 110, { observacao: 'estou com dor de cabeça' }], ['minha pressão tá 15/10, já tomei o remédio', 150, 100, { observacao: 'já tomei o remédio' }], ['pressão 12/8 no braço esquerdo', 120, 80, { observacao: 'no braço esquerdo' }],
]) {
  const c = ler(t), v = c?.tipo === 'medida' ? val(c) : {};
  ok(`medida: ${t}`, v.linha?.sistolica === s && v.linha?.diastolica === d && Object.entries(extra).every(([k, x]) => v.linha[k] === x), c);
}
// ── Outros tipos ──
for (const [tipo, frases] of Object.entries({
  pergunta: ['como está minha pressão?', 'minha pressão', 'qual a média da minha pressão', 'histórico da pressão', 'ver minha pressão', 'qual foi minha última pressão'],
  sem_numero: ['minha pressão tá alta', 'estou com pressão alta', 'minha pressão subiu', 'minha pressão está muito baixa'],
  ajuda: ['minha pressão tá 12', 'minha pressão 12/8 e 13/9'],
  outra_pessoa: ['a pressão da minha mãe tá 18/11', 'minha mãe tá com a pressão 15/9', 'pressão do meu pai 14/9'],
})) for (const t of frases) ok(`${tipo}: ${t}`, ler(t)?.tipo === tipo, ler(t));
ok('pressão 8/12 não é gravada', !!val(ler('pressão 8/12')).erro);

// ── NÃO pode capturar ──
for (const t of ['12/8', '12 por 8', '120/80', 'paguei 12/80', 'gastei 120 na farmácia', 'gastei 80 com remédio de pressão', 'comprei panela de pressão 120', 'panela de pressão 12/8', 'comprei uma panela de pressão em 12x de 8', 'remédio da pressão 50', 'remédio de pressão 12x8', 'aparelho de pressão 150',
  'pressão 120', 'pressão 12/8/2026', 'pressão do pneu 32/30', 'calibrei, pressão 32 por 30', 'lava jato de alta pressão 12x 80', 'minha pressão 12/8 e gastei 50 no mercado', 'medir a pressão amanhã 8h', 'medir a pressão 20 e 8', 'medir a pressão 8h e 20h', 'medir pressão 2x por dia', 'verificar pressão 12/8', 'médico da pressão 12/8', 'minha impressão 12/8', 'me lembra de medir a pressão às 8h', 'lembrar de medir pressão 12/8', 'tarefa medir pressão 12/8', 'marca medir pressão dia 12/8 às 8h',
  'consulta pressão 12/8', 'muita pressão no trabalho', 'estou sob pressão', 'tomei o remédio da pressão', 'tomei losartana', 'peso 80', 'peso 80 12/8', 'bebi 500ml de água', 'estou com dor de cabeça forte', 'menstruei dia 12/8', 'parcelei 120 em 8x', 'reunião 12/8 às 10h', 'impressão 12/8', 'depressão 12 por 8', 'impressão 120 por 80',
]) ok(`não captura: ${t}`, ler(t) === null, ler(t));

// ── Não embola: todas as frases do catálogo da Sora e do eval do interpretador ──
let frases = [...fs.readFileSync(path.join(__dirname, 'interpretador.eval.js'), 'utf8').matchAll(/'((?:[^'\\\n]|\\.)+)'|"([^"\n]+)"/g)].map((m) => m[1] || m[2]);
const catalogo = path.join(__dirname, '../../sora-frontend/lib/sora-commands.ts');
if (fs.existsSync(catalogo)) {
  const blocos = fs.readFileSync(catalogo, 'utf8').split(/\n\s*\{\s*\n/).filter((b) => !b.includes("'grow-pressao'"));
  frases = frases.concat(blocos.flatMap((b) => [...b.matchAll(/'((?:[^'\\\n]|\\.)+)'/g)].map((m) => m[1])));
}
const presas = frases.filter((t) => ler(t));
ok(`${frases.length} frases de outros comandos`, frases.length > 300 && presas.length === 0, presas);

// ── E o contrário: os comandos que rodam antes não pegam a pressão ──
const G = require('../src/handlers/grow'), { lerComandoPeso } = require('../src/services/pesoRegistro');
for (const t of ['minha pressão tá 12/8', 'pressão 130 por 85', 'como está minha pressão?']) ok(`livre: ${t}`, !G.temMarcadorTarefaExplicito(t) && !lerComandoPeso(t) && !require('../src/services/saudeDiario').lerComandoSintoma(t) && !require('../src/services/ciclo').lerComandoCiclo(t));

console.log(f ? `${f} de ${n} falharam` : `✅ ${n} verificações (${frases.length} frases de outros comandos)`);
process.exit(f ? 1 : 0);
