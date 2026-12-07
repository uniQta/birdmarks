import { afterEach, describe, expect, test } from "bun:test";
import { ThreadAwareTwitterClient, takeThreadSnapshot } from "./thread-client";
import { expandThread } from "./thread";
import { exportJson, parseFieldSelection } from "./export-output";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function raw(id: string, parent?: string, replies = 0, author = "author", conversation = "1") {
  return {__typename: "Tweet", rest_id: id, core: {user_results: {result: {rest_id: author, legacy: {screen_name: author, name: author}}}},
    legacy: {full_text: "Post " + id, reply_count: replies, conversation_id_str: conversation, in_reply_to_status_id_str: parent}};
}
function payload() {
  return {data: {threaded_conversation_with_injections_v2: {instructions: [{type: "TimelineAddEntries", entries: [
    {entryId: "tweet-1", content: {itemContent: {tweet_results: {result: raw("1", undefined, 2)}}}},
    {entryId: "conversation-1", content: {items: [
      {item: {itemContent: {tweet_results: {result: raw("2", "1", 1)}}}},
      {item: {itemContent: {tweet_results: {result: raw("3", "2", 0)}}}},
      {item: {itemContent: {tweet_results: {result: raw("9", "1", 0, "other")}}}},
      {item: {itemContent: {tweet_results: {result: raw("99", undefined, 0, "promoted", "99")}}}},
    ]}},
  ]}]}}};
}
function mockResponse(body: unknown) {
  let requests = 0;
  globalThis.fetch = (async () => {requests++; return Response.json(body);}) as unknown as typeof fetch;
  return () => requests;
}
const client = () => new ThreadAwareTwitterClient({cookies: {authToken: "test", ct0: "test"}, quoteDepth: 1});

describe("retain the conversation from getTweet", () => {
  test("single-post export can expand its full thread without another request", async () => {
    const count = mockResponse(payload());
    const instance = client();
    const result = await instance.getTweet("1");
    expect(result.success).toBe(true);
    const expanded = await expandThread(instance, result.tweet!, true);
    expect(expanded.threadTweets.map(t => t.id)).toEqual(["2", "3"]);
    expect(expanded.replies.map(t => t.id)).toEqual(["9"]);
    expect(count()).toBe(1);
    expect(takeThreadSnapshot(result.tweet!)).toBeUndefined();
  });

  test("includeRaw is retained, promoted conversations are excluded", async () => {
    mockResponse(payload());
    const result = await client().getTweet("1", {includeRaw: true});
    expect(result.tweet?._raw).toBeDefined();
    const tweets = takeThreadSnapshot(result.tweet!);
    expect(tweets?.map(t => t.id)).toEqual(["1", "2", "3", "9"]);
    expect(tweets?.every(t => !!t._raw)).toBe(true);
  });

  test("focal-only responses remain supported, with no invented conversation", async () => {
    mockResponse({data: {tweetResult: {result: raw("1", undefined, 0)}}});
    const instance = client();
    const result = await instance.getTweet("1");
    expect(result.success).toBe(true);
    expect(takeThreadSnapshot(result.tweet!)).toBeUndefined();
    expect((await expandThread(instance, result.tweet!, false)).threadTweets).toEqual([]);
  });

  test("concurrent focal requests each retain their own conversation", async () => {
    globalThis.fetch = (async (url: string) => {
      const id = JSON.parse(new URL(url).searchParams.get("variables")!).focalTweetId;
      const body = payload();
      // The focal tweet is a top-level item, as it is in a real TweetDetail.
      body.data.threaded_conversation_with_injections_v2.instructions[0]!.entries.unshift({entryId: "focal", content: {itemContent: {tweet_results: {result: raw(id, id === "2" ? "1" : undefined)}}}});
      return Response.json(body);
    }) as unknown as typeof fetch;
    const instance = client();
    const [a, b] = await Promise.all([instance.getTweet("1"), instance.getTweet("2")]);
    expect(a.tweet?.id).toBe("1");
    expect(b.tweet?.id).toBe("2");
    expect(takeThreadSnapshot(a.tweet!)?.map(t => t.id)).toEqual(["1", "2", "3", "9"]);
    expect(takeThreadSnapshot(b.tweet!)?.map(t => t.id).sort()).toEqual(["1", "2", "3", "9"]);
  });

  test("the same simultaneous detail request is sent only once", async () => {
    const count = mockResponse(payload());
    const instance = client();
    const [a, b] = await Promise.all([instance.getTweet("1"), instance.getTweet("1", {includeRaw: true})]);
    expect(a.tweet?.id).toBe("1"); expect(a.tweet?._raw).toBeUndefined();
    expect(b.tweet?._raw).toBeDefined();
    expect(count()).toBe(1);
  });

  test("the next bookmark reuses a returned conversation by ID", async () => {
    const count = mockResponse(payload());
    const instance = client();
    await instance.getThread("1");
    const next = {id: "2", text: "Post 2", author: {username: "author", name: "author"}, conversationId: "1", replyCount: 1};
    expect((await expandThread(instance, next, false)).threadTweets.map(t => t.id)).toEqual(["3"]);
    expect(count()).toBe(1);
  });

  test("getTweet reuses the HTTP response of an earlier getThread", async () => {
    const count = mockResponse(payload());
    const instance = client();
    await instance.getThread("1");
    expect((await instance.getTweet("1")).tweet?.id).toBe("1");
    expect(count()).toBe(1);
  });

  test("failures are not cached and different clients have independent caches", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {requests++; return requests === 1 ? new Response("Rate limited", {status: 429}) : Response.json(payload());}) as unknown as typeof fetch;
    const instance = client();
    expect((await instance.getTweet("1")).success).toBe(false);
    expect((await instance.getTweet("1")).success).toBe(true);
    expect((await client().getTweet("1")).success).toBe(true);
    expect(requests).toBe(3);
  });

  test("URL entities survive mapping and object spreads without exposing raw data", async () => {
    const body = payload();
    Object.assign(body.data.threaded_conversation_with_injections_v2.instructions[0]!.entries[0]!.content.itemContent!.tweet_results.result.legacy,
      {entities: {urls: [{url: "https://t.co/x", expanded_url: "https://example.org/x"}]}});
    mockResponse(body);
    const result = await client().getTweet("1");
    const {knowledgeOf} = await import("./tweet-knowledge");
    expect(knowledgeOf({...result.tweet!})?.urls[0]?.expandedUrl).toBe("https://example.org/x");
    expect(result.tweet?._raw).toBeUndefined();
  });

  for (const initial of ["tweet", "thread"]) {
    test(`URL hints on continuations survive the ${initial} response path`, async () => {
      const body = payload();
      const continuation = body.data.threaded_conversation_with_injections_v2.instructions[0]!.entries[1]!.content.items![0]!.item.itemContent.tweet_results.result;
      Object.assign(continuation.legacy, {entities: {urls: [{url: "https://t.co/next", expanded_url: "https://example.org/next"}]}});
      const count = mockResponse(body);
      const instance = client();
      const root = initial === "tweet" ? (await instance.getTweet("1")).tweet! : {id: "1", text: "Post 1", author: {username: "author", name: "Author"}, replyCount: 1};
      const expanded = await expandThread(instance, root, false);
      const {knowledgeOf} = await import("./tweet-knowledge");
      expect(knowledgeOf(expanded.threadTweets[0]!)?.urls[0]?.expandedUrl).toBe("https://example.org/next");
      expect(count()).toBe(1);
    });
  }

  test("article fallback reuses a previously returned detail and shares the filled body", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const operation = new URL(url).pathname.split("/").at(-1)!;
      calls.push(operation);
      const value = {...raw("1"), article: {article_results: {result: {title: "Article title"}}}};
      if (operation === "TweetDetail") return Response.json({data: {threaded_conversation_with_injections_v2: {instructions: [{entries: [{content: {itemContent: {tweet_results: {result: value}}}}]}]}}});
      if (operation === "UserArticlesTweets") return Response.json({data: {user: {result: {timeline: {timeline: {instructions: [{entries: [{content: {itemContent: {tweet_results: {result: {rest_id: "1", article: {article_results: {result: {title: "Article title", plain_text: "The missing complete article body."}}}}}}}}]}]}}}}}});
      throw Error("Unexpected operation");
    }) as unknown as typeof fetch;
    const instance = client();
    const previous = await instance.getThread("1");
    const {ArticleFetchContext} = await import("./article-fetch");
    const first = await new ArticleFetchContext(previous.tweets ?? []).resolve(instance, "1", "/private/tmp/absent-birdmarks-test-article", true);
    expect(first?.tweet?.text).toContain("The missing complete article body.");
    const second = await new ArticleFetchContext([]).resolve(instance, "1", "/private/tmp/absent-birdmarks-test-article", true);
    expect(second?.tweet?.text).toBe(first?.tweet?.text);
    expect(calls).toEqual(["TweetDetail", "UserArticlesTweets"]);
  });

  test("bookmark URL hints survive interrupted-page JSON while timeline requests stay fresh", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      const value = raw("1");
      Object.assign(value.legacy, {entities: {urls: [{url: "https://t.co/page", expanded_url: "https://example.org/page"}]}});
      return Response.json({data: {bookmark_timeline_v2: {timeline: {instructions: [{entries: [{entryId: "tweet-1", content: {itemContent: {tweet_results: {result: value}}}}]}]}}}});
    }) as unknown as typeof fetch;
    const instance = client();
    const result = await instance.getAllBookmarks({maxPages: 1});
    expect(result.success).toBe(true);
    const restored = JSON.parse(JSON.stringify(result.tweets![0]));
    const {knowledgeOf} = await import("./tweet-knowledge");
    expect(knowledgeOf(restored)?.urls[0]?.expandedUrl).toBe("https://example.org/page");
    expect(restored._raw).toBeUndefined();
    await instance.getAllBookmarks({maxPages: 1});
    expect(requests).toBe(2);
  });

  test("JSON output uses author URLs from the existing response and excludes private raw data", async () => {
    const current = "https://pbs.twimg.com/profile_images/1/current_normal.jpg";
    const legacy = "https://abs.twimg.com/sticky/default_profile_images/legacy.png";
    const posts = [
      raw("1", undefined, 0, "Current"),
      raw("2", undefined, 0, "Legacy"),
      raw("3", undefined, 0, "Missing"),
    ];
    Object.assign(posts[0]!.core.user_results.result, { avatar: { image_url: current } });
    Object.assign(posts[1]!.core.user_results.result.legacy, { profile_image_url_https: legacy });
    Object.assign(posts[2]!.core.user_results.result, { avatar: { image_url: "https://example.org/untrusted.png" } });
    const entries = posts.map(post => ({
      entryId: "tweet-" + post.rest_id,
      content: { itemContent: { tweet_results: { result: post } } },
    }));
    const count = mockResponse({ data: { bookmark_timeline_v2: { timeline: { instructions: [{ entries }] } } } });
    const result = await client().getAllBookmarks({ maxPages: 1, includeRaw: true });
    expect(result.success).toBe(true);
    const [first, second, third] = JSON.parse(JSON.stringify(result.tweets!));
    const selected = parseFieldSelection('{"id":true,"author":{"username":true,"avatarUrl":true}}');
    expect(JSON.parse(exportJson("post-1.md", first, selected))).toEqual({
      type: "exported", path: "post-1.md", post: { id: "1", author: { username: "Current", avatarUrl: current } },
    });
    const full = JSON.parse(exportJson("post-2.md", second, true)).post;
    expect(full.author.avatarUrl).toBe(legacy);
    expect(full._raw).toBeUndefined();
    expect(full.birdmarks).toBeUndefined();
    expect(JSON.parse(exportJson("post-3.md", third, selected)).post.author).toEqual({ username: "Missing" });
    expect(count()).toBe(1);
  });
});
