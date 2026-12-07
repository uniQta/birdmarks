import { test, expect } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateFrontmatterFromObject, parseFrontmatter, mergeFrontmatter, atomicWriteMarkdown, validateFrontmatter } from "./markdown";

test("Bun generation, parsing, merge and regeneration preserve values", () => {
  const original = {
    id: "2011058156424798387", author: "tester", date: "2026-01-13", bookmarked_at: "2026-01-13T00:00:00.000Z",
    author_name: "引用\"と\\と\n改行 ©", media_count: 2, folder: "old",
    hashtags: ["yes", "123", "AI"], links: [{ url: "https://example.com", site: "FIRE: 投資", title: "| 教育", topics: ["a", "b"] }],
    custom: { nested: [null, { text: "# comment", enabled: true }], empty: [], nil: null, literal: "\\P", copyright: "\\©", paragraph: "\u2029" },
  };
  const generated = generateFrontmatterFromObject(original);
  expect(parseFrontmatter(generated).frontmatter).toEqual(original);
  const merged = mergeFrontmatter(original, generateFrontmatterFromObject({ folder: "new", reply_count: 3 }));
  const expected = { ...original, reply_count: 3 };
  expect(parseFrontmatter(merged).frontmatter).toEqual(expected);
  expect(Bun.YAML.parse(merged.split("\n").slice(1, -2).join("\n"))).toEqual(expected);
});

test("frontmatter extraction preserves body bytes including CRLF, blank lines and indentation", () => {
  for (const newline of ["\n", "\r\n"]) {
    const body = newline + "    code" + newline + "---not a delimiter" + newline + "末尾  " + newline;
    expect(parseFrontmatter(`---${newline}id: "123"${newline}---${newline}${body}`).body).toBe(body);
  }
});

test("YAML validity does not bypass metadata validation; partial article metadata is accepted", () => {
  for (const value of [{ id: 2011058156424798387 }, { id: "abc" }, { media_count: "2" }, { date: "2026-02-30" }, { bookmarked_at: "yesterday" }, { links: ["url"] }]) {
    expect(() => validateFrontmatter(value)).toThrow();
  }
  expect(() => validateFrontmatter({ folder: "記事" })).not.toThrow();
  expect(() => validateFrontmatter({ folder: "記事" }, true)).toThrow();
  for (const yaml of ["site: | 教育", "site: FIRE: 投資", "null", "- list", "42"]) {
    expect(() => parseFrontmatter(`---\n${yaml}\n---\nbody`)).toThrow();
  }
  expect(() => parseFrontmatter("---\nid: \"123\"\nbody")).toThrow();
});

test("atomic writes preserve original invalid files and leave no temporary files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "birdmarks-yaml-"));
  try {
    const filename = join(directory, "post.md");
    const invalid = "---\nid: \"123\"\nsite: FIRE: 投資\n---\n\n  body\n";
    await writeFile(filename, invalid);
    await expect(atomicWriteMarkdown(filename, generateFrontmatterFromObject({ id: "123" }) + "new")).rejects.toThrow();
    expect(await readFile(filename, "utf8")).toBe(invalid);
    expect(await readdir(directory)).toEqual(["post.md"]);
    await writeFile(filename, "---\nid: \"123\"\n---\n\n  body\n");
    const updated = generateFrontmatterFromObject({ id: "123", custom: { value: null } }) + "\n  body\n";
    await atomicWriteMarkdown(filename, updated);
    expect(await readFile(filename, "utf8")).toBe(updated);
    expect(await readdir(directory)).toEqual(["post.md"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
