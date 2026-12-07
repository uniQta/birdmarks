import {afterEach, beforeEach, describe, expect, test} from "bun:test";
import {mkdtemp, rm} from "fs/promises";
import {join} from "path";
import {tmpdir} from "os";
import type {TweetData} from "@steipete/bird";
import {processTweet, writeBookmarkMarkdown} from "./markdown";
import {cacheMetadata} from "./metadata-cache";
import {resetLinkSession} from "./links";

const originalFetch = globalThis.fetch;
const tweet = (text: string, target?: string, media = false): TweetData => ({
  id: "1", text, author: {username: "author", name: "Author"},
  ...(target ? {birdmarks: {urls: [{url: "https://t.co/known", expandedUrl: target, media}], quoteTruncated: false}} : {}),
});
describe("shared link resolution", () => {
  let dir: string;
  let calls: string[];
  const target = "https://example.org/page";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "birdmarks-links-reuse-")); calls = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      const response = new Response('<title>Page title</title><meta property="og:title" content="Page title">');
      Object.defineProperty(response, "url", {value: target});
      return response;
    }) as unknown as typeof fetch;
  });
  afterEach(async () => {globalThis.fetch = originalFetch; resetLinkSession(dir); await rm(dir, {recursive: true, force: true});});

  test("uses API expansion hints without HEAD", async () => {
    const result = await processTweet(tweet("Read https://t.co/known", target), dir);
    expect(result.processedText).toContain(`[Page title](${target})`);
    expect(calls).toEqual([`GET ${target}`]);
  });
  test("known media links are removed without network", async () => {
    const result = await processTweet(tweet("Image https://t.co/known", "https://x.com/author/status/1/photo/1", true), dir);
    expect(result.processedText).toBe("Image");
    expect(calls).toEqual([]);
  });
  test("fresh metadata is consulted before fetching the page", async () => {
    await cacheMetadata(dir, target, {url: target, type: "article", title: "Cached title"});
    const result = await processTweet(tweet("Read https://t.co/known", target), dir);
    expect(result.processedText).toContain("Cached title");
    expect(calls).toEqual([]);
  });
  test("the same short URL in concurrent posts shares HEAD and HTML", async () => {
    await Promise.all([processTweet(tweet("https://t.co/known"), dir), processTweet(tweet("https://t.co/known"), dir)]);
    expect(calls).toEqual(["HEAD https://t.co/known", `GET ${target}`]);
  });
  test("different short aliases of one destination share HTML", async () => {
    const other = {...tweet("https://t.co/other"), birdmarks: {urls: [{url: "https://t.co/other", expandedUrl: target}], quoteTruncated: false}};
    await Promise.all([processTweet(tweet("https://t.co/known", target), dir), processTweet(other, dir)]);
    expect(calls).toEqual([`GET ${target}`]);
  });
  test("YouTube metadata already parsed from HTML is reused during MD writing", async () => {
    const video = "https://www.youtube.com/watch?v=known";
    const processed = await processTweet(tweet("https://t.co/known", video), dir);
    await writeBookmarkMarkdown({originalTweet: processed, threadTweets: [], replies: []}, dir);
    expect(calls).toEqual([`GET ${video}`]);
  });
  test("ellipsized URL text stays visible without a doomed request", async () => {
    const result = await processTweet(tweet("https://t.co/abc..."), dir);
    expect(result.processedText).toBe("https://t.co/abc...");
    await writeBookmarkMarkdown({originalTweet: result, threadTweets: [], replies: []}, dir);
    expect(calls).toEqual([]);
  });
  test("a new export session does not reuse the previous session's responses", async () => {
    await processTweet(tweet("https://t.co/known"), dir);
    resetLinkSession(dir);
    await processTweet(tweet("https://t.co/known"), dir);
    expect(calls).toHaveLength(4);
  });
  test("writing a new article reuses links already resolved in its tweet", async () => {
    const value = {...tweet("Title\n\nArticle body with https://t.co/known", target), article: {title: "Title"}};
    const processed = await processTweet(value, dir);
    await writeBookmarkMarkdown({originalTweet: processed, threadTweets: [], replies: []}, dir);
    expect(await Bun.file(join(dir, "articles/article-1.md")).text()).toContain("Page title");
    expect(calls).toEqual([`GET ${target}`]);
  });
  test("a protected page is not fetched again by metadata extraction", async () => {
    globalThis.fetch = (async (url: string) => {calls.push(`GET ${url}`); return new Response("Unauthorized", {status: 401});}) as unknown as typeof fetch;
    const processed = await processTweet(tweet("https://t.co/known", target), dir);
    await writeBookmarkMarkdown({originalTweet: processed, threadTweets: [], replies: []}, dir);
    expect(calls).toEqual([`GET ${target}`]);
  });
});
