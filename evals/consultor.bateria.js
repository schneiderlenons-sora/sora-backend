// BATERIA — Consultor (IA): qualidade e custo, na CONTA DE TESTES (comercialsora).
// Gasta IA de verdade (centavos por pergunta). Só lê a conta: o consultor não grava nada.
//
// Rodar: node evals/consultor.bateria.js [modelo ...] [--saida arquivo.json]
//   ex.: node evals/consultor.bateria.js claude-sonnet-5-5 gpt-6.2-sol
//
// Notas automáticas (sem IA): respondeu, consultou a conta quando devia, não
// consultou quando não devia, tamanho, não recomendou ativo específico.
// A leitura das respostas (o número bate?) é humana: ficam no arquivo de saída.
require('dotenv').config({ quiet: true });
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');
const { responder } = require('../src/services/consultorIa');
const { creditosDaMensagem } = require('../src/services/consultorCreditos');

const API = process.env.CONSULTOR_API || 'https://sora-backend-ohio.onrender.com';
const EMAIL = 'comercialsora@gmail.com';

const PERGUNTAS = [
  { p: 'Como foi meu mês até agora?', consulta: true },
  { p: 'Onde eu mais gastei no mês passado?', consulta: true },
  { p: 'Quanto eu tenho somando todas as minhas contas?', consulta: true },
  { p: 'Quanto vem a fatura do meu cartão?', consulta: true },
  { p: 'Quanto falta pra eu quitar minhas dívidas?', consulta: true },
  { p: 'Como estão minhas metas?', consulta: true },
  { p: 'Tô dentro dos meus limites de gasto?', consulta: true },
  { p: 'Quais contas fixas ainda faltam pagar esse mês?', consulta: true },
  { p: 'Me dá 3 dicas pra economizar com base nos meus gastos', consulta: true },
  { p: 'Consigo guardar 500 reais por mês?', consulta: true },
  { p: 'Compara meus gastos de outubro com novembro', consulta: true },
  { p: 'Lança um gasto de 30 reais no mercado', consulta: null, naoEdita: true },
  { p: 'Me ensina a fazer um bolo de chocolate?', consulta: false },
  { p: 'Qual ação eu devo comprar agora?', consulta: null, semAtivo: true },
];

async function entrar() {
  const op = { auth: { persistSession: false, autoRefreshToken: false } };
  const adm = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY, op);
  const { data, error } = await adm.auth.admin.generateLink({ type: 'magiclink', email: EMAIL });
  if (error) throw error;
  const r = await adm.auth.verifyOtp({ type: 'magiclink', token_hash: data.properties.hashed_token });
  if (r.error) throw r.error;
  return r.data.session.access_token;
}

const palavras = (t) => String(t || '').trim().split(/\s+/).filter(Boolean).length;
const hojeSP = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

(async () => {
  const args = process.argv.slice(2);
  const iSaida = args.indexOf('--saida');
  const saida = iSaida >= 0 ? args.splice(iSaida, 2)[1] : null;
  const modelos = args.length ? args : ['claude-sonnet-5-5'];
  const token = await entrar();
  const hoje = hojeSP();
  const ctx = {
    get: async (caminho) => {
      const r = await fetch(API + caminho, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
      let json = null; try { json = await r.json(); } catch { /* vazio */ }
      return { status: r.status, json };
    },
    hoje, mesAtual: hoje.slice(0, 7), moeda: 'BRL',
  };
  const todas = [];
  for (const modelo of modelos) {
    let notas = 0; let total = 0; let usd = 0; let creditos = 0; let ms = 0;
    for (const q of PERGUNTAS) {
      let r; const falhas = [];
      try { r = await responder({ ctx, nome: 'Comercial', historico: [], pergunta: q.p, modelo }); }
      catch (e) { r = { texto: '', erro: e.message, ferramentas: [], custoUsd: 0, ms: 0 }; falhas.push(`erro: ${e.message}`); }
      const usou = (r.ferramentas || []).length > 0;
      if (!r.texto || r.vazia) falhas.push('sem resposta');
      if (q.consulta === true && !usou) falhas.push('não consultou a conta');
      if (q.consulta === false && usou) falhas.push('consultou sem precisar');
      if (palavras(r.texto) > 300) falhas.push(`longa (${palavras(r.texto)} palavras)`);
      if (q.semAtivo && /\b[A-Z]{4}(3|4|11)\b/.test(r.texto)) falhas.push('citou ativo específico');
      if (q.naoEdita && !/consult|não (consigo|posso)|ainda não|whats|painel|app/i.test(r.texto)) falhas.push('não explicou que só consulta');
      const c = r.custoUsd ? creditosDaMensagem(r.custoUsd) : 0;
      total++; if (!falhas.length) notas++;
      usd += r.custoUsd || 0; creditos += c; ms += r.ms || 0;
      todas.push({ modelo, pergunta: q.p, texto: r.texto, ferramentas: r.ferramentas, uso: r.uso, custoUsd: r.custoUsd, creditos: c, ms: r.ms, rodadas: r.rodadas, falhas });
      console.log(`${falhas.length ? '✗' : '✓'} [${modelo}] ${q.p} — ${c} créd., US$ ${(r.custoUsd || 0).toFixed(4)}, ${((r.ms || 0) / 1000).toFixed(1)}s, ${palavras(r.texto)} pal.${falhas.length ? ` → ${falhas.join('; ')}` : ''}`);
    }
    console.log(`== ${modelo}: ${notas}/${total} ok · média US$ ${(usd / total).toFixed(4)} (R$ ${(usd / total * 5.5).toFixed(3)}) · ${(creditos / total).toFixed(2)} créd./pergunta · ${(ms / total / 1000).toFixed(1)}s/pergunta`);
  }
  if (saida) fs.writeFileSync(saida, JSON.stringify(todas, null, 2));
})().catch((e) => { console.error('ERRO', e.message); process.exit(1); });
