import { test, expect } from "bun:test";
import { mkdtemp, mkdir, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { createLimiter } from "./network-work";
import { downloadMedia } from "./media";
import { processTweet, writeBookmarkMarkdown } from "./markdown";

test("limiter bounds active jobs and releases capacity after rejection", async () => {
  const run = createLimiter(2);
  let active = 0, peak = 0;
  const release = Promise.withResolvers<void>();
  const tasks = Array.from({ length: 8 }, (_, index) => run(async () => {
    peak = Math.max(peak, ++active);
    await release.promise;
    active--;
    if (index === 0) throw new Error("test failure");
    return index;
  }));
  await Promise.resolve();
  expect(active).toBe(2);
  release.resolve();
  const results = await Promise.allSettled(tasks);
  expect(peak).toBe(2);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(7);
});

test("media requests overlap, deduplicate destinations and preserve output order", async () => {
  const directory = await mkdtemp(join(tmpdir(), "birdmarks-parallel-"));
  const originalFetch = globalThis.fetch;
  let active = 0, peak = 0, calls = 0;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await mkdir(join(directory, "assets"));
    globalThis.fetch = (async () => {
      calls++;
      peak = Math.max(peak, ++active);
      if (calls === 3) started.resolve();
      await release.promise;
      active--;
      return new Response("media");
    }) as unknown as typeof fetch;
    const items = [1, 2, 3, 4].map(n => ({ type: "photo" as const, url: `https://example.test/${n}.jpg` }));
    const first = downloadMedia(items, directory);
    const duplicate = downloadMedia([items[0]!], directory);
    await started.promise;
    expect(active).toBe(3);
    release.resolve();
    const [result] = await Promise.all([first, duplicate]);
    expect(peak).toBe(3);
    expect(calls).toBe(4);
    expect(result.map(item => item.originalUrl)).toEqual(items.map(item => item.url));
    await downloadMedia(items, directory);
    expect(calls).toBe(4);
  } finally {
    release.resolve();
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("link resolution and media begin together in processTweet", async () => {
  const directory = await mkdtemp(join(tmpdir(), "birdmarks-overlap-"));
  const originalFetch = globalThis.fetch;
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const urls: string[] = [];
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (urls.length === 2) started.resolve();
      await release.promise;
      const response = new Response("content");
      Object.defineProperty(response, "url", { value: url });
      return response;
    }) as unknown as typeof fetch;
    const pending = processTweet({ id: "1", author: { username: "test", name: "Test" },
      text: "https://t.co/example", media: [{ type: "photo", url: "https://example.test/image.jpg" }] }, directory);
    await started.promise;
    expect(urls).toHaveLength(2);
    release.resolve();
    const result = await pending;
    expect(result.localMedia).toHaveLength(1);
    expect(result.processedText).toBe("https://t.co/example");
  } finally {
    release.resolve();
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("saving an article link reuses OG metadata fetched during link resolution", async () => {
  const directory = await mkdtemp(join(tmpdir(), "birdmarks-og-reuse-"));
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      const response = new Response('<title>Article</title><meta property="og:title" content="Article title">');
      Object.defineProperty(response, "url", { value: "https://example.test/article" });
      return response;
    }) as unknown as typeof fetch;
    const originalTweet = await processTweet({ id: "123", text: "https://t.co/article",
      author: { username: "test", name: "Test" } }, directory);
    await writeBookmarkMarkdown({ originalTweet, threadTweets: [], replies: [] }, directory);
    expect(calls).toEqual(["https://t.co/article", "https://example.test/article"]);
    const files = new Bun.Glob("*.md");
    const names = [...files.scanSync(directory)];
    expect(names).toHaveLength(1);
    expect(await Bun.file(join(directory, names[0]!)).text()).toContain("Article title");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});
