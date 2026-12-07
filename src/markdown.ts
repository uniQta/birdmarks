import { join } from "path";
import { mkdir, writeFile, rename, unlink, stat } from "fs/promises";
import type { TweetData } from "@steipete/bird";
import type { ProcessedTweet, ProcessedBookmark, LocalMedia, BookmarkFrontmatter, LinkMetadata } from "./types";
import { processTextLinks, processTextLinksWithMeta, stripLeadingMentions } from "./links";
import { downloadMedia, ensureAssetsDir } from "./media";
import { bookmarkFilename, getDateFolder } from "./state";
import { detectLinkType, extractLinkMetadata } from "./metadata";
import { getMetadataWithCache } from "./metadata-cache";
import { hasArticleBody } from "./article-content";
import { knowledgeOf } from "./tweet-knowledge";

const ARTICLES_DIR = "articles";

async function ensureArticlesDir(outputDir: string): Promise<void> {
  const articlesPath = join(outputDir, ARTICLES_DIR);
  await mkdir(articlesPath, { recursive: true });
}

// Extract hashtags from text (without the # prefix)
// Only extract from original tweet, not thread/replies
export function extractHashtags(text: string): string[] {
  const matches = text.match(/#[\w]+/g) || [];
  return [...new Set(matches.map((tag) => tag.slice(1)))]; // Remove # prefix, dedupe
}

export function validateFrontmatter(value: unknown, requirePost = false): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("frontmatter must be a mapping");
  const obj = value as Record<string, unknown>;
  for (const key of ["id", "quoted_tweet"]) {
    if ((requirePost && key === "id") || key in obj) {
      if (typeof obj[key] !== "string" || !/^\d+$/.test(obj[key] as string)) throw new Error(`Invalid frontmatter ${key}`);
    }
  }
  for (const key of ["author", "author_name", "date", "lang", "bookmarked_at", "url", "folder"]) {
    if (key in obj && typeof obj[key] !== "string") throw new Error(`Invalid frontmatter ${key}`);
  }
  if (requirePost && (typeof obj.author !== "string" || !obj.author || typeof obj.url !== "string" || !/^https?:\/\//.test(obj.url))) throw new Error("Post author and URL are required");
  if ("date" in obj && (typeof obj.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(obj.date) || !Number.isFinite(Date.parse(obj.date)) || new Date(obj.date).toISOString().slice(0, 10) !== obj.date)) throw new Error("Invalid frontmatter date");
  if ("bookmarked_at" in obj && (typeof obj.bookmarked_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(obj.bookmarked_at) || !Number.isFinite(Date.parse(obj.bookmarked_at)) || new Date(obj.bookmarked_at).toISOString() !== obj.bookmarked_at)) throw new Error("Invalid frontmatter bookmarked_at");
  for (const key of ["thread_length", "reply_count", "media_count"]) {
    if (key in obj && (!Number.isSafeInteger(obj[key]) || (obj[key] as number) < 0)) throw new Error(`Invalid frontmatter ${key}`);
  }
  if ("hashtags" in obj && (!Array.isArray(obj.hashtags) || !obj.hashtags.every(v => typeof v === "string"))) throw new Error("Invalid frontmatter hashtags");
  if ("links" in obj && (!Array.isArray(obj.links) || !obj.links.every(v => v && typeof v === "object" && !Array.isArray(v) && typeof v.url === "string"))) throw new Error("Invalid frontmatter links");
}

export function parseFrontmatter(content: string): { frontmatter: Record<string, unknown> | null; body: string } {
  if (!/^---(?:\r?\n|$)/.test(content)) return { frontmatter: null, body: content };
  const opening = content.match(/^---\r?\n/);
  if (!opening) throw new Error("Unterminated frontmatter");
  const rest = content.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) throw new Error("Unterminated frontmatter");
  const yaml = rest.slice(0, closing.index);
  const parsed = Bun.YAML.parse(yaml);
  const frontmatter = parsed == null && !yaml.trim() ? {} : parsed;
  validateFrontmatter(frontmatter);
  return { frontmatter, body: rest.slice(closing.index + closing[0].length) };
}

export function generateFrontmatterFromObject(obj: Record<string, unknown>): string {
  validateFrontmatter(obj);
  // Bun 1.3.14 emits © as \P, which YAML 1.2 readers interpret as U+2029.
  // Correct only active escapes, preserving literal backslashes such as "\\P".
  const yaml = Bun.YAML.stringify(obj, null, 2).replace(/"(?:\\.|[^"\\])*"/g, quoted =>
    quoted.replace(/\\+P/g, escape =>
      (escape.length - 1) % 2 ? escape.slice(0, -2) + "\\u00a9" : escape));
  return "---\n" + yaml + "\n---\n";
}

export function mergeFrontmatter(existing: Record<string, unknown>, generated: string): string {
  validateFrontmatter(existing);
  const { frontmatter } = parseFrontmatter(generated);
  if (!frontmatter) throw new Error("Generated frontmatter is missing");
  const merged = { ...frontmatter };
  for (const [key, value] of Object.entries(existing)) {
    // Preserve explicit nulls in custom fields; known metadata is validated above.
    if (value !== undefined) Object.defineProperty(merged, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return generateFrontmatterFromObject(merged);
}

export async function atomicWriteMarkdown(filename: string, content: string): Promise<void> {
  // Refuse to replace an existing malformed document, including ordinary re-exports.
  parseFrontmatter(content);
  const file = Bun.file(filename);
  let mode: number | undefined;
  if (await file.exists()) {
    parseFrontmatter(await file.text());
    mode = (await stat(filename)).mode;
  }
  const temporary = filename + "." + crypto.randomUUID() + ".tmp";
  try {
    await writeFile(temporary, content, { flag: "wx", mode: mode ?? 0o600 });
    await rename(temporary, filename);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

// Generate YAML frontmatter for a bookmark
export function generateFrontmatter(
  bookmark: ProcessedBookmark,
  linkMetadata: LinkMetadata[],
  folder?: string
): string {
  const tweet = bookmark.originalTweet;
  const obj: Record<string, unknown> = {
    id: tweet.id, author: tweet.author.username, author_name: tweet.author.name,
    ...(tweet.createdAt ? { date: new Date(tweet.createdAt).toISOString().slice(0, 10) } : {}),
    ...(tweet.lang ? { lang: tweet.lang } : {}),
    ...(tweet.bookmarkedAt ? { bookmarked_at: tweet.bookmarkedAt } : {}),
    url: `https://twitter.com/${tweet.author.username}/status/${tweet.id}`,
    ...(folder !== undefined ? { folder } : {}),
  };
  const threadLength = 1 + bookmark.threadTweets.length;
  if (threadLength > 1) obj.thread_length = threadLength;
  if (bookmark.replies.length) obj.reply_count = bookmark.replies.length;
  const mediaCount = tweet.localMedia.length + bookmark.threadTweets.reduce((sum, t) => sum + t.localMedia.length, 0);
  if (mediaCount) obj.media_count = mediaCount;
  if (tweet.processedQuotedTweet) obj.quoted_tweet = tweet.processedQuotedTweet.id;
  const hashtags = extractHashtags(tweet.text);
  if (hashtags.length) obj.hashtags = hashtags;
  if (linkMetadata.length) obj.links = linkMetadata.map(link => Object.fromEntries(Object.entries(link).filter(([, value]) => value !== undefined)));
  validateFrontmatter(obj, true);
  return generateFrontmatterFromObject(obj);
}

// Shared filename for every article writer and bookmark link.
export function articleFilename(tweet: Pick<TweetData, "id">): string {
  // bird exposes the source tweet ID but not the article ID. A stable numeric
  // key avoids title collisions, transliteration loss and renamed titles.
  if (!/^\d+$/.test(tweet.id)) throw new Error("Invalid article source tweet ID");
  return `article-${tweet.id}.md`;
}

// Shared helper for formatting article content in tweets.
function formatArticleContent(tweet: ProcessedTweet, prefix: string = ""): string[] {
  if (!tweet.article) return [];
  const lines: string[] = [];
  lines.push(`${prefix}**${tweet.article.title}**`);
  if (tweet.article.previewText) {
    lines.push(`${prefix}`);
    lines.push(`${prefix}> ${tweet.article.previewText}`);
  }
  lines.push(`${prefix}`);
  lines.push(`${prefix}[Read full article](articles/${articleFilename(tweet)})`);
  return lines;
}

export interface ProcessTweetOptions {
  skipMedia?: boolean; // Skip downloading media, use original URLs instead
}

// Recursively process a tweet and its quoted tweets
export async function processTweet(
  tweet: TweetData,
  outputDir: string,
  options?: ProcessTweetOptions
): Promise<ProcessedTweet> {
  // Link resolution and media transfer are independent, each with a bounded
  // budget shared across all thread tweets being processed.
  const [textResult, localMedia] = await Promise.all([
    processTextLinksWithMeta(tweet.text, false, {outputDir, hints: knowledgeOf(tweet)?.urls}),
    (async (): Promise<LocalMedia[]> => {
      if (!tweet.media?.length) return [];
      if (options?.skipMedia) {
        return tweet.media.map((m) => ({
          type: m.type,
          localPath: m.url,
          originalUrl: m.url,
        }));
      }
      await ensureAssetsDir(outputDir);
      return downloadMedia(tweet.media, outputDir);
    })(),
  ]);

  // Recursively process quoted tweet if present
  let processedQuotedTweet: ProcessedTweet | undefined;
  if (tweet.quotedTweet) {
    processedQuotedTweet = await processTweet(tweet.quotedTweet, outputDir, options);
  }

  // Collect all linked IDs (from this tweet and quoted tweets)
  const linkedStatusIds = [
    ...textResult.linkedStatusIds,
    ...(processedQuotedTweet?.linkedStatusIds ?? []),
  ];
  const linkedArticleIds = [
    ...textResult.linkedArticleIds,
    ...(processedQuotedTweet?.linkedArticleIds ?? []),
  ];

  // Collect resolved URLs (from this tweet and quoted tweets)
  const resolvedUrls = [
    ...textResult.resolvedUrls,
    ...(processedQuotedTweet?.resolvedUrls ?? []),
  ];

  return {
    ...tweet,
    processedText: textResult.text,
    localMedia,
    processedQuotedTweet,
    linkedStatusIds,
    linkedArticleIds,
    resolvedUrls,
  };
}

function formatProcessedQuotedTweet(tweet: ProcessedTweet, depth: number = 1): string {
  const prefix = "> ".repeat(depth);
  const lines: string[] = [];

  lines.push(`${prefix}**@${tweet.author.username}** (${tweet.author.name})`);
  lines.push(`${prefix}`);

  // For article tweets, show title + preview + link to article file
  if (tweet.article) {
    lines.push(...formatArticleContent(tweet, prefix));
  } else {
    // Add processed text, prefixing each line
    const textLines = tweet.processedText.split("\n");
    for (const line of textLines) {
      lines.push(`${prefix}${line}`);
    }
  }

  // Handle nested quoted tweet (use processed version)
  if (tweet.processedQuotedTweet) {
    lines.push(`${prefix}`);
    lines.push(formatProcessedQuotedTweet(tweet.processedQuotedTweet, depth + 1));
  }

  // Media from quoted tweet
  if (tweet.localMedia.length > 0) {
    lines.push(`${prefix}`);
    for (const media of tweet.localMedia) {
      lines.push(`${prefix}![](${media.localPath})`);
    }
  }

  return lines.join("\n");
}

function formatTweet(
  tweet: ProcessedTweet,
  options: {
    includeHeader?: boolean;
    includeDate?: boolean;
    includeLink?: boolean;
  } = {}
): string {
  const lines: string[] = [];

  // Header with username
  if (options.includeHeader !== false) {
    lines.push(`**@${tweet.author.username}** (${tweet.author.name})`);
  }

  // Date
  if (options.includeDate && tweet.createdAt) {
    const date = new Date(tweet.createdAt);
    const dateStr = date.toISOString().split("T")[0] ?? "unknown-date";
    lines.push(dateStr);
  }

  // Link to tweet
  if (options.includeLink) {
    lines.push(
      `[View on Twitter](https://twitter.com/${tweet.author.username}/status/${tweet.id})`
    );
  }

  lines.push("");

  // Tweet text - for article tweets, show title + preview + link to article file
  if (tweet.article) {
    lines.push(...formatArticleContent(tweet));
  } else {
    lines.push(tweet.processedText);
  }

  // Quoted tweet (use processed version)
  if (tweet.processedQuotedTweet) {
    lines.push("");
    lines.push(formatProcessedQuotedTweet(tweet.processedQuotedTweet));
  }

  // Media
  if (tweet.localMedia.length > 0) {
    lines.push("");
    for (const media of tweet.localMedia) {
      lines.push(`![](${media.localPath})`);
    }
  }

  return lines.join("\n");
}

export function formatReply(tweet: ProcessedTweet): string {
  const lines: string[] = [];

  lines.push(`**@${tweet.author.username}** (${tweet.author.name})`);
  lines.push(
    `[View on Twitter](https://twitter.com/${tweet.author.username}/status/${tweet.id})`
  );
  lines.push("");

  // For article tweets, show title + preview + link to article file
  if (tweet.article) {
    lines.push(...formatArticleContent(tweet));
  } else {
    // Strip leading @mentions from replies (they're just reply-to indicators)
    lines.push(stripLeadingMentions(tweet.processedText));
  }

  // Quoted tweet in reply (use processed version)
  if (tweet.processedQuotedTweet) {
    lines.push("");
    lines.push(formatProcessedQuotedTweet(tweet.processedQuotedTweet));
  }

  // Media
  if (tweet.localMedia.length > 0) {
    lines.push("");
    for (const media of tweet.localMedia) {
      lines.push(`![](${media.localPath})`);
    }
  }

  return lines.join("\n");
}

export function generateMarkdown(bookmark: ProcessedBookmark): string {
  const lines: string[] = [];

  // Thread header
  lines.push("# Thread");
  lines.push("");

  // Original tweet with full formatting
  lines.push(
    formatTweet(bookmark.originalTweet, {
      includeHeader: true,
      includeDate: true,
      includeLink: true,
    })
  );

  // Thread continuation
  for (const tweet of bookmark.threadTweets) {
    lines.push("");
    lines.push("---");
    lines.push("");
    lines.push(
      formatTweet(tweet, {
        includeHeader: false, // Same author, don't repeat
        includeDate: false,
        includeLink: false,
      })
    );
  }

  // Replies section
  if (bookmark.replies.length > 0) {
    lines.push("");
    lines.push("## Replies");
    lines.push("");

    for (let i = 0; i < bookmark.replies.length; i++) {
      const reply = bookmark.replies[i];
      if (!reply) continue;
      if (i > 0) {
        lines.push("");
        lines.push("---");
        lines.push("");
      }
      lines.push(formatReply(reply));
    }
  }

  return lines.join("\n");
}

// Generate markdown for an article and return the filename
async function generateArticleMarkdown(
  tweet: TweetData,
  folder?: string,
  outputDir?: string
): Promise<{ filename: string; content: string } | null> {
  if (!tweet.article) return null;

  const lines: string[] = [];

  // Frontmatter — only emitted when a folder is supplied. Keeps article
  // files clean when --with-folders isn't used.
  if (folder !== undefined) {
    lines.push(generateFrontmatterFromObject({ folder }));
  }

  // Title
  const title = tweet.article.title || "Untitled Article";
  lines.push(`# ${title}`);
  lines.push("");

  // Author
  lines.push(`**@${tweet.author.username}** (${tweet.author.name})`);

  // Date
  if (tweet.createdAt) {
    const date = new Date(tweet.createdAt);
    const dateStr = date.toISOString().split("T")[0] ?? "unknown-date";
    lines.push(dateStr);
  }

  lines.push("");

  // Article text - process t.co links if any exist, unescape text
  const articleText = await processTextLinks(tweet.text, false, {outputDir, hints: knowledgeOf(tweet)?.urls});
  lines.push(articleText);

  return {
    filename: articleFilename(tweet),
    content: lines.join("\n"),
  };
}

// Recursively extract articles from a tweet and its quoted tweets
async function extractArticlesFromTweet(
  tweet: ProcessedTweet | TweetData,
  outputDir: string,
  folder?: string
): Promise<void> {
  // Write article if this tweet has one AND has real content (not just a link)
  // Bookmarks API returns article metadata but text is just t.co link - skip those
  // They'll be handled by fetchArticlesFromTweetsWithArticleLinks
  if (hasArticleBody(tweet) && !(await Bun.file(join(outputDir, ARTICLES_DIR, articleFilename(tweet))).exists())) {
    const articleResult = await generateArticleMarkdown(tweet, folder, outputDir);
    if (articleResult) {
      await ensureArticlesDir(outputDir);
      const articlePath = join(outputDir, ARTICLES_DIR, articleResult.filename);
      if (!(await Bun.file(articlePath).exists())) {
        try {
          await atomicWriteMarkdown(articlePath, articleResult.content);
          console.log(`  Saved article: ${articleResult.filename}`);
        } catch (error) {
          console.error(`  Failed to save article ${articleResult.filename}: ${error}`);
        }
      }
    }
  }

  // Check quoted tweet (use processedQuotedTweet if available, otherwise quotedTweet)
  const quotedTweet = 'processedQuotedTweet' in tweet
    ? tweet.processedQuotedTweet
    : tweet.quotedTweet;

  if (quotedTweet) {
    await extractArticlesFromTweet(quotedTweet, outputDir, folder);
  }
}

export interface WriteBookmarkOptions {
  useDateFolders?: boolean;
  mergeExistingFrontmatter?: boolean; // When true, preserve existing frontmatter fields
  frontmatterOnly?: boolean; // When true, only update frontmatter, keep existing body
  folder?: string; // X bookmark folder name to record in frontmatter
}

export async function writeBookmarkMarkdown(
  bookmark: ProcessedBookmark,
  outputDir: string,
  options?: WriteBookmarkOptions | boolean // boolean for backward compat (useDateFolders)
): Promise<string> {
  // Handle backward compatibility: if options is boolean, it's useDateFolders
  const opts: WriteBookmarkOptions = typeof options === "boolean"
    ? { useDateFolders: options }
    : options ?? {};

  const filename = bookmarkFilename(bookmark.originalTweet, opts.useDateFolders);

  let filepath: string;
  let relativePath: string;

  if (opts.useDateFolders) {
    const folder = getDateFolder(bookmark.originalTweet.createdAt);
    const folderPath = join(outputDir, folder);
    await mkdir(folderPath, { recursive: true });
    filepath = join(folderPath, filename);
    relativePath = join(folder, filename);
  } else {
    filepath = join(outputDir, filename);
    relativePath = filename;
  }

  // Check for existing file if we need to merge or preserve body
  let existingFrontmatter: Record<string, unknown> | null = null;
  let existingBody: string | null = null;

  if (opts.mergeExistingFrontmatter || opts.frontmatterOnly) {
    const file = Bun.file(filepath);
    if (await file.exists()) {
      const content = await file.text();
      const parsed = parseFrontmatter(content);
      existingFrontmatter = parsed.frontmatter;
      existingBody = parsed.body;
    }
  }

  // Collect all resolved URLs from original tweet + thread (not replies)
  // for frontmatter metadata extraction
  const allResolvedUrls = [
    ...bookmark.originalTweet.resolvedUrls,
    ...bookmark.threadTweets.flatMap((t) => t.resolvedUrls),
  ];

  // Dedupe by URL
  const uniqueUrls = new Map<string, { url: string; ogMetadata?: LinkMetadata }>();
  for (const resolved of allResolvedUrls) {
    if (!uniqueUrls.has(resolved.url)) {
      uniqueUrls.set(resolved.url, resolved);
    }
  }

  // Fetch metadata for each unique URL (with caching)
  const linkMetadata: LinkMetadata[] = [];
  for (const [url, resolved] of uniqueUrls) {
    try {
      // If we already have OG metadata from link resolution, use it for articles
      // For GitHub, we need to fetch from the API
      const metadata = await getMetadataWithCache(outputDir, url, async (u) => {
        const type = detectLinkType(u);
        if (resolved.ogMetadata && (type === "article" || type === "youtube")) {
          return { ...resolved.ogMetadata, url: u, type };
        }
        return extractLinkMetadata(u);
      });
      linkMetadata.push(metadata);
    } catch {
      // Failed to fetch metadata - add with unknown type
      linkMetadata.push({ url, type: "unknown" });
    }
  }

  // Generate frontmatter
  let frontmatter = generateFrontmatter(bookmark, linkMetadata, opts.folder);

  // Merge with existing frontmatter if requested. When folder is supplied
  // explicitly here, it should win over whatever's on disk (we just looked
  // it up from a fresh map). The merge order in mergeFrontmatter favors
  // existing keys, so we strip any existing `folder:` before merging.
  if (opts.mergeExistingFrontmatter && existingFrontmatter) {
    const merged: Record<string, unknown> = { ...existingFrontmatter };
    if (opts.folder !== undefined) {
      delete merged.folder;
    }
    frontmatter = mergeFrontmatter(merged, frontmatter);
  }

  // Determine body content
  let body: string;
  if (opts.frontmatterOnly && existingBody !== null) {
    // Keep existing body, just update frontmatter
    body = existingBody;
  } else {
    // Generate new markdown body
    body = generateMarkdown(bookmark);
    // Adjust asset paths when using date folders (two levels deeper: yyyy/mm/)
    if (opts.useDateFolders) {
      body = body.replace(/\!\[\]\(assets\//g, "![](../../assets/");
      body = body.replace(/(\[Read full article\]\()articles\//g, "$1../../articles/");
    }
  }

  // Write file
  validateFrontmatter(parseFrontmatter(frontmatter).frontmatter, true);
  await atomicWriteMarkdown(filepath, frontmatter + body);

  // Extract articles from all tweets (original, thread, replies) and their quoted tweets
  // Skip if we're only updating frontmatter
  if (!opts.frontmatterOnly) {
    await extractArticlesFromTweet(bookmark.originalTweet, outputDir, opts.folder);
    for (const tweet of bookmark.threadTweets) {
      await extractArticlesFromTweet(tweet, outputDir, opts.folder);
    }
    for (const tweet of bookmark.replies) {
      await extractArticlesFromTweet(tweet, outputDir, opts.folder);
    }
  }

  return relativePath;
}

// Write article from a linked tweet (fetched via getTweet)
export async function writeArticleFromTweet(
  tweet: TweetData,
  outputDir: string,
  folder?: string
): Promise<string | null> {
  if (!hasArticleBody(tweet)) return null;
  const articlePath = join(outputDir, ARTICLES_DIR, articleFilename(tweet));

  // Check if already exists. First writer wins for folder inheritance —
  // if the same source tweet is referenced from two bookmarks in different
  // folders, whichever runs first sets the folder.
  if (await Bun.file(articlePath).exists()) {
    return null;
  }

  const articleResult = await generateArticleMarkdown(tweet, folder, outputDir);
  if (!articleResult) return null;
  await ensureArticlesDir(outputDir);

  try {
    await atomicWriteMarkdown(articlePath, articleResult.content);
    return articleResult.filename;
  } catch (error) {
    console.error(`  Failed to save article ${articleResult.filename}: ${error}`);
    return null;
  }
}

// Generate a replies section for appending to an existing bookmark file
export function generateRepliesSection(
  replies: ProcessedTweet[],
  useDateFolders?: boolean
): string {
  if (replies.length === 0) return "";

  const lines: string[] = [];
  lines.push("");
  lines.push("## Replies");
  lines.push("");

  for (let i = 0; i < replies.length; i++) {
    const reply = replies[i];
    if (!reply) continue;
    if (i > 0) {
      lines.push("");
      lines.push("---");
      lines.push("");
    }
    lines.push(formatReply(reply));
  }

  let markdown = lines.join("\n");

  // Adjust asset paths when using date folders (two levels deeper: yyyy/mm/)
  if (useDateFolders) {
    markdown = markdown.replace(/\!\[\]\(assets\//g, "![](../../assets/");
    markdown = markdown.replace(/(\[Read full article\]\()articles\//g, "$1../../articles/");
  }

  return markdown;
}
