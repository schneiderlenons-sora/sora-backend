-- =============================================================================
-- 256 — MAPA DOS SONHOS: QUADRO LIVRE (pedido do dono, 31/12/2026)
--
-- Além do mosaico, o mapa vira um quadro de verdade: fotos sobrepostas, cada
-- uma no lugar, no tamanho e no ângulo que a pessoa quiser, com moldura
-- (simples, polaroid ou fita) e zoom dentro da moldura.
--
-- mapa_sonhos_fotos.quadro: onde a foto está em CADA formato do quadro, em
--   proporção do quadro (o mesmo arranjo no celular e no computador):
--   { "deitado": { "x", "y", "l", "r", "z" }, "em_pe": { ... } }
--   x, y = centro (0 a 1); l = largura da foto sobre a largura do quadro;
--   r = ângulo em graus; z = camada (maior fica por cima).
--   Foto sem posição num formato: o painel arruma sozinho.
-- mapa_sonhos_fotos.moldura: null = simples.
-- mapa_sonhos_fotos.recorte: zoom dentro da moldura { "z" (1 a 4), "x", "y" (foco, 0 a 1) }.
-- mapa_sonhos.modo / formato: o que a pessoa escolheu (null = padrão do painel).
--
-- O backend só lê estas colunas depois que elas existem (sem elas, o mosaico
-- segue funcionando). Aplicar: Supabase → SQL Editor → Run. Idempotente.
-- =============================================================================
alter table public.mapa_sonhos_fotos add column if not exists quadro jsonb;
alter table public.mapa_sonhos_fotos add column if not exists moldura text;
alter table public.mapa_sonhos_fotos add column if not exists recorte jsonb;

alter table public.mapa_sonhos_fotos drop constraint if exists mapa_sonhos_moldura_check;
alter table public.mapa_sonhos_fotos add constraint mapa_sonhos_moldura_check
  check (moldura is null or moldura in ('simples', 'polaroid', 'fita'));

alter table public.mapa_sonhos add column if not exists modo text;
alter table public.mapa_sonhos add column if not exists formato text;

alter table public.mapa_sonhos drop constraint if exists mapa_sonhos_modo_check;
alter table public.mapa_sonhos add constraint mapa_sonhos_modo_check
  check (modo is null or modo in ('quadro', 'mosaico'));
alter table public.mapa_sonhos drop constraint if exists mapa_sonhos_formato_check;
alter table public.mapa_sonhos add constraint mapa_sonhos_formato_check
  check (formato is null or formato in ('deitado', 'em_pe'));

notify pgrst, 'reload schema';
