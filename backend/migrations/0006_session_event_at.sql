-- 最後に反映した出来事が、フックの側で起きた時刻（ミリ秒）。これより古い出来事は、遅れて届いても反映しない
ALTER TABLE sessions ADD COLUMN event_at INTEGER NOT NULL DEFAULT 0;

-- 終わったセッションと、終わった時刻。終わりより前に起きた出来事が遅れて届いても、行を作り直さないために残す
CREATE TABLE ended_sessions (
  session_id TEXT PRIMARY KEY,
  ended_at   INTEGER NOT NULL  -- 終了の出来事が、フックの側で起きた時刻（ミリ秒）
);
