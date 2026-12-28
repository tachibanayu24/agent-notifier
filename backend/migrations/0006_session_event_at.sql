-- 最後に反映した出来事が、フックの側で起きた時刻（ミリ秒）。これより古い出来事は、遅れて届いても反映しない
ALTER TABLE sessions ADD COLUMN event_at INTEGER NOT NULL DEFAULT 0;

-- 行の無いセッションについて、最後に届いた出来事の時刻。
-- 行を消すと、どこまで反映したかも消える。それより前に起きた出来事が遅れて届いても、行を作り直さないために残す
CREATE TABLE absent_sessions (
  session_id TEXT PRIMARY KEY,
  event_at   INTEGER NOT NULL  -- 出来事が、フックの側で起きた時刻（ミリ秒）
);
