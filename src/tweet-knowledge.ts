import type { TweetData } from "@steipete/bird";
import { extractArticleText, unwrapTweetResult } from "@steipete/bird/dist/lib/twitter-client-utils.js";

export interface UrlHint { url: string; expandedUrl: string; media?: boolean }
interface Knowledge { urls: UrlHint[]; quoteTruncated: boolean; articleBody?: boolean; avatarUrl?: string }
type InformedTweet = TweetData & { birdmarks?: Knowledge };

// Small, serializable hints survive object spreads and interrupted-page state.
// They contain no response headers or account credentials.
export function knowledgeOf(tweet: TweetData): Knowledge | undefined {
  return (tweet as InformedTweet).birdmarks;
}

export function attachKnowledge(tweet: TweetData, raw: unknown): void {
  const data = raw as {
    core?: { user_results?: { result?: { avatar?: { image_url?: unknown }; legacy?: { profile_image_url_https?: unknown } } } };
    legacy?: { entities?: { urls?: RawUrl[]; media?: RawUrl[] }; extended_entities?: { media?: RawUrl[] } };
    note_tweet?: { note_tweet_results?: { result?: { entity_set?: { urls?: RawUrl[] } } } };
    quoted_status_result?: { result?: Parameters<typeof unwrapTweetResult>[0] };
  };
  if (!data) return;
  const user = data.core?.user_results?.result;
  const avatar = validAvatar(user?.avatar?.image_url) ?? validAvatar(user?.legacy?.profile_image_url_https)
    ?? knowledgeOf(tweet)?.avatarUrl;
  const urls = [
    ...(data.legacy?.entities?.urls ?? []),
    ...(data.note_tweet?.note_tweet_results?.result?.entity_set?.urls ?? []),
    ...(data.legacy?.entities?.media ?? []).map(url => ({...url, media: true})),
    ...(data.legacy?.extended_entities?.media ?? []).map(url => ({...url, media: true})),
  ];
  (tweet as InformedTweet).birdmarks = {
    urls: urls.filter((url): url is RawUrl & {url: string; expanded_url: string} => typeof url.url === "string" && typeof url.expanded_url === "string")
      .map(url => ({url: url.url, expandedUrl: url.expanded_url, media: url.media})),
    quoteTruncated: !!unwrapTweetResult(data.quoted_status_result?.result) && !tweet.quotedTweet,
    ...(avatar ? { avatarUrl: avatar } : {}),
  };
  if (tweet.article) {
    const extracted = extractArticleText(raw as Parameters<typeof extractArticleText>[0]);
    const title = tweet.article.title.trim();
    const normalized = (value: string) => value.trim().replace(/^#{1,6}\s+/, "");
    // Trust an actual rich/plain body, including short or links-only articles.
    // A mapped text changed by bird's UserArticles fallback is also a body.
    if (extracted && (normalized(extracted) !== title || (tweet.text.trim() !== extracted.trim() && tweet.text.trim().startsWith(title + "\n")))) {
      (tweet as InformedTweet).birdmarks!.articleBody = true;
    }
  }
}
interface RawUrl { url?: string; expanded_url?: string; media?: boolean }

function validAvatar(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && ["pbs.twimg.com", "abs.twimg.com"].includes(url.hostname)
      && !url.username && !url.password && !url.port) return url.href;
  } catch { /* Ignore malformed URLs. */ }
}

export function quoteChainAvailable(tweet: TweetData, depth: number): boolean {
  if (depth <= 0) return true;
  if (!tweet.quotedTweet) return !knowledgeOf(tweet)?.quoteTruncated;
  return quoteChainAvailable(tweet.quotedTweet, depth - 1);
}

export interface KnowledgeClient {
  resetReuse?(): void;
  rememberTweets?(tweets: TweetData[]): void;
  knownTweet?(id: string): TweetData | undefined;
  knownConversation?(tweet: TweetData): TweetData[] | undefined;
}
