import { TwitterClient, type TweetData } from "@steipete/bird";
import { mapTweetResult, parseTweetsFromInstructions, unwrapTweetResult } from "@steipete/bird/dist/lib/twitter-client-utils.js";
import { attachKnowledge, knowledgeOf } from "./tweet-knowledge";
import { hasArticleBody } from "./article-content";

// Keep the conversation that getTweet's response already contained. Tie its
// lifetime to the returned tweet instead of caching IDs across exporter runs.
const snapshots = new WeakMap<TweetData, TweetData[]>();

export function takeThreadSnapshot(tweet: TweetData): TweetData[] | undefined {
  const snapshot = snapshots.get(tweet);
  snapshots.delete(tweet);
  return snapshot;
}

type FetchOptions = Parameters<TwitterClient["getTweet"]>[1];
interface Capture {
  includeRaw: boolean;
  tweets?: TweetData[];
}

export class ThreadAwareTwitterClient extends TwitterClient {
  private readonly captures = new Map<string, Set<Capture>>();
  private readonly returned = new Map<string, TweetData>();
  private readonly rawTweets = new Map<string, TweetData["_raw"]>();
  private readonly detailedConversations = new Set<string>();
  private readonly responses = new Map<string, Promise<{bytes: ArrayBuffer; status: number; headers: Headers; cacheable: boolean}>>();

  resetReuse(): void {
    this.returned.clear(); this.rawTweets.clear();
    this.detailedConversations.clear(); this.responses.clear();
  }

  knownTweet(id: string): TweetData | undefined { return this.returned.get(id); }

  knownConversation(tweet: TweetData): TweetData[] | undefined {
    const id = tweet.conversationId || this.returned.get(tweet.id)?.conversationId || tweet.id;
    if (!this.detailedConversations.has(id)) return;
    return [...this.returned.values()].filter(item => item.conversationId === id);
  }

  rememberTweets(tweets: TweetData[]): void {
    for (const tweet of tweets) {
      const raw = tweet._raw ?? this.rawTweets.get(tweet.id);
      if (raw) {
        this.rawTweets.set(tweet.id, raw);
        attachKnowledge(tweet, raw);
      }
      if (tweet.quotedTweet) this.rememberTweets([tweet.quotedTweet]);
      const previous = this.returned.get(tweet.id);
      let merged = tweet;
      if (previous) {
        const previousDepth = (item: TweetData): number => item.quotedTweet ? 1 + previousDepth(item.quotedTweet) : 0;
        const deeper = previousDepth(previous) > previousDepth(tweet) ? previous : tweet;
        merged = {...previous, ...tweet, quotedTweet: deeper.quotedTweet,
          conversationId: tweet.conversationId ?? previous.conversationId,
          inReplyToStatusId: tweet.inReplyToStatusId ?? previous.inReplyToStatusId,
          replyCount: tweet.replyCount ?? previous.replyCount,
          article: tweet.article ?? previous.article,
          ...(hasArticleBody(previous) && !hasArticleBody(tweet) ? {text: previous.text, article: previous.article} : {}),
          birdmarks: {...knowledgeOf(tweet), quoteTruncated: knowledgeOf(deeper)?.quoteTruncated ?? false,
            articleBody: knowledgeOf(tweet)?.articleBody || knowledgeOf(previous)?.articleBody},
        } as TweetData;
      }
      this.returned.set(tweet.id, merged);
      // Bound memory during large exports. A miss only costs a fresh request.
      if (this.returned.size > 1000) {
        const oldest = this.returned.keys().next().value!;
        this.returned.delete(oldest); this.rawTweets.delete(oldest);
      }
    }
  }

  override async getAllBookmarks(options?: Parameters<TwitterClient["getAllBookmarks"]>[0]) {
    const result = await super.getAllBookmarks(options);
    if (result.success) this.rememberTweets(result.tweets);
    return result;
  }

  override async getAllBookmarkFolderTimeline(folderId: string, options?: Parameters<TwitterClient["getAllBookmarkFolderTimeline"]>[1]) {
    const result = await super.getAllBookmarkFolderTimeline(folderId, options);
    if (result.success) this.rememberTweets(result.tweets);
    return result;
  }

  override async getThread(tweetId: string, options: Parameters<TwitterClient["getThread"]>[1] = {}) {
    const result = await super.getThread(tweetId, options);
    if (result.success) this.rememberTweets(result.tweets);
    return result;
  }

  override async getTweet(tweetId: string, options: FetchOptions = {}) {
    const capture: Capture = { includeRaw: options.includeRaw ?? false };
    let pending = this.captures.get(tweetId);
    if (!pending) this.captures.set(tweetId, pending = new Set());
    pending.add(capture);
    try {
      // Retain bird's focal-tweet parsing, failures and article fallback.
      const result = await super.getTweet(tweetId, options);
      if (result.success && result.tweet) this.rememberTweets([result.tweet]);
      if (result.success && result.tweet && capture.tweets?.length) {
        this.rememberTweets(capture.tweets);
        const conversationId = result.tweet.conversationId || tweetId;
        snapshots.set(result.tweet, capture.tweets.filter(tweet => tweet.conversationId === conversationId));
      }
      return result;
    } finally {
      pending.delete(capture);
      if (!pending.size) this.captures.delete(tweetId);
    }
  }

  protected override async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const address = new URL(url);
    const operation = address.pathname.split("/").at(-1);
    const reusable = operation === "TweetDetail" || operation === "UserArticlesTweets";
    const key = `${init.method ?? "GET"} ${url} ${typeof init.body === "string" ? init.body : ""}`;
    const request = async () => {
      const response = await super.fetchWithTimeout(url, init);
      const bytes = await response.arrayBuffer();
      let cacheable = false;
      if (response.ok) {
        try {
          const json = JSON.parse(new TextDecoder().decode(bytes));
          const instructions = json.data?.threaded_conversation_with_injections_v2?.instructions
            ?? json.data?.bookmark_timeline_v2?.timeline?.instructions
            ?? json.data?.bookmark_collection_timeline?.timeline?.instructions;
          if (instructions) {
            const tweets = parseTweetsFromInstructions(instructions, {quoteDepth: this.quoteDepth, includeRaw: true, includeBookmarkedAt: true});
            this.rememberTweets(tweets);
            if (operation === "TweetDetail") for (const tweet of tweets) if (tweet.conversationId) this.detailedConversations.add(tweet.conversationId);
            if (this.detailedConversations.size > 1000) this.detailedConversations.delete(this.detailedConversations.values().next().value!);
            cacheable = tweets.length > 0;
            if (operation === "TweetDetail") {
              const variables = address.searchParams.get("variables");
              const id = (variables ? JSON.parse(variables) : JSON.parse(String(init.body)).variables)?.focalTweetId;
              cacheable = tweets.some(tweet => tweet.id === id);
            }
          }
          const focal = mapTweetResult(unwrapTweetResult(json.data?.tweetResult?.result), {quoteDepth: this.quoteDepth, includeRaw: true});
          if (focal) { this.rememberTweets([focal]); cacheable = true; }
          if (operation === "UserArticlesTweets") cacheable = !!json.data && !json.errors?.length;
        } catch { /* Leave parsing errors to bird, without caching the failure. */ }
      }
      return {bytes, status: response.status, headers: response.headers, cacheable};
    };
    if (!["TweetDetail", "UserArticlesTweets", "Bookmarks", "BookmarkFolderTimeline"].includes(operation ?? "")) return super.fetchWithTimeout(url, init);
    let pending = reusable ? this.responses.get(key) : undefined;
    if (!pending) {
      pending = request();
      if (reusable) {
        this.responses.set(key, pending);
        if (this.responses.size > 64) this.responses.delete(this.responses.keys().next().value!);
      }
    }
    let memo;
    try { memo = await pending; }
    catch (error) { if (this.responses.get(key) === pending) this.responses.delete(key); throw error; }
    if (!memo.cacheable && this.responses.get(key) === pending) this.responses.delete(key);
    const response = new Response([204, 205, 304].includes(memo.status) ? null : memo.bytes.slice(0), {status: memo.status, headers: memo.headers});
    if (!response.ok || !address.pathname.endsWith("/TweetDetail")) return response;

    // TweetDetail can use GET or bird's POST fallback. Never retain headers or
    // credentials, and do not consume the body that bird itself still needs.
    let tweetId: string | undefined;
    try {
      const variables = address.searchParams.get("variables");
      tweetId = (variables ? JSON.parse(variables) : JSON.parse(String(init.body)).variables)?.focalTweetId;
    } catch { return response; }
    const captures = tweetId ? this.captures.get(tweetId) : undefined;
    if (!captures?.size) return response;
    try {
      const json = await response.clone().json() as {
        data?: { threaded_conversation_with_injections_v2?: { instructions?: Parameters<typeof parseTweetsFromInstructions>[0] } };
      };
      const instructions = json.data?.threaded_conversation_with_injections_v2?.instructions;
      if (Array.isArray(instructions)) {
        for (const capture of captures) {
          const tweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw: capture.includeRaw });
          if (tweets.length) capture.tweets = tweets;
        }
      }
    } catch {
      // If capturing fails, the normal getThread path remains available.
    }
    return response;
  }
}
