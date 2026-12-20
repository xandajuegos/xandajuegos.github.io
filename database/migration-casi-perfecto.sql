-- Casi Perfecto (Torre Perfecta) · migración 1
-- Guarda el progreso del juego ligado a la cuenta de XandA Juegos (la misma de Casino Fortuna y del sitio).
-- Ejecutar una sola vez (es seguro repetirla). Usa el mismo PostgreSQL (Neon) que ya tienes.
CREATE TABLE IF NOT EXISTS cp_saves (
  user_id       UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  firebase_uid  TEXT,                                   -- identidad de Firebase (ranking, amigos, nombre único) ligada a la cuenta
  revision      BIGINT NOT NULL DEFAULT 1,
  data          JSONB NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Una identidad de Firebase solo puede pertenecer a una cuenta
CREATE UNIQUE INDEX IF NOT EXISTS cp_saves_firebase_uid_key ON cp_saves (firebase_uid) WHERE firebase_uid IS NOT NULL;
