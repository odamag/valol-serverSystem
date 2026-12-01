# serverSystem 開発ルール

## 機密ファイルの取り扱い（厳守）

以下のファイルおよびパスは、読み取り・編集・出力・実行を行わない（テストには `config.php.example` やダミー値を使う）。

- `config.php` / `*/config.php`（`config.php.example` は参照可）
- `site_config.php`
- `discord_config.php`
- `setup_palworld.bash`
- `setup.bash`
- `generate_hash.php`
- `.env`（`.env.example` / `.env.sample` を除く `.env.*` を含む）
- `/etc/serversystem/*`
- `aws.phar` の実行

## 開発環境・規約

- OS は Windows 11。`run_command` は PowerShell で実行されるため、PowerShell で動作するコマンドを使う。
- 文字コードは UTF-8、改行コードは LF とする。
- コメント・画面文言・エラーメッセージは日本語で記述し、コメントには「なぜそうするか」を書く。

## サブエージェント運用

`document/renewal/13_tasks.md` の実装タスクでは、担当に応じたサブエージェントとモデル指定を使用する。

- `impl-heavy`: `Model: "pro"`（土台・認証など重要度の高い実装）
- `impl-standard`: `Model: "inherit"`（仕様が決まっている通常の実装とテスト）
- `impl-light`: `Model: "flash"`（削除・置換など定型作業）
- Rust の複数タスクを並列実行する場合は `Workspace: "share"` を指定する。
