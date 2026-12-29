// =============================================================================
// EVAL — Veículos no Sora Grow (Fábio, 29/12/2026).
// Rodar: npm run eval:veiculos
// =============================================================================
const assert = require('assert');
const V = require('../src/services/veiculos');

let ok = 0;
const caso = (nome, fn) => {
  try { fn(); ok++; } catch (e) { console.error(`✗ ${nome}\n  ${e.message}`); process.exitCode = 1; }
};
const HOJE = '2026-12-29';

// ── 1. Cadastro do veículo ────────────────────────────────────────────────
caso('carro completo', () => {
  const r = V.limparVeiculo({ apelido: ' Civic ', marca: 'Honda', modelo: 'Civic EXL', ano: '2019', placa: 'abc-1d23', cor: 'Prata', km_atual: '45.000' });
  assert.deepStrictEqual(r, { ok: true, linha: { tipo: 'carro', apelido: 'Civic', marca: 'Honda', modelo: 'Civic EXL', cor: 'Prata', placa: 'ABC1D23', ano: 2019, km_atual: 45000 } });
});
caso('sem nome nenhum: recusa', () => {
  assert.strictEqual(V.limparVeiculo({ cor: 'Azul' }).ok, false);
});
caso('só a placa basta', () => {
  assert.strictEqual(V.limparVeiculo({ placa: 'XYZ 9876' }).linha.placa, 'XYZ9876');
});
caso('ano inválido', () => {
  assert.strictEqual(V.limparVeiculo({ apelido: 'a', ano: '19' }).ok, false);
});
caso('tipo inválido', () => {
  assert.strictEqual(V.limparVeiculo({ apelido: 'a', tipo: 'avião' }).ok, false);
});
caso('edição parcial: só o KM', () => {
  assert.deepStrictEqual(V.limparVeiculo({ km_atual: 50100 }, { parcial: true }), { ok: true, linha: { km_atual: 50100 } });
});
caso('KM "45 mil" com letras: recusa', () => {
  assert.strictEqual(V.limparVeiculo({ apelido: 'a', km_atual: '45 mil' }).ok, false);
});

// ── 2. Manutenção ─────────────────────────────────────────────────────────
caso('troca de óleo completa', () => {
  const r = V.limparServico({ tipo: 'oleo', data: '2026-12-20', km: '45.000', valor: 250.5, local: 'Auto Center', pecas: 'Óleo 5W30, filtro', proxima_km: '55000', proxima_data: '2027-06-20' }, { hoje: HOJE });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.linha, { tipo: 'oleo', data: '2026-12-20', local: 'Auto Center', pecas: 'Óleo 5W30, filtro', km: 45000, proxima_km: 55000, valor: 250.5, proxima_data: '2027-06-20' });
});
caso('sem data: vale hoje', () => {
  assert.strictEqual(V.limparServico({ tipo: 'lavagem' }, { hoje: HOJE }).linha.data, HOJE);
});
caso('data no futuro: recusa (o futuro é a próxima)', () => {
  assert.strictEqual(V.limparServico({ tipo: 'oleo', data: '2027-01-02' }, { hoje: HOJE }).ok, false);
});
caso('próxima com KM menor: recusa', () => {
  assert.strictEqual(V.limparServico({ tipo: 'oleo', km: 45000, proxima_km: 44000 }, { hoje: HOJE }).ok, false);
});
caso('próxima com data antes do serviço: recusa', () => {
  assert.strictEqual(V.limparServico({ tipo: 'oleo', data: '2026-12-20', proxima_data: '2026-12-01' }, { hoje: HOJE }).ok, false);
});
caso('tipo desconhecido: recusa', () => {
  assert.strictEqual(V.limparServico({ tipo: 'xyz' }, { hoje: HOJE }).ok, false);
});
caso('valor negativo: recusa', () => {
  assert.strictEqual(V.limparServico({ tipo: 'oleo', valor: -5 }, { hoje: HOJE }).ok, false);
});
caso('valor arredonda ao centavo', () => {
  assert.strictEqual(V.limparServico({ tipo: 'oleo', valor: 10.005 }, { hoje: HOJE }).linha.valor, 10.01);
});

// ── 3. KM de hoje ─────────────────────────────────────────────────────────
caso('KM de hoje = maior entre carro e serviços', () => {
  assert.strictEqual(V.kmAtual({ km_atual: 40000 }, [{ km: 45000 }, { km: 42000 }]), 45000);
  assert.strictEqual(V.kmAtual({ km_atual: 50000 }, [{ km: 45000 }]), 50000);
  assert.strictEqual(V.kmAtual({ km_atual: null }, []), null);
});

// ── 4. Próximas ───────────────────────────────────────────────────────────
const CARRO = { id: 'v1', km_atual: 54200 };
const s = (x) => ({ veiculo_id: 'v1', created_at: '2026-01-01T00:00:00Z', ...x });
caso('óleo a 800 km: perto', () => {
  const p = V.proximas(CARRO, [s({ id: 's1', tipo: 'oleo', data: '2026-06-01', km: 45000, proxima_km: 55000 })], HOJE);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].status, 'perto');
  assert.strictEqual(p[0].faltam_km, 800);
});
caso('KM passou: vencida', () => {
  const p = V.proximas({ id: 'v1', km_atual: 56000 }, [s({ id: 's1', tipo: 'oleo', data: '2026-06-01', km: 45000, proxima_km: 55000 })], HOJE);
  assert.strictEqual(p[0].status, 'vencida');
  assert.strictEqual(p[0].faltam_km, -1000);
});
caso('data passou: vencida mesmo com KM folgado', () => {
  const p = V.proximas(CARRO, [s({ id: 's1', tipo: 'revisao', data: '2025-12-01', km: 30000, proxima_km: 70000, proxima_data: '2026-12-01' })], HOJE);
  assert.strictEqual(p[0].status, 'vencida');
  assert.strictEqual(p[0].faltam_dias, -28);
});
caso('o que vencer primeiro manda (data perto, KM longe)', () => {
  const p = V.proximas(CARRO, [s({ id: 's1', tipo: 'revisao', data: '2026-01-10', km: 40000, proxima_km: 70000, proxima_data: '2027-01-15' })], HOJE);
  assert.strictEqual(p[0].status, 'perto');
  assert.strictEqual(p[0].faltam_dias, 17);
});
caso('troca nova substitui a próxima da antiga', () => {
  const p = V.proximas(CARRO, [
    s({ id: 'velha', tipo: 'oleo', data: '2025-06-01', km: 35000, proxima_km: 45000 }),
    s({ id: 'nova', tipo: 'oleo', data: '2026-06-01', km: 45000, proxima_km: 60000 }),
  ], HOJE);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].servico_id, 'nova');
  assert.strictEqual(p[0].status, 'ok');
});
caso('a mais recente sem próxima: nada pendente daquele tipo', () => {
  const p = V.proximas(CARRO, [
    s({ id: 'velha', tipo: 'pneus', data: '2024-06-01', km: 20000, proxima_km: 50000 }),
    s({ id: 'nova', tipo: 'pneus', data: '2026-06-01', km: 50000 }),
  ], HOJE);
  assert.deepStrictEqual(p, []);
});
caso('"outro" com descrições diferentes não se substituem', () => {
  const p = V.proximas(CARRO, [
    s({ id: 'a', tipo: 'outro', descricao: 'Alinhamento', data: '2026-06-01', proxima_data: '2027-06-01' }),
    s({ id: 'b', tipo: 'outro', descricao: 'Licenciamento', data: '2026-07-01', proxima_data: '2027-07-01' }),
  ], HOJE);
  assert.strictEqual(p.length, 2);
  assert.deepStrictEqual(p.map((x) => x.rotulo).sort(), ['Alinhamento', 'Licenciamento']);
});
caso('mais urgente primeiro', () => {
  const p = V.proximas(CARRO, [
    s({ id: 'ok', tipo: 'revisao', data: '2026-06-01', proxima_data: '2027-06-01' }),
    s({ id: 'venc', tipo: 'oleo', data: '2026-01-01', km: 40000, proxima_km: 50000 }),
    s({ id: 'perto', tipo: 'pneus', data: '2026-06-01', proxima_data: '2027-01-10' }),
  ], HOJE);
  assert.deepStrictEqual(p.map((x) => x.servico_id), ['venc', 'perto', 'ok']);
});
caso('sem KM conhecido, só KM na próxima: ok (não inventa)', () => {
  const p = V.proximas({ id: 'v1', km_atual: null }, [s({ id: 's1', tipo: 'oleo', data: '2026-06-01', proxima_km: 55000 })], HOJE);
  assert.strictEqual(p[0].status, 'ok');
  assert.strictEqual(p[0].faltam_km, null);
});
caso('serviço de outro carro não entra', () => {
  const p = V.proximas(CARRO, [{ ...s({ id: 's1', tipo: 'oleo', data: '2026-06-01', km: 45000, proxima_km: 55000 }), veiculo_id: 'v2' }], HOJE);
  assert.deepStrictEqual(p, []);
});
caso('mesmo dia: o de KM maior é o mais recente', () => {
  const p = V.proximas(CARRO, [
    s({ id: 'a', tipo: 'oleo', data: '2026-06-01', km: 45000, proxima_km: 50000 }),
    s({ id: 'b', tipo: 'oleo', data: '2026-06-01', km: 45100, proxima_km: 60000 }),
  ], HOJE);
  assert.strictEqual(p[0].servico_id, 'b');
});

// ── 5. Gastos ─────────────────────────────────────────────────────────────
caso('total e do ano', () => {
  assert.deepStrictEqual(V.gastos([{ valor: 250.5, data: '2026-12-20' }, { valor: 100, data: '2025-03-01' }, { valor: null, data: '2026-01-01' }], HOJE), { total: 350.5, ano: 250.5 });
});
caso('nome do veículo', () => {
  assert.strictEqual(V.nomeDoVeiculo({ apelido: 'Civic da Ana', marca: 'Honda' }), 'Civic da Ana');
  assert.strictEqual(V.nomeDoVeiculo({ marca: 'Honda', modelo: 'Civic' }), 'Honda Civic');
  assert.strictEqual(V.nomeDoVeiculo({ placa: 'ABC1D23' }), 'ABC1D23');
});

console.log(`veiculos: ${ok} ok${process.exitCode ? ' (com falhas)' : ''}`);
