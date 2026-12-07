import type { TwitterClient, TweetData } from "@steipete/bird";
import { takeThreadSnapshot } from "./thread-client";
import type { KnowledgeClient } from "./tweet-knowledge";

export interface ThreadResult {
  threadTweets: TweetData[]; // Author's continuation chain (not including original)
  replies: TweetData[]; // Other users' top-level replies
}

// Check if an error is a rate limit error
function isRateLimitError(error: unknown): boolean {
  const errorMessage = error instanceof Error ? error.message : String(error);
  return (
    errorMessage.includes("rate") ||
    errorMessage.includes("429") ||
    errorMessage.includes("Too Many")
  );
}

export async function expandThread(
  client: TwitterClient,
  originalTweet: TweetData,
  includeReplies: boolean
): Promise<ThreadResult> {
  const threadTweets: TweetData[] = [];
  const potentialReplies: TweetData[] = [];
  const authorUsername = originalTweet.author.username.toLowerCase();

  const available = new Map<string, TweetData>([[originalTweet.id, originalTweet]]);
  const visited = new Set([originalTweet.id]);
  const fetched = new Set<string>();
  let collectedReplies = false;
  const remember = (tweets: TweetData[]) => {
    for (const tweet of tweets) available.set(tweet.id, tweet);
    // Preserve the existing scope of --replies: the first conversation response.
    if (!collectedReplies) {
      if (includeReplies) potentialReplies.push(...tweets);
      collectedReplies = true;
    }
  };
  const snapshot = takeThreadSnapshot(originalTweet) ?? (client as TwitterClient & KnowledgeClient).knownConversation?.(originalTweet);
  if (snapshot?.length) remember(snapshot);

  let currentTweetId = originalTweet.id;

  // Keep fetching while author continues the thread
  while (true) {
    try {
      // A single response can already contain the whole author chain. Follow
      // those edges before deciding whether another request is necessary.
      let authorReply: TweetData | undefined;
      for (const tweet of available.values()) {
        if (tweet.author.username.toLowerCase() === authorUsername && tweet.inReplyToStatusId === currentTweetId) {
          authorReply = tweet;
        }
      }
      if (authorReply) {
        if (visited.has(authorReply.id)) break;
        visited.add(authorReply.id);
        threadTweets.push(authorReply);
        currentTweetId = authorReply.id;
        continue;
      }

      // Missing counts are not zero. Prefer an already returned continuation
      // even when the count disagrees with it; counts are only a fallback hint.
      if (available.get(currentTweetId)?.replyCount === 0 || fetched.has(currentTweetId)) break;
      fetched.add(currentTweetId);
      const result = await client.getThread(currentTweetId);

      if (!result.success) {
        const errorMsg = result.error || "unknown error";
        // Check if this is a rate limit error - if so, throw to trigger save & exit
        if (errorMsg.includes("429") || errorMsg.includes("rate") || errorMsg.includes("Too Many")) {
          throw new Error(`Rate limit: ${errorMsg}`);
        }
        console.warn(`  getThread failed for ${currentTweetId}: ${errorMsg}`);
        break;
      }

      if (!result.tweets || result.tweets.length === 0) {
        // Normal - no replies or thread continuation found
        break;
      }

      (client as TwitterClient & KnowledgeClient).rememberTweets?.(result.tweets);
      remember(result.tweets);
    } catch (error) {
      // Re-throw rate limit errors to trigger save & exit
      if (isRateLimitError(error)) throw error;

      console.warn(`Error expanding thread from ${currentTweetId}: ${error}`);
      break;
    }
  }

  // If not including replies, return just the thread
  if (!includeReplies) {
    return { threadTweets, replies: [] };
  }

  // Filter replies: only include tweets that are direct replies TO the thread
  // The API returns the entire conversation including parent/ancestor tweets,
  // so we must explicitly check that each reply's inReplyToStatusId is in our thread
  const threadTweetIds = new Set([originalTweet.id, ...threadTweets.map((t) => t.id)]);

  const replies = potentialReplies.filter((tweet) => {
    // Exclude if this tweet is in the thread
    if (threadTweetIds.has(tweet.id)) return false;

    // Only include if this is a reply TO one of the thread tweets
    // This excludes parent/ancestor tweets (which don't have inReplyToStatusId pointing to our thread)
    if (!tweet.inReplyToStatusId || !threadTweetIds.has(tweet.inReplyToStatusId)) {
      return false;
    }

    // Exclude if this is the author replying to a thread tweet (those are thread continuations, not replies)
    const isByAuthor = tweet.author.username.toLowerCase() === authorUsername;
    if (isByAuthor) {
      return false;
    }

    return true;
  });

  return { threadTweets, replies };
}
