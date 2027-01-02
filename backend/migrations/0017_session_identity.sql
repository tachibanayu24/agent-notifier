-- SQLite の複合主キーでは NULL 同士が重複にならないので、不明な送信元には空文字を使う
CREATE TABLE sessions_new (
  session_id TEXT NOT NULL,
  machine TEXT NOT NULL,
  agent TEXT NOT NULL,
  workspace TEXT,
  name TEXT,
  cwd TEXT NOT NULL,
  url TEXT,
  state TEXT NOT NULL CHECK(state IN ('working','waiting','idle')),
  since INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  event_at INTEGER NOT NULL DEFAULT 0,
  event_id TEXT,
  event TEXT,
  unsent TEXT,
  event_ids TEXT,
  machine_color TEXT,
  event_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine, agent, session_id)
);
INSERT INTO sessions_new
SELECT session_id, machine, COALESCE(agent, ''), workspace, name, cwd, url, state, since,
       updated_at, event_at, event_id, event, unsent, event_ids, machine_color, event_seq
FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;

-- 終了記録と受信記録には送信元が無い。同じ ID の現行行とは別のセッションかもしれないので推定しない
CREATE TABLE absent_sessions_new (
  machine TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event_at INTEGER NOT NULL,
  event_seq INTEGER NOT NULL DEFAULT 0,
  unsent TEXT,
  PRIMARY KEY (machine, agent, session_id)
);
INSERT INTO absent_sessions_new
SELECT '', '', session_id, event_at, event_seq, unsent FROM absent_sessions;
DROP TABLE absent_sessions;
ALTER TABLE absent_sessions_new RENAME TO absent_sessions;

CREATE TABLE untimed_events_new (
  machine TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (machine, agent, session_id, event_id)
);
INSERT INTO untimed_events_new
SELECT '', '', session_id, event_id, received_at FROM untimed_events;
DROP TABLE untimed_events;
ALTER TABLE untimed_events_new RENAME TO untimed_events;
