/**
 * 极简的 DOM 构造：只用文本节点写入内容，不拼 innerHTML，执行器输出和任务目标都按纯文本显示。
 */
export type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, string | number | boolean | EventListener | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

/** 读取表单控件，找不到时抛错（表单结构是写死的）。 */
export function field<T extends HTMLInputElement | HTMLTextAreaElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`缺少表单项 ${selector}`);
  return el;
}

/**
 * 协调助手写的 **粗体**、`行内代码` 显示成真的粗体和代码（2026-11-27 实测 Q18 记号原样显示）；只认这两种，其余原样，
 * 仍然只用文本节点和 strong / code 元素，不解析 HTML。规则与 domain 的 richSegments 一致。
 */
export function rich(text: string): Child[] {
  const out: Child[] = [];
  let last = 0;
  for (const m of text.matchAll(/\*\*(`[^`\n]+`|[^*\n]+?)\*\*|`([^`\n]+)`/g)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const bold = m[1];
    const code = bold !== undefined ? /^`([^`\n]+)`$/.exec(bold)?.[1] : m[2];
    if (bold !== undefined && code === undefined) out.push(h('strong', {}, bold));
    else out.push(bold !== undefined ? h('strong', {}, h('code', {}, code!)) : h('code', {}, code!));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** 表格外面包一层横向滚动（样式见 style.css「表格统一规则」）：窗口太窄时整张表横向滚动，不把字压成竖排。 */
export function scrollTable(table: HTMLTableElement): HTMLElement {
  return h('div', { class: 'table-scroll' }, table);
}
