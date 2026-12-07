import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { TweetData, TwitterClient } from "@steipete/bird";
import { ArticleFetchContext } from "./article-fetch";
import { hasArticleBody } from "./article-content";
import { processTweet, writeArticleFromTweet, writeBookmarkMarkdown } from "./markdown";

const tweet = (id: string, text = "Ordinary post"): TweetData => ({id, text, author: {username: "author", name: "Author"}});
const article = (id: string, body = "A short but complete article body."): TweetData => ({...tweet(id, `Title\n\n${body}`), article: {title: "Title"}});
function fakeClient(response: TweetData) {
  const calls: string[] = [];
  const client = {async getTweet(id: string) {calls.push(id); return {success: true, tweet: response};}} as unknown as TwitterClient;
  return {client, calls};
}

describe("article response reuse", () => {
  let directory: string;
  beforeEach(async () => {directory = await mkdtemp(join(tmpdir(), "birdmarks-article-reuse-"));});
  afterEach(async () => {await rm(directory, {recursive: true, force: true});});

  test("an existing ID-named article avoids fetching even an unknown source", async () => {
    await writeArticleFromTweet(article("2"), directory);
    const {client, calls} = fakeClient(article("2"));
    const context = new ArticleFetchContext([]);
    expect(await context.resolve(client, "2", directory, false)).toBeUndefined();
    expect(await context.resolve(client, "2", directory, true)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("a full article in a returned quote is reused without an article file", async () => {
    const quoted = article("2");
    const {client, calls} = fakeClient(quoted);
    const context = new ArticleFetchContext([{...tweet("1"), quotedTweet: quoted}]);
    expect((await context.resolve(client, "2", directory, false))?.tweet?.text).toBe(quoted.text);
    expect((await context.resolve(client, "2", directory, true))?.tweet?.text).toBe(quoted.text);
    expect(calls).toEqual([]);
  });

  test("processed quotes and known non-article posts need no discovery fetch", async () => {
    const processed = await processTweet({...tweet("1"), quotedTweet: tweet("2")}, directory);
    const {client, calls} = fakeClient(article("2"));
    expect(await new ArticleFetchContext([processed]).resolve(client, "2", directory, false)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("an explicit article link still fetches when existing data has no body", async () => {
    const {client, calls} = fakeClient(article("2"));
    const context = new ArticleFetchContext([tweet("2")]);
    expect((await context.resolve(client, "2", directory, true))?.tweet?.text).toContain("complete article body");
    expect(calls).toEqual(["2"]);
  });

  test("title-only and preview-only records fetch their missing bodies", async () => {
    for (const partial of [article("2", ""), {...article("2", "Preview only"), article: {title: "Title", previewText: "Preview only"}}, {...tweet("2", "https://t.co/abc"), article: {title: "Title"}}]) {
      const {client, calls} = fakeClient(article("2"));
      expect((await new ArticleFetchContext([partial]).resolve(client, "2", directory, false))?.tweet?.text).toContain("complete article body");
      expect(calls).toEqual(["2"]);
    }
  });

  test("unknown status targets are fetched once and shared by both passes", async () => {
    const {client, calls} = fakeClient(article("2", ""));
    const context = new ArticleFetchContext([]);
    await Promise.all([context.resolve(client, "2", directory, false), context.resolve(client, "2", directory, true)]);
    await context.resolve(client, "2", directory, true);
    expect(calls).toEqual(["2"]);
  });

  test("failed results are reused only within this bookmark", async () => {
    let requests = 0;
    const client = {async getTweet() {requests++; return {success: false, error: "Temporary failure"};}} as unknown as TwitterClient;
    const context = new ArticleFetchContext([]);
    await context.resolve(client, "2", directory, false);
    expect((await context.resolve(client, "2", directory, true))?.success).toBe(false);
    await new ArticleFetchContext([]).resolve(client, "2", directory, true);
    expect(requests).toBe(2);
  });

  test("short complete articles are saved, metadata-only ones are not", async () => {
    expect(hasArticleBody(article("1"))).toBe(true);
    expect(hasArticleBody(article("2", ""))).toBe(false);
    expect(await writeArticleFromTweet(article("2", ""), directory)).toBeNull();
    const processed = await processTweet(article("1"), directory);
    await writeBookmarkMarkdown({originalTweet: processed, threadTweets: [], replies: []}, directory);
    expect(await Bun.file(join(directory, "articles/article-1.md")).text()).toContain("A short but complete article body.");
  });
  test("an explicitly returned full article body may consist only of links", async () => {
    const {attachKnowledge} = await import("./tweet-knowledge");
    const value = article("2", "https://example.org/reference");
    attachKnowledge(value, {article: {article_results: {result: {title: "Title", plain_text: "https://example.org/reference"}}}});
    expect(hasArticleBody(value)).toBe(true);
    expect(await writeArticleFromTweet(value, directory)).toBe("article-2.md");
    expect(await Bun.file(join(directory, "articles/article-2.md")).text()).toContain("https://example.org/reference");
  });

  test("saved article bodies do not resolve their links again during writing", async () => {
    await writeArticleFromTweet(article("2"), directory);
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {requests++; throw Error("Unexpected article link request");}) as unknown as typeof fetch;
    try {
      expect(await writeArticleFromTweet(article("2", "Updated body with https://t.co/unused"), directory)).toBeNull();
      expect(requests).toBe(0);
    } finally {globalThis.fetch = originalFetch;}
  });
});
