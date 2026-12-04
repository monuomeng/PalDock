// 设置首页 v1（AU-07）：普通 / 高级两档；普通档最上面两块「谁替我批」「什么事还会打扰我」，改了先在下面看「保存后会这样」再保存；
// 执行器每个一张卡，「测试连接」只查命令在不在、登没登录、版本够不够，不发模型请求、不花额度。
// 静态稿，不连本地服务。「保存后会这样」的句子是拿产品里的预览函数（domain/settings-preview.ts）按这里的选项算出来贴进来的，不是编的。
const P = new URLSearchParams(location.search);
// before：改前（普通档）；preview：改了一项、预览中还没保存；saved：刚保存；confirm：选了要确认的一项；
// testing：测试连接的三种结果（正常、没登录、版本太低）；advanced：高级档；empty：没有项目、执行器都没找到
const state = P.get('state') ?? 'before';
document.documentElement.dataset.theme = P.get('theme') ?? 'light';
const empty = state === 'empty';
const advanced = state === 'advanced';
const changed = state === 'preview' || state === 'confirm';
const saved = state === 'saved';

/** 真下拉：options 是 [值, 显示的字]；note 写在下拉下面一行（不塞进窄栏）。 */
function select(label, options, current, { note = '', changedFrom = null } = {}) {
  const opts = options.map(([v, t]) => `<option value="${v}" ${v === current ? 'selected' : ''}>${esc(t)}</option>`).join('');
  return `<label class="sh-field ${changedFrom ? 'changed' : ''}"><span class="sh-label">${label}</span><select>${opts}</select>${changedFrom ? `<span class="dirty">改了：原来是「${esc(changedFrom)}」</span>` : note ? `<span class="muted small">${note}</span>` : ''}</label>`;
}

const ACCESS = [['project', '当前项目'], ['readonly', '只读'], ['full', '完全访问']];
const APPROVER = [['coordinator', '协调助手代批'], ['me', '我来批']];
const NETWORK = [['delegated', '联网安装依赖可由协调助手按任务代批'], ['off', '联网一律问我']];
const REMOTE = [['L0', '都到电脑上批，外面只发提醒'], ['L1', '低风险、中风险的能在外面批'], ['L2', '全部都能在外面批（含高风险）']];

// ---- 预览句子：settingsPreview() 按选项算出来的原文 ----
const PREVIEW = {
  saved: {
    approve: [
      '助手直接做：读项目文件、改项目文件、运行构建和测试、只读盘点项目里登记的工作目录。',
      '协调助手按授权判断，拿不准或它不在时直接问你：联网安装依赖、其他联网、在项目里大范围删除、读项目外的文件。',
      '按你的设置会问你：项目外写入。',
      '按规则总是问你：读敏感路径（凭据、密钥）、首次在沙箱外运行程序、推送远端、合并分支、改写提交历史、对外发消息、启动常驻进程或长任务。',
      '以上按开发助手说；审阅、调研助手只读，改文件一律问你；在项目页给某个角色单独设了审批严格度的，以那里为准。',
    ],
    remote: '在飞书 / Telegram 上可以批准或拒绝低风险、中风险的审批；高风险的只发提醒，到电脑上处理；碰到敏感路径（凭据、密钥之类）的一律到电脑上批。',
  },
  // 改成「我来批、联网一律问我、外面只发提醒」以后
  changed: {
    approve: [
      '助手直接做：读项目文件、改项目文件、运行构建和测试、只读盘点项目里登记的工作目录。',
      '按你的设置会问你：联网安装依赖、其他联网、在项目里大范围删除、读项目外的文件、项目外写入。',
      '按规则总是问你：读敏感路径（凭据、密钥）、首次在沙箱外运行程序、推送远端、合并分支、改写提交历史、对外发消息、启动常驻进程或长任务。',
      '以上按开发助手说；审阅、调研助手只读，改文件一律问你；在项目页给某个角色单独设了审批严格度的，以那里为准。',
    ],
    remote: '在飞书 / Telegram 上只发提醒，审批都到电脑上处理；碰到敏感路径（凭据、密钥之类）的一律到电脑上批。',
    diff: [1],
  },
  disturb: {
    off: ['要你决定的事和阻塞会提醒你；结果和进度在你没看着对话页时提醒。', '同一件事最多打断一次，没人处理的审批再提醒一次。'],
    quiet: ['免打扰到 18:00：要你决定的事、进度和阻塞先攒着，结束时给你一份摘要；审批照常按时过期。', '例外：「PalDock」、「客户回归测试集（2026 Q4，多语言长名字示例项目）」里阻塞的事项仍然立即提醒你（要你决定的事、进度不打断）。'],
  },
};

// ---- 项目（编的） ----
const PROJECTS = [
  { name: 'PalDock', path: 'D:\\PalDock', summary: saved ? '当前项目 · 我来批 · 联网一律问我 · 都到电脑上批' : '当前项目 · 协调助手代批 · 联网可代批 · 外面能批低、中风险', open: true },
  { name: '客户回归测试集（2026 Q4，多语言长名字示例项目）', path: 'D:\\work\\clients\\示例客户\\regression-2026q4-multilingual\\packages\\runner\\fixtures-and-reports', summary: '只读 · 我来批 · 联网一律问我 · 都到电脑上批' },
  { name: 'invoice-ocr', path: 'D:\\work\\invoice-ocr', summary: '当前项目 · 协调助手代批 · 联网一律问我 · 都到电脑上批', note: '刚添加，还没有任务' },
];

function previewBox(p, diff = []) {
  const li = (t, i) => `<li class="${diff.includes(i) ? 'diff' : ''}">${esc(t)}</li>`;
  const title = changed ? '改了以后会变成这样（和现在不一样的标了出来，点「保存」才生效）' : saved ? '已保存，现在是这样' : '现在是这样';
  return `<div class="sh-preview ${changed ? 'pending' : ''}"><b class="small">${title}</b><ul>${p.approve.map(li).join('')}<li class="${changed ? 'diff' : ''}">${esc(p.remote)}</li></ul></div>`;
}

function projectEditor() {
  const p = changed || saved ? PREVIEW.changed : PREVIEW.saved;
  const now = changed || saved;
  return `<div class="sh-editor">
    <div class="sh-fields">
      ${select('助手能动哪些文件', ACCESS, state === 'confirm' ? 'full' : 'project', state === 'confirm' ? { changedFrom: '当前项目' } : { note: '在项目外读写要另外批' })}
      ${select('需要批准时', APPROVER, now ? 'me' : 'coordinator', changed ? { changedFrom: '协调助手代批' } : { note: '选「协调助手代批」时，它拿不准还是问你' })}
      ${select('联网', NETWORK, now ? 'off' : 'delegated', changed ? { changedFrom: '联网安装依赖可由协调助手按任务代批' } : { note: '装依赖以外的联网，协调助手也会先问你' })}
      ${select('在飞书 / Telegram 上能批到哪一级', REMOTE, now ? 'L0' : 'L1', changed ? { changedFrom: '低风险、中风险的能在外面批' } : { note: '碰到凭据、密钥的一律到电脑上批' })}
    </div>
    ${previewBox(p, changed ? PREVIEW.changed.diff : [])}
    <div class="row-foot">${changed ? '<span class="dirty">改了 3 处，还没保存</span>' : saved ? '<span class="saved-line">✓ 已保存 · 10:42 · 正在跑的任务从下一次要批准时起按新的走</span>' : '<span class="muted small">12/02 你改过 · 项目页的「授权」是同一份设置，哪边改都一样</span>'}<span class="spacer"></span><button class="btn" ${changed ? '' : 'disabled'}>还原</button><button class="btn primary" ${changed ? '' : 'disabled'}>保存</button></div>
  </div>`;
}

function approveBlock() {
  if (empty) {
    return `<section class="s-card sh-block" id="approve"><div class="sh-head"><h2>谁替我批</h2><span class="muted">按项目选：助手能动哪些文件、要批准时谁来批</span></div>
      <div class="sh-empty"><p><b>还没有项目</b></p><p class="muted">项目就是助手们干活的地方。添加以后，在这里给每个项目选谁替你批。个人空间只读不改，不用设：它读敏感文件时一律问你。</p><button class="btn primary">添加项目</button></div></section>`;
  }
  const rows = PROJECTS.map((pr) => {
    const head = `<div class="sh-proj-head"><div class="sh-proj-name"><b>${esc(pr.name)}</b>${pr.note ? `<span class="muted small">${pr.note}</span>` : ''}</div>${pr.open ? '' : '<button class="btn small-btn">改</button>'}</div>
      <div class="sh-path muted small">${esc(pr.path)}</div><div class="sh-summary">${esc(pr.summary)}</div>`;
    return `<div class="sh-proj ${pr.open ? 'open' : ''}">${head}${pr.open ? projectEditor() : ''}</div>`;
  }).join('');
  const personal = `<div class="sh-proj"><div class="sh-proj-head"><div class="sh-proj-name"><b>个人空间</b><span class="muted small">不是代码项目</span></div></div><div class="sh-summary muted">只读不改，不用设：读敏感文件时一律问你。</div></div>`;
  return `<section class="s-card sh-block" id="approve"><div class="sh-head"><h2>谁替我批</h2><span class="muted">按项目选：助手能动哪些文件、要批准时谁来批、在手机上能批到哪一级</span></div>${rows}${personal}</section>`;
}

function disturbBlock() {
  const quiet = !empty;
  const preset = (id, title, text, on) => `<label class="sh-preset ${on ? 'on' : ''}"><input type="radio" name="dnd" ${on ? 'checked' : ''}><span><b>${title}</b><span class="muted small">${text}</span></span></label>`;
  const lines = (quiet ? PREVIEW.disturb.quiet : PREVIEW.disturb.off).map((t) => `<li>${esc(t)}</li>`).join('');
  return `<section class="s-card sh-block" id="disturb"><div class="sh-head"><h2>什么事还会打扰我</h2><span class="muted">${quiet ? '现在：免打扰到 18:00，两个项目除外' : '现在：正常提醒'}</span></div>
    <div class="sh-presets">
      ${preset('normal', '正常提醒', '要你决定的事和阻塞立刻提醒；结果和进度在你没看着时提醒', !quiet)}
      ${preset('quiet', '安静工作，但紧急事项仍提醒我', '先攒着、结束时给你摘要；下面选的项目里卡住了仍立刻提醒', quiet)}
      ${preset('silent', '完全静音', '什么都不打断，结束时给你摘要', false)}
    </div>
    ${quiet ? `<div class="sh-fields two">
      ${select('到什么时候', [['1h', '1 小时'], ['2h', '2 小时'], ['today', '到今天 18:00'], ['tomorrow', '到明天 9:30']], 'today')}
      <div class="sh-field"><span class="sh-label">这些项目卡住了仍提醒我</span><div class="sh-chips"><span class="chip on">PalDock ×</span><span class="chip on" title="客户回归测试集（2026 Q4，多语言长名字示例项目）">客户回归测试集（2026 Q4，多语言长名字示例项目）×</span><select class="sh-add"><option>添加项目…</option><option>invoice-ocr</option></select></div></div>
    </div>` : ''}
    <div class="sh-preview"><b class="small">${quiet ? '这段时间会这样' : '现在是这样'}</b><ul>${lines}</ul></div>
    <p class="muted small">「卡住」指等你处理才能往下走的事（审批没人批、步骤交给你决定）。没选项目时，安静工作和完全静音一样。也可以在图标栏最下面的免打扰、桌宠右键、飞书发 /dnd 里开关。</p></section>`;
}

function executorCard(e) {
  const rows = e.rows.map(([k, v, tone]) => `<div class="sh-kv"><span class="muted">${k}</span><span class="${tone ? `tone-${tone}` : ''}">${esc(v)}</span></div>`).join('');
  return `<div class="sh-exe"><div class="sh-exe-head"><b>${e.name}</b>${pill(e.tone, e.status)}<span class="spacer"></span>${e.testing ? '<span class="muted small"><span class="spinner"></span>正在测试…</span>' : `<button class="btn small-btn">测试连接</button>`}</div>${rows}${e.extra ?? ''}</div>`;
}

function executorBlock() {
  const list = empty
    ? [
        { name: 'Codex', tone: 'decide', status: '没找到', rows: [['程序', '没找到 Codex。装好后点「测试连接」', 'decide'], ['上次找', '10:02（不会每次打开设置都重新找）']] },
        { name: 'Claude Code', tone: 'decide', status: '没找到', rows: [['程序', '没找到 Claude Code。装好后点「测试连接」', 'decide'], ['上次找', '10:02'], ['影响', '协调助手、开发助手、审阅助手现在都用不了；装好其中一个就能开始']] },
      ]
    : state === 'testing'
      ? [
          { name: 'Codex', tone: 'ok', status: '正常', rows: [['程序', 'C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd（在系统路径里找到）', 'ok'], ['登录', '已登录（ChatGPT 账号方式）', 'ok'], ['版本', '0.171.0，够用（至少要 0.166.0）', 'ok'], ['测完', '10:41 · 用了 1.2 秒 · 没发模型请求，没花额度']] },
          { name: 'Claude Code', tone: 'decide', status: '没登录', rows: [['程序', 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd（在系统路径里找到）', 'ok'], ['登录', '没登录。怎么办：打开终端运行一次 Claude Code 按提示登录，回来再点「测试连接」', 'decide'], ['版本', '2.1.325，够用', 'ok'], ['影响', '用它的协调助手、审阅助手现在开不了工；已经在跑的不受影响'], ['测完', '10:41 · 用了 0.8 秒 · 没发模型请求，没花额度']] },
          { name: 'Codex（另一台装法：桌面版自带）', tone: 'decide', status: '版本太低', rows: [['程序', 'C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\resources\\codex.exe', 'ok'], ['登录', '已登录（ChatGPT 账号方式）', 'ok'], ['版本', '0.152.0，太低：至少要 0.166.0。更低的版本 PalDock 没测过，不会用它开工', 'decide'], ['怎么办', '更新 Codex 桌面版，或在终端里更新命令行版；更新后点「测试连接」'], ['测完', '10:41 · 用了 0.6 秒 · 没发模型请求，没花额度']] },
        ]
      : [
          { name: 'Codex', tone: 'ok', status: '正常', rows: [['程序', 'C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd（在系统路径里找到）'], ['登录', '已登录（ChatGPT 账号方式）'], ['版本', '0.171.0'], ['上次测', '10:01']] },
          { name: 'Claude Code', tone: 'ok', status: '正常', rows: [['程序', 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd（在系统路径里找到）'], ['登录', '已登录（订阅账号方式）'], ['版本', '2.1.325'], ['上次测', '10:01']] },
        ];
  const EXE = [['codex', 'Codex'], ['claude', 'Claude Code']];
  const MODEL = [['', '执行器默认'], ['pick', '从读到的模型里选…'], ['manual', '手动填写…']];
  const roles = [['协调助手', 'claude'], ['开发助手', 'codex'], ['测试助手', 'codex'], ['审阅助手', 'claude'], ['调研助手', 'claude']];
  const roleTable = empty ? '' : `<div class="sh-roles"><b class="small">每个助手默认用哪个</b>${roles.map(([r, e]) => `<div class="sh-role"><span>${r}</span>${select(`${r}的执行器`, EXE, e)}${select(`${r}的模型`, MODEL, '')}</div>`).join('')}<p class="muted small">模型列表：Codex 读到 6 个、Claude Code 读到 4 个（10:01）。项目页「助手」里可以按项目另外改。</p></div>`;
  return `<section class="s-card sh-block" id="executors"><div class="sh-head"><h2>执行器</h2><span class="muted">「测试连接」只查程序在不在、登没登录、版本够不够；不发模型请求，不花额度</span></div>${list.map(executorCard).join('')}${roleTable}</section>`;
}

function shortBlocks() {
  return `<section class="s-card sh-block" id="channels"><div class="sh-head"><h2>外部渠道</h2><span class="muted">飞书已连上 · Telegram 没设</span></div><p class="muted small">凭据存在系统凭据库，不显示、不写日志。配对、已绑定的账号、群聊白名单都在这一块（和现在一样，这一稿不改）。</p><button class="btn small-btn">展开</button></section>
    <section class="s-card sh-block" id="pet"><div class="sh-head"><h2>桌宠和启动</h2><span class="muted">开机自启 · 关窗口时留在托盘 · 桌宠开着</span></div><button class="btn small-btn">展开</button></section>
`;
}

// 高级档：每类操作现在怎么走（按项目看，由普通档的几个选择算出来，只读）
const OPS = [
  ['读项目文件', 'allow'], ['改项目文件', 'allow'], ['运行构建和测试', 'allow'], ['只读盘点项目里登记的工作目录', 'allow'],
  ['联网安装依赖', 'coordinator'], ['其他联网', 'coordinator'], ['在项目里大范围删除', 'coordinator'], ['读项目外的文件', 'coordinator'],
  ['项目外写入', 'user'],
  ['读敏感路径（凭据、密钥）', 'fixed'], ['首次在沙箱外运行程序', 'fixed'], ['推送远端', 'fixed'], ['合并分支', 'fixed'], ['改写提交历史', 'fixed'], ['对外发消息', 'fixed'], ['启动常驻进程或长任务', 'fixed'],
];
const ROUTE = {
  allow: ['ok', '助手直接做', ''],
  coordinator: ['run', '协调助手判断', '拿不准或它不在时直接问你'],
  user: ['decide', '问你', '按你的项目设置；改成「完全访问」后交给协调助手判断'],
  fixed: ['decide', '总是问你', '规则定的，项目设置改不了'],
};
function opsBlock() {
  const rows = OPS.map(([op, r]) => {
    const [tone, text, why] = ROUTE[r];
    return `<div class="sh-op"><span>${op}</span>${pill(tone, text)}${why ? `<span class="muted small sh-op-why">${why}</span>` : ''}</div>`;
  }).join('');
  return `<section class="s-card sh-block" id="ops"><div class="sh-head"><h2>每类操作现在怎么走</h2><span class="muted">由「谁替我批」的选择算出来，这里只看不改</span></div>
    ${select('看哪个项目', [['p', 'PalDock'], ['r', '客户回归测试集（2026 Q4，多语言长名字示例项目）'], ['i', 'invoice-ocr']], 'p')}
    <div class="sh-ops">${rows}</div>
    <p class="muted small">以上按开发助手说；审阅、调研助手只读，改文件一律问你；在项目页给某个助手单独设了审批严格度的，以那里为准。</p></section>`;
}

function advancedBlocks() {
  return `${opsBlock()}${shortBlocks()}<section class="s-card sh-block" id="external"><div class="sh-head"><h2>对外接口</h2><span class="muted">让别的程序（比如另一个桌面助手）经 PalDock 查任务、发话</span></div>
      <div class="sh-kv"><span class="muted">令牌</span><span>2 个：「家里的笔记本」能看 PalDock、invoice-ocr；「Claude Desktop」只能看 PalDock</span></div><button class="btn small-btn">生成新令牌</button><button class="btn small-btn quiet">看配置模板</button></section>
    <section class="s-card sh-block reserved" id="mcp"><div class="sh-head"><h2>外部 MCP</h2><span class="muted">给助手接别的工具</span></div><p class="muted">还不能用。</p></section>
    <section class="s-card sh-block" id="prepare"><div class="sh-head"><h2>独立工作目录的准备命令</h2><span class="muted">按项目设，在项目页「其他设置」里改</span></div>
      <div class="sh-kv"><span class="muted">PalDock</span><span><code>pnpm install --frozen-lockfile</code> · <a class="link">去改</a></span></div>
      <div class="sh-kv"><span class="muted">客户回归测试集（2026 Q4，多语言长名字示例项目）</span><span>没设 · <a class="link">去设</a></span></div>
      <div class="sh-kv"><span class="muted">invoice-ocr</span><span>没设 · <a class="link">去设</a></span></div></section>
    <section class="s-card sh-block" id="diag"><div class="sh-head"><h2>诊断</h2><span class="muted">出了问题时给我看的东西</span></div>
      <div class="sh-kv"><span class="muted">日志</span><span>D:\\software\\PalDockData\\log · 保留 14 天 · <a class="link">在文件夹中显示</a></span></div>
      <div class="sh-kv"><span class="muted">数据目录</span><span>D:\\software\\PalDockData · 数据库第 66 版 · 升级前自动备份 2 份 · <a class="link">在文件夹中显示</a></span></div>
      <div class="sh-kv"><span class="muted">本地服务</span><span class="tone-ok">在运行 · 10:00 启动 · 没有被打断的运行</span></div></section>
    <section class="s-card sh-block" id="about"><div class="sh-head"><h2>关于</h2><span class="muted">PalDock 0.4.0 · 数据库第 66 版</span></div></section>`;
}

function confirmDialog() {
  return `<div class="backdrop"><section class="dialog"><div class="d-head"><b>确定给「PalDock」开「完全访问」吗？</b><span class="spacer"></span><button class="icon-btn" title="关闭">×</button></div>
    <div class="d-body"><p>「完全访问」放宽的是执行器本身的访问边界：助手在项目外也能读写，项目外写入也可以由协调助手代批（推送、合并仍然问你）。</p><p class="muted small">点了只是选上，还要在下面点「保存」才生效；保存前「保存后会这样」会写出变化。</p></div>
    <div class="d-foot"><span class="spacer"></span><button class="btn quiet">不改</button><button class="btn primary">选上「完全访问」</button></div></section></div>`;
}

const ANCHORS = advanced ? [['ops', '每类操作'], ['channels', '外部渠道'], ['pet', '桌宠和启动'], ['external', '对外接口'], ['mcp', '外部 MCP'], ['prepare', '准备命令'], ['diag', '诊断'], ['about', '关于']] : [['approve', '谁替我批'], ['disturb', '什么事还会打扰我'], ['executors', '执行器']];
const topBar = `<div class="sp-top sh-top"><div><h1>常用设置</h1></div><div class="seg" role="tablist"><button class="${advanced ? '' : 'on'}">普通</button><button class="${advanced ? 'on' : ''}">高级</button></div>
  <nav class="sh-anchors">${ANCHORS.map(([id, t], i) => `<a class="${i === 0 ? 'on' : ''}" href="#${id}">${t}</a>`).join('')}</nav></div>`;
const body = advanced ? advancedBlocks() : `${approveBlock()}${disturbBlock()}${executorBlock()}<p class="muted small sh-more">外部渠道、桌宠和启动、对外接口、诊断这些在「高级」里。</p>`;
document.title = '设置首页 v1';
document.body.innerHTML = `<div class="sp">${nav('settings', empty ? 0 : 2)}<nav class="sp-anchors"><h2>设置</h2><a class="on">常用设置</a><a>系统提示词</a></nav><section class="sp-main">${topBar}${body}</section></div>${state === 'confirm' ? confirmDialog() : ''}`;
// 测试连接那一张直接看到执行器那一块
if (state === 'testing') document.getElementById('executors').scrollIntoView();
