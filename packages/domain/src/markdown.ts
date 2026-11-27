/**
 * 协调助手写的话常带 Markdown（**粗体**、`行内代码`）。外部渠道一律按纯文本发（不解析 Markdown，免得外部内容注入链接或 @），
 * 桌面也不用 innerHTML；这里只认这两种强调，其余原样保留（例如命令里的 `*`）。
 */

/** 一段文字拆成普通文字、粗体、行内代码三种片段（粗体里可以再包行内代码）。 */
export type RichSegment = { kind: 'text' | 'strong' | 'code'; text: string; strongCode?: boolean };

const TOKEN = /\*\*(`[^`\n]+`|[^*\n]+?)\*\*|`([^`\n]+)`/g;

export function richSegments(text: string): RichSegment[] {
  const out: RichSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > last) out.push({ kind: 'text', text: text.slice(last, m.index) });
    if (m[1] !== undefined) {
      const inner = m[1];
      const code = /^`([^`\n]+)`$/.exec(inner);
      out.push(code ? { kind: 'code', text: code[1]!, strongCode: true } : { kind: 'strong', text: inner });
    } else {
      out.push({ kind: 'code', text: m[2]! });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}

/** 纯文本显示用（飞书、Telegram）：去掉粗体和行内代码的记号，留下文字本身。 */
export function plainFromMarkdown(text: string): string {
  return richSegments(text)
    .map((s) => s.text)
    .join('');
}
