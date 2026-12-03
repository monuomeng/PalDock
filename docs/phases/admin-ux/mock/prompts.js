// 设置 → 系统提示词 v1：上面一行「几块 · 合起来大约多大」和撤销 / 保存；下面每块一行，左边块名和类别，右边默认收起只写一句用途，点开看全文或编辑。
// 只是静态稿，不连本地服务。基础运行约定的原文在 prompt-text.js（从 prompts.ts 生成），使用者档案的例子在 shell.js。
const P = new URLSearchParams(location.search);
const state = P.get('state') ?? 'long'; // long：基础运行约定和使用者档案展开；collapsed：全部收起；edit：正在改使用者档案；apply：点了「现在就让助手换新会话」
document.documentElement.dataset.theme = P.get('theme') ?? 'light';
const T = window.PROMPT_TEXT;

const SCOPE = { now: ['now', '这一轮做'], reserved: ['reserved', '预留，还不能用'] };
const scopeTag = ([cls, text]) => `<span class="scope scope-${cls}">${text}</span>`;
const n = (s) => s.length.toLocaleString();
const EDITED = `${USER_PROFILE}\n- 周五下午不安排要我验收的事。`;
const profile = state === 'edit' ? EDITED : USER_PROFILE;

// 基础运行约定按助手分三段：每个助手只拿到自己那一段
const BASE = [
  ['协调助手', '和你对话、拆计划、派工、汇总', T.coordinator, true],
  ['专业助手', '开发、测试、文档这些干活的助手共用一段，名字换成各自的', T.specialist, false],
  ['审阅助手', '只读，看完交结论', T.reviewer, false],
];
const open = state === 'long';
const BLOCKS = [
  {
    name: '基础运行约定',
    kind: '只读',
    scope: SCOPE.now,
    who: '每个助手拿到自己那一段',
    purpose: 'PalDock 怎么派活、怎么交接、什么要等你批。改不了：PalDock 靠这些规则认出「做完没做完」、替你守住审批。',
    open,
    body: () =>
      `<p class="muted small">原样发给助手。里面的英文词（propose_plan、submit_result 这类）是助手调用的工具名，不是给你看的说明。项目名和目录按项目填。</p>` +
      BASE.map(([title, note, text, show]) => `<details class="sub" ${show ? 'open' : ''}><summary><b>${title}</b><span class="muted small">${note} · ${n(text)} 字</span></summary><pre class="ro">${esc(text)}</pre></details>`).join(''),
  },
  {
    name: '使用者档案',
    kind: '可编辑',
    scope: SCOPE.now,
    who: '所有项目的所有助手，排在基础运行约定后面',
    purpose: '你是谁、怎么称呼、几点别打扰、做事和汇报的习惯。改一次，所有助手都用上。',
    open: open || state === 'edit',
    body: () =>
      state === 'edit'
        ? `<div class="textarea editable">${esc(profile)}<span class="caret-bar"></span></div><div class="row-foot"><span class="muted small">${n(profile)} 字 · 建议 2,000 字以内（每个助手每次开会话都带上）</span><span class="dirty">改了 1 处，还没保存</span><span class="spacer"></span><a class="link small">恢复为空</a></div>`
        : `<pre class="ro user">${esc(profile)}</pre><div class="row-foot"><span class="muted small">${n(profile)} 字 · 你 12/02 改过</span><span class="spacer"></span><button class="btn small-btn">编辑</button><a class="link small">恢复为空</a></div>`,
  },
  { name: '桌宠', kind: '可编辑', scope: SCOPE.reserved, who: '只给桌宠', purpose: '桌宠叫什么、说话的口吻、什么时候主动冒泡提醒你。' },
  { name: '记忆使用约定', kind: '只读', scope: SCOPE.reserved, who: '所有助手', purpose: '什么时候查记忆、什么能记、记之前要不要先问你。等记忆功能做好再有（个人事务那一轮）。' },
  { name: '工作区文件清单', kind: '只读', scope: SCOPE.reserved, who: '所有助手', purpose: '开工时给助手看的项目文件清单，PalDock 自动生成。和记忆一起做。' },
];

function row(b) {
  const reserved = b.scope === SCOPE.reserved;
  const left = `<div class="sp-left"><b>${b.name}</b><span class="sp-tags">${pill(b.kind === '可编辑' ? 'run' : 'muted', b.kind)}${scopeTag(b.scope)}</span><span class="muted small">${b.who}</span></div>`;
  const right = b.open
    ? `<div class="sp-right open"><div class="sp-line"><span class="chev">▾</span><span class="muted">${b.purpose}</span></div>${b.body()}</div>`
    : `<div class="sp-right"><div class="sp-line"><span class="chev">${reserved ? '' : '▸'}</span><span class="muted">${b.purpose}</span>${reserved ? '<span class="muted small nowrap">还不能用</span>' : ''}</div></div>`;
  return `<section class="sp-row ${reserved ? 'reserved' : ''} ${state === 'edit' && b.name === '使用者档案' ? 'editing' : ''}">${left}${right}</section>`;
}

function main() {
  const dirty = state === 'edit';
  const total = T.coordinator.length + profile.length;
  const top = `<div class="sp-top"><div><h1>系统提示词</h1><span class="muted">5 块 · 现在能用 2 块 · 协调助手拿到的最多，合起来大约 ${total.toLocaleString()} 字</span></div><span class="spacer"></span>
    <button class="btn" ${dirty ? '' : 'disabled'}>撤销</button><button class="btn primary" ${dirty ? '' : 'disabled'}>保存</button></div>`;
  const when = `<div class="sp-when"><div><b>什么时候生效</b><p class="muted">保存后，每个助手<b>下次开新会话</b>时才用上：这些内容只在会话开头发一次，正在进行的会话还用旧的。要马上用上，点右边：每个助手在这一轮结束时先写一份小结，再换新会话，不打断正在跑的那一轮。</p></div><button class="btn">现在就让助手换新会话…</button></div>`;
  return `<section class="sp-main">${top}${when}${BLOCKS.map(row).join('')}<p class="muted small sp-foot">每个助手最终拿到的 = 基础运行约定（它那一段）＋ 使用者档案 ＋ 项目页里给这个助手写的职责、做事习惯、汇报风格。项目页「编辑提示词」里能看到拼好的全文。</p></section>`;
}

function applyDialog() {
  const rows = [
    ['PalDock', '协调助手（3 个对话）、开发助手、审阅助手', '开发助手正在跑一轮，跑完这一轮再换'],
    ['yunxiao-regression-测试集（2026 Q4 大模型回归）', '协调助手（1 个对话）、测试助手', ''],
    ['个人空间', '协调助手（6 个对话）', ''],
  ]
    .map(([p, who, note]) => `<li><b class="ap-proj">${esc(p)}</b><span>${who}</span>${note ? `<span class="warn small">${note}</span>` : ''}</li>`)
    .join('');
  return `<div class="backdrop"><section class="dialog"><div class="d-head"><b>现在就让助手换新会话</b><span class="spacer"></span><button class="icon-btn" title="关闭">×</button></div>
    <div class="d-body"><p>下面这些助手会先写一份小结（目标、已定的事、进行中的任务、等你决定的问题），再换新会话；新会话开头带上新的使用者档案和这份小结。</p><ul class="ap-list">${rows}</ul>
    <p class="muted small">还没开过会话的助手（比如 invoice-ocr 项目里的）不用换，下次开工自然用新的。换完以后，对话里会多一行「已换新会话，接着之前的小结」。</p></div>
    <div class="d-foot"><span class="spacer"></span><button class="btn quiet">先不换</button><button class="btn primary">换新会话（3 个项目、13 个会话）</button></div></section></div>`;
}

const ANCHORS = ['谁替我批', '什么事还会打扰我', '执行器', '渠道', '系统提示词', '高级'];
document.title = '系统提示词 v1';
document.body.innerHTML = `<div class="sp">${nav('settings', 2)}<nav class="sp-anchors"><h2>设置</h2>${ANCHORS.map((a) => `<a class="${a === '系统提示词' ? 'on' : ''}">${a}</a>`).join('')}</nav>${main()}</div>${state === 'apply' ? applyDialog() : ''}`;
