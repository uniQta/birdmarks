import type { TweetData } from "@steipete/bird";
import { knowledgeOf } from "./tweet-knowledge";

// Metadata alone is not an article body. bird normally prefixes a real body
// with its title; a metadata-only result contains just the title.
export function hasArticleBody(tweet: TweetData): tweet is TweetData & { article: NonNullable<TweetData["article"]> } {
  if (!tweet.article) return false;
  if (knowledgeOf(tweet)?.articleBody) return true;
  const text = tweet.text.trim();
  const title = tweet.article.title.trim();
  const heading = text.replace(/^#{1,6}\s+/, "");
  const prefixed = !!title && (heading === title || heading.startsWith(title + "\n"));
  const body = (prefixed ? heading.slice(title.length) : text).trim();
  if (!body || !body.replace(/https?:\/\/\S+/g, "").trim()) return false;
  if (tweet.article.previewText?.trim() === body) return false;
  // Preserve support for existing exports with long, unprefixed bodies.
  return prefixed || text.length > 300;
}
