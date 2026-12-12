# 調査メモ（2026-12-13）

birdmarks-fix の冗長コードとボトルネック候補の調査記録。
実エクスポートは動かしていない。確認は `bun run typecheck` と `bun test`（233 件）のみ。

## やったこと

### 1. レート制限判定の共通化と厳格化

- 新規 `src/rate-limit.ts`。`exporter.ts` / `thread.ts` / `folders.ts` の 3 コピーを削除。
- 判定を `/http\s+429\b|rate[_ ]limit|too many/i` に変更。
- 旧実装の `includes("rate")` は `separate` や `generate` にも一致していた。
  誤判定すると実行全体が止まるため、実際に返る文字列に合わせた。
  - 429: `HTTP 429: ...`（bird の `tweet-read-failure.js`）
  - 403 + code 88: 本文に `Rate limit exceeded`
  - 自前の包み直し: `Rate limited during thread`
- `RateLimitError` / `FolderRateLimitError` の名前と挙動は変えていない。

### 2. リンク解決の GET 2 回を 1 回に

- `src/links.ts`。HEAD が失敗したとき、同じページを 2 回 GET していた。
  1 回目は最終 URL を取るだけ、2 回目でタイトルと OG タグを取得。
- 1 回目のレスポンスをそのまま使う形にした。`PageContent` に `finalUrl` を追加。
- HEAD が通る通常の経路は変わらない。

### 3. パターン生成の重複を削除

- `src/state.ts`。`bookmarkExistsById` と `findBookmarkPath` で 25 行同じだった
  ファイル名 glob の組み立てを、内部関数 `bookmarkGlobPattern` にまとめた。
- 公開関数の名前は変えていない（呼び出し側にとって名前が意味を持つため）。

## 次にやったほうがいいこと

1. `appendError`（`src/state.ts`）は呼ぶたびに `errors.json` を全読み・全書きする。
   エラーが増えると O(n²)。追記型（JSON Lines など）にする。
2. ブックマーク 1 件ごとの `saveState`（`src/exporter.ts`、`folderMap` を含む全体を書く）。
   ページ単位か数件単位にまとめる。
3. `metadata-cache.ts` は新規 URL ごとに 1.5MB の cache を全体書き直しする。
   TTL は 7 日だが期限切れの削除がない。保存をまとめるか、追記型にする。
4. `sleep` が `exporter.ts` と `folders.ts` に 2 コピー。共通化する。
   （レート制限判定と同じ扱いでよい）
5. 記事取得と件数カウントのブロックが `exporter.ts` の 3 か所にある
   （新着フェーズ 552 / 通常ループ 832 / リビルド 1164）。並びがほぼ同じ。
   単体ツイートの `exportSingleTweet`（316 行）も近い処理を持つが、
   `result` を持たない別関数なので、カウントのずれではない。1 つの関数に寄せる。
6. 1 回の書き込みで YAML を 3 回パース・3 回検証している
   （`markdown.ts` の `generateFrontmatter` → `generateFrontmatterFromObject`、
   `writeBookmarkMarkdown`、`atomicWriteMarkdown`）。速度は小さいが無駄。

## やらなかったが気になった箇所

### 記事取得の並列化（やらない）

`fetchLinkedArticles` / `fetchArticlesFromTweetsWithArticleLinks` は直列。
記事そのものが少ないので効果が薄い。さらに X API への並列アクセスは避けたい方針。
直列のままでよい。

### 引用ツイートの直列処理（やらない）

`--quote-depth 1` の運用なので引用チェーンは 1 段で終わる。積み上がる待ちはない。

### `-R -F` で既存ブックマークごとに `getThread`（運用で回避）

`-R -F` は、ブックマーク一覧に残っていて .md が既にあるツイートで
余計な `getThread` を 1 回出す。ただし運用は「書き出したら登録解除」なので、
対象が一覧に残らず、ほとんど発生しない。

注意点が 2 つある。

- `-F` は一覧に残っているツイートしか直せない。解除済みの古いファイルには届かない。
- 停止位置は「前回の先頭ツイート ID」との一致で決まる。そのツイートを解除すると
  一致せず、空ページまで読む。未解除が少ないなら実害は小さい。

### ページ先頭 3 件 + 末尾の存在チェック（仕様なので残す）

`exporter.ts` の先頭 3 件のチェックは、直後のループでもう一度確認される。
しかも関数が違う（glob の `bookmarkExistsById` と、ファイル名直接の `bookmarkExists`）。
同じ問い合わせに 2 通りある。速度の影響は小さい。
`git blame` では原作者のコミット（`736f451`、2026-01-24）で、
書き出し済みのページを早く見切るための仕様。残す。

### メディア URL の除去が 4 パス（小さい）

`links.ts` で `TWITTER_MEDIA_URL_REGEX`、`pic.twitter.com`、`pbs.twimg.com`、
`video.twimg.com` を別々に `replace` している。1 つの regex にまとめられる。
`lastIndex = 0` のリセットも 2 か所あり、片方は不要。

## 未確認

- HEAD が失敗する実際のサイトでのリンク解決は見ていない。
- 実エクスポートを流していないので、レート制限時の停止も見ていない。
