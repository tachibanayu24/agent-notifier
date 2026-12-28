-- 最後に反映した出来事が、フックの側で起きた時刻（ミリ秒）。これより古い出来事は、遅れて届いても反映しない
ALTER TABLE sessions ADD COLUMN event_at INTEGER NOT NULL DEFAULT 0;
