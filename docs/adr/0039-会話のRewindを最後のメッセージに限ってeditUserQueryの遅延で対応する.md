---
number: 39
title: 会話のRewindを最後のメッセージに限ってeditUserQueryの遅延で対応する
status: accepted
date: 2026-12-24
links:
  - target: 38
    kind: amends
---

# 会話のRewindを最後のメッセージに限ってeditUserQueryの遅延で対応する

## Context and Problem Statement

ADR 38 では、ZCode 4.0.0 の V4 に会話だけを切り詰めるコマンドが無く、`editUserQuery` が回退した後に `newText` を新しいターンとしてすぐ送り直すため、`session.revert.conversation` と `session.revert.both` を宣言しなかった。Paseo の会話の rewind は、対象のユーザーメッセージとその後を消し、本文を入力欄へ戻す。利用者が編集して送り直すまでモデルを走らせない。

その後、ZCode 4.0.0 のランタイムで `editUserQuery` を詳しく確認した。`editUserQuery` が対象にできるのは、現在の投影の最後の real User の `userInput` 行だけである（`canEdit` と `editDisposition: "rewind"` は最後の real User の行にだけ付き、それより前の行は `rejected / guard.actionUnavailable` になる）。また `editUserQuery` の payload には `toolDisallowlist` が無く、`buildCanonicalIntent` も元の intent から引き継がない。

## Decision Drivers

- 最後のメッセージであれば、Paseo の編集して送り直す流れに合わせて会話の rewind を提供できる。
- 利用者が送り直すまで、モデルやツールを勝手に走らせない。
- ZCode と Paseo の本体を変えず、公開された V4 のコマンドだけで実現する。
- 制限を文書化し、黙って契約に反する動作をしない。

## Considered Options

- 会話の rewind を宣言しないままにする（ADR 38 のまま）。
- `session.revert` を受けたときに `editUserQuery` を送り、すぐ `stop` で新ターンを止める。
- 最後のメッセージに限って、次のメッセージを送るときに `editUserQuery` で遅らせて対応する。
- ZCode に会話だけを切り詰めるコマンドを足すパッチを当てる。

## Decision Outcome

Chosen option: 「最後のメッセージに限って、次のメッセージを送るときに `editUserQuery` で遅らせて対応する」。`editUserQuery` をすぐ呼ぶ案は、新ターンを止めても送り直した `userInput` 行が `completedInterrupted` のターンとして履歴に残り、モデルへのリクエストが始まる競合もあるため採用しない。

- 能力に `session.revert.conversation` と `session.revert.both` を足す。
- `session.revert`（`conversation` / `both`）では、トークンのメッセージが現在の投影の最後の real User の入力であることを確かめ、`{ entityId }` を ZCode の原生 session id をキーにしたプラグインのメモリへ覚える。Paseo は回退の後にプロバイダーの session を閉じて開き直すので、このキーで待ち状態を引き継ぐ。`both` は先に `applyFileRewind` を実行する（ターンに有効なファイル変更が無ければ飛ばす）。その後 `request.completed` を返す。Paseo は時間線を切り、本文を入力欄へ戻す。
- 次の `session.prompt` が来たら、通常の `sendText` の代わりに `editUserQuery` を送る。対象は `{ rowId, entityId }`、`newText` は新しいメッセージ、現在の model / mode / Plan、再アップロードした添付、`workspaceMode: "preserve"`、CAS の `baseRevision` と `baseLogEpoch`（stale はやり直す）。`disposition: "rewind"` が返ったら待ち状態を消す。待ち状態の間のコマンド、`/plan`、`/goal` は断り、待ち状態を保つ。
- 次のメッセージを送るまで ZCode に古いターンが残る。Reload agent は provider の履歴を突き合わせて古いターンを追加し直し、daemon やプラグインの再起動は待ち状態を失い、ほかの ZCode クライアントの入力は対象を最後の入力でなくする。
- 最後でないメッセージで会話の rewind を選ぶと `REWIND_LAST_MESSAGE_ONLY` で失敗する。Paseo は provider の失敗を結果不明として扱い、Reload agent まで rewind を開いたままにする。プラグインの API には失敗した `session.revert` を `RewindNotAppliedError` として返す手段が無いためである。ファイルの rewind は影響を受けない。
- 送り直すターンには per-turn の `toolDisallowlist` が付かない。ZCode 4.0.0 では、通常のターンで隠している `CreateSession`、`ForkSession`、`SendToSession`、`InterruptSession` が、そのターンのモデルへのリクエストに再び現れることを確認した。

### Consequences

- Good, because 最後のメッセージなら、編集して送り直す流れで会話だけを切り詰め、新しい本文でターンを始められる。
- Bad, because 最後のメッセージでしか会話の rewind を使えない。
- Bad, because 次のメッセージを送るまで、ZCode の会話は切り詰められていない。この間に Reload agent や daemon の再起動をすると、回退が元に戻るか、Paseo と ZCode の履歴が分かれる。
- Bad, because 送り直す 1 ターンだけ、隠している Session ツールがモデルに見える。
- Neutral, because 送り直すターンは編集した本文でモデルとツールをすぐ実行する（編集して送り直す意味であり、回退して入力待ちにする意味ではない）。

### Confirmation

- `test/provider.test.ts` で、最後のメッセージの回退が次のメッセージで `editUserQuery` になること（session を閉じて開き直した後を含む）、最後でないメッセージの拒否、`both` のファイルと会話の分担、ファイル変更の無い `both`、対象が入れ替わったときの失敗、待ち状態でのコマンド拒否を確かめる。
- `npm run test:stdio-runtime` の `conversation rewind` の項目で、実 ZCode 4.0.0 ランタイムとローカルの固定モデルを使い、`session.revert` の後に session を閉じて開き直して編集したメッセージを送ると、モデルへのリクエストに古いターンが含まれないことを確かめる。
- `npm run typecheck`、`npm test`、`npm run build`、`npm run format:check`。
- 制限（最後の 1 件だけ、遅延、送り直すターンの `toolDisallowlist`）はマージ前に README とこの ADR で確認する。
