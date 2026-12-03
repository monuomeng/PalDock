// 任务群界面稿 v2：按 Willem 2026-12-03 的标注改的方向 C。四栏：图标栏｜任务列表（可收起）｜中间群聊｜右栏（成员、计划、运行记录）。
// 只是静态稿，不连本地服务。长内容沿用 data.js；这一版的发言流、计划和运行记录写在下面（和 data.js 的旧稿互不影响）。
const P = new URLSearchParams(location.search);
const empty = P.get('state') === 'empty';
const collapsed = P.get('collapsed') === '1';
const profileOf = P.get('profile');
const modal = P.get('modal'); // req：验收依据弹框；plan：计划详情
const openRun = P.has('run') ? Number(P.get('run')) : -1; // 运行记录展开第几条（从 0 数）
document.documentElement.dataset.theme = P.get('theme') ?? 'light';
const M = window.MOCK;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// ---- 这一版的数据：第 1 步未达成后你选了重新开始，第二次运行要起常驻进程，等你审批；第 2 步还卡着 ----
const MEMBERS = [
  { id: 'coord', name: '协调助手', avatar: '协', status: '等你处理第 2 步', tone: 'decide' },
  { id: 'devA', name: '开发助手', avatar: '开', status: '等你审批：运行命令', tone: 'decide' },
  { id: 'rev', name: '审阅助手', avatar: '审', status: '卡住，等你处理', tone: 'decide' },
  { id: 'test', name: '测试助手', avatar: '测', status: '没开始：等第 2 步', tone: 'muted' },
];
const member = (id) => MEMBERS.find((m) => m.id === id);
const STEPS = [
  { title: '在项目根目录运行 tools/tree.cjs 并保持运行', who: '开发助手', status: '第 2 次运行 · 等你审批', tone: 'decide' },
  { title: '对照你的原话审交付', who: '审阅助手', status: '卡住', tone: 'decide' },
  { title: '按你的原话验收截图和进程', who: '测试助手', status: '没开始', tone: 'muted' },
];
const RUNS = [
  { who: 'devA', step: '第 1 步 · 第 2 次', result: '等你审批', tone: 'decide', at: '10:16', took: '已用 1 分 20 秒' },
  { who: 'rev', step: '第 2 步', result: '没写结论', tone: 'decide', at: '10:10', took: '1 分 05 秒' },
  { who: 'devA', step: '第 1 步', result: '未达成', tone: 'decide', at: '10:03', took: '6 分 12 秒' },
  { who: 'coord', step: '拆计划', result: '完成', tone: 'muted', at: '10:02', took: '48 秒' },
  { who: 'coord', step: '开工预检', result: '等你选 → 已选', tone: 'muted', at: '10:01', took: '22 秒' },
];
// 验收依据 v1 → v2：改了哪几句、来自哪条消息、什么时候
const REQ_CHANGES = [
  { at: '10:05', from: '你在飞书说：「要一直运行，关了任务也得在」', item: '第 2 条', del: '「一直运行」的意思是：我截图的时候进程还在。', ins: '「一直运行」的意思是：PalDock 关掉任务以后，这个进程还在，我在任务管理器里能看到 node.exe，命令行参数里有 tools/tree.cjs；我随时可以在项目页上把它停掉。' },
  { at: '10:05', from: '同一条消息', item: '第 4 条 ②', del: '', ins: '关掉任务 10 分钟后进程还在；' },
  { at: '10:07', from: '你在桌面对话里说：「日志也要，写清楚在哪」', item: '第 4 条 ④', del: '', ins: '输出写进日志文件，日志位置在任务群里写清楚。' },
];
// 计划详情：每一步谁做、目标全文、状态短词、原因和你的结论（和原来节点表中间那块一样）
const PLAN_ROWS = [
  { ...M.nodes[0], status: '第 2 次运行 · 等你审批', reasonLabel: '第 1 次的原因', conclusion: '你选了「重新开始这一步」 · 10:15' },
  { ...M.nodes[1], reasonLabel: '原因', conclusion: '' },
  { title: '按你的原话验收截图和进程', goal: '按验收依据 v2 的四条逐条验收：截图层数、关掉任务 10 分钟后进程还在、工作目录是项目根目录、日志位置写在任务群里。每条写明看到了什么。', role: '测试助手', exec: 'Claude Code', deps: '第 2 步', status: '没开始', tone: 'muted', reason: '', conclusion: '' },
];
// 运行记录 = 这个任务一路走过来的关键节点（从早到晚），普通发言、命令、工具调用不进来。ref 是聊天里对应那一句的序号。
const DECISION = (choice, card) => ({ type: 'decision', choice, card });
const TIMELINE = [
  { who: 'coord', text: '整理出要求 v1：你的原话', at: '10:02', ref: 0, detail: { type: 'req', text: 'v1 就是你 10:02 说的话（7,4xx 字），审阅和测试按它验收。', link: '看全文' } },
  { who: 'coord', text: '提出计划第 1 版：3 步', at: '10:02', ref: 1, detail: { type: 'note', text: '开发助手运行并保持运行 → 审阅助手审交付 → 测试助手验收。', link: '看计划详情' } },
  { who: 'coord', text: '开工预检：tools/tree.cjs 没提交进仓库', at: '10:02', ref: 1, detail: { type: 'note', text: '独立工作树里拿不到这个文件，问你怎么办。' } },
  { who: 'you', text: '确认计划，预检选了「改用共享当前分支」', at: '10:03', ref: 2, detail: DECISION('这个任务改用共享当前分支（在飞书上选的）', '计划第 1 版的开工预检卡（10:02）') },
  { who: 'devA', text: '开始第 1 步', at: '10:03', ref: 3 },
  { who: 'coord', text: '整理出要求 v2：并进你补的两句', at: '10:07', ref: 6, detail: { type: 'req', text: '改了 3 处：「一直运行」改成关掉任务后进程还在；加了「关掉任务 10 分钟后还在」和「日志位置写清楚」两条。', link: '看改动' } },
  { who: 'devA', text: '第 1 步结束 · 未达成', why: '进程活不过任务结束', at: '10:09', ref: 7, tone: 'decide', detail: { type: 'run', ...{ brief: '在项目根目录用 node 运行 tools/tree.cjs，让它在任务结束后还在；交回目录树截图（至少三层）和日志位置。', exec: 'Codex · gpt-5.2-codex', cmds: ['node --version', 'node tools/tree.cjs --depth 3 > .paldock/logs/tree-1009.log', 'Get-Process node'], files: '没有改文件（多了 1 个日志文件）', result: '未达成：脚本能运行，但这一轮结束时进程被一起结束' } } },
  { who: 'rev', text: '开始审交付', at: '10:10', ref: 8 },
  { who: 'rev', text: '审阅结束 · 卡住', why: '没写达成没有', at: '10:11', ref: 8, tone: 'decide' },
  { who: 'you', text: '第 1 步：重新开始这一步', at: '10:15', ref: 10, detail: DECISION('重新开始这一步（没选「接受并关闭」「放弃这一步」）', '第 1 步「未达成，等你决定」那张卡（10:11）') },
  { who: 'devA', text: '第 1 步第 2 次开始', at: '10:15', ref: 12 },
  { who: 'devA', text: '申请起常驻进程，等你审批', at: '10:16', ref: 14, tone: 'decide' },
];
const DESC = '在项目根目录用 node 运行 tools/tree.cjs，任务结束后进程还要在；交回目录树截图（至少到第三层）和日志文件的位置。脚本还没提交进仓库，所以这个任务改用共享当前分支。';
const CMD = "Start-Process -FilePath node -ArgumentList 'tools/tree.cjs','--watch','--depth','3' `\n  -WorkingDirectory 'D:\\PalDock' -WindowStyle Hidden `\n  -RedirectStandardOutput 'D:\\PalDock\\.paldock\\logs\\tree.log'";
const old = (i) => M.stream[i];
const STREAM = [
  old(0),
  { ...old(1), text: '我拆成 3 步：开发助手运行脚本并让它一直运行；审阅助手对照你的原话审交付；测试助手按你的原话验收截图和进程。开工前预检发现 tools/tree.cjs 没有提交进仓库，独立工作树里拿不到。' },
  old(2),
  old(3),
  { who: 'you', time: '10:05', text: '要一直运行，关了任务也得在。（来自飞书）' },
  { who: 'you', time: '10:07', text: '日志也要，写清楚在哪。' },
  { who: 'paldock', time: '10:07', text: '验收依据更新为 v2：并进你 10:05 和 10:07 补的两句' },
  old(4),
  old(5),
  old(6),
  { card: 'decide', step: '第 1 步', title: '在项目根目录运行 tools/tree.cjs 并保持运行', badge: '未达成', text: '脚本能运行，但这一轮结束时进程被一起结束，活不过任务结束。', why: '只有你能决定：接受「跑一次截图」就关闭这一步；要一直运行，就让它重新做一次。', buttons: ['接受并关闭', '重新开始这一步', '放弃这一步'], done: '你选了「重新开始这一步」 · 10:15' },
  { card: 'decide', step: '第 2 步', title: '对照你的原话审交付', badge: '卡住', text: '审阅助手这一轮没说明目标达成没有，PalDock 不能替它算通过。', why: '建议「重新开始这一步」：等第 1 步重做完，让它按验收依据 v2 再审一次并写明结论。', buttons: ['重新开始这一步', '我来判：通过', '放弃这一步'], time: '10:11' },
  { who: 'paldock', time: '10:15', text: '第 1 步重新开始：开发助手第 2 次运行' },
  { who: 'devA', time: '10:16', text: '这次用 Start-Process 起一个和任务分开的进程，工作目录是项目根目录，输出写进日志。它会在任务结束后继续运行，按项目授权要你批。' },
  { card: 'approval', who: 'devA', step: '第 1 步', title: '开发助手要运行一条命令', text: '在后台启动 node 进程运行 tools/tree.cjs，任务结束后它还在；输出写到 .paldock\\logs\\tree.log。以后你可以在项目页的「常驻进程」里停掉它。', cmd: CMD, buttons: ['允许', '拒绝'], time: '10:16' },
];

// ---- 图标栏 ----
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
function nav() {
  const items = [['chat', '对话'], ['tasks', '任务'], ['attention', '待我处理'], ['new', '新建任务'], ['project', '项目'], ['settings', '设置']]
    .map(([k, label]) => `<a class="nav-item" ${k === 'tasks' ? 'aria-current="page"' : ''}>${icon(k)}<span>${label}</span>${k === 'attention' && !empty ? '<b class="badge">2</b>' : ''}</a>`)
    .join('');
  return `<aside class="nav g2-nav"><div class="brand"><span class="logo">P</span></div><nav>${items}</nav><div class="dnd" title="免打扰到 18:00，「PalDock」的审批除外；点一下结束">${icon('moon')}<span>免打扰</span><span>到 18:00</span></div><div class="nav-foot"><span class="dot ok"></span></div></aside>`;
}

const pill = (tone, text) => `<span class="pill tone-${tone}">${tone === 'decide' ? '<i class="dot"></i>' : ''}${esc(text)}</span>`;
const TONE = { decide: 'decide', approval: 'decide', running: 'run', done: 'muted', closed: 'muted' };
const avatar = (id, text) => `<span class="avatar av-${id}">${text}</span>`;

// ---- 任务列表（可收起） ----
function taskList() {
  if (collapsed) {
    const dots = M.tasks.map((t) => `<span class="rail-task ${t.current ? 'sel' : ''} tone-${TONE[t.state]}" title="${esc(t.title)}"><i class="dot"></i></span>`).join('');
    return `<section class="g2-list rail"><button class="icon-btn" title="展开任务列表">»</button><span class="rail-label">任务 5</span>${dots}</section>`;
  }
  const head = `<div class="list-head"><h2>任务</h2><span class="spacer"></span><button class="btn small-btn">新建</button><button class="icon-btn" title="收起任务列表，中间变宽">«</button></div>`;
  if (empty) return `<section class="g2-list">${head}<div class="empty-box small"><p><b>还没有任务</b></p><p class="muted">在对话里跟协调助手说要做什么，或点「新建」。</p></div></section>`;
  const rows = M.tasks
    .map((t) => `<a class="task-row ${t.current ? 'sel' : ''}"><span class="task-title">${esc(t.title)}</span><span class="task-sub">${pill(TONE[t.state], t.current ? '等你：1 个审批、1 个卡住' : t.label)}<span class="muted">${esc(t.current ? '1 分钟前 · 开发助手等你审批' : t.meta)}</span></span></a>`)
    .join('');
  return `<section class="g2-list">${head}<div class="chips"><button class="chip on">全部 5</button><button class="chip">等你 2</button><button class="chip">进行中 1</button><button class="chip">已结束 2</button></div><div class="list-scroll">${rows}</div></section>`;
}

// ---- 中间：标题块、发言流、输入框 ----
function head() {
  const t = M.tasks[0];
  return `<header class="g2-head"><h1 class="g2-title">${esc(t.title)}</h1>
    <div class="tags"><span class="tag">PalDock 项目 · 让 tree.cjs 一直运行 会话</span>${pill('decide', '等你：1 个审批、1 个卡住')}<span class="muted small">共享当前分支 · 开始于 10:02</span></div>
    <p class="desc"><span class="clamp1">${esc(DESC)}</span><a class="link small">展开</a></p>
    <div class="req card"><div class="req-head"><b>验收依据 v${M.requirement.version}</b><span class="muted small">${M.requirement.source} · ${M.requirement.chars.toLocaleString()} 字</span><a class="link">查看全文和改动 →</a></div><p class="clamp3">${esc(M.requirement.body)}</p></div></header>`;
}

const KIND = { plan: '提计划', dispatch: '派工', handoff: '交接', review: '审阅' };
function speech(s) {
  if (s.card) return s.card === 'approval' ? approvalCard(s) : decideCard(s);
  if (s.who === 'paldock') return `<div class="sys-line">${esc(s.text)} · ${s.time}</div>`;
  const mine = s.who === 'you';
  const m = mine ? { name: '你', avatar: '你' } : member(s.who);
  const tag = KIND[s.kind] ? `<span class="kind">${KIND[s.kind]}${s.to ? ` → ${esc(s.to)}` : ''}</span>` : '';
  const fold = s.fold ? `<details class="fold"><summary>${esc(s.fold.title)}</summary><pre class="code">${esc(s.fold.body)}</pre></details>` : '';
  return `<article class="msg ${mine ? 'mine' : ''}">${avatar(s.who, m.avatar)}<div class="msg-body"><div class="msg-meta">${mine ? '' : `<b>${m.name}</b>`}${tag}<span class="muted time">${s.time}</span></div><div class="bubble">${esc(s.text)}${fold}</div></div></article>`;
}

// 审批窗口：上面文字、中间命令（深色代码块）、下面按钮；发起的成员头像在左边
function approvalCard(s) {
  const m = member(s.who);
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

function composer() {
  return `<footer class="g2-composer"><div class="g2-input"><span class="muted">在群里说点什么…（Enter 发送，Shift+Enter 换行）</span></div>
    <div class="composer-foot"><span class="muted small">现在：你说的话交给协调助手，由它转给成员。@ 成员直接送到它那里，第二步做。</span><span class="spacer"></span><button class="btn primary">发送</button></div></footer>`;
}

function middle() {
  if (empty) return `<section class="g2-mid"><div class="empty-box mid-empty"><p><b>选一个任务看它的工作群</b></p><p class="muted">任务群里是派工、提问、交接、验收这些真实发生的事；审批和要你决定的事作为卡片出现在发言里，命令和日志折叠在对应发言下面。</p></div></section>`;
  return `<section class="g2-mid">${head()}<div class="g2-stream" id="stream">${STREAM.map((x, i) => speech(x).replace(/^<(\w+)/, `<$1 id="s-${i}"`)).join('')}</div>${composer()}</section>`;
}

// ---- 右栏：成员、计划、运行记录；点成员打开资料面板盖住右栏 ----
function right() {
  if (empty) return `<aside class="g2-right"><div class="r-sec"><h3>成员</h3><p class="muted small">选了任务后，这里列出成员和各自在做什么、计划第几版几步、这个任务每次运行的记录。</p></div></aside>`;
  const members = MEMBERS.map((m) => `<li class="r-member ${m.id === profileOf ? 'sel' : ''}">${avatar(m.id, m.avatar)}<div><b>${m.name}</b><span class="mstatus tone-${m.tone}">${esc(m.status)}</span></div></li>`).join('');
  const steps = STEPS.map((s, i) => `<li class="r-step tone-${s.tone}"><span class="num">${i + 1}</span><div><span class="r-step-title">${esc(s.title)}</span><span class="muted small block">${s.who} · <span class="st">${esc(s.status)}</span></span></div></li>`).join('');
  const last = TIMELINE.length - 1;
  const runs = TIMELINE.map((n, i) => {
    const who = n.who === 'you' ? { name: '你', avatar: '你' } : member(n.who);
    return `<li class="tl ${i === openRun ? 'open' : ''} ${i === last ? 'latest' : ''}"><a>${avatar(n.who, who.avatar)}<div><span class="tl-line"><b>${who.name}</b> <span class="${n.tone === 'decide' ? 'warn' : ''}">${esc(n.text)}</span>${n.why ? `<span class="muted">：${esc(n.why)}</span>` : ''}</span></div><span class="muted small tl-at">${n.at}</span></a>${i === openRun && n.detail ? nodeDetail(n.detail) : ''}</li>`;
  }).join('');
  return `<aside class="g2-right">
    <div class="r-sec"><h3>成员 4</h3><ul class="r-list">${members}</ul></div>
    <a class="r-sec r-plan ${modal === 'plan' ? 'sel' : ''}"><div class="r-head"><h3>计划第 1 版 · 3 步</h3><span class="muted small">点开看每一步 ›</span></div><ol class="r-steps">${steps}</ol></a>
    <div class="r-sec r-runs-wrap"><div class="r-head"><h3>运行记录</h3><span class="muted small">这个任务</span></div></div><div class="r-runs" id="timeline"><ol class="r-list">${runs}</ol></div>
    ${profileOf ? profile(member(profileOf)) : ''}</aside>`;
}

// 运行记录就地展开：只放要紧的几项，完整的在宽的 Run 资料里
function nodeDetail(d) {
  if (d.type === 'run') return runDetail(d);
  if (d.type === 'decision') return `<dl class="run-detail"><dt>你选了</dt><dd>${esc(d.choice)}</dd><dt>依据</dt><dd>${esc(d.card)}</dd></dl>`;
  return `<div class="run-detail"><p>${esc(d.text)}</p></div>${d.link ? `<button class="btn small-btn run-more">${d.link}</button>` : ''}`;
}
function runDetail(d) {
  return `<dl class="run-detail"><dt>下发了什么</dt><dd>${esc(d.brief)}</dd><dt>执行器和模型</dt><dd>${d.exec}</dd>
    <dt>跑了 ${d.cmds.length} 条命令</dt><dd>${d.cmds.map((c) => `<code class="block">${esc(c)}</code>`).join('')}</dd>
    <dt>改了哪些文件</dt><dd>${d.files}</dd><dt>结果</dt><dd class="warn">${esc(d.result)}</dd></dl><button class="btn small-btn run-more">看完整记录</button>`;
}

// 验收依据弹框：停在「v1 → v2 改了什么」，可切到 v2 / v1 全文
function reqModal() {
  const changes = REQ_CHANGES.map((c) => `<li class="chg"><div class="chg-meta"><b>${c.item}</b><span class="muted small">${c.at} · ${esc(c.from)}</span><a class="link small">看原消息</a></div>
    ${c.del ? `<p class="del">${esc(c.del)}</p>` : ''}<p class="ins">${esc(c.ins)}</p></li>`).join('');
  return `<div class="backdrop"><section class="dialog"><div class="d-head"><b>验收依据</b><span class="muted small">对话里你说的话 · 审阅和测试以当前版本为准</span><span class="spacer"></span><button class="icon-btn" title="关闭">×</button></div>
    <div class="side-tabs"><span>v2 全文（当前）</span><span>v1 全文 · 10:02</span><span class="on">v1 → v2 改了什么 · 3 处</span></div>
    <div class="d-body"><p class="muted small">v2 在 10:07 生成：你后来补的两句话并进了验收依据。删掉的划线，新加的标绿。</p><ol class="chg-list">${changes}</ol></div></section></div>`;
}

// 计划详情：盖住任务列表和中间栏的宽面板（右栏留着：成员和运行记录还能点）
function planPanel() {
  const rows = PLAN_ROWS.map((n, i) => `<section class="pl-row"><div class="pl-top"><span class="num-big">${i + 1}</span><b class="pl-title">${esc(n.title)}</b>${pill(n.tone, n.status)}</div>
    <div class="pl-facts muted small">${n.role} · ${n.exec} · 等：${n.deps}</div><p class="pl-goal"><span class="reason-label">要干的</span>${esc(n.goal)}</p>
    ${n.reason ? `<p class="pl-reason"><span class="reason-label">${n.reasonLabel ?? '原因'}</span>${esc(n.reason)}</p>` : ''}${n.conclusion ? `<p class="pl-reason"><span class="reason-label">你的结论</span>${esc(n.conclusion)}</p>` : ''}</section>`).join('');
  return `<section class="plan-panel"><div class="d-head"><b>计划第 1 版 · 3 步 · 已确认</b><span class="muted small">共享当前分支 · 开工预检：你选了「改用共享当前分支」（飞书） · 10:03</span><span class="spacer"></span><button class="icon-btn" title="关闭">×</button></div>
    <div class="pl-body">${rows}</div></section>`;
}

function profile(m) {
  const runs = RUNS.filter((r) => r.who === m.id).map((r) => `<li class="r-run"><a><div><b>${r.step}</b><span class="small block"><span class="${r.tone === 'decide' ? 'warn' : 'muted'}">${esc(r.result)}</span><span class="muted"> · ${r.at} · ${r.took}</span></span></div><span class="chev">›</span></a></li>`).join('');
  return `<section class="profile"><div class="p-head">${avatar(m.id, m.avatar)}<div><b>${m.name}</b><span class="mstatus tone-${m.tone}">${esc(m.status)}</span></div><button class="icon-btn" title="关闭">×</button></div>
    <dl class="p-kv"><dt>在这个任务里</dt><dd>第 1 步：在项目根目录运行 tools/tree.cjs 并保持运行</dd>
      <dt>执行器</dt><dd>Codex · gpt-5.2-codex（本项目单独设置）</dd>
      <dt>在哪里干活</dt><dd class="mono">D:\\PalDock（共享当前分支）</dd>
      <dt>能做什么</dt><dd>项目里的编辑和测试命令由协调助手批；起常驻进程、推送、联网要你批</dd></dl>
    <div class="p-sec"><span class="sec-label">它拿到的说明</span><p class="clamp3">${esc(M.nodes[0].goal)}</p><a class="link small">看全文</a></div>
    <div class="p-sec"><span class="sec-label">它在这个任务里的运行</span><ul class="r-list">${runs}</ul></div>
    <div class="actions"><button class="btn">叫停它这一轮</button><button class="btn quiet" disabled>直接发消息（第二步）</button></div></section>`;
}

document.title = '任务群 v2.1';
document.body.innerHTML = `<div class="g2 ${collapsed ? 'collapsed' : ''}">${nav()}${taskList()}${middle()}${right()}${modal === 'plan' ? planPanel() : ''}</div>${modal === 'req' ? reqModal() : ''}`;
const stream = document.getElementById('stream');
const timeline = document.getElementById('timeline');
// 运行记录打开时停在最新一条；点开一条：就地展开，聊天跳到当时那一句并闪一下
if (timeline) timeline.scrollTop = timeline.scrollHeight;
const target = openRun >= 0 && document.getElementById(`s-${TIMELINE[openRun].ref}`);
if (target) {
  target.classList.add('flash');
  target.scrollIntoView({ block: 'center' });
  timeline.querySelector('.tl.open').scrollIntoView({ block: 'nearest' });
} else if (stream && P.get('top') !== '1') stream.scrollTop = stream.scrollHeight;
