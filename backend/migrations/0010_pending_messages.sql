-- 最後に反映した出来事と同じ時刻に反映した、すべての出来事の ID（JSON の配列）。
-- 同じミリ秒に別の出来事が挟まっても、前の出来事の送り直しを見分けるために残す。それより前の出来事は、時刻で分かる
ALTER TABLE sessions ADD COLUMN event_ids TEXT;
-- 消えたセッションの確認待ちの通知を、端末から消す知らせ。まだ送れたと分かっていないものが入る（形は sessions.unsent と同じ）
ALTER TABLE absent_sessions ADD COLUMN unsent TEXT;
