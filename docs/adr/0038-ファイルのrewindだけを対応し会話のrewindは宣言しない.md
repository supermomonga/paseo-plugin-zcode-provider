---
number: 38
title: ファイルのRewindだけを対応し会話のRewindは宣言しない
status: accepted
date: 2026-12-17
---

# ファイルのRewindだけを対応し会話のRewindは宣言しない

## Context and Problem Statement

Paseo の Provider API は、`session.revert`（`token` と `scope`）と三つの能力 `session.revert.conversation`・`session.revert.files`・`session.revert.both` を持つ。Paseo は能力を取り決めた Provider にだけ、ユーザーメッセージの Rewind メニューを出す。ファイルの rewind はワークスペースのファイルをそのターンの前の状態に戻す。会話の rewind は、対象のユーザーメッセージとその後を消し、その本文を入力欄へ戻す。モデルを走らせ直すことはない。

ZCode 4.0.0 の V4 は、ワークスペースのファイルだけを戻す `applyFileRewind` と、入力を編集して新しいターンとして送り直す `editUserQuery` を持つ。`editUserQuery` は `workspaceMode: "rewind"` でファイルも戻す。会話だけを切り詰めるコマンドは V4 に無い（`zcode-protocol-v4/command.ts` の注記。rewind は `editUserQuery` の UI の入口と決められている）。`editUserQuery` が対象にできるのは、現在の投影の最後の real User の `userInput` 行だけである。

issue #134 で rewind の要望が出て、保守者はテストできないため対応しないと答えた。プラグインは `session.revert` を `Unsupported ZCode operation` で断り、`revertToken` を出していない。

## Decision Drivers

- Paseo の契約どおりに動くこと。ファイルの rewind はファイルを戻し、会話の rewind は入力を消して編集欄へ戻す。
- 利用者が頼んでいないターンを始めない。モデルやツールを勝手に再実行しない。
- ZCode のチェックポイントと安全の確認（外部で変わったファイルには適用しない）をそのまま使う。
- Paseo と ZCode の本体を変えない。

## Considered Options

- ファイルの rewind だけを対応し、会話の rewind と会話とファイルの rewind は宣言しない。
- 会話の rewind と会話とファイルの rewind を、`editUserQuery` に元の本文を渡して対応する。
- `editUserQuery` の直後にターンを止めて、会話の rewind にする。
- ZCode に会話だけを切り詰めるコマンドを足すパッチを当てる。

## Decision Outcome

Chosen option: 「ファイルの rewind だけを対応し、会話の rewind と会話とファイルの rewind は宣言しない」。Paseo の契約を守り、ZCode の公式のコマンドだけで実現できるため。

- 能力に `session.revert.files` だけを足す。`session.revert.conversation` と `session.revert.both` は宣言しない。
- real User の `userInput` 行から作る `user_message` の timeline item に、`revertToken`（`{ version: 1, entityId }`）を付ける。`entityId` は行の安定した識別子で、`rowId` が振り直されても変わらない。
- `session.revert` を受けたら、現在の投影でトークンの `entityId` の行を探し、その行のターンの `turnHeader` を対象にして `applyFileRewind` を送る。コマンドは `baseRevision` と `baseLogEpoch` を付ける。`stale` は投影が追いつくのを待ってやり直す。
- ZCode の `turnHeader.actions.canRewindFiles` が無いターン（ファイルを変えていない、戻した後、実行中）と、セッションのファイル rewind のロックが外れている間は、コマンドを送らずに `REWIND_UNAVAILABLE` または `SESSION_BUSY` で失敗にする。ZCode が `applied: false` を返したときと拒否したときも失敗にする。
- 会話の rewind を送り直しで作らない。`editUserQuery` は回退した後に新しいターンをすぐ始めるので、モデルとツールが再実行され、Paseo が入力欄へ戻した本文と同じ内容が会話にも並ぶ。Paseo の「その入力と後を消した」という契約とも、利用者が編集してから送り直す流れとも一致しない。最後の real User の入力しか対象にできないため、途中のメッセージへ戻すこともできない。
- ステアされた入力は同じターンの最初の入力と同じ `turnHeader` を指す。ZCode のファイルの rewind はターンの単位なので、どちらのメッセージから戻しても、そのターンのファイルが戻る。

### Consequences

- Good, because ユーザーメッセージの「回退文件」で、ZCode が記録したチェックポイントからワークスペースのファイルを戻せる。外部で変わったファイルがあれば ZCode が適用を断る。
- Bad, because 「回退对话」と「回退对话和文件」は出ない。ZCode の V4 に会話だけを切り詰めるコマンドが増えたら、この ADR を見直す。
- Neutral, because ファイルの粒度は ZCode のターンである。一つのターンに複数のステアされた入力があると、どのメッセージから戻しても同じファイルが戻る。
- Neutral, because 会話の rewind は ZCode Desktop で入力を編集して送り直すことで代用できる。

### Confirmation

- `server/presentation.test.ts` で、real User の `user_input` 行に `revertToken` が付くこと、通知や `entityId` の無い行には付かないことを確かめる。
- `test/provider.test.ts` で、ファイルの rewind がメッセージのターンの `turnHeader` を対象に `baseRevision` と `baseLogEpoch` 付きの `applyFileRewind` を送ること、実行中・ファイル変更なし・ロック中・不明なメッセージ・不正なトークンを送る前に失敗にすること、`applied: false` と拒否を失敗にすること、`stale` の後に新しい revision でやり直すこと、会話の rewind の能力を宣言しないことを確かめる。
- `npm run typecheck`、`npm test`（31 ファイル、337 テスト）、`npm run build`、`npm run format:check`。
- `npm run test:stdio-runtime`（管理下ランタイム 4.0.0-paseo.1、隔離したデータとローカルの固定モデル）で、`Write` が作ったファイルを `applyFileRewind` が消して元に戻すこと、二回目の rewind が `REWIND_UNAVAILABLE` で断られることを確かめる。共有の利用者データは読まない。
