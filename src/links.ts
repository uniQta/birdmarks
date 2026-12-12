// Link resolution: resolve redirects, fetch page titles, extract OG metadata

import { parseOGTags } from "./metadata";
import { linkWork } from "./network-work";
import type { LinkMetadata, ResolvedUrl } from "./types";
import type { UrlHint } from "./tweet-knowledge";
import { getCachedMetadata } from "./metadata-cache";
import { resolve } from "path";

export interface LinkOptions { outputDir?: string; hints?: UrlHint[] }
interface LinkSession {
  resolutions: Map<string, Promise<ResolvedLink>>;
  pages: Map<string, Promise<PageContent>>;
}
const sessions = new Map<string, LinkSession>();
function sessionFor(dir: string): LinkSession {
  const key = resolve(dir);
  let session = sessions.get(key);
  if (!session) {
    session = {resolutions: new Map(), pages: new Map()}; sessions.set(key, session);
    if (sessions.size > 8) sessions.delete(sessions.keys().next().value!);
  }
  return session;
}
export function resetLinkSession(dir: string): void { sessions.delete(resolve(dir)); }
function boundedSet<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value);
  if (map.size > 512) map.delete(map.keys().next().value!);
}

interface ResolvedLink {
  originalUrl: string;
  resolvedUrl: string;
  title?: string;
  ogMetadata?: LinkMetadata; // OG tags extracted during resolution
}

// URL regex for t.co shortened URLs only
const TCO_URL_REGEX = /https?:\/\/t\.co\/[^\s<>"')\]]+/g;

// URL regex for Twitter/X photo/video links to remove (various formats)
// Matches twitter.com or x.com URLs containing /photo/ or /video/
const TWITTER_MEDIA_URL_REGEX = /https?:\/\/(twitter\.com|x\.com)\/[^\s]*\/(photo|video)\/\d+[^\s]*/g;

// Check if a URL is a twitter media URL (photo/video)
function isTwitterMediaUrl(url: string): boolean {
  TWITTER_MEDIA_URL_REGEX.lastIndex = 0;
  return TWITTER_MEDIA_URL_REGEX.test(url);
}

// Check if a URL is a twitter status URL (potential article)
// Returns the tweet ID if it is, undefined otherwise
export function extractTwitterStatusId(url: string): string | undefined {
  const match = url.match(/https?:\/\/(twitter\.com|x\.com)\/[^/]+\/status\/(\d+)/);
  return match?.[2];
}

// Check if a URL is a twitter article URL (x.com/i/article/...)
// Returns the article ID if it is, undefined otherwise
export function extractTwitterArticleId(url: string): string | undefined {
  const match = url.match(/https?:\/\/(twitter\.com|x\.com)\/i\/article\/(\d+)/);
  return match?.[2];
}

export async function resolveLink(url: string, options: LinkOptions = {}): Promise<ResolvedLink> {
  const hint = options.hints?.find(item => item.url === url);
  const session = options.outputDir ? sessionFor(options.outputDir) : undefined;
  const key = `${url}\n${hint?.expandedUrl ?? ""}`;
  let pending = session?.resolutions.get(key);
  if (!pending) {
    pending = resolveLinkUncached(url, options, hint);
    if (session) boundedSet(session.resolutions, key, pending);
  }
  return pending;
}

async function resolveLinkUncached(url: string, options: LinkOptions, hint?: UrlHint): Promise<ResolvedLink> {
  const result: ResolvedLink = {
    originalUrl: url,
    resolvedUrl: url,
  };

  // Ellipsized text is not a usable short URL. Leave it visible without
  // issuing the same doomed HEAD/GET requests on every occurrence.
  if (/(?:\.{3}|…)\/?$/.test(url)) return result;
  if (hint && /^https?:\/\//.test(hint.expandedUrl)) {
    result.resolvedUrl = hint.expandedUrl;
    if (hint.media || isTwitterMediaUrl(hint.expandedUrl)) return result;
    const content = await fetchPageContent(hint.expandedUrl, options.outputDir);
    result.title = content.title; result.ogMetadata = content.ogMetadata;
    return result;
  }

  try {
    // Use HEAD request to follow redirects
    const response = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });

    result.resolvedUrl = response.url;

    // If it's a different URL, fetch content (title + OG metadata)
    if (response.url !== url && response.ok) {
      const content = await fetchPageContent(response.url, options.outputDir);
      result.title = content.title;
      result.ogMetadata = content.ogMetadata;
    }
  } catch (error) {
    // HEAD might be blocked. GET the short URL once, follow the redirect and
    // reuse that same response for the title and OG tags.
    try {
      const content = await fetchPageContent(url, options.outputDir);
      result.resolvedUrl = content.finalUrl ?? url;
      result.title = content.title;
      result.ogMetadata = content.ogMetadata;
    } catch {
      // Failed to resolve, keep original URL
    }
  }

  return result;
}

interface PageContent {
  title?: string;
  ogMetadata?: LinkMetadata;
  finalUrl?: string; // URL after redirects, when a request was made
}

async function fetchPageContent(url: string, outputDir?: string): Promise<PageContent> {
  const session = outputDir ? sessionFor(outputDir) : undefined;
  let pending = session?.pages.get(url);
  if (!pending) {
    pending = fetchPageContentUncached(url, outputDir);
    if (session) boundedSet(session.pages, url, pending);
  }
  return pending;
}

async function fetchPageContentUncached(url: string, outputDir?: string): Promise<PageContent> {
  try {
    const cached = outputDir ? await getCachedMetadata(outputDir, url) : null;
    if (cached?.title) return {title: cached.title, ogMetadata: cached, finalUrl: cached.url};
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
      headers: {
        // Pretend to be a browser for better compatibility
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      },
    });

    if (!response.ok) return {ogMetadata: {url, type: "article"}, finalUrl: response.url};

    // Read the page content
    const html = await response.text();

    // Extract title
    let title: string | undefined;
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (titleMatch?.[1]) {
      title = titleMatch[1].trim().replace(/\s+/g, " ").slice(0, 200);
    }

    // Extract OG metadata while we have the HTML (single request optimization)
    const ogMetadata = parseOGTags(url, html, "article");

    return { title, ogMetadata, finalUrl: response.url };
  } catch {
    // Failed to fetch content
  }
  return {};
}

// Legacy function for backward compatibility
async function fetchPageTitle(url: string): Promise<string | undefined> {
  const content = await fetchPageContent(url);
  return content.title;
}

export function unescapeText(text: string): string {
  // Unescape JSON-encoded characters
  return text
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

// Strip leading @mentions from reply text
// Matches one or more @username at the start of text
export function stripLeadingMentions(text: string): string {
  return text.replace(/^(@\w+\s*)+/, "").trim();
}

export interface ProcessTextResult {
  text: string;
  linkedStatusIds: string[]; // Twitter status IDs found in links (for article expansion)
  linkedArticleIds: string[]; // Twitter article IDs found (x.com/i/article/...)
  resolvedUrls: ResolvedUrl[]; // All resolved URLs for metadata extraction
}

export async function processTextLinks(text: string, skipLinkResolution: boolean = false, options?: LinkOptions): Promise<string> {
  const result = await processTextLinksWithMeta(text, skipLinkResolution, options);
  return result.text;
}

export async function processTextLinksWithMeta(text: string, skipLinkResolution: boolean = false, options?: LinkOptions): Promise<ProcessTextResult> {
  // First unescape
  let processed = unescapeText(text);
  const linkedStatusIds: string[] = [];
  const linkedArticleIds: string[] = [];
  const resolvedUrls: ResolvedUrl[] = [];

  // Remove Twitter/X photo/video links - media handled separately
  processed = processed.replace(TWITTER_MEDIA_URL_REGEX, "");

  // Remove pic.twitter.com and other media URLs
  processed = processed.replace(/https?:\/\/pic\.twitter\.com\/[^\s]+/g, "");
  processed = processed.replace(/https?:\/\/pbs\.twimg\.com\/[^\s]+/g, "");
  processed = processed.replace(/https?:\/\/video\.twimg\.com\/[^\s]+/g, "");

  // If skipping link resolution (e.g., for articles), just return cleaned text
  if (skipLinkResolution) {
    // Still sanitize hashtags
    processed = sanitizeHashtags(processed);
    return { text: processed.trim(), linkedStatusIds, linkedArticleIds, resolvedUrls };
  }

  // Find only t.co URLs for resolution
  const urls = processed.match(TCO_URL_REGEX);
  if (!urls) {
    // Still sanitize hashtags
    processed = sanitizeHashtags(processed);
    return { text: processed.trim(), linkedStatusIds, linkedArticleIds, resolvedUrls };
  }

  // Dedupe URLs
  const uniqueUrls = [...new Set(urls)];

  // Fetch concurrently, then apply replacements in original order.
  const resolutions = await Promise.all(uniqueUrls.map(url => linkWork(() => resolveLink(url, options))));
  for (const [index, url] of uniqueUrls.entries()) {
    const resolved = resolutions[index]!;
    if (/(?:\.{3}|…)\/?$/.test(url)) continue;

    // Reset regex state (global flag issue)
    TWITTER_MEDIA_URL_REGEX.lastIndex = 0;

    // If resolved URL is a twitter media URL, just remove it
    if (isTwitterMediaUrl(resolved.resolvedUrl)) {
      processed = processed.replace(new RegExp(escapeRegex(url), "g"), "");
      continue;
    }

    // Check if it's a twitter article URL (x.com/i/article/...)
    const articleId = extractTwitterArticleId(resolved.resolvedUrl);
    if (articleId) {
      linkedArticleIds.push(articleId);
    }

    // Check if it's a twitter status URL (potential article)
    const statusId = extractTwitterStatusId(resolved.resolvedUrl);
    if (statusId) {
      linkedStatusIds.push(statusId);
    }

    // Track resolved URL for metadata extraction (skip Twitter/X internal URLs)
    if (!isTwitterInternalUrl(resolved.resolvedUrl)) {
      resolvedUrls.push({
        url: resolved.resolvedUrl,
        ogMetadata: resolved.ogMetadata,
      });
    }

    if (resolved.title && resolved.resolvedUrl !== url) {
      // Replace with markdown link using title
      processed = processed.replace(
        new RegExp(escapeRegex(url), "g"),
        `[${resolved.title}](${resolved.resolvedUrl})`
      );
    } else if (resolved.resolvedUrl !== url) {
      // Replace with resolved URL (no title found)
      processed = processed.replace(
        new RegExp(escapeRegex(url), "g"),
        resolved.resolvedUrl
      );
    }
    // If URL didn't change, leave it as-is
  }

  // Sanitize hashtags to prevent Obsidian tag pollution
  processed = sanitizeHashtags(processed);

  return { text: processed.trim(), linkedStatusIds, linkedArticleIds, resolvedUrls };
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Check if URL is a Twitter/X internal URL (status, profile, etc.)
function isTwitterInternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host === "twitter.com" || host === "x.com" || host === "www.twitter.com" || host === "www.x.com";
  } catch {
    return false;
  }
}

// Wrap hashtags in backticks so they don't become Obsidian tags
// Applies to all tweets (original, thread, replies, quoted tweets)
export function sanitizeHashtags(text: string): string {
  // Match hashtags but avoid already-sanitized ones (in backticks) or in markdown links
  // This regex matches #word where word starts with a letter/underscore and contains alphanumerics/underscores
  return text.replace(/(^|[^`\w])#(\w+)/g, "$1`#$2`");
}
