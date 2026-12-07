import type { TweetData } from "@steipete/bird";
import { knowledgeOf } from "./tweet-knowledge";

export interface FieldSelection {
  [key: string]: true | FieldSelection;
}

export class ExportOutputError extends Error {}

function isFieldSelection(value: unknown): value is FieldSelection {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every(field => field === true || isFieldSelection(field));
}

export function parseFieldSelection(value: string): FieldSelection {
  const selection: unknown = JSON.parse(value);
  if (!isFieldSelection(selection)) throw new Error("--json requires an object of field names mapped to true or nested objects");
  return selection;
}

function publicPost(tweet: TweetData & { birdmarks?: unknown }): Record<string, unknown> {
  const { _raw, _rawVisibility, birdmarks, quotedTweet, ...post } = tweet;
  const avatarUrl = knowledgeOf(tweet)?.avatarUrl;
  return {
    ...post,
    author: { ...tweet.author, ...(avatarUrl ? { avatarUrl } : {}) },
    ...(quotedTweet ? { quotedTweet: publicPost(quotedTweet) } : {}),
  };
}

function selectFields(value: unknown, selection: FieldSelection): unknown {
  if (Array.isArray(value)) return value.map(item => selectFields(item, selection));
  if (!value || typeof value !== "object") return undefined;
  const fields = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(selection)
    .filter(([key]) => Object.hasOwn(fields, key))
    .map(([key, field]) => [key, field === true ? fields[key] : selectFields(fields[key], field)]));
}

export function exportJson(filename: string, tweet: TweetData, selection: FieldSelection | true): string {
  const post = publicPost(tweet);
  return JSON.stringify({ type: "exported", path: filename, post: selection === true ? post : selectFields(post, selection) });
}
