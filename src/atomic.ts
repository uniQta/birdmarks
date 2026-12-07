import { rename, unlink } from "fs/promises";
import { randomUUID } from "crypto";

// Write to a sibling temp file, then rename over the destination so a partial
// or failed write never replaces the real file. `write` receives the temp path.
export async function atomicReplace(filename: string, write: (temporary: string) => Promise<unknown>): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await write(temporary);
    await rename(temporary, filename);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}
