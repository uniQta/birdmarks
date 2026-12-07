import {afterEach, beforeEach, describe, expect, test} from "bun:test";
import {mkdtemp, rm} from "fs/promises";
import {join} from "path";
import {tmpdir} from "os";
import type {TweetData} from "@steipete/bird";
import {BirdmarksTwitterClient} from "./folders-client";
import {exportBookmarks, exportBookmarksRebuild, exportSingleTweet} from "./exporter";
import {bookmarkFilename} from "./state";

const originalFetch = globalThis.fetch;
const post = (id: string, parent?: string, replyCount = 0, author = "author"): TweetData => ({id, text: "Post " + id, createdAt: "2026-11-29T00:00:00Z", author: {username: author, name: author}, conversationId: "1", inReplyToStatusId: parent, replyCount});
function raw(tweet: TweetData) {
  return {rest_id: tweet.id, core: {user_results: {result: {rest_id: "42", legacy: {screen_name: tweet.author.username, name: tweet.author.name}}}}, legacy: {full_text: tweet.text, reply_count: tweet.replyCount, conversation_id_str: tweet.conversationId, in_reply_to_status_id_str: tweet.inReplyToStatusId}};
}
function response(tweets: TweetData[]) {
  return {data: {threaded_conversation_with_injections_v2: {instructions: [{type: "TimelineAddEntries", entries: tweets.map(tweet => ({entryId: "tweet-" + tweet.id, content: {itemContent: {tweet_results: {result: raw(tweet)}}}}))}]}}};
}
describe("reuse across exporter stages", () => {
  let dir: string;
  beforeEach(async () => {dir = await mkdtemp(join(tmpdir(), "birdmarks-export-reuse-"));});
  afterEach(async () => {globalThis.fetch = originalFetch; await rm(dir, {recursive: true, force: true});});
  const client = (page: TweetData[]) => {
    const instance = new BirdmarksTwitterClient({cookies: {authToken: "test", ct0: "test"}, quoteDepth: 1});
    instance.getAllBookmarks = async () => ({success: true, tweets: page});
    return instance;
  };
  const config = () => ({outputDir: dir, quoteDepth: 1, includeReplies: false, maxPages: 1});

  test("two bookmarked members of the same thread share a single detail", async () => {
    const a = post("1", undefined, 1), b = post("2", "1", 1), c = post("3", "2");
    let requests = 0;
    globalThis.fetch = (async () => {requests++; return Response.json(response([a,b,c]));}) as unknown as typeof fetch;
    expect((await exportBookmarks(client([a,b]), config())).exported).toBe(2);
    expect(await Bun.file(join(dir, bookmarkFilename(b))).text()).toContain("Post 3");
    expect(requests).toBe(1);
  });
  test("frontmatter and replies backfill share the same returned conversation", async () => {
    const a = post("1", undefined, 1), b = post("2", "1"), other = post("9", "1", 0, "other");
    let requests = 0;
    globalThis.fetch = (async () => {requests++; return Response.json(response([a,b,other]));}) as unknown as typeof fetch;
    const filename = join(dir, bookmarkFilename(a));
    await Bun.write(filename, "# Saved body\n");
    const result = await exportBookmarksRebuild(client([a]), {...config(), backfillFrontmatter: true, backfillReplies: true, includeReplies: true});
    expect(result.frontmatterAdded).toBe(1); expect(result.backfilled).toBe(1);
    expect(await Bun.file(filename).text()).toContain("Post 9");
    expect(requests).toBe(1);
  });
  test("frontmatter-only backfill never downloads media", async () => {
    const a = {...post("1"), media: [{type: "photo" as const, url: "https://pbs.twimg.com/media/test.jpg"}]};
    let requests = 0;
    globalThis.fetch = (async () => {requests++; throw Error("Unexpected download");}) as unknown as typeof fetch;
    await Bun.write(join(dir, bookmarkFilename(a)), "# Saved body\n");
    const result = await exportBookmarksRebuild(client([a]), {...config(), backfillFrontmatter: true});
    expect(result.frontmatterAdded).toBe(1); expect(requests).toBe(0);
    expect(await Bun.file(join(dir, bookmarkFilename(a))).text()).toContain("# Saved body");
  });
  test("a complete quoted chain is used without re-reading each quote", async () => {
    const c = post("3"), b = {...post("2"), quotedTweet: c}, a = {...post("1"), quotedTweet: b};
    const requests: string[] = [];
    const instance = client([]);
    instance.getTweet = async id => {requests.push(id); return {success: true, tweet: a};};
    const result = await exportSingleTweet(instance, "1", {...config(), quoteDepth: 3});
    expect(result.success).toBe(true); expect(requests).toEqual(["1"]);
    expect(await Bun.file(join(dir, result.filename!)).text()).toContain("Post 3");
  });
  test("a truncated quote still falls back to getTweet", async () => {
    const partial = {...post("2"), birdmarks: {urls: [], quoteTruncated: true}};
    const a = {...post("1"), quotedTweet: partial}, complete = {...post("2"), quotedTweet: post("3")};
    const requests: string[] = [];
    const instance = client([]);
    instance.getTweet = async id => {requests.push(id); return {success: true, tweet: id === "1" ? a : complete};};
    const result = await exportSingleTweet(instance, "1", {...config(), quoteDepth: 3});
    expect(requests).toEqual(["1", "2"]);
    expect(await Bun.file(join(dir, result.filename!)).text()).toContain("Post 3");
  });
  test("metadata-only articles are completed even when no article URL survived mapping", async () => {
    const a = {...post("1"), text: "Article title", article: {title: "Article title"}};
    const instance = client([a]);
    const requests: string[] = [];
    instance.getTweet = async id => {requests.push(id); return {success: true, tweet: {...a, text: "Article title\n\nThe full article body."}};};
    expect((await exportBookmarks(instance, config())).exported).toBe(1);
    expect(requests).toEqual(["1"]);
    expect(await Bun.file(join(dir, "articles/article-1.md")).text()).toContain("The full article body.");
  });
  test("a partial quote uses a fuller version already returned for another post", async () => {
    const partial = {...post("2"), birdmarks: {urls: [], quoteTruncated: true}};
    const a = {...post("1"), quotedTweet: partial}, full = {...post("2"), quotedTweet: post("3")};
    const instance = client([]);
    const requests: string[] = [];
    instance.getTweet = async id => {requests.push(id); return {success: true, tweet: a};};
    const remembered = instance.knownTweet.bind(instance);
    instance.knownTweet = id => id === "2" ? full : remembered(id);
    const result = await exportSingleTweet(instance, "1", {...config(), quoteDepth: 3});
    expect(requests).toEqual(["1"]);
    expect(await Bun.file(join(dir, result.filename!)).text()).toContain("Post 3");
  });
});
