// AU-02 界面稿：一份数据、三个方向。地址参数 dir=a|b|c、page=…、state=long|empty、theme=light|dark。
// 只是静态稿，不连本地服务；三个方向的差别在 mock.css（密度、配色、导航）和少数几处排版分支（发言流的样子）。
const P = new URLSearchParams(location.search);
const dir = P.get('dir') ?? 'a';
const page = P.get('page') ?? 'tasks';
const empty = P.get('state') === 'empty';
document.documentElement.dataset.dir = dir;
document.documentElement.dataset.theme = P.get('theme') ?? 'light';
const M = window.MOCK;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const member = (id) => M.members.find((m) => m.id === id);

const ICONS = {
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  tasks: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  attention: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20h4"/>',
  new: '<path d="M12 5v14M5 12h14"/>',
  project: '<path d="M3 7h7l2 2h9v10H3z"/>',
  auto: '<path d="M12 7v5l3 2M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>',
};
const NAV = [
  ['chat', '对话'],
  ['tasks', '任务', 5],
  ['attention', '待我处理', 3],
  ['new', '新建任务'],
  ['project', '项目'],
  ['settings', '设置'],
];
const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>`;
const current = page === 'plan' ? 'tasks' : page;

function nav() {
  const items = NAV.map(([k, label, n]) => `<a class="nav-item" ${k === current ? 'aria-current="page"' : ''}>${icon(k)}<span>${label}</span>${k === 'attention' && !empty ? `<b class="badge">${n}</b>` : ''}</a>`).join('');
  const proj = empty && (page === 'chat' || page === 'new') ? '还没有项目' : M.project.name;
  return `<aside class="nav"><div class="brand"><span class="logo">P</span><span class="brand-name">PalDock</span></div>
    <button class="proj-switch" type="button"><span class="proj-label">项目</span><span class="proj-name">${proj}</span><span class="caret">▾</span></button>
    <nav>${items}</nav>
    <div class="nav-foot"><span class="dot ok"></span><span class="nav-foot-text">本地服务已连接</span></div></aside>`;
}

function topbar(title, extra = '') {
  return `<header class="top"><h1>${title}</h1><div class="top-extra">${extra}</div>
    <div class="focus">免打扰到 18:00 · 「PalDock」的审批除外 <a>结束</a></div></header>`;
}

const pill = (tone, text) => `<span class="pill tone-${tone}">${tone === 'decide' || tone === 'danger' ? '<i class="dot"></i>' : ''}${esc(text)}</span>`;
const TONE = { decide: 'decide', approval: 'decide', running: 'run', done: 'muted', closed: 'muted' };

// ---- 任务列表 ----
function taskList(selected = true) {
  if (empty) return `<section class="list"><div class="list-head"><h2>任务</h2><button class="btn">新建任务</button></div><div class="empty-box small"><p><b>还没有任务</b></p><p class="muted">在对话里跟协调助手说要做什么，或点「新建任务」。</p></div></section>`;
  const rows = M.tasks
    .map(
      (t) => `<a class="task-row ${selected && t.current ? 'sel' : ''}"><span class="task-title">${esc(t.title)}</span>
      <span class="task-sub">${pill(TONE[t.state], t.label)}<span class="muted">${esc(t.meta)}</span></span></a>`,
    )
    .join('');
  return `<section class="list"><div class="list-head"><h2>任务</h2><button class="btn">新建任务</button></div>
    <div class="chips"><button class="chip on">全部 5</button><button class="chip">等你 2</button><button class="chip">进行中 1</button><button class="chip">已结束 2</button></div>${rows}</section>`;
}

// ---- 任务群：头部、验收依据、计划摘要、发言流、成员 ----
function taskHead() {
  const t = M.tasks[0];
  return `<div class="task-head"><h2 class="task-h">${esc(t.title)}</h2>
    <div class="facts">${pill('decide', t.label)}<span class="muted">项目 PalDock · 共享当前分支 · 开始于 10:02</span></div>
    <div class="req card"><div class="req-head"><b>验收依据 v${M.requirement.version}</b><span class="muted">${M.requirement.source} · ${M.requirement.chars.toLocaleString()} 字</span><a class="link">查看全文 →</a></div>
    <p class="clamp3">${esc(M.requirement.body)}</p></div></div>`;
}

function planSummary() {
  const cells = M.nodes.map((n) => `<span class="plan-step tone-${n.tone}"><i class="dot"></i>${esc(n.title)}<em>${esc(n.status)}</em></span>`).join('<span class="arrow">→</span>');
  return `<details class="plan-sum card"><summary><b>计划第 1 版 · 3 步</b><span class="muted">1 个未达成、1 个卡住、1 个已关闭</span><a class="link">看节点表</a></summary></details><div class="plan-steps">${cells}</div>`;
}

const KIND = { say: '', plan: '提计划', dispatch: '派工', handoff: '交接', review: '审阅', system: '' };
function speech(s) {
  if (s.who === 'paldock') return `<div class="sys-line">${esc(s.text)}<span class="muted"> · ${s.time}</span></div>`;
  const m = s.who === 'you' ? { name: '你', avatar: '你', role: '' } : member(s.who);
  const fold = s.fold ? `<details class="fold"><summary>${esc(s.fold.title)}</summary><pre class="code">${esc(s.fold.body)}</pre></details>` : '';
  const tag = KIND[s.kind] ? `<span class="kind">${KIND[s.kind]}${s.to ? ` → ${esc(s.to)}` : ''}</span>` : '';
  return `<article class="msg ${s.who === 'you' ? 'mine' : ''}"><span class="avatar av-${s.who}">${m.avatar}</span>
    <div class="msg-body"><div class="msg-meta"><b>${m.name}</b>${m.role ? `<span class="muted">${esc(m.role)}</span>` : ''}${tag}<span class="muted time">${s.time}</span></div>
    <div class="bubble">${esc(s.text)}</div>${fold}</div></article>`;
}

function decisionCards() {
  return `<section class="decide-card card"><div class="decide-head">${pill('decide', '未达成，等你决定')}<b>在项目根目录运行 tools/tree.cjs 并保持运行</b></div>
    <p>脚本能运行，但 Run 结束时进程树被结束，活不过任务结束。</p>
    <p class="why">只有你能决定：接受「跑一次截图」就关闭这一步；要一直运行，就等托管进程做完再重做。</p>
    <div class="actions"><button class="btn primary">接受并关闭</button><button class="btn">重新开始这一步</button><button class="btn quiet">放弃这一步</button></div></section>
    <section class="decide-card card"><div class="decide-head">${pill('decide', '卡住，等你处理')}<b>对照你的原话审交付</b></div>
    <p>审阅助手这一轮没说明目标达成没有，PalDock 不能替它算通过。</p>
    <p class="why">建议「重新开始这一步」：让它按验收依据 v2 再审一次并写明结论。</p>
    <div class="actions"><button class="btn primary">重新开始这一步</button><button class="btn">我来判：通过</button><button class="btn quiet">放弃这一步</button></div></section>`;
}

function membersPanel() {
  const rows = M.members
    .map((m) => `<li class="member"><span class="avatar av-${m.id}">${m.avatar}</span><div><b>${m.name}</b><span class="muted duty">${esc(m.role)}</span><span class="mstatus tone-${m.tone}">${esc(m.status)}</span></div></li>`)
    .join('');
  return `<aside class="members"><h3>成员 4</h3><ul>${rows}</ul><p class="muted small">点头像看它这次拿到的说明、执行器和权限。</p></aside>`;
}

function inputBar() {
  return `<div class="composer"><div class="hint-bar">不 @ 任何人：交给协调助手</div><div class="input-row"><span class="input">在群里说点什么，@ 成员直接找它…</span><button class="btn primary">发送</button></div></div>`;
}

function taskDetail() {
  if (empty) return `<section class="detail"><div class="empty-box"><p><b>选一个任务看它的工作群</b></p><p class="muted">任务群里是派工、提问、交接、验收这些真实发生的事；命令和日志折叠在对应发言下面。</p></div></section>`;
  return `<section class="detail">${taskHead()}${planSummary()}<div class="stream">${M.stream.map(speech).join('')}${decisionCards()}</div>${inputBar()}</section>${membersPanel()}`;
}

// ---- 计划节点表（加侧边面板：验收依据全文） ----
function nodeTable() {
  if (empty)
    return `<div class="card pending"><p><b>协调助手正在拆计划</b> · 已用 40 秒 · 最近在：读代码</p>${'<div class="skel"></div>'.repeat(3)}<p class="muted small">拆好后这里列出每一步、谁来做、依赖和状态；确认前你可以改执行器、删节点。</p></div>`;
  const rows = M.nodes
    .map(
      (n, i) => `<tr><td class="grow"><b>${i + 1}. ${esc(n.title)}</b><p class="clamp2 muted">${esc(n.goal)}</p><a class="link small">展开目标</a></td>
      <td class="nowrap">${n.role}<span class="muted block">${n.exec}</span></td><td class="deps">${esc(n.deps)}</td>
      <td class="nowrap">${pill(n.tone, n.status)}</td><td class="nowrap mono">${n.commit}</td><td class="nowrap">${n.check}</td></tr>
      <tr class="reason-row"><td colspan="6"><span class="reason-label">${n.tone === 'closed' ? '你的结论' : '原因'}</span>${esc(n.reason)}</td></tr>`,
    )
    .join('');
  return `<div class="card"><div class="card-head"><b>计划第 1 版 · 已确认</b><span class="muted">共享当前分支 · 开工预检：你选了「改用共享当前分支」（飞书）</span></div>
    <div class="table-scroll"><table class="nodes"><thead><tr><th>这一步</th><th>谁来做</th><th>等谁</th><th>状态</th><th>提交</th><th>检查</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}

function reqPanel() {
  if (empty) return '';
  return `<aside class="side-panel"><div class="side-head"><b>验收依据 v2</b><span class="muted">对话里你说的话 · ${M.requirement.chars.toLocaleString()} 字</span><button class="btn quiet">关闭</button></div>
    <div class="side-tabs"><span class="on">v2（当前）</span><span>v1 · 10:02</span></div>
    <div class="side-body"><pre class="prose">${esc(M.requirement.body)}</pre></div>
    <p class="muted small side-foot">审阅和测试以这段为准；最多保留 8000 字，超出的截断并在末尾写明。</p></aside>`;
}

// ---- 待我处理 ----
function attention() {
  if (empty) return `<div class="empty-box"><p><b>没有要你处理的事</b></p><p class="muted">审批、未达成和卡住的节点、开工预检会出现在这里；免打扰期间也会先攒在这里。</p></div>`;
  const cards = M.attention
    .map(
      (a) => `<section class="att card"><div class="att-head">${pill('decide', a.kind)}<b>${esc(a.title)}</b></div><p class="muted small">${esc(a.from)}</p>
      <div class="att-sec"><span class="sec-label">背景</span><p>${esc(a.background)}</p>${a.list ? `<ul>${a.list.map((l) => `<li><code>${esc(l.split('：')[0])}</code>：${esc(l.split('：')[1])}</li>`).join('')}</ul>` : ''}</div>
      ${a.change ? `<div class="att-sec"><span class="sec-label">改动</span><p>${esc(a.change)}</p><details class="fold"><summary>命令原文</summary><pre class="code">${esc(a.cmd)}</pre></details></div>` : ''}
      ${a.impact ? `<div class="att-sec"><span class="sec-label">影响</span><p>${esc(a.impact)}</p></div>` : ''}
      ${a.why ? `<p class="why">${esc(a.why)}</p>` : ''}
      <div class="actions">${a.buttons.map((b, i) => `<button class="btn ${i === 0 ? 'primary' : ''}">${b}</button>`).join('')}</div></section>`,
    )
    .join('');
  return `<div class="chips"><button class="chip on">全部 3</button><button class="chip">审批 1</button><button class="chip">未达成、卡住 1</button><button class="chip">开工预检 1</button></div>${cards}`;
}

// ---- 对话 ----
function noProject() {
  return `<div class="empty-box wide"><p class="big"><b>先添加一个项目</b></p>
    <p class="muted">项目就是助手们干活的地方：一个代码仓库，或者一个普通文件夹。添加以后才能对话、派任务。只想和桌宠聊天，用「个人空间」，不用选目录。</p>
    <div class="ways"><button class="way"><b>选已有的 git 仓库</b><span class="muted">直接用</span></button><button class="way"><b>选一个普通文件夹</b><span class="muted">PalDock 先说明要做什么（初始化 git、第一次提交、忽略规则），你确认再做</span></button><button class="way"><b>新建空项目</b><span class="muted">起名、选位置，PalDock 建好</span></button></div></div>`;
}

function chat() {
  if (empty) return noProject();
  const items = M.chat
    .map((c) => {
      if (c.who === 'plan')
        return `<div class="plan-card card"><div class="card-head"><b>计划第 1 版 · 3 步</b>${pill('decide', '开工前要你选')}</div><p>这个任务用独立工作树（只有已提交的内容），下面这个提到的文件在工作树里没有：</p><ul><li><code>tools/tree.cjs</code>：没有提交进仓库</li></ul>
          <div class="actions"><button class="btn primary">提交后重新检查</button><button class="btn">不需要这个文件，照常开工</button><button class="btn">这个任务改用共享当前分支</button></div><a class="link small">在任务群里看 →</a></div>`;
      if (c.who === 'receipt') return `<div class="receipt"><span class="spinner"></span>${esc(c.text)}<a class="link small">叫停</a></div>`;
      return speech({ who: c.who === 'you' ? 'you' : 'coord', time: c.time, kind: 'say', text: c.text });
    })
    .join('');
  const sessions = ['让 tree.cjs 一直运行', '飞书回执卡', 'AU-01 实测结果', '打包 0.3.8'].map((s, i) => `<a class="task-row ${i === 0 ? 'sel' : ''}"><span class="task-title">${s}</span><span class="muted small">${['10:12', '09:40', '昨天', '11/26'][i]}</span></a>`).join('');
  return `<div class="chat-layout"><section class="list"><div class="list-head"><h2>对话</h2><button class="btn">新对话</button></div>${sessions}</section>
    <section class="detail chat-main"><div class="stream">${items}</div>${inputBar().replace('在群里说点什么，@ 成员直接找它…', '跟协调助手说要做什么…').replace('不 @ 任何人：交给协调助手', '正在回复 Q2「先提交还是改用共享当前分支」 · <a class="link">取消</a>')}</section></div>`;
}

// ---- 项目页 ----
function modelSelect(r, open) {
  const sel = `<button class="select ${open ? 'open' : ''}"><span>${esc(r.model)}</span><span class="caret">▾</span></button>`;
  if (!open) return sel;
  const opts = M.models.map((m) => `<li class="${m === r.model ? 'checked' : ''}">${m === r.model ? '✓ ' : ''}${esc(m)}</li>`).join('');
  return `<div class="select-wrap">${sel}<ul class="menu">${opts}<li class="sep"></li><li class="muted">手动填写…</li></ul></div>`;
}

function project() {
  const head = `<div class="card proj-card"><div class="card-head"><b>${esc(M.project.name)}</b><span class="muted mono">${esc(M.project.path)}</span><span class="spacer"></span><button class="btn">添加项目 ▾</button></div>
    <dl class="kv"><dt>工作方式</dt><dd>独立工作树（每个任务一份，只有已提交的内容）<a class="link small">改成共享当前分支</a></dd><dt>谁替你批</dt><dd>协调助手可以批项目内的编辑和只读命令；推送、合并、清理工作树会问你</dd><dt>其他项目</dt><dd>${M.projects.slice(1).map((p) => `<span class="proj-chip">${esc(p.name)}</span>`).join('')}</dd></dl></div>`;
  const rows = M.roles
    .map((r, i) => {
      const modelCell = empty
        ? i === 1
          ? `<button class="select"><span>执行器默认</span><span class="caret">▾</span></button><span class="warn-text small">没读到模型列表（Codex 10 秒没回）<a class="link">重新读取</a></span>`
          : r.exec === 'Claude Code'
            ? `<span class="muted">—</span>`
            : `<button class="select loading"><span>正在读取…</span></button>`
        : modelSelect(r, i === 1);
      const execCell = empty && r.exec === 'Claude Code' ? `${pill('decide', '没找到 Claude Code')}` : `<button class="select"><span>${r.exec}</span><span class="caret">▾</span></button>`;
      return `<tr><td class="nowrap"><b>${r.name}</b></td><td class="muted">${r.duty}</td><td>${execCell}</td><td class="model-cell">${modelCell}</td><td class="muted small">${r.note}</td></tr>`;
    })
    .join('');
  const roles = `<div class="card"><div class="card-head"><b>助手</b><span class="muted">每个角色用哪个执行器、哪个模型；没单独设置的跟全局走</span></div><div class="table-scroll menu-room"><table class="roles"><thead><tr><th>角色</th><th>负责</th><th>执行器</th><th>模型</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    ${empty ? `<div class="notice"><b>没找到 Claude Code。</b>协调助手、测试助手、审阅助手现在用不了。装好以后点「重新检测」，或在设置里填 claude 的位置。<button class="btn">重新检测</button><a class="link">打开设置</a></div>` : ''}</div>`;
  const services = empty
    ? `<div class="card"><div class="card-head"><b>常驻进程</b></div><p class="muted">没有在运行的进程。助手用「启动常驻进程」起的程序会列在这里，任务结束后也能找到并停掉。</p></div>`
    : `<div class="card"><div class="card-head"><b>常驻进程 2</b><span class="muted">任务结束后还在运行的程序；PalDock 退出时会先停掉并核实</span></div>${M.services
        .map((s) => `<div class="svc"><div><b>${esc(s.name)}</b> ${pill('run', s.state)}<span class="muted small">${s.since}</span></div><code class="svc-cmd">${esc(s.cmd)}</code><span class="muted small">目录 ${esc(s.dir)} · 来自 ${esc(s.task)}</span><div class="actions"><button class="btn">看输出</button><button class="btn quiet">停止</button></div></div>`)
        .join('')}</div>`;
  return head + roles + services;
}

// ---- 设置 ----
function settings() {
  const anchors = ['谁替我批', '什么事还会打扰我', '执行器', '渠道', '高级'].map((a, i) => `<a class="${i === 0 ? 'on' : ''}">${a}</a>`).join('');
  const levels = [
    ['只读', '协调助手只能批只读命令'],
    ['项目内编辑', '再加项目里的编辑和测试命令'],
    ['包括联网', '再加联网和安装依赖'],
  ];
  const seg = (sel) => `<div class="seg">${levels.map(([l], i) => `<button class="${i === sel ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const preview = ['项目内编辑由协调助手处理，你会在任务群里看到它批了什么。', '推送到远端、合并、清理工作树会问你。', '免打扰期间：普通进展留在任务群；阻塞上线的事项立即提醒你（桌面和飞书）。'];
  const execs = empty
    ? [
        ['Codex', '没找到', '在 PATH 里没找到 codex。装好后点「重新检测」，或填它的位置。'],
        ['Claude Code', '没找到', '在 PATH 里没找到 claude。上次检测：10:02（不会每次打开页面都重新找）。'],
      ]
    : [
        ['Codex', '可用 · 0.64.0', '登录方式：ChatGPT 账号 · 模型列表 6 个（10:01 读到）'],
        ['Claude Code', '可用 · 2.1.325', '登录方式：订阅账号 · 位置 C:\\Users\\Willem\\AppData\\Roaming\\npm\\claude.cmd'],
      ];
  return `<div class="settings"><nav class="anchors">${anchors}<span class="muted small">普通 · <a class="link">高级</a></span></nav><div class="settings-body">
    <div class="card"><div class="card-head"><b>谁替我批</b><span class="muted">按项目选协调助手能替你决定到哪一步</span></div>
      <div class="set-row"><div><b>PalDock</b><span class="muted small block">D:\\PalDock</span></div>${seg(1)}</div>
      <div class="set-row"><div><b>yunxiao-regression-测试集（2026 Q4 大模型回归）</b><span class="muted small block">D:\\work\\clients\\某客户\\yunxiao-regression-2026q4\\packages\\runner</span></div>${seg(0)}</div>
      <div class="preview"><span class="sec-label">保存后会这样</span><ul>${preview.map((p) => `<li>${p}</li>`).join('')}</ul></div><div class="actions"><button class="btn primary">保存</button><button class="btn quiet">还原</button></div></div>
    <div class="card"><div class="card-head"><b>什么事还会打扰我</b></div><div class="set-row"><div><b>免打扰</b><span class="muted small block">到 18:00 · 带例外</span></div><div class="seg"><button>关</button><button class="on">带例外</button><button>完全静音</button></div></div>
      <div class="set-row"><div><b>例外</b><span class="muted small block">这些事免打扰时也提醒你</span></div><div><span class="proj-chip">「PalDock」的审批</span><span class="proj-chip">阻塞上线的事项</span><a class="link small">添加例外</a></div></div></div>
    <div class="card"><div class="card-head"><b>执行器</b><span class="muted">测试连接只查能不能用和版本，不发模型请求、不花额度</span></div>${execs
      .map(([n, s, d]) => `<div class="set-row"><div><b>${n}</b><span class="muted small block">${esc(d)}</span></div><div>${s === '没找到' ? pill('decide', s) : `<span class="muted">${s}</span>`}<button class="btn">${s === '没找到' ? '重新检测' : '测试连接'}</button></div></div>`)
      .join('')}</div></div></div>`;
}

// ---- 新建任务 ----
function newTask() {
  if (empty) return noProject();
  return `<form class="card form"><div class="card-head"><b>新建任务</b><span class="muted">一般在对话里说就行；这里适合写得很长、或要指定检查命令的任务</span></div>
    <label>项目</label><button class="select wide" type="button"><span>PalDock · D:\\PalDock</span><span class="caret">▾</span></button>
    <label>要做什么</label><div class="textarea">${esc(M.requirement.body.slice(0, 900))}…</div><p class="muted small">这段原话会作为验收依据 v1：测试和审阅按它验收，不按协调助手改写过的目标。</p>
    <fieldset><legend>检查命令（可选）</legend><div class="row2"><div><label>可执行文件</label><div class="input">pnpm</div></div><div><label>参数（每行一个）</label><div class="input">--filter<br>@paldock/desktop<br>test</div></div></div>
    <label class="check"><span class="box">✓</span>我已确认上面的检查命令：它以你的账户权限运行、可以联网，不经过执行器的沙箱和审批。</label></fieldset>
    <p class="notice small">开工预检会先查：你提到的 <code>tools/tree.cjs</code> 没有提交进仓库，独立工作树里拿不到。创建后会先问你怎么办。</p>
    <div class="actions"><button class="btn primary" type="button">创建并开始</button><button class="btn quiet" type="button">返回</button></div></form>`;
}

// ---- 组装 ----
const TITLES = { tasks: '任务', plan: '任务', attention: '待我处理', chat: '对话', project: '项目', settings: '设置', new: '新建任务' };
let body;
if (page === 'tasks') body = `<div class="tasks-layout">${taskList()}${taskDetail()}</div>`;
else if (page === 'plan') body = `<div class="tasks-layout plan-layout"><section class="detail">${empty ? '' : taskHead()}${nodeTable()}</section>${reqPanel()}</div>`;
else if (page === 'attention') body = `<div class="page-narrow">${attention()}</div>`;
else if (page === 'chat') body = chat();
else if (page === 'project') body = `<div class="page-narrow">${project()}</div>`;
else if (page === 'settings') body = settings();
else body = `<div class="page-narrow">${newTask()}</div>`;
document.title = `界面稿 ${dir.toUpperCase()} · ${TITLES[page]}`;
document.body.innerHTML = `<div class="app">${nav()}<div class="content">${topbar(TITLES[page])}<main class="main page-${page}">${body}</main></div></div>`;
