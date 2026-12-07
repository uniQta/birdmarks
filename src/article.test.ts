import { parseFrontmatter } from "./markdown";
import { test, expect, describe, beforeEach, afterEach, mock } from "bun:test";
import { mkdtemp, mkdir, readdir, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { articleFilename, generateRepliesSection, processTweet, writeArticleFromTweet, writeBookmarkMarkdown } from "./markdown";
import type { TweetData } from "@steipete/bird";

const originalFetch = globalThis.fetch;
const redirects = new Map([
  ["https://t.co/article-root", "https://x.com/i/article/100"],
  ["https://t.co/article-quote", "https://x.com/i/article/200"],
]);
const tweet = (id: string, text: string, quotedTweet?: TweetData): TweetData => ({
  id, text, author: { username: "author", name: "Author" }, quotedTweet,
});

describe("Article filename identity", () => {
  let directory: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "birdmarks-article-names-")); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
  const article = (id: string, title: string, text = `Article body for ${id}. `.repeat(25)): TweetData => ({
    ...tweet(id, text), article: { title }, createdAt: "2026-11-29T00:00:00Z",
  });

  test("different articles keep separate files for every former title collision", async () => {
    const titles = ["Same", "Same", "日本語", "別の記事", "!!!", "???", "A".repeat(100) + "one", "A".repeat(100) + "two"];
    for (const [index, title] of titles.entries()) {
      const value = article(String(index + 1), title);
      const filename = await writeArticleFromTweet(value, directory);
      expect(filename).toBe(`article-${index + 1}.md`);
      expect(await Bun.file(join(directory, "articles", filename!)).text()).toContain(value.text.trim());
    }
    expect(await readdir(join(directory, "articles"))).toHaveLength(titles.length);
  });

  test("legacy same-title files are preserved and never substituted for a different article", async () => {
    await mkdir(join(directory, "articles"));
    await Bun.write(join(directory, "articles", "Same.md"), "Legacy content");
    await writeArticleFromTweet(article("101", "Same"), directory);
    expect(await Bun.file(join(directory, "articles", "Same.md")).text()).toBe("Legacy content");
    expect(await Bun.file(join(directory, "articles", "article-101.md")).text()).toContain("Article body for 101");
  });

  test("same source reuses its file after a title change and retains first folder", async () => {
    await writeArticleFromTweet(article("101", "Old title"), directory, "First");
    const written = await writeArticleFromTweet(article("101", "New title"), directory, "Second");
    expect(written).toBeNull();
    expect(await readdir(join(directory, "articles"))).toEqual(["article-101.md"]);
    expect(parseFrontmatter(await Bun.file(join(directory, "articles", "article-101.md")).text()).frontmatter?.folder).toBe("First");
    const processed = await processTweet(article("101", "New title"), directory);
    const path = await writeBookmarkMarkdown({ originalTweet: processed, threadTweets: [], replies: [] }, directory);
    expect(await Bun.file(join(directory, path)).text()).toContain("articles/article-101.md");
  });

  for (const useDateFolders of [false, true]) {
    test(`root/thread/reply/quote links match their saved articles (date folders: ${useDateFolders})`, async () => {
      const root = { ...article("101", "日本語"), quotedTweet: article("102", "日本語") };
      const thread = { ...article("103", "日本語"), quotedTweet: article("104", "日本語") };
      const reply = { ...article("105", "日本語"), quotedTweet: article("106", "日本語") };
      const processed = await Promise.all([root, thread, reply].map(value => processTweet(value, directory)));
      const filename = await writeBookmarkMarkdown({ originalTweet: processed[0]!, threadTweets: [processed[1]!], replies: [processed[2]!] }, directory, { useDateFolders });
      const content = await Bun.file(join(directory, filename)).text();
      const appendedReplies = generateRepliesSection([processed[2]!], useDateFolders);
      expect(appendedReplies).toContain(`](${useDateFolders ? "../../" : ""}articles/article-105.md)`);
      for (const id of [101, 102, 103, 104, 105, 106]) {
        const relative = `${useDateFolders ? "../../" : ""}articles/article-${id}.md`;
        expect(content).toContain(`](${relative})`);
        expect(await Bun.file(join(directory, "articles", `article-${id}.md`)).text()).toContain(`Article body for ${id}`);
      }
    });
  }

  test("unsafe source IDs cannot escape the articles directory", () => {
    expect(() => articleFilename({ id: "../../escape" })).toThrow();
  });
});

describe("Article Detection", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "birdmarks-article-test-"));
    // Fixed public fixtures, with no private tests.json or real HTTP requests.
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      const target = redirects.get(url) ?? url;
      if (![...redirects.values()].includes(target)) throw new Error("Unexpected test URL");
      const response = new Response("<html><title>Test article</title></html>");
      Object.defineProperty(response, "url", { value: target });
      return response;
    }) as unknown as typeof fetch;
  });
  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  });

  test("processTweet detects article links in tweets", async () => {
    const processed = await processTweet(tweet("1", "Read https://t.co/article-root"), directory);
    expect(processed.linkedArticleIds).toEqual(["100"]);
    expect(processed.processedText).toContain("https://x.com/i/article/100");
  });

  test("article links from quoted tweets are detected", async () => {
    const processed = await processTweet(tweet("1", "Root post", tweet("2", "Read https://t.co/article-quote")), directory);
    expect(processed.processedQuotedTweet?.linkedArticleIds).toEqual(["200"]);
    expect(processed.linkedArticleIds).toEqual(["200"]);
  });
});
