import { join } from "path";
import type { TweetData, TwitterClient } from "@steipete/bird";
import type { ProcessedTweet } from "./types";
import { articleFilename } from "./markdown";
import { hasArticleBody } from "./article-content";
import type { KnowledgeClient } from "./tweet-knowledge";

type TweetResult = Awaited<ReturnType<TwitterClient["getTweet"]>>;

// Scoped to one bookmark. Both article passes share these returned tweets and
// requests, without keeping stale results across exporter runs.
export class ArticleFetchContext {
  private readonly known = new Map<string, TweetData>();
  private readonly requests = new Map<string, Promise<TweetResult>>();

  constructor(tweets: TweetData[]) {
    for (const tweet of tweets) this.remember(tweet);
  }

  private remember(tweet: TweetData): void {
    const previous = this.known.get(tweet.id);
    if (!previous || !hasArticleBody(previous)) this.known.set(tweet.id, tweet);
    const quote = "processedQuotedTweet" in tweet
      ? (tweet as ProcessedTweet).processedQuotedTweet : tweet.quotedTweet;
    if (quote) this.remember(quote);
  }

  async resolve(client: TwitterClient, id: string, outputDir: string, articleLink: boolean): Promise<TweetResult | undefined> {
    // Stable source-ID filenames allow this lookup before any network call.
    if (await Bun.file(join(outputDir, "articles", articleFilename({ id }))).exists()) return;
    let known = this.known.get(id);
    const shared = (client as TwitterClient & KnowledgeClient).knownTweet?.(id);
    if (shared && (!known || hasArticleBody(shared))) known = shared;
    if (known && hasArticleBody(known)) return { success: true, tweet: known };
    if (known && !known.article && !articleLink) return;

    let pending = this.requests.get(id);
    if (!pending) {
      pending = client.getTweet(id).then(result => {
        if (result.success && result.tweet) this.remember(result.tweet);
        return result;
      });
      this.requests.set(id, pending);
    }
    return pending;
  }
}
