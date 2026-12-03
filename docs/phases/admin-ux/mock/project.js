// 项目页界面稿 v2（按 Willem 2026-12-03 的标注）：图标栏｜项目目录（「添加项目」在目录头上）｜右边（固定在顶上的快捷跳转，下面是助手、项目现况、授权、外部 MCP、常驻进程）。
// 地址参数 state=long|new|auto|prompt|none|many、theme=light|dark、jump=assistants|status|grant|mcp|services（演示点了快捷跳转）。只是静态稿，不连本地服务；共用件在 shell.js。
const P = new URLSearchParams(location.search);
const state = P.get('state') ?? 'long';
const jumpTo = P.get('jump'); // 演示点了快捷跳转：滚到那一块、标题高亮
document.documentElement.dataset.theme = P.get('theme') ?? 'light';
const M = window.MOCK;

// ---- 数据 ----
const PALDOCK = { name: 'PalDock', path: 'D:\\PalDock', meta: '任务 5 · 等你 2', counts: { chat: 3, tasks: 5, attention: 2, services: 2 } };
const PERSONAL = { name: '个人空间', path: '不是代码项目：桌宠聊天和待办落在这里', meta: '任务 2', personal: true, counts: { chat: 6, tasks: 2, attention: 0, services: 0 } };
const REGRESS = { name: 'yunxiao-regression-测试集（2026 Q4 大模型回归）', path: 'D:\\work\\clients\\某客户\\yunxiao-regression-2026q4\\packages\\runner', meta: '任务 1 · 进行中 1', counts: { chat: 1, tasks: 1, attention: 0, services: 1 } };
const FRESH = { name: 'invoice-ocr', path: 'D:\\work\\invoice-ocr', meta: '刚添加 · 还没有任务', counts: { chat: 0, tasks: 0, attention: 0, services: 0 } };
const MANY_EXTRA = [
  ['客户门户（新版，Next.js 15 + 多租户权限改造，含 SSO 对接和审计日志）', 'D:\\work\\clients\\某客户\\portal-v2\\apps\\web-portal-multi-tenant'],
  ['data-pipeline', 'D:\\work\\data-pipeline'],
  ['小程序-会员积分与优惠券（2026 年底大促专用分支）', 'E:\\mini-programs\\member-points-coupon-2026-double12-promotion'],
  ['dotfiles', 'C:\\Users\\Willem\\dotfiles'],
  ['blog', 'D:\\personal\\blog'],
  ['infra-terraform-生产与预发两套环境', 'D:\\work\\infra\\terraform\\environments\\production-and-staging'],
  ['paldock-avatars', 'D:\\PalDock-assets\\avatars'],
  ['legacy-erp-导出脚本（只读，别动生产库）', '\\\\nas\\share\\legacy-erp\\export-scripts\\2019-archive'],
  ['notes', 'D:\\notes'],
  ['rust-playground', 'D:\\code\\rust-playground'],
  ['毕业设计备份', 'F:\\backup\\毕业设计\\最终版（真的最终版）'],
].map(([name, path], i) => ({ name, path, meta: i % 3 === 0 ? '任务 1 · 卡住 1' : '还没有任务', counts: { chat: 1, tasks: i % 3 === 0 ? 1 : 0, attention: i % 3 === 0 ? 1 : 0, services: 0 } }));

const PROJECTS = { long: [PALDOCK, PERSONAL, REGRESS], new: [PALDOCK, PERSONAL, REGRESS, FRESH], auto: [PALDOCK, PERSONAL, REGRESS, FRESH], prompt: [PALDOCK, PERSONAL, REGRESS], none: [], many: [PALDOCK, PERSONAL, REGRESS, FRESH, ...MANY_EXTRA] }[state];
const current = state === 'none' ? null : ({ new: FRESH, auto: FRESH, many: MANY_EXTRA[0] }[state] ?? PALDOCK);

const COORD = M.roles[0];
const AUTO_TASK = '给发票识别加一组回归测试';
const ROLES = {
  new: [COORD],
  auto: [COORD, { ...M.roles[1], note: '', model: '执行器默认', added: AUTO_TASK }, { ...M.roles[2], model: '执行器默认', added: AUTO_TASK }],
  many: [COORD, M.roles[1], M.roles[3]],
}[state] ?? M.roles;

// ---- 项目目录 ----
function directory() {
  const search = state === 'many' ? '<div class="dir-search muted">搜项目名或路径…</div>' : '';
  const head = `<div class="dir-head"><h2>项目目录</h2><span class="muted small">${PROJECTS.length || ''}</span><span class="spacer"></span><button class="btn small-btn">＋ 添加项目</button></div><div class="dir-scope">${scopeTag(SCOPE.now)}</div>${search}`;
  if (!PROJECTS.length) return `<section class="dir">${head}${addWays()}</section>`;
  const rows = PROJECTS.map((p) => `<a class="dir-row ${p === current ? 'sel' : ''}"><span class="dir-name">${p.personal ? '<span class="dir-mark">个人</span>' : ''}${esc(p.name)}</span><span class="${p.personal ? 'dir-desc' : 'dir-path mono'}">${esc(p.path)}</span><span class="muted small">${esc(p.meta)}</span></a>`).join('');
  return `<section class="dir">${head}<div class="dir-scroll">${rows}</div></section>`;
}

// ---- 右边：快捷跳转 = 本页各块的锚点，固定在顶上；点一下滚到那一块并短暂高亮标题 ----
const SECTIONS = [['assistants', '助手'], ['status', '项目现况'], ['grant', '授权'], ['mcp', '外部 MCP'], ['services', '常驻进程']];
// 每一格属于哪一类（Willem：这一版是设计稿，后面要做的也预留出来）
const SCOPE = { now: ['now', '这一轮做'], later: ['later', '这一轮做，排在页面之后'], reserved: ['reserved', '预留，还不能用'] };
const scopeTag = ([cls, text]) => `<span class="scope scope-${cls}">${text}</span>`;
function jumps(p) {
  const links = SECTIONS.map(([id, label]) => `<a class="jump ${id === jumpTo ? 'on' : ''}" href="#${id}">${label}</a>`).join('');
  return `<header class="jumps card"><div class="j-title"><b class="j-name">${esc(p.name)}</b><span class="muted mono small j-path">${esc(p.path)}</span></div><nav class="j-links" aria-label="快捷跳转">${links}</nav><span class="spacer"></span>${scopeTag(SCOPE.now)}</header>`;
}
const head = (id, title, note, scope = SCOPE.now) => `<div class="card-head ${id === jumpTo ? 'flash-head' : ''}"><b>${title}</b>${note ? `<span class="muted">${note}</span>` : ''}<span class="spacer"></span>${scopeTag(scope)}</div>`;

// ---- 项目现况：这个项目的对话、任务、等你处理、常驻进程，点了去对应页面（只看这个项目） ----
function status(p) {
  const items = [['chat', '对话', p.counts.chat], ['tasks', '任务', p.counts.tasks], ['attention', '等你处理', p.counts.attention], ['project', '常驻进程', p.counts.services]]
    .map(([k, label, n]) => `<a class="go ${k === 'attention' && n ? 'hot' : ''}">${icon(k)}<span>${label}</span><b>${n}</b><span class="muted">›</span></a>`).join('');
  return `<section class="card" id="status">${head('status', '项目现况', '只看这个项目；点了去对应的页面')}<div class="j-links">${items}</div></section>`;
}

// ---- 助手 ----
function modelSelect(r, open) {
  const sel = `<button class="select ${open ? 'open' : ''}"><span>${esc(r.model)}</span><span class="caret">▾</span></button>`;
  if (!open) return sel;
  const opts = M.models.map((m) => `<li class="${m === r.model ? 'checked' : ''}">${m === r.model ? '✓ ' : ''}${esc(m)}</li>`).join('');
  return `<div class="select-wrap">${sel}<ul class="menu">${opts}<li class="sep"></li><li class="muted">手动填写…</li></ul></div>`;
}

function assistants() {
  const rows = ROLES.map((r, i) => {
    const mark = r.added ? `<span class="added">协调助手按「${esc(r.added)}」加的</span>` : r.note ? `<span class="muted small">${esc(r.note)}</span>` : '';
    return `<tr class="${r.added ? 'new-row' : ''}"><td class="nowrap"><b>${r.name}</b></td><td class="muted">${r.duty}${mark ? `<span class="block">${mark}</span>` : ''}</td>
      <td><button class="select"><span>${r.exec}</span><span class="caret">▾</span></button></td><td class="model-cell">${modelSelect(r, state === 'long' && !jumpTo && i === 1)}</td>
      <td class="nowrap"><a class="mcp-mark" title="预留，还不能用：点了跳到「外部 MCP」">MCP ${MCP_COUNT[r.name] ?? 0}</a><button class="btn small-btn later-btn">编辑提示词</button>${r.added ? '<button class="btn quiet small-btn">撤掉</button>' : ''}</td></tr>`;
  }).join('');
  const notes = {
    new: '<p class="hint"><span class="scope scope-later">这一轮做，排在页面之后</span> 新项目只有协调助手。分到任务后，协调助手会按任务内容加需要的助手；加了以后你可以再改执行器、模型和提示词，也可以撤掉。</p>',
    auto: `<p class="notice-line">${pill('decide', '刚加了 2 个')}协调助手 10:20 按任务「${AUTO_TASK}」加了开发助手和测试助手，执行器先用全局设置。<a class="link">去任务里看</a><span class="spacer"></span>${scopeTag(SCOPE.later)}</p>`,
  }[state] ?? '';
  return `<section class="card" id="assistants">${head('assistants', `助手 ${ROLES.length}`, '这个项目里有哪些助手、各用哪个执行器和模型；没单独设置的跟全局走')}${notes}
    <div class="table-scroll menu-room"><table class="roles"><thead><tr><th>角色</th><th>负责</th><th>执行器</th><th>模型</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="legend muted small">表里「编辑提示词」${scopeTag(SCOPE.later)}；「MCP 几个」${scopeTag(SCOPE.reserved)}</p></section>`;
}

// ---- 授权：原来项目页的授权大类，字段照现有项目授权，一个不漏 ----
function grant() {
  const fresh = current === FRESH;
  const rows = [
    ['助手能碰的范围', '当前项目', '改'],
    ['需要批准时', '协调助手代批；推送、合并、项目外写入问你', '改'],
    ['联网', '联网安装依赖可由协调助手按任务代批', '改'],
    ['工作方式', '独立工作树（每个任务一份，只有已提交的内容）', '改成共享当前分支'],
    ['团队还是单人', '团队：协调助手拆计划、派给各个助手', '改成单人'],
    ['简单计划自动确认', '开：只有一步、不碰项目外的计划不用等你确认', '关掉'],
    ['手机上能批到哪', fresh ? '只读（新项目默认）' : '项目内编辑', '改'],
  ].map(([k, v, a]) => `<dt>${k}</dt><dd>${v}<a class="link small">${a}</a></dd>`).join('');
  return `<section class="card" id="grant">${head('grant', '授权', '对整个项目生效：开发、测试、审阅用 Codex 还是 Claude Code 都遵守')}<dl class="kv">${rows}</dl></section>`;
}

// ---- 外部 MCP：预留，还不能用。每行一个服务：名字、这个项目开没开、给哪些助手用（多选，默认都不选）、一句状态 ----
const MCP = [
  { name: 'github', on: true, roles: ['开发助手', '审阅助手'], note: '项目里登记过；还没有传给执行器' },
  { name: 'yunxiao-issues（云效问题列表）', on: false, roles: [], note: '没开' },
];
const MCP_COUNT = { 开发助手: 1, 审阅助手: 1 };
function mcp() {
  const empty = current === FRESH || current === MANY_EXTRA[0];
  const body = empty
    ? '<p class="muted">这个项目还没开外部 MCP。<button class="btn small-btn" disabled>添加（还不能用）</button></p>'
    : `<table class="roles mcp"><thead><tr><th>名字</th><th>这个项目</th><th>给哪些助手用</th><th>状态</th></tr></thead><tbody>${MCP.map(
        (m) => `<tr><td class="nowrap"><b>${esc(m.name)}</b></td><td class="nowrap">${m.on ? '开' : '关'}</td><td>${
          ROLES.map((r) => `<span class="role-chip ${m.roles.includes(r.name) ? 'on' : ''}">${r.name}</span>`).join('')
        }</td><td class="muted">${esc(m.note)}</td></tr>`,
      ).join('')}</tbody></table>`;
  return `<section class="card reserved" id="mcp">${head('mcp', '外部 MCP', '按项目开，再选给哪些助手用；默认哪个助手都不给', SCOPE.reserved)}${body}
    <p class="muted small">现在只能登记名字，PalDock 还不会把它交给执行器，也不分助手。做好之前这里的控件都不能点。</p></section>`;
}

function services() {
  const list = current === PALDOCK ? M.services : [];
  if (!list.length) return `<section class="card" id="services">${head('services', '常驻进程')}<p class="muted">没有在运行的进程。助手用「启动常驻进程」起的程序会列在这里，任务结束后也能找到并停掉。</p></section>`;
  return `<section class="card" id="services">${head('services', `常驻进程 ${list.length}`, '任务结束后还在运行的程序；PalDock 退出时会先停掉并核实')}${list
    .map((s) => `<div class="svc"><div><b>${esc(s.name)}</b> ${pill('run', s.state)}<span class="muted small">${s.since}</span></div><code class="svc-cmd">${esc(s.cmd)}</code><span class="muted small">目录 ${esc(s.dir)} · 来自 ${esc(s.task)}</span><div class="actions"><button class="btn">看输出</button><button class="btn quiet">停止</button></div></div>`)
    .join('')}</section>`;
}

// ---- 没有项目：添加项目的三种方式放在目录里，右边只说明 ----
function addWays() {
  return `<div class="dir-ways"><p class="muted small">还没有项目。选一种方式添加：</p><button class="way"><b>选已有的 git 仓库</b><span class="muted">直接用</span></button><button class="way"><b>选一个普通文件夹</b><span class="muted">PalDock 先说明要做什么（初始化 git、第一次提交、忽略规则），你确认再做</span></button><button class="way"><b>新建空项目</b><span class="muted">起名、选位置，PalDock 建好</span></button></div>`;
}
function noProject() {
  return `<div class="empty-box wide"><p class="big"><b>先在左边添加一个项目</b></p>
    <p class="muted">项目就是助手们干活的地方：一个代码仓库，或者一个普通文件夹。添加以后才能对话、派任务。只想和桌宠聊天，用「个人空间」，不用选目录。</p></div>`;
}

// ---- 编辑提示词：PalDock 固定的规则（只读）+ 你可以改的那段 ----
const FIXED = [
  '你是 PalDock 的开发助手，在项目 PalDock（D:\\PalDock）里长期负责写代码、跑命令。',
  '每一轮 PalDock 会给你一个新的任务包（目标、这一轮的工作目录、相关路径、上游交接）；工作目录以任务包里写的为准。',
  '做完用「交接」交回结果；目标没达成（命令失败、进程没起来、缺文件、被拒绝）要如实写没达成和卡在哪。',
  '这一轮结束时，PalDock 会结束你在这一轮里启动的所有进程；要一直运行的程序用「启动常驻进程」。',
  '不要提交、推送、合并分支，不要运行改仓库状态的 git 命令：这些要用户批。',
  '需要审批的操作会停下来等用户；不要换个写法绕过去。',
].join('\n');
const EDITABLE = `职责
写代码、跑命令，把任务包里的目标做完。改动尽量小，只动和目标有关的文件。

做事习惯
- 先读相关代码和已有测试，再动手；改完跑一遍相关的测试。
- Windows 上用 PowerShell 写法，路径用反斜杠。
- 遇到需求说得不清楚的地方，先在交接里写明你怎么理解的，不要猜着做大改动。

汇报风格
用中文，先说结果（做到了 / 没做到），再列改了哪些文件、怎么验证的；命令输出只贴关键几行。`;

function promptDialog() {
  return `<div class="backdrop"><section class="dialog wide"><div class="d-head"><b>开发助手的提示词</b><span class="muted small">PalDock 项目 · 第 2 版 · 你 11/30 改过</span><span class="spacer"></span>${scopeTag(SCOPE.later)}<button class="icon-btn" title="关闭">×</button></div>
    <div class="d-body prompt-body">
      <div class="pr-sec fixed"><div class="pr-head"><b>PalDock 固定的规则</b>${pill('muted', '改不了')}</div>
        <p class="muted small">交接、审批、进程和分支这些规则是 PalDock 认出「做完没做完」、替你守住审批的前提，改了它就认不出交接、也可能绕过审批，所以只能看。</p><pre class="prose ro">${esc(FIXED)}</pre></div>
      <div class="pr-sec"><div class="pr-head"><b>你可以改的</b><span class="muted small">职责、做事习惯、汇报风格</span><span class="spacer"></span><a class="link small">恢复默认</a></div>
        <div class="textarea editable">${esc(EDITABLE)}</div></div>
    </div>
    <div class="d-foot"><span class="muted small">保存后，这个助手先写一份小结、再换一个新会话，从下次开工起用新提示词；正在跑的这一轮还用旧的。</span><span class="spacer"></span><button class="btn quiet">取消</button><button class="btn primary">保存</button></div></section></div>`;
}

function main() {
  if (!current) return `<section class="proj-main">${noProject()}</section>`;
  return `<section class="proj-main" id="main">${jumps(current)}${assistants()}${status(current)}${grant()}${mcp()}${services()}</section>`;
}

document.title = '项目页 v2';
document.body.innerHTML = `<div class="pj">${nav('project', state === 'none' ? 0 : 2)}${directory()}${main()}</div>${state === 'prompt' ? promptDialog() : ''}`;
if (jumpTo) document.getElementById(jumpTo)?.scrollIntoView({ block: 'start' });
