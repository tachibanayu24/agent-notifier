-- 最後に反映した出来事の種類。確認待ちや失敗のあとの知らせは、端末に出ている通知を消すので、まとめずに届ける
ALTER TABLE sessions ADD COLUMN event TEXT;
-- 1 台にも送れなかった通知（FCM の data と、送り直してよくなる時刻の JSON）。見回りのときに送り直す。次の出来事を反映したら NULL に戻す
ALTER TABLE sessions ADD COLUMN unsent TEXT;
