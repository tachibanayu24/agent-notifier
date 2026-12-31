-- フックの時刻を持たない通知を、同じミリ秒に別の Worker が受け取っても順序を付けられるようにする
CREATE TABLE notification_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
INSERT INTO notification_clock VALUES (1, 0, 0);
