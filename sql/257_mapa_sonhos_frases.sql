-- =============================================================================
-- 257 — MAPA DOS SONHOS: TAMANHO DO QUADRO E FRASES SOLTAS (pedido do dono, 31/12/2026)
--
-- mapa_sonhos.tamanho: quanto o quadro de cada formato é mais comprido que o
--   normal: { "deitado": 1.5, "em_pe": 1 } (1 = normal; deitado até 3, em pé
--   até 2). Sem valor = normal. O quadro cresce para baixo.
-- mapa_sonhos.textos: as frases soltas do quadro (até 60), cada uma com fonte,
--   cor, fundo e lugar em cada formato, igual às fotos:
--   [{ "id", "texto", "fonte", "cor", "fundo", "quadro": { "deitado": { x, y, l, r, z } } }]
--   (l da frase = tamanho da letra sobre a largura do quadro).
--
-- O corte da foto (também deste pedido) não precisa de coluna: vai no
-- `recorte` (jsonb) da 256 como { "x", "y", "w", "h" } em fração da foto.
--
-- Sem esta migration, o mapa e o quadro seguem funcionando; só o tamanho do
-- quadro e as frases não ficam salvos. Aplicar: Supabase → SQL Editor → Run.
-- Idempotente.
-- =============================================================================
alter table public.mapa_sonhos add column if not exists tamanho jsonb;
alter table public.mapa_sonhos add column if not exists textos jsonb;

notify pgrst, 'reload schema';
