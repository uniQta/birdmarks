# G (before): メディア URL の除去が 4 パス + `lastIndex` のリセット 2 か所

対象: `src/links.ts`

## 1. 正規表現（44-45 行）

```ts
const TWITTER_MEDIA_URL_REGEX = /https?:\/\/(twitter\.com|x\.com)\/[^\s]*\/(photo|video)\/\d+[^\s]*/g;

// Check if a URL is a twitter media URL (photo/video)
function isTwitterMediaUrl(url: string): boolean {
  TWITTER_MEDIA_URL_REGEX.lastIndex = 0;
  return TWITTER_MEDIA_URL_REGEX.test(url);
}
```

## 2. 除去（221-226 行）

```ts
  // Remove Twitter/X photo/video links - media handled separately
  processed = processed.replace(TWITTER_MEDIA_URL_REGEX, "");

  // Remove pic.twitter.com and other media URLs
  processed = processed.replace(/https?:\/\/pic\.twitter\.com\/[^\s]+/g, "");
  processed = processed.replace(/https?:\/\/pbs\.twimg\.com\/[^\s]+/g, "");
  processed = processed.replace(/https?:\/\/video\.twimg\.com\/[^\s]+/g, "");
```

同じ文字列を 4 回走査する。

## 3. 不要なリセット（252-253 行）

```ts
    // Reset regex state (global flag issue)
    TWITTER_MEDIA_URL_REGEX.lastIndex = 0;
```

直後の `isTwitterMediaUrl`（47 行）が内部でリセットするので、この行は不要。

## 4. 合計

| 処理 | 正規表現の走査 |
| --- | --- |
| `TWITTER_MEDIA_URL_REGEX` | 1 |
| `pic.twitter.com` | 1 |
| `pbs.twimg.com` | 1 |
| `video.twimg.com` | 1 |
| 合計 | 4 |
