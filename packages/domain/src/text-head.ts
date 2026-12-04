/**
 * 长文只取开头：先取前 maxLines 行，再按 UTF-8 字节截到 maxBytes 以内（不截断字符）。
 * 用在要随一帧结果回给界面的地方（一帧上限 1 MiB）：审批详情的内容预览、交接和最后说明、对话里很长的一条。
 */
export function textHead(text: string, maxLines: number, maxBytes: number): { text: string; lines: number; clipped: boolean } {
  const all = text.split('\n');
  let head = all.length > maxLines ? all.slice(0, maxLines).join('\n') : text;
  const encoded = new TextEncoder().encode(head);
  if (encoded.length > maxBytes) head = new TextDecoder().decode(encoded.subarray(0, maxBytes)).replace(/�+$/, '');
  return { text: head, lines: head.split('\n').length, clipped: head.length < text.length };
}

/** UTF-8 字节数（页面和服务都能用，不依赖 Buffer）。 */
export const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/** 给人看的大小：字节、KB、MB（文件另存、渠道卡片上写「全文在桌面上看」时用）。 */
export const sizeText = (bytes: number): string => (bytes < 1024 ? `${bytes} 字节` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
