# F (after 案): 検証とパースを 1 回ずつにする

未適用の案。`src/markdown.ts` だけを変える。

## 1. `generateFrontmatterFromObject` に `requirePost` を渡せるようにする

```ts
export function generateFrontmatterFromObject(
  obj: Record<string, unknown>,
  opts?: { requirePost?: boolean }
): string {
  validateFrontmatter(obj, opts?.requirePost ?? false);
```

## 2. `generateFrontmatter` の末尾

```ts
  if (linkMetadata.length) obj.links = linkMetadata.map(link => Object.fromEntries(Object.entries(link).filter(([, value]) => value !== undefined)));
  return generateFrontmatterFromObject(obj, { requirePost: true });
}
```

2 回目の検証を消す。`true` の検証は `false` の検証を含むので、厳しさは落ちない。

## 3. `writeBookmarkMarkdown`

```ts
  // Write file
  await atomicWriteMarkdown(filepath, frontmatter + body, { requirePost: true });
```

文字列を分解し直す検証をやめる。厳しい検証は次の 4 に移す。

## 4. `atomicWriteMarkdown`

```ts
export async function atomicWriteMarkdown(
  filename: string,
  content: string,
  opts?: { requirePost?: boolean }
): Promise<void> {
  // Refuse to replace an existing malformed document, including ordinary re-exports.
  const parsed = parseFrontmatter(content);
  if (opts?.requirePost) validateFrontmatter(parsed.frontmatter, true);
  const file = Bun.file(filename);
  let mode: number | undefined;
  if (await file.exists()) {
    parseFrontmatter(await file.text());
    mode = (await stat(filename)).mode;
  }
  await atomicReplace(filename, temporary => writeFile(temporary, content, { flag: "wx", mode: mode ?? 0o600 }));
}
```

書き込む本文そのものを厳しく検証する。今より対象が広い。

## 合計（1 件の書き出し）

| 処理 | パース | 検証 |
| --- | --- | --- |
| `generateFrontmatterFromObject` | 0 | 1 |
| `atomicWriteMarkdown`（新規本文） | 1 | 1 |
| `atomicWriteMarkdown`（既存ファイル） | 1 | 1 |
| 合計 | 2 | 2 |

## 注意

- `folders.ts` の `atomicWriteMarkdown(filename, content)` は引数が増えてもそのまま動く。
  `requirePost` が既定で `false` なので、挙動は変わらない。
- `parseFrontmatter` は本文側も検証する（`requirePost` なし）。厳しい検証が
  「frontmatter 文字列」から「書き出す文書全体」に移る点だけが違う。
- この案は `bun run typecheck` と `bun test` で確認する必要がある。
  今は未適用。
