import { describe, expect, test } from "bun:test";
import type { TweetData, TwitterClient } from "@steipete/bird";
import { expandThread } from "./thread";

const tweet = (id: string, parent?: string, replies?: number, author = "author"): TweetData => ({
  id, text: id, author: { username: author, name: author },
  conversationId: "1", inReplyToStatusId: parent, replyCount: replies,
});
function clientFor(pages: Record<string, TweetData[]>) {
  const calls: string[] = [];
  const client = { async getThread(id: string) {
    calls.push(id);
    if (!(id in pages)) throw Error("Unexpected request: " + id);
    return { success: true, tweets: pages[id] };
  } } as unknown as TwitterClient;
  return { client, calls };
}

describe("reuse returned thread tweets", () => {
  test("one response supplies the full chain, including a reply-zero end", async () => {
    const root = tweet("1", undefined, 3);
    const {client, calls} = clientFor({"1": [root, tweet("2", "1", 1), tweet("3", "2", 0), tweet("4", "1", 1, "other"), tweet("5", "4", 0)]});
    const result = await expandThread(client, root, false);
    expect(result.threadTweets.map(t => t.id)).toEqual(["2", "3"]);
    expect(result.replies).toEqual([]);
    expect(calls).toEqual(["1"]);
  });

  test("reply-zero from the index avoids any thread request", async () => {
    const {client, calls} = clientFor({});
    expect(await expandThread(client, tweet("1", undefined, 0), false)).toEqual({threadTweets: [], replies: []});
    expect(calls).toEqual([]);
  });

  test("missing counts fall back to a request, never masquerade as zero", async () => {
    const {client, calls} = clientFor({"1": [tweet("1"), tweet("2", "1")], "2": []});
    expect((await expandThread(client, tweet("1"), false)).threadTweets.map(t => t.id)).toEqual(["2"]);
    expect(calls).toEqual(["1", "2"]);
  });

  test("only fetches at the missing edge of a partial response", async () => {
    const {client, calls} = clientFor({"1": [tweet("1"), tweet("2", "1", 1)], "2": [tweet("2", "1", 1), tweet("3", "2", 0)]});
    expect((await expandThread(client, tweet("1"), false)).threadTweets.map(t => t.id)).toEqual(["2", "3"]);
    expect(calls).toEqual(["1", "2"]);
  });

  test("positive counts do not cause repeated fetching when only others replied", async () => {
    const {client, calls} = clientFor({"1": [tweet("1", undefined, 2), tweet("9", "1", 0, "other")]});
    const result = await expandThread(client, tweet("1", undefined, 2), true);
    expect(result.threadTweets).toEqual([]);
    expect(result.replies.map(t => t.id)).toEqual(["9"]);
    expect(calls).toEqual(["1"]);
  });

  test("replies retain the first response scope and exclude the author's answers to others", async () => {
    const {client, calls} = clientFor({"1": [tweet("1"), tweet("2", "1", 1), tweet("9", "2", 0, "other"), tweet("8", "9", 0)], "2": [tweet("3", "2", 0), tweet("7", "3", 0, "later")]});
    const result = await expandThread(client, tweet("1"), true);
    expect(result.threadTweets.map(t => t.id)).toEqual(["2", "3"]);
    expect(result.replies.map(t => t.id)).toEqual(["9"]);
    expect(calls).toEqual(["1", "2"]);
  });

  test("known edges override a contradictory zero count, cycles terminate", async () => {
    const {client, calls} = clientFor({"1": [tweet("1", "2", 0), tweet("2", "1", 0)]});
    expect((await expandThread(client, tweet("1", undefined, 1), false)).threadTweets.map(t => t.id)).toEqual(["2"]);
    expect(calls).toEqual(["1"]);
  });

  test("rate limits on a missing edge still propagate", async () => {
    const client = {getThread: async () => ({success: false, error: "HTTP 429"})} as unknown as TwitterClient;
    await expect(expandThread(client, tweet("1"), false)).rejects.toThrow("Rate limit");
  });
});
