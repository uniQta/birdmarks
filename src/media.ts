import { join, basename, resolve } from "path";
import { networkWork } from "./network-work";
import { mkdir } from "fs/promises";
import type { LocalMedia } from "./types";

// TweetMedia type from bird (not exported from main entry)
interface TweetMedia {
  type: "photo" | "video" | "animated_gif";
  url: string;
  previewUrl?: string;
  width?: number;
  height?: number;
  videoUrl?: string;
  durationMs?: number;
}

const ASSETS_DIR = "assets";
const inFlight = new Map<string, Promise<void>>();

export async function ensureAssetsDir(outputDir: string): Promise<void> {
  const assetsPath = join(outputDir, ASSETS_DIR);
  await mkdir(assetsPath, { recursive: true });
}

export async function downloadMedia(
  media: TweetMedia[],
  outputDir: string
): Promise<LocalMedia[]> {
  const results = await Promise.all(media.map(async (item): Promise<LocalMedia | undefined> => {
    try {
      let url: string;
      let filename: string;

      if (item.type === "video" || item.type === "animated_gif") {
        // For videos, try to get the highest quality mp4
        if (item.videoUrl) {
          url = item.videoUrl;
          filename = basename(new URL(url).pathname);
        } else {
          // Fallback to preview image
          url = item.url;
          filename = basename(new URL(url).pathname);
        }
      } else {
        // For photos, get the original size
        // Twitter URLs often have size params, get the largest
        url = item.url.replace(/&name=\w+/, "&name=large");
        if (!url.includes("name=")) {
          url = url + (url.includes("?") ? "&" : "?") + "name=large";
        }
        filename = basename(new URL(url).pathname);
      }

      // Ensure unique filename
      if (!filename || filename === "/") {
        filename = `media_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`;
      }

      const localPath = join(ASSETS_DIR, filename);
      const fullPath = join(outputDir, localPath);

      // Share concurrent requests for the same destination (e.g. a quote also
      // present in the thread) so they cannot write the same asset together.
      const key = resolve(fullPath);
      let pending = inFlight.get(key);
      if (!pending) {
        pending = networkWork(async () => {
          if (await Bun.file(fullPath).exists()) return;
          const response = await fetch(url, {
            signal: AbortSignal.timeout(60000),
          });
          if (!response.ok) throw new Error(`Failed to download media: ${url} (${response.status})`);
          const buffer = await response.arrayBuffer();
          await Bun.write(fullPath, buffer);
        });
        inFlight.set(key, pending);
      }
      try {
        await pending;
      } finally {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      }

      return {
        type: item.type,
        localPath,
        originalUrl: item.url,
      };
    } catch (error) {
      console.warn(`Error downloading media: ${error}`);
      // Continue with other media
    }
  }));

  return results.filter((item): item is LocalMedia => item !== undefined);
}
