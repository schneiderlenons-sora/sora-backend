const express  = require('express');
const router   = express.Router();
const supabase = require('../db/supabase');
const auth     = require('../middlewares/auth');

// =====================================================================
// Avaliação das videoaulas (Ajuda → Videoaulas). Migration 244.
//
// Uma avaliação por cliente e aula: mandar de novo SUBSTITUI a anterior.
// A lista de aulas mora no frontend (lib/videoaulas.ts); aqui só se confere
// o formato do identificador, pra aula nova não depender de deploy do back.
// =====================================================================

const AULA_OK = /^[a-z0-9-]{1,80}$/;

// GET /api/videoaulas/minhas → { avaliacoes: { [aula]: { nota, comentario } } }
router.get('/minhas', auth, async (req, res) => {
  const user_id = req.authUser?.id;
  const { data, error } = await supabase.from('videoaula_feedbacks')
    .select('aula, nota, comentario').eq('user_id', user_id);
  if (error) {
    // Migration 244 ainda não rodada: a tela funciona, só sem a nota anterior.
    console.warn('[videoaulas] minhas:', error.message);
    return res.json({ avaliacoes: {} });
  }
  const avaliacoes = {};
  for (const r of data || []) avaliacoes[r.aula] = { nota: r.nota, comentario: r.comentario || '' };
  res.json({ avaliacoes });
});

// POST /api/videoaulas/feedback  { aula, nota (1–5), comentario? }
router.post('/feedback', auth, async (req, res) => {
  const user_id = req.authUser?.id;
  const aula = String(req.body?.aula || '').trim();
  const nota = Number(req.body?.nota);
  const comentario = String(req.body?.comentario || '').trim();

  if (!AULA_OK.test(aula)) return res.status(400).json({ erro: 'Aula inválida.' });
  if (!Number.isInteger(nota) || nota < 1 || nota > 5) {
    return res.status(400).json({ erro: 'Escolha uma nota de 1 a 5.' });
  }
  if (comentario.length > 2000) {
    return res.status(400).json({ erro: 'Comentário muito longo (máx. 2000 caracteres).' });
  }

  const { error } = await supabase.from('videoaula_feedbacks').upsert({
    user_id, aula, nota,
    comentario: comentario || null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id,aula' });

  if (error) {
    console.error('[videoaulas] feedback:', error.message);
    return res.status(500).json({ erro: 'Não deu pra salvar sua avaliação. Tente de novo.' });
  }
  res.json({ ok: true });
});

module.exports = router;
