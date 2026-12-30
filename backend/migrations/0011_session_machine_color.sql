-- マシンを表す色（#rrggbb）。一覧で、マシンの名前のラベルに使う。色を送らないフックの行は NULL
ALTER TABLE sessions ADD COLUMN machine_color TEXT;
