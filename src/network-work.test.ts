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

test("five media jobs start video first and refill each free slot without reordering results", async () => {
  const directory = await mkdtemp(join(tmpdir(), "birdmarks-video-first-"));
  const originalFetch = globalThis.fetch;
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers<void>());
  const started = Array.from({ length: 5 }, () => Promise.withResolvers<void>());
  const calls: number[] = [];
  let pending: ReturnType<typeof downloadMedia> | undefined;
  try {
    await mkdir(join(directory, "assets"));
    globalThis.fetch = (async (input: string | URL | Request) => {
      const index = Number(new URL(String(input)).pathname.match(/\d+/)![0]);
      calls.push(index);
      started[calls.length - 1]!.resolve();
      await gates[index]!.promise;
      return new Response("media");
    }) as unknown as typeof fetch;
    const media = [0, 1, 2, 3].map(index => ({ type: "photo" as const, url: `https://pbs.twimg.com/${index}.jpg` }));
    const video = { type: "video" as const, url: "https://pbs.twimg.com/4.jpg", videoUrl: "https://video.twimg.com/4.mp4" };
    pending = downloadMedia([...media, video], directory);
    await started[2]!.promise;
    expect(calls).toEqual([4, 0, 1]);
    gates[0]!.resolve();
    await started[3]!.promise;
    expect(calls).toEqual([4, 0, 1, 2]);
    gates[1]!.resolve();
    await started[4]!.promise;
    expect(calls).toEqual([4, 0, 1, 2, 3]);
    for (const gate of gates) gate.resolve();
    expect((await pending).map(item => item.originalUrl)).toEqual([...media, video].map(item => item.url));
  } finally {
    for (const gate of gates) gate.resolve();
    await pending;
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("all link jobs share two slots while all media jobs independently share three", async () => {
  const directory = await mkdtemp(join(tmpdir(), "birdmarks-separate-budgets-"));
  const originalFetch = globalThis.fetch;
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let activeMedia = 0, activeLinks = 0, peakMedia = 0, peakLinks = 0;
  let pending: Promise<unknown> | undefined;
  try {
    await mkdir(join(directory, "assets"));
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input), media = new URL(url).hostname.endsWith('twimg.com');
      if (media) peakMedia = Math.max(peakMedia, ++activeMedia);
      else peakLinks = Math.max(peakLinks, ++activeLinks);
      if (activeMedia === 3 && activeLinks === 2) ready.resolve();
      await release.promise;
      if (media) activeMedia--; else activeLinks--;
      const response = new Response("content");
      Object.defineProperty(response, "url", { value: url });
      return response;
    }) as unknown as typeof fetch;
    const items = [1, 2, 3, 4, 5].map(index => ({ type: "photo" as const, url: `https://pbs.twimg.com/${index}.jpg` }));
    pending = Promise.all([
      processTweet({ id: "1", text: "https://t.co/a https://t.co/b https://t.co/c", author: { username: "test", name: "Test" } }, directory),
      processTweet({ id: "2", text: "https://t.co/d https://t.co/e", author: { username: "test", name: "Test" } }, directory),
      downloadMedia(items.slice(0, 3), directory), downloadMedia(items.slice(3), directory),
    ]);
    await ready.promise;
    expect(activeMedia).toBe(3);
    expect(activeLinks).toBe(2);
    release.resolve();
    await pending;
    expect(peakMedia).toBe(3);
    expect(peakLinks).toBe(2);
  } finally {
    release.resolve();
    await pending;
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("queued videos never occupy all media slots and images keep progressing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "birdmarks-video-budget-"));
  const originalFetch = globalThis.fetch;
  const ready = Promise.withResolvers<void>();
  const imagesReleased = Promise.withResolvers<void>();
  const videosReleased = Promise.withResolvers<void>();
  const secondImage = Promise.withResolvers<void>();
  let activeVideos = 0, activeImages = 0, peakVideos = 0, peakMedia = 0, videoCalls = 0, imageCalls = 0;
  let pending: Promise<unknown> | undefined;
  try {
    await mkdir(join(directory, "assets"));
    globalThis.fetch = (async (input: string | URL | Request) => {
      const video = new URL(String(input)).hostname === "video.twimg.com";
      if (video) { videoCalls++; peakVideos = Math.max(peakVideos, ++activeVideos); }
      else { imageCalls++; activeImages++; if (imageCalls === 2) secondImage.resolve(); }
      peakMedia = Math.max(peakMedia, activeVideos + activeImages);
      if (activeVideos === 2 && activeImages === 1) ready.resolve();
      await (video ? videosReleased.promise : imagesReleased.promise);
      if (video) activeVideos--; else activeImages--;
      return new Response("media");
    }) as unknown as typeof fetch;
    const videos = [1, 2, 3, 4, 5].map(index => ({ type: "video" as const,
      url: `https://pbs.twimg.com/video-${index}.jpg`, videoUrl: `https://video.twimg.com/video-${index}.mp4` }));
    const images = [1, 2].map(index => ({ type: "photo" as const, url: `https://pbs.twimg.com/photo-${index}.jpg` }));
    pending = Promise.all([downloadMedia(videos.slice(0, 3), directory), downloadMedia(videos.slice(3), directory), downloadMedia(images, directory)]);
    await ready.promise;
    expect(activeVideos).toBe(2);
    expect(activeImages).toBe(1);
    imagesReleased.resolve();
    await secondImage.promise;
    expect(videoCalls).toBe(2);
    videosReleased.resolve();
    await pending;
    expect(peakVideos).toBe(2);
    expect(peakMedia).toBe(3);
    expect(videoCalls).toBe(5);
  } finally {
    imagesReleased.resolve(); videosReleased.resolve();
    await pending;
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});
