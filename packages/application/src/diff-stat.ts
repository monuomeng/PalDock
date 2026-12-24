/** `git diff --stat` 每一行开头的文件名（最后一行汇总不算）。 */
export function statFiles(stat: string | null | undefined): string[] {
  if (!stat) return [];
  return stat
    .split('\n')
    .map((line) => /^\s*(.+?)\s+\|\s/.exec(line)?.[1]?.trim())
    .filter((f): f is string => !!f)
    .map(renamedTo);
}

/** 重命名行取新路径：`src/{a.ts => b.ts}` → `src/b.ts`，`a.ts => b.ts` → `b.ts`。 */
function renamedTo(file: string): string {
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(file);
  if (braced) return `${braced[1]}${braced[3]}${braced[4]}`.replace(/\/\//g, '/');
  const plain = file.split(' => ');
  return plain.length === 2 ? plain[1]! : file;
}
