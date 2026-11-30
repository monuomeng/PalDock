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

// ---- 统一代码块（2026-11-30）：命令、输出、补丁、长路径都用它显示 ----

/** 超过这么多行的代码块默认收起，点「展开」看全文。 */
export const CODE_COLLAPSE_LINES = 8;

/**
 * 给人看的文本里的凭据先遮住再显示（规则和本地服务的 redact.ts 一致：服务端已经脱敏过的再过一遍不变）。
 * 页面只引 contracts 的类型、不引服务端代码，所以这里留一份。
 */
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[已脱敏：私钥]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [已脱敏]'],
  [/\b(sk-(?:ant-)?[A-Za-z0-9_-]{16,})/g, '[已脱敏：密钥]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[已脱敏：令牌]'],
  [/\b(xox[abposr]-[A-Za-z0-9-]{10,})/g, '[已脱敏：令牌]'],
  [/\b(AKIA[0-9A-Z]{16})\b/g, '[已脱敏：密钥]'],
  [/\b(AIza[0-9A-Za-z_-]{30,})/g, '[已脱敏：密钥]'],
  [/\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"',;]+)/gi, '$1$2[已脱敏]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[已脱敏]@'],
  [/\b((?:https?|git|ssh|ftp):\/\/)[^\s/:@[\]]+@/gi, '$1[已脱敏]@'],
];

export function maskSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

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

/** 协调助手的消息、执行器的最终回复：``` 代码段显示成代码块，其余照 rich（粗体、行内代码）。 */
export function richBlocks(text: string): Child[] {
  const parts = splitFences(maskSecrets(text));
  return parts.flatMap((part, i) => {
    if (part.code) return [codeBlock(part.text)];
    // 紧挨着代码块的那个换行由代码块自己占了，去掉免得多空一行
    let body = part.text;
    if (parts[i - 1]?.code) body = body.replace(/^\n/, '');
    if (parts[i + 1]?.code) body = body.replace(/\n$/, '');
    return rich(body);
  });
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
