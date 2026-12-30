-- 最後に反映した生存一覧の取得時刻。エージェントの分からない行には、全一覧を合わせた分（空文字）を使う
CREATE TABLE alive_lists (
  machine TEXT NOT NULL,
  agent TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  PRIMARY KEY (machine, agent)
);
