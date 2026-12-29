# F (before): 1 回の書き込みで YAML を 3 回パース・3 回検証

対象: `src/markdown.ts`

## 1. `generateFrontmatter` の末尾（121 行）

```ts
  if (linkMetadata.length) obj.links = linkMetadata.map(link => Object.fromEntries(Object.entries(link).filter(([, value]) => value !== undefined)));
  validateFrontmatter(obj, true);
  return generateFrontmatterFromObject(obj);
}
```

## 2. `generateFrontmatterFromObject`（63-64 行）

```ts
export function generateFrontmatterFromObject(obj: Record<string, unknown>): string {
  validateFrontmatter(obj);
```

`generateFrontmatter` から呼ばれると、同じ `obj` を 2 回検証する。
`true` の検証は `false` の検証を全部含むので、2 回目は無駄。

## 3. `writeBookmarkMarkdown`（573-575 行）

```ts
  // Write file
  validateFrontmatter(parseFrontmatter(frontmatter).frontmatter, true);
  await atomicWriteMarkdown(filepath, frontmatter + body);
```

生成済みの frontmatter 文字列を分解し直して検証する。

## 4. `atomicWriteMarkdown`（85-92 行）

```ts
export async function atomicWriteMarkdown(filename: string, content: string): Promise<void> {
  // Refuse to replace an existing malformed document, including ordinary re-exports.
  parseFrontmatter(content);
  const file = Bun.file(filename);
  let mode: number | undefined;
  if (await file.exists()) {
    parseFrontmatter(await file.text());
    mode = (await stat(filename)).mode;
  }
  await atomicReplace(filename, temporary => writeFile(temporary, content, { flag: "wx", mode: mode ?? 0o600 }));
}
```

書き込む本文をもう一度パースする。

## 合計（1 件の書き出し）

| 処理 | パース | 検証 |
| --- | --- | --- |
| `generateFrontmatter` | 0 | 1 |
| `generateFrontmatterFromObject` | 0 | 1 |
| `writeBookmarkMarkdown` | 1 | 1 |
| `atomicWriteMarkdown`（新規本文） | 1 | 1 |
| `atomicWriteMarkdown`（既存ファイル） | 1 | 1 |
| 合計 | 3 | 3 |
