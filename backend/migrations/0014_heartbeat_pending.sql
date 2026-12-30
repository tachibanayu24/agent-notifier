-- 前の Worker が残した復帰の通知も、次のハートビートか見回りで送り直す
UPDATE heartbeats
SET unsent = json_object('data', json_set(unsent, '$.type', 'notify'), 'not_before', 0)
WHERE unsent IS NOT NULL;
