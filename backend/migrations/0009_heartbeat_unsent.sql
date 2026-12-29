-- 1 台にも送れなかった復帰の通知（JSON）。次のハートビートで送り直す。もう一度途絶えたら NULL に戻す
ALTER TABLE heartbeats ADD COLUMN unsent TEXT;
