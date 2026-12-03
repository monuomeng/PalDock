// 对话页界面稿 v2：图标栏｜对话列表（顶上切项目，可收起）｜中间发言流（和任务群同一套气泡和卡片，输入框固定在底部）｜右栏「这个对话里的任务」（新加的建议）。
// 只是静态稿，不连本地服务；气泡、卡片、项目数据、添加项目的三种方式都在 shell.js，和任务群、项目页共用。
const P = new URLSearchParams(location.search);
const state = P.get('state') ?? 'long'; // long：长内容；empty：项目里还没有对话；none：还没有项目
const collapsed = P.get('collapsed') === '1';
const switchOpen = P.get('switch') === '1';
const atTop = P.get('top') === '1';
const pendingPlan = P.get('plan') === '1'; // 你回答完 Q2，协调助手提了计划、等你确认 // 发言流停在最上面（看计划卡、开工预检卡）
document.documentElement.dataset.theme = P.get('theme') ?? 'light';
const M = window.MOCK;

const SCOPE = { now: ['now', '这一轮做'], later: ['later', '这一轮做，排在页面之后'], reserved: ['reserved', '预留，还不能用'] };
const scopeTag = ([cls, text]) => `<span class="scope scope-${cls}">${text}</span>`;
const current = { long: PROJ.paldock, empty: PROJ.fresh, none: null }[state];

// ---- 数据：一个对话里交代了三件事，拆成三个任务 ----
const CHATS = [
  { title: '让 tools/tree.cjs 一直运行；飞书回执改成一张卡；实测切页卡顿', at: '10:18', wait: true, current: true },
  { title: '打包前把 0.4.0 的变更记录整理一下，按模块分组，每条带上对应的提交', at: '09:40', from: 'Telegram', wait: true },
  { title: '现在 Codex 的模型列表是从哪里读的？为什么项目页打开要等很久', at: '昨天' },
  { title: '周五前把 2026 Q4 回归测试跑一遍，失败的按模块列出来，附上第一次失败的日志位置', at: '11/30', from: '飞书' },
  { title: '桌宠点不动', at: '11/29' },
  { title: '打包 0.3.8', at: '11/26' },
];
const TASKS = [
  { title: '让 tools/tree.cjs 一直运行（关了任务进程也得在），交回目录树截图和日志位置', tone: 'decide', label: '等你：1 个审批、1 个卡住', meta: '1 分钟前 · 开发助手等你审批' },
  { title: '飞书回执改成一张卡、就地更新：已用多久、最近在做什么、能叫停', tone: 'decide', ...(pendingPlan ? { label: '计划等你确认', meta: '10:21 · 协调助手提了 3 步' } : { label: '开工前等你回答 1 个问题', meta: '10:18 · 协调助手等你回答 Q2' }) },
  { title: '实测项目页和设置页从点到出来要多久（各 5 次取中位数）', tone: 'run', label: '进行中', meta: '测试助手在量第 3 次' },
];
const ASK = `飞书回执卡开工前有两件事要你定：
Q1 任务结束以后，回执卡保留原样还是收成一行结论？建议收成一行，免得聊天记录里堆一排卡。
Q2 回执卡的模板 apps/channels/feishu/receipt-card.json 你本地改过、还没提交。先提交再开工，还是这个任务改用共享当前分支？建议先提交：你的改动会进任务分支，回头好对比。`;
const CMD = "Start-Process -FilePath node -ArgumentList 'tools/tree.cjs','--watch','--depth','3' `\n  -WorkingDirectory 'D:\\PalDock' -WindowStyle Hidden `\n  -RedirectStandardOutput 'D:\\PalDock\\.paldock\\logs\\tree.log'";
const T1 = '让 tools/tree.cjs 一直运行';
const STREAM = [
  { who: 'you', time: '09:58', text: '三件事：\n1. 用 node 运行 tools/tree.cjs，让它一直运行，把打印出来的目录树截图发给我（至少到第三层），日志放哪写清楚。tools/tree.cjs 我昨天写的，还没提交。\n2. 飞书上的回执现在每一步都发一条新消息，太吵了。改成一张卡，就地更新：已用多久、最近在做什么、能叫停。\n3. 切页面卡顿那个，在我电脑上量一下项目页和设置页从点到出来要多久，各量 5 次取中位数，别凭感觉。' },
  { who: 'coord', time: '09:58', text: '收到，拆成三个任务。第 1 个要先看 tools/tree.cjs 在不在仓库里；第 3 个不依赖别的，先开工；第 2 个开工前有两件事要问你，问题放在下面。' },
  { card: 'plan', version: 1, task: T1, time: '10:02', steps: [['开发助手', '在项目根目录运行 tools/tree.cjs 并保持运行']], done: '你确认了 · 10:03' },
  { card: 'precheck', task: T1, time: '10:02', done: '你选了「这个任务改用共享当前分支」（在飞书上） · 10:03' },
  { card: 'plan', version: 1, task: '实测切页卡顿', time: '10:03', steps: [['测试助手', '量 5 次']], done: '你确认了 · 10:04 · 测试助手在量' },
  { who: 'coord', time: '10:04', text: ASK },
  { who: 'you', time: '10:05', from: '飞书', text: '要一直运行，关了任务也得在。' },
  { who: 'coord', time: '10:06', text: '记进第 1 个任务的验收依据了（v2）：「一直运行」= 关掉任务以后进程还在，你能在任务管理器里看到它。' },
  { who: 'you', time: '10:10', text: 'Q1 收成一行。' },
  { card: 'approval', who: 'devA', step: `${T1} · 第 1 步`, title: '开发助手要运行一条命令', text: '在后台启动 node 进程运行 tools/tree.cjs，任务结束后它还在；输出写到 .paldock\\logs\\tree.log。以后你可以在项目页的「常驻进程」里停掉它。', cmd: CMD, buttons: ['允许', '拒绝'], time: '10:16' },
  { card: 'receipt', who: '协调助手', took: '1 分 40 秒', doing: '看测试助手交回的第 3 次测量（项目页 2.8 秒）' },
];
const PLAN_ASKED = [
  { who: 'you', time: '10:20', text: 'Q2 先提交，我这就提交。' },
  { who: 'coord', time: '10:21', text: '看到你的提交了（模板改动在里面）。两个问题都定了，飞书回执卡的计划在下面，确认后开工。' },
  { card: 'plan', version: 1, task: '飞书回执改成一张卡', time: '10:21', steps: [
    ['开发助手', '把「每一步发一条新消息」改成一张卡就地更新：已用多久、最近在做什么、叫停按钮；任务结束后卡片收成一行结论（你 Q1 选的）。Telegram 那边同样改。'],
    ['测试助手', '在飞书测试群里跑一个 3 步的小任务：卡片从头到尾只有一张、每一步都更新、叫停能用、结束后收成一行；Telegram 照样走一遍。'],
    ['审阅助手', '对照你 09:58 的原话和 Q1、Q2 的回答审改动，写明每条达成没有。'],
  ] },
];
if (pendingPlan) STREAM.splice(STREAM.length - 1, 1, ...PLAN_ASKED);

// ---- 左栏：切项目 + 对话列表（可收起） ----
function projectSwitch() {
  const total = (p) => (p.waitChats ? `<span class="cnt">${p.waitChats} 个对话等你</span>` : '<span class="muted small">没有等你的</span>');
  const menu = switchOpen
    ? `<ul class="switch-menu">${Object.values(PROJ).map((p) => `<li class="${p === current ? 'on' : ''}"><span class="sw-name">${p.personal ? '<span class="dir-mark">个人</span>' : ''}${esc(p.name)}</span>${total(p)}</li>`).join('')}<li class="sep"></li><li class="muted">＋ 添加项目（在项目页的项目目录里）</li></ul>`
    : '';
  const others = Object.values(PROJ).filter((p) => p !== current && p.waitChats).reduce((n, p) => n + p.waitChats, 0);
  return `<div class="switch-wrap"><button class="cv-switch ${switchOpen ? 'open' : ''}"><span class="sw-name">${esc(current.name)}</span><span class="caret">▾</span></button>
    ${others ? `<span class="muted small sw-other">别的项目还有 ${others} 个对话在等你</span>` : ''}${menu}</div>`;
}

function chatList() {
  if (!current) return `<section class="g2-list"><div class="list-head"><h2>对话</h2><span class="spacer"></span>${scopeTag(SCOPE.now)}</div>${addWays()}</section>`;
  if (collapsed) {
    const order = [...CHATS].sort((a, b) => Number(!!b.wait) - Number(!!a.wait));
    const dots = order.map((c) => `<span class="rail-task ${c.current ? 'sel' : ''} ${c.wait ? 'tone-decide' : ''}" title="${esc(c.title)}"><i class="dot"></i></span>`).join('');
    return `<section class="g2-list rail"><button class="icon-btn" title="展开对话列表">»</button><span class="rail-count">${CHATS.length}</span>${dots}</section>`;
  }
  const head = `<div class="list-head"><h2>对话</h2>${scopeTag(SCOPE.now)}<span class="spacer"></span><button class="btn small-btn">新对话</button><button class="icon-btn" title="收起对话列表，中间变宽">«</button></div>`;
  const rows =
    state === 'empty'
      ? '<div class="empty-box small"><p><b>这个项目还没有对话</b></p><p class="muted">在旁边的输入框里说要做什么，就开始第一个对话。</p></div>'
      : `<div class="list-scroll">${CHATS.map((c) => `<a class="cv-row ${c.current ? 'sel' : ''}"><span class="cv-title">${esc(c.title)}</span><span class="cv-meta"><span class="muted">${c.at}</span>${c.from ? `<span class="from-tag">来自${c.from}</span>` : ''}${c.wait ? '<span class="wait-dot" title="有事等你"></span>' : ''}</span></a>`).join('')}</div>`;
  return `<section class="g2-list">${head}${projectSwitch()}${rows}</section>`;
}

// ---- 中间：一行对话标题、发言流、输入框（固定在底部） ----
function composer() {
  const replying = state === 'long' && !pendingPlan ? `<div class="reply-to"><span>正在回复 <b>Q2</b>「先提交还是改用共享当前分支」</span><a class="link">取消</a></div>` : '';
  return `<footer class="g2-composer">${replying}<div class="g2-input"><span class="muted">跟协调助手说要做什么…（Enter 发送，Shift+Enter 换行）</span></div>
    <div class="composer-foot"><span class="muted small">你不在电脑前时，等你的事会发到飞书；在飞书里回的话也落在这个对话里。</span>${scopeTag(SCOPE.now)}<span class="spacer"></span><button class="btn primary">发送</button></div></footer>`;
}
function middle() {
  if (!current) return `<section class="g2-mid">${noProject()}</section>`;
  if (state === 'empty')
    return `<section class="g2-mid"><div class="g2-stream"><div class="empty-box mid-empty"><p><b>跟协调助手说要做什么</b></p><p class="muted">它会先问清楚，再拆成任务、派给开发、测试、审阅这些助手。计划、审批和要你决定的事都作为卡片出现在对话里；每个任务另有自己的任务群。</p></div></div>${composer()}</section>`;
  const head = `<header class="g2-head cv-head"><h1 class="g2-title">${esc(CHATS[0].title)}</h1><div class="tags"><span class="tag">PalDock 项目</span><span class="muted small">3 个任务 · 开始于 09:58 · 在桌面发起</span></div></header>`;
  return `<section class="g2-mid">${head}<div class="g2-stream" id="stream">${STREAM.map(speech).join('')}</div>${composer()}</section>`;
}

// ---- 右栏：这个对话里的任务（新加的建议，可收起） ----
function right() {
  if (state !== 'long') return '';
  const rows = TASKS.map((t) => `<a class="task-row"><span class="task-title">${esc(t.title)}</span><span class="task-sub">${pill(t.tone, t.label)}<span class="muted">${esc(t.meta)}</span></span></a>`).join('');
  return `<aside class="g2-right"><div class="r-sec"><div class="r-head"><h3>这个对话里的任务 3</h3><button class="icon-btn" title="收起这一栏">»</button></div>
    <p class="muted small r-note">${scopeTag(SCOPE.now)} 这一栏是新加的建议，你可以说不要。点一行进那个任务的任务群。</p></div><div class="r-tasks">${rows}</div></aside>`;
}

document.title = '对话 v2';
document.body.innerHTML = `<div class="g2 cv ${collapsed ? 'collapsed' : ''} ${state === 'long' ? '' : 'no-right'}">${nav('chat', current ? 2 : 0)}${chatList()}${middle()}${right()}</div>`;
const stream = document.getElementById('stream');
if (stream && !atTop) stream.scrollTop = stream.scrollHeight;
