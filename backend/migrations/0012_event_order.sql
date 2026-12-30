-- 同じミリ秒の出来事を、フックで時刻を取った順に比べる。順序を送らないフックの分は 0
ALTER TABLE sessions ADD COLUMN event_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE absent_sessions ADD COLUMN event_seq INTEGER NOT NULL DEFAULT 0;
