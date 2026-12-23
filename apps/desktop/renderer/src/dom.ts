import { redact } from './shared-redact.js';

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
 * 行内记号：**粗体**、`行内代码`、[文字](http 链接)（2026-11-27 实测 Q18 记号原样显示；链接 2026-12-04 加）。
 * 仍然只用文本节点和 strong / code / span 元素，不解析 HTML。粗体和行内代码的规则与 domain 的 richSegments 一致。
 * 链接只认 http(s)：窗口里不打开网页（secure-window 拦了跳转和新窗口），写成「文字」加可以复制的地址。
 */
export function rich(text: string): Child[] {
  const out: Child[] = [];
  let last = 0;
  for (const m of text.matchAll(/\*\*(`[^`\n]+`|[^*\n]+?)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const bold = m[1];
    const code = bold !== undefined ? /^`([^`\n]+)`$/.exec(bold)?.[1] : m[2];
    if (m[3] !== undefined) out.push(webLink(m[3], m[4]!));
    else if (bold !== undefined && code === undefined) out.push(h('strong', {}, bold));
    else out.push(bold !== undefined ? h('strong', {}, h('code', {}, code!)) : h('code', {}, code!));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** 网页链接（3.6）：https 的点了经主进程打开（打开前问一次、显示完整地址）；别的只显示文字和地址。 */
function webLink(text: string, url: string): HTMLElement {
  const label = [text, ' ', h('code', {}, url)];
  if (!url.startsWith('https://')) return h('span', { class: 'md-link', title: url }, ...label);
  return h('button', { type: 'button', class: 'link md-link', title: `在浏览器里打开 ${url}`, 'data-e2e': 'web-link', onclick: () => void window.paldock.openUrl(url).catch(() => {}) }, ...label);
}

/** 「在文件夹中显示」（3.6）：主进程只放行任务输出目录和项目目录里的；打不开时按钮上写原因。 */
export function revealButton(path: string): HTMLElement {
  const button = h('button', { type: 'button', class: 'link', title: path, 'data-e2e': 'reveal' }, '在文件夹中显示');
  button.addEventListener('click', () => void window.paldock.reveal(path).catch((error: Error) => (button.textContent = `打不开：${error.message.replace(/^.*Error: /, '')}`)));
  return button;
}

/** 一行里放不下时从左边省略的路径（样式靠从右往左排做到）：路径本身包在 bdi 里照常从左往右，开头的「/」不会跑到末尾。 */
export const dirPath = (path: string): HTMLElement => h('span', { class: 'dir-path' }, h('bdi', {}, path));

/** 端到端冒烟（scripts/ux/e2e-smoke.mjs）认的稳定标记：不随样式类名改动。 */
export function mark<T extends HTMLElement>(el: T, name: string): T {
  el.dataset.e2e = name;
  return el;
}

/** 表格外面包一层横向滚动（样式见 style.css「表格统一规则」）：窗口太窄时整张表横向滚动，不把字压成竖排。 */
export function scrollTable(table: HTMLTableElement): HTMLElement {
  return h('div', { class: 'table-scroll' }, table);
}

// ---- 统一代码块（2026-11-30）：命令、输出、补丁、长路径都用它显示 ----

/** 超过这么多行的代码块默认收起，点「展开」看全文。 */
export const CODE_COLLAPSE_LINES = 8;

/**
 * 给人看的文本里的凭据先遮住再显示：和服务端用同一份规则（packages/domain/src/redact.ts，
 * 构建时复制成 static/app/shared-redact.js，见 scripts/copy-shared.mjs）。服务端已经脱敏过的再过一遍不变。
 */
export const maskSecrets: (text: string) => string = redact;

/** 行数（末尾的换行不算一行）。 */
export function lineCount(text: string): number {
  if (text === '') return 0;
  return text.replace(/\n$/, '').split('\n').length;
}

/** 复制到剪贴板；不支持或被拒时返回 false（调用方提示手动复制）。 */
export async function copyText(text: string, clipboard: Pick<Clipboard, 'writeText'> | undefined = globalThis.navigator?.clipboard): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export interface CodeBlockOptions {
  /** 左上角的小标题（例如「命令和路径」「输出」）。 */
  label?: string;
  /** 超过多少行默认收起；scroll 时不收起。 */
  maxLines?: number;
  /** 持续追加的输出（执行记录）：固定高度、框内滚动，不折叠；live 是流式输出要找的 Run ID。 */
  scroll?: boolean;
  live?: string;
  /** 现在还没有内容（例如点开才加载的检查输出）。 */
  empty?: boolean;
}

/**
 * 代码块：等宽字体、自动换行（保留缩进，长单词也能断开）、浅底色独立框、超过 maxLines 行默认收起并有「展开 / 收起」，
 * 右上角「复制」复制框里的原文（已经遮住凭据）。只用 class，不写 style 属性（CSP）。
 */
export function codeBlock(text: string, options: CodeBlockOptions = {}): HTMLElement {
  const shown = maskSecrets(text);
  const pre = h('pre', { class: 'code-text', tabindex: 0, ...(options.live ? { 'data-live-run': options.live } : {}), ...(options.empty ? { 'data-empty': true } : {}) }, shown);
  const copy = h('button', { type: 'button', class: 'code-copy', 'aria-label': '复制这段内容' }, '复制') as HTMLButtonElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  copy.addEventListener('click', async () => {
    // 复制当时框里的内容（流式输出可能已经追加了）
    const ok = await copyText(pre.textContent ?? '');
    copy.textContent = ok ? '已复制' : '复制失败，请手动选中';
    clearTimeout(timer);
    timer = setTimeout(() => (copy.textContent = '复制'), 1500);
  });
  const block = h('div', { class: `code-block${options.scroll ? ' scroll' : ''}` }, h('div', { class: 'code-tools' }, options.label ? h('span', { class: 'code-label' }, options.label) : null, copy), pre);
  const lines = lineCount(shown);
  if (!options.scroll && lines > (options.maxLines ?? CODE_COLLAPSE_LINES)) {
    block.classList.add('collapsed');
    const toggle = h('button', { type: 'button', class: 'code-toggle', 'aria-expanded': 'false' }, `展开（共 ${lines} 行）`) as HTMLButtonElement;
    toggle.addEventListener('click', () => {
      const open = block.classList.toggle('collapsed') === false;
      toggle.textContent = open ? '收起' : `展开（共 ${lines} 行）`;
      toggle.setAttribute('aria-expanded', String(open));
    });
    block.append(toggle);
  }
  return block;
}

/** 文本按 ``` 围起来的代码段切开（围栏后面的语言名忽略）；没闭合的围栏按普通文字处理。 */
export function splitFences(text: string): { code: boolean; text: string }[] {
  const out: { code: boolean; text: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(/```[^\n`]*\n([\s\S]*?)\n?```/g)) {
    if (m.index > last) out.push({ code: false, text: text.slice(last, m.index) });
    out.push({ code: true, text: m[1]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ code: false, text: text.slice(last) });
  return out;
}

/**
 * 助手写的 markdown（2026-12-04：对话消息、交付记录、任务详情共用这一个）：``` 代码段是代码块（长的收起、能复制），
 * 标题、表格（窄栏里横向滚动）、列表、引用、段落；段落里照 rich（粗体、行内代码、链接）。
 * 只建元素和文本节点，不解析也不插入任何 HTML；先遮住凭据再切。认不出的写法原样当文字。
 */
export function richBlocks(text: string): Child[] {
  return splitFences(maskSecrets(text)).flatMap((part) => (part.code ? [codeBlock(part.text)] : mdBlocks(part.text)));
}

const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

/** 代码段以外的部分按行切成块。 */
function mdBlocks(text: string): HTMLElement[] {
  const lines = text.split('\n');
  const out: HTMLElement[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(h('p', { class: 'md-p' }, ...rich(para.join('\n'))));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (line.trim() === '') flush();
    else if (heading) {
      flush();
      out.push(h('p', { class: `md-h md-h${Math.min(heading[1]!.length, 3)}` }, ...rich(heading[2]!)));
    } else if (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? '') && lines[i + 1]!.includes('-')) {
      flush();
      const head = cells(line);
      const body: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== ''; i++) body.push(cells(lines[i]!));
      i--;
      const row = (tag: 'th' | 'td', values: string[]) => h('tr', {}, ...head.map((_, c) => h(tag, {}, ...rich(values[c] ?? ''))));
      out.push(scrollTable(h('table', { class: 'md-table' }, h('thead', {}, row('th', head)), h('tbody', {}, ...body.map((r) => row('td', r))))));
    } else if (LIST_ITEM.test(line)) {
      flush();
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      for (; i < lines.length && LIST_ITEM.test(lines[i]!) && /^\s*\d/.test(lines[i]!) === ordered; i++) items.push(LIST_ITEM.exec(lines[i]!)![2]!);
      i--;
      out.push(h(ordered ? 'ol' : 'ul', { class: 'md-list' }, ...items.map((item) => h('li', {}, ...rich(item)))));
    } else if (/^\s*>\s?/.test(line)) {
      flush();
      const quoted: string[] = [];
      for (; i < lines.length && /^\s*>\s?/.test(lines[i]!); i++) quoted.push(lines[i]!.replace(/^\s*>\s?/, ''));
      i--;
      out.push(h('blockquote', { class: 'md-quote' }, ...rich(quoted.join('\n'))));
    } else para.push(line);
  }
  flush();
  return out;
}

/**
 * 说明文字里夹着的命令和路径（审批摘要「运行：…」、自动处理记录的原因、团队动态）切成行内代码，可以断行。
 * 认四种：「运行：」「命令：」后面到行尾；以常见命令开头、到行尾的一段；带引号的绝对路径；不带引号的绝对路径（带盘符或至少两段）。
 */
export function codeSegments(text: string): { code: boolean; text: string }[] {
  const out: { code: boolean; text: string }[] = [];
  // 依次认：「运行：」「命令：」后面到行尾；以常见命令开头、到行尾的一段（cd "…" && cat …）；带引号的绝对路径；不带引号的绝对路径
  const pattern =
    /((?:运行|命令)：)([^\n]+)|(?<=^|[：:，,\s])((?:cd|git|cat|type|ls|dir|node|pnpm|npm|npx|yarn|python3?|py|powershell(?:\.exe)?|pwsh|bash|sh|cmd|mkdir|rm|cp|mv|echo|Get-\w+|Set-\w+|Remove-\w+|Test-Path)\s[^\n]+)|("(?:[A-Za-z]:[\\/]|\/)[^"\n]*")|((?:[A-Za-z]:[\\/]|\/[\w.-]+\/)[^\s，。；、,;"'”’）)】]+)/g;
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    const start = m.index + (m[1]?.length ?? 0);
    if (start > last) out.push({ code: false, text: text.slice(last, start) });
    out.push({ code: true, text: m[2] ?? m[3] ?? m[4] ?? m[5]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ code: false, text: text.slice(last) });
  return out;
}

export function autoCode(text: string): Child[] {
  return codeSegments(maskSecrets(text)).map((part) => (part.code ? h('code', { class: 'inline' }, part.text) : part.text));
}
