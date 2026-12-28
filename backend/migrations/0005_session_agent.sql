-- セッションを動かしているエージェント（claude、codex など）。エージェントを送らない古いフックの行は NULL
ALTER TABLE sessions ADD COLUMN agent TEXT;
