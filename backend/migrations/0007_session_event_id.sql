-- 最後に反映した出来事の ID。フックは、応答を受け取れなかった出来事を同じ ID で送り直すので、これと同じなら反映しない
ALTER TABLE sessions ADD COLUMN event_id TEXT;
