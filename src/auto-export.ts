import { writeFileSync } from "node:fs";
import { resolveCredentials, type TweetData } from "@steipete/bird";
import { BirdmarksTwitterClient } from "./folders-client";
import { exportFetchedBookmark } from "./exporter";
import { ensureAssetsDir } from "./media";
import { resetLinkSession } from "./links";

// Only a selected batch crosses the pipe. Keep logs separate from the result.
const { outputDir, accountId, tweets } = await Bun.stdin.json() as {
  outputDir: string;
  accountId: string;
  tweets: TweetData[];
};
const { cookies } = await resolveCredentials({ cookieSource: ["safari"] });
const client = new BirdmarksTwitterClient({ cookies, quoteDepth: 1, timeoutMs: 20_000 });
const me = await client.getCurrentUser();
if (!me.success || me.user?.id !== accountId) throw new Error("Xのアカウントを確認できません");
await ensureAssetsDir(outputDir);
resetLinkSession(outputDir);
const paths: Record<string, string> = {};
for (const tweet of tweets) {
  paths[tweet.id] = await exportFetchedBookmark(client, tweet, {
    outputDir, quoteDepth: 1, includeReplies: false, useDateFolders: true,
  });
}
writeFileSync(4, JSON.stringify(paths));
