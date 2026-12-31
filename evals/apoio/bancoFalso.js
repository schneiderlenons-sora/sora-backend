// Banco de mentira no formato do supabase-js, pros evals que exercitam as rotas.
// `T` = { tabela: [linhas] }. Não faz cascata: o eval monta o estado depois dela.
module.exports = function banco(T, { falhaEm = null, falhaStorage = false, antesDoUpdate = null } = {}) {
  const removidos = [];
  let seq = 0;
  const de = (t) => {
    const fs = []; let op = 'sel', v, um = false, r0 = 0, r1 = 1e9;
    const f = (g) => { fs.push(g); return q; };
    const q = {
      select: () => q, order: () => q, limit: (n) => { r1 = n - 1; return q; }, range: (a, b) => { r0 = a; r1 = b; return q; },
      eq: (c, x) => f((l) => l[c] === x), neq: (c, x) => f((l) => l[c] !== x), in: (c, x) => f((l) => x.includes(l[c])), not: (c) => f((l) => l[c] != null),
      is: (c, x) => f((l) => (l[c] ?? null) === x), gte: (c, x) => f((l) => l[c] != null && l[c] >= x), lte: (c, x) => f((l) => l[c] != null && l[c] <= x),
      ilike: (c, x) => f((l) => String(l[c]).toLowerCase().includes(x.slice(1, -1).replace(/\\(.)/g, '$1').toLowerCase())),
      delete: () => { op = 'del'; return q; }, update: (x) => { op = 'upd'; v = x; return q; }, insert: (x) => { op = 'ins'; v = x; return q; },
      single: () => { um = true; return q; }, maybeSingle: () => { um = true; return q; },
      then: (sim, nao) => Promise.resolve().then(() => {
        if (falhaEm === t) return { data: null, error: new Error(`Could not find the table 'public.${t}' in the schema cache`) };
        if (op === 'upd' && antesDoUpdate) antesDoUpdate(t, T);
        let l = (T[t] || (T[t] = [])).filter((x) => fs.every((g) => g(x)));
        if (op === 'del') T[t] = T[t].filter((x) => !l.includes(x));
        if (op === 'upd') l.forEach((x) => Object.assign(x, v));
        if (op === 'ins') {
          l = [].concat(v).map((x) => ({ id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, pronto: false, versao: 1, fixada: false, created_at: new Date().toISOString(), ...x }));
          T[t].push(...l);
        }
        l = l.slice(r0, r1 + 1).map((x) => ({ ...x }));
        return { data: um ? l[0] || null : l, error: null };
      }).then(sim, nao),
    };
    return q;
  };
  return {
    removidos, T, from: de,
    storage: { from: () => ({
      remove: async (p) => { if (falhaStorage) return { error: new Error('storage') }; removidos.push(...p); return { error: null }; },
      list: async (u, o) => ({ data: (T.arquivos || []).filter((x) => !o.search || x.name === o.search), error: null }),
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://x/${p}` } }), createSignedUrls: async (ps) => ({ data: ps.map((p) => ({ path: p, signedUrl: `https://x/${p}` })), error: null }),
      createSignedUploadUrl: async () => ({ data: { token: 't' }, error: null }),
    }) },
  };
};
