// 界面稿 v2 起的共用件：转义、图标栏（免打扰在最下面）、状态 pill、头像。任务群 v2（v2.js）和项目页 v2（project.js）都用。
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const ICONS = {
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  tasks: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  attention: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20h4"/>',
  new: '<path d="M12 5v14M5 12h14"/>',
  project: '<path d="M3 7h7l2 2h9v10H3z"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>',
};
const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>`;
const NAV_ITEMS = [['chat', '对话'], ['tasks', '任务'], ['attention', '待我处理'], ['new', '新建任务'], ['project', '项目'], ['settings', '设置']];
/** current：当前页；badge：待我处理的数字，0 不显示。 */
function nav(current, badge) {
  const items = NAV_ITEMS.map(([k, label]) => `<a class="nav-item" ${k === current ? 'aria-current="page"' : ''}>${icon(k)}<span>${label}</span>${k === 'attention' && badge ? `<b class="badge">${badge}</b>` : ''}</a>`).join('');
  return `<aside class="nav g2-nav"><div class="brand"><span class="logo">P</span></div><nav>${items}</nav><div class="dnd" title="免打扰到 18:00，「PalDock」的审批除外；点一下结束">${icon('moon')}<span>免打扰</span><span>到 18:00</span></div><div class="nav-foot"><span class="dot ok"></span></div></aside>`;
}
const pill = (tone, text) => `<span class="pill tone-${tone}">${tone === 'decide' ? '<i class="dot"></i>' : ''}${esc(text)}</span>`;
const avatar = (id, text) => `<span class="avatar av-${id}">${text}</span>`;

// ---- 项目（项目目录、对话页的切项目共用一份）。waitChats：有几个对话在等你 ----
const PROJ = {
  paldock: { name: 'PalDock', path: 'D:\\PalDock', meta: '任务 5 · 等你 2', waitChats: 2, counts: { chat: 3, tasks: 5, attention: 2, services: 2 } },
  personal: { name: '个人空间', path: '不是代码项目：桌宠聊天和待办落在这里', meta: '任务 2', personal: true, waitChats: 0, counts: { chat: 6, tasks: 2, attention: 0, services: 0 } },
  regress: { name: 'yunxiao-regression-测试集（2026 Q4 大模型回归）', path: 'D:\\work\\clients\\某客户\\yunxiao-regression-2026q4\\packages\\runner', meta: '任务 1 · 进行中 1', waitChats: 1, counts: { chat: 1, tasks: 1, attention: 0, services: 1 } },
  fresh: { name: 'invoice-ocr', path: 'D:\\work\\invoice-ocr', meta: '刚添加 · 还没有任务', waitChats: 0, counts: { chat: 0, tasks: 0, attention: 0, services: 0 } },
};

// ---- 没有项目：添加项目的三种方式（项目目录、对话页列表里都放这一块） ----
function addWays() {
  return `<div class="dir-ways"><p class="muted small">还没有项目。选一种方式添加：</p><button class="way"><b>选已有的 git 仓库</b><span class="muted">直接用</span></button><button class="way"><b>选一个普通文件夹</b><span class="muted">PalDock 先说明要做什么（初始化 git、第一次提交、忽略规则），你确认再做</span></button><button class="way"><b>新建空项目</b><span class="muted">起名、选位置，PalDock 建好</span></button></div>`;
}
function noProject() {
  return `<div class="empty-box wide"><p class="big"><b>先在左边添加一个项目</b></p>
    <p class="muted">项目就是助手们干活的地方：一个代码仓库，或者一个普通文件夹。添加以后才能对话、派任务。只想和桌宠聊天，用「个人空间」，不用选目录。</p></div>`;
}

// ---- 发言流里的件：任务群和对话页用同一套（气泡、审批卡、等你决定、计划卡、开工预检卡、回执行） ----
const PEOPLE = {
  you: { name: '你', avatar: '你' },
  coord: { name: '协调助手', avatar: '协' },
  devA: { name: '开发助手', avatar: '开' },
  rev: { name: '审阅助手', avatar: '审' },
  test: { name: '测试助手', avatar: '测' },
};
const KIND = { plan: '提计划', dispatch: '派工', handoff: '交接', review: '审阅' };
const CARDS = { approval: approvalCard, decide: decideCard, plan: planCard, precheck: precheckCard, receipt: receiptLine };
const buttons = (list) => `<div class="actions">${list.map((b, i) => `<button class="btn ${i === 0 ? 'primary' : ''}">${b}</button>`).join('')}</div>`;
function speech(s) {
  if (s.card) return CARDS[s.card](s);
  if (s.who === 'paldock') return `<div class="sys-line">${esc(s.text)} · ${s.time}</div>`;
  const mine = s.who === 'you';
  const m = PEOPLE[s.who];
  const tag = KIND[s.kind] ? `<span class="kind">${KIND[s.kind]}${s.to ? ` → ${esc(s.to)}` : ''}</span>` : '';
  const from = s.from ? `<span class="from-tag">来自${s.from}</span>` : '';
  const fold = s.fold ? `<details class="fold"><summary>${esc(s.fold.title)}</summary><pre class="code">${esc(s.fold.body)}</pre></details>` : '';
  return `<article class="msg ${mine ? 'mine' : ''}">${avatar(s.who, m.avatar)}<div class="msg-body"><div class="msg-meta">${mine ? '' : `<b>${m.name}</b>`}${tag}${from}<span class="muted time">${s.time}</span></div><div class="bubble">${esc(s.text)}${fold}</div></div></article>`;
}

// 审批窗口：上面文字、中间命令（深色代码块）、下面按钮；发起的成员头像在左边
function approvalCard(s) {
  const m = PEOPLE[s.who];
  return `<article class="msg">${avatar(s.who, m.avatar)}<div class="msg-body"><div class="msg-meta"><b>${m.name}</b><span class="kind">审批 · ${s.step}</span><span class="muted time">${s.time}</span></div>
    <section class="s-card approval"><div class="s-card-head">${pill('decide', '等你审批')}<b>${esc(s.title)}</b></div><p>${esc(s.text)}</p>
    <pre class="term">${esc(s.cmd)}</pre><div class="actions">${s.buttons.map((b, i) => `<button class="btn ${i === 0 ? 'primary' : ''}">${b}</button>`).join('')}<span class="muted small spacer-left">在桌面和飞书上都能批，先批的算</span></div></section></div></article>`;
}

// 等你决定：PalDock 发出的卡片，占发言流整宽；做过决定的收成一行结论，按钮去掉
function decideCard(s) {
  const foot = s.done
    ? `<p class="done-line">✓ ${esc(s.done)}</p>`
    : `<div class="actions">${s.buttons.map((b, i) => `<button class="btn ${i === 0 ? 'primary' : i === s.buttons.length - 1 ? 'quiet' : ''}">${b}</button>`).join('')}</div>`;
  return `<section class="s-card decide ${s.done ? 'settled' : ''}"><div class="s-card-head">${s.done ? pill('muted', `${s.badge} · 已决定`) : pill('decide', `${s.badge}，等你决定`)}<span class="muted small">${s.step}</span><b>${esc(s.title)}</b>${s.time ? `<span class="muted small time">${s.time}</span>` : ''}</div>
    ${s.done ? '' : `<p>${esc(s.text)}</p><p class="why">${esc(s.why)}</p>`}${foot}</section>`;
}

// 计划卡：协调助手提的计划，每一步谁做；确认过的收成一行，点了进任务群
function planCard(s) {
  const head = `<div class="s-card-head">${s.done ? pill('muted', '已确认') : pill('decide', '等你确认')}<b>计划第 ${s.version} 版 · ${s.steps.length} 步</b><span class="muted small">${esc(s.task)}</span><span class="muted small time">${s.time}</span></div>`;
  if (s.done) return `<section class="s-card plan settled">${head}<p class="done-line">✓ ${esc(s.done)}<a class="link">在任务群里看 →</a></p></section>`;
  const steps = s.steps.map(([who, text]) => `<li><b>${who}</b><span>${esc(text)}</span></li>`).join('');
  return `<section class="s-card plan">${head}<ol class="plan-list">${steps}</ol>${buttons(['确认，开工', '改一下', '不做了'])}<p class="muted small">也可以直接在下面的输入框里说要改哪一步。</p></section>`;
}

// 开工预检卡：开工前发现的问题，三个选法；选过的收成一行
function precheckCard(s) {
  const head = `<div class="s-card-head">${s.done ? pill('muted', '已选') : pill('decide', '开工前要你选')}<b>开工预检</b><span class="muted small">${esc(s.task)}</span><span class="muted small time">${s.time}</span></div>`;
  if (s.done) return `<section class="s-card precheck settled">${head}<p class="done-line">✓ ${esc(s.done)}</p></section>`;
  const items = s.items.map(([path, why]) => `<li><code>${esc(path)}</code>：${esc(why)}</li>`).join('');
  return `<section class="s-card precheck">${head}<p>${esc(s.text)}</p><ul>${items}</ul>${buttons(s.buttons)}</section>`;
}

// 回执行：协调助手处理中，已用时间、最近在做什么、叫停（飞书 / Telegram 上是同一张就地更新的卡）
function receiptLine(s) {
  return `<div class="receipt-line"><span class="spinner"></span><b>${esc(s.who)}正在处理</b><span class="muted">已用 ${s.took} · 最近在：${esc(s.doing)}</span><button class="btn small-btn quiet">叫停</button></div>`;
}

// ---- 使用者档案（系统提示词稿和项目页提示词弹框共用的例子） ----
const USER_PROFILE = `称呼：Willem
语言：用中文回复；代码、命令、路径、报错保持原文。
时间：北京时间，工作日 9:30–19:00；22 点以后除非有东西坏了，别打扰。
电脑：Windows 11，PowerShell 和 Git Bash 都用。Git Bash 里路径写正斜杠。
做事习惯：
- 先说结论，再说依据；拿不准就直接说拿不准，别编。
- 要我决定的事一次问一件，带上你的建议和理由。
- 推送、合并我自己来，不要替我做，也不要催。
- 测试别只跑一遍就说通过；失败过、重跑才过的，要写出来。
- 改动尽量小，顺手发现的别的问题列出来问我，不要一起改。
汇报：手机上看的消息三行以内，细节放桌面；命令输出只贴关键几行。`;
