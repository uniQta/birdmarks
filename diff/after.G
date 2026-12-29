# G (after 案): 1 つの正規表現で 1 パスにする

未適用の案。`src/links.ts` だけを変える。

## 1. 正規表現（44-50 行）

```ts
// Media URLs handled separately: /photo/<n> and /video/<n> pages, plus
// pic.twitter.com, pbs.twimg.com and video.twimg.com.
const TWITTER_MEDIA_URL_REGEX = /https?:\/\/(?:(?:twitter\.com|x\.com)\/[^\s]*\/(?:photo|video)\/\d+[^\s]*|(?:pic\.twitter\.com|pbs\.twimg\.com|video\.twimg\.com)\/[^\s]*)/g;

// Check if a URL is a twitter media URL (photo/video)
function isTwitterMediaUrl(url: string): boolean {
  TWITTER_MEDIA_URL_REGEX.lastIndex = 0;
  return TWITTER_MEDIA_URL_REGEX.test(url);
}
```

## 2. 除去（221-223 行）

```ts
  // Remove Twitter/X photo/video and media-host links - media handled separately
  processed = processed.replace(TWITTER_MEDIA_URL_REGEX, "");
```

## 3. 不要なリセット（252-253 行）

行ごと削除する。

## 合計

| 処理 | 正規表現の走査 |
| --- | --- |
| `TWITTER_MEDIA_URL_REGEX` | 1 |
| 合計 | 1 |

## 確認したこと（案の正規表現だけ）

9 個のサンプル文字列で、旧 4 パスと新しい 1 パスの除去結果を比べた。
空白の差を除いてすべて同じだった。

- `https://x.com/a/status/1/photo/1`
- `https://twitter.com/a/status/2/video/1`
- `https://pic.twitter.com/abc`、`https://pbs.twimg.com/media/x.jpg`
- `https://video.twimg.com/ext/x.mp4`
- `https://example.com/photo/1`（除去しない）
- 改行を含む 2 件、メディアなしの文字列

## 注意

- 旧 `pic.twitter.com` などは `[^\s]+`（1 文字以上）、新は `[^\s]*`（0 文字以上）。
  ドメイン直後が `/` である条件は残るので、実際の URL では同じ。
- `TWITTER_MEDIA_URL_REGEX` は `g` 付き。`replace` 以外で使うなら
  `lastIndex` のリセットが要る（`isTwitterMediaUrl` が行う）。
- この案は未適用。適用したら `bun run typecheck` と `bun test` で確認する。
