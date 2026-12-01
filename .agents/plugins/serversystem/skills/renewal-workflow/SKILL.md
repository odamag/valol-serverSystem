---
name: renewal-workflow
description: >-
  serverSystem リニューアルのタスク表（document/renewal/13_tasks.md）に沿ってウェーブ実行やサブエージェント委任を行うとき、または race ミニゲームのローカルプレビューを起動するときに使用する。
---

# serverSystem リニューアル作業ワークフロー

`document/renewal/13_tasks.md` のタスクとウェーブを Antigravity 上で進めるための手順です。

## サブエージェントの起動とフォロー

1. `main` から作業用ブランチを切る（例: `agy/renewal-w<番号>`。ウェーブ完了後に PR を作成して削除する）。
2. `document/renewal/13_tasks.md` §5 のプロンプトをそのまま渡し、`invoke_subagent` で起動する。
   - `TypeName`: `impl-heavy` / `impl-standard` / `impl-light`
   - `Model`: `impl-heavy` は `"pro"`、`impl-standard` は `"inherit"`、`impl-light` は `"flash"`
   - **Rust タスクの並列実行**: 同じクレートで `cargo test` が競合しないよう、`Workspace: "share"` を指定して起動し、完了順にメインへ取り込む。フロントやデプロイの独立タスクは `Workspace: "inherit"`（省略可）でよい。
3. 報告を受け取ったら差分を設計書（`document/renewal/10_architecture.md` §6.7 等）と照合し、「変えてよいファイル」以外を触っていないか確認する。
4. メイン側で完了条件のコマンドを再実行して確認する。
5. 小さな修正はメインが行い、大きな修正は同じサブエージェントの `conversationId` に対して `send_message` で再指示する。
6. **1 タスク = 1 コミット** とし、コミットメッセージにタスク ID を含める（例: `T10: LoL 戦績を Rust に移す`）。
7. ウェーブ完了時に PR を作成する（マージはユーザーが行う）。設計書と異なる判断をした場合は、先に `document/renewal/10_architecture.md`〜`13_tasks.md` を更新する。

## ローカルプレビュー（race ミニゲーム）

`.claude/launch.json` 相当のプレビューサーバーを起動する場合（ユーザーがブラウザで開く場合は `BypassSandbox: true`、または `browser` サブエージェントと連携）：

```powershell
npx --yes http-server . -p 5174 -c-1
```

- ポート: `5174`
