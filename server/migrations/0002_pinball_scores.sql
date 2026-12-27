-- ピンボールのアーケード式ハイスコア（アルファベット3文字イニシャル）
-- ON DELETE SET NULL により、アカウント削除後も匿名 3 文字スコアを安全に残す。
CREATE TABLE pinball_scores (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  initials           TEXT    NOT NULL CHECK (length(initials) = 3),
  user_id            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  score              INTEGER NOT NULL CHECK (score >= 0),
  rank_level         INTEGER NOT NULL CHECK (rank_level BETWEEN 1 AND 9),
  missions_completed INTEGER NOT NULL CHECK (missions_completed >= 0),
  play_duration_sec  INTEGER NOT NULL CHECK (play_duration_sec >= 0),
  created_at         INTEGER NOT NULL
);
CREATE INDEX pinball_scores_rank_idx ON pinball_scores(score DESC, created_at ASC, id ASC);
