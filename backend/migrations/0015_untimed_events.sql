-- 時刻の無い出来事は、次の出来事やセッションの終了をまたいで送り直されることがある
CREATE TABLE untimed_events (
  session_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, event_id)
);
