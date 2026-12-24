// 管理窗口的示例数据和预览服务（scripts/p4/ui-preview.mjs 截图、scripts/ux/big-render.mjs 量大数据重绘共用）：
// 不启动 Electron 和本地服务，用固定的示例数据替代 preload 桥。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coordinatorInstructions, roleInstructions, withProfile, withRolePrompt } from '../../packages/application/dist/prompts.js';
import { settingsPreview } from '../../packages/domain/dist/settings-preview.js';
import { dayText, whenText } from '../../packages/domain/dist/index.js';

const root = resolve(fileURLToPath(import.meta.url), '../../../apps/desktop/static');
const now = Date.parse('2026-11-26T10:20:00Z');
export const at = (min) => new Date(now - min * 60_000).toISOString();

const ws = (id, name, rootPath = `D:\\${name}`, kind = 'project') => ({ id, name, rootPath, kind, remoteApprovalLevel: 'L1', prepareCommand: null, autoPolicy: {}, workspaceMode: 'current', pausedReason: null, resumedAt: null, version: 1 });
// 第一个项目用一条较长的路径：核对项目页下拉框旁的路径会不会溢出
// 个人空间（AU-16）：内置，老用户升级时排在最后加的位置
const personal = ws('wp', '个人空间', 'D:\\PalDockData\\personal', 'personal');
const workspaces = [ws('w1', 'PalDock', 'D:\\projects\\demo\\demo01\\packages\\desktop-shell'), ws('w2', '博客'), personal];
const session = (sessionId, workspaceId, title, min, extra = {}) => ({ sessionId, taskId: `t-${sessionId}`, subtaskId: `st-${sessionId}`, workspaceId, title, createdAt: at(min), lane: 'chat', pinnedAt: null, archivedAt: null, titleSource: 'user', ...extra });
const sessions = [session('s1', 'w1', 'P4 开发', 30), session('s2', 'w1', '路线图整理', 90), session('s3', 'w1', '飞书 · 单聊', 200), session('s4', 'w2', '文章排版', 1500)];
// 会话管理（2026-11-30）：默认会话、置顶的、归档的、以前给飞书单独建的
const moreSessions = [
  session('s0', 'w1', '默认会话', 3000, { titleSource: 'default' }),
  session('s5', 'w1', '发布清单', 600, { pinnedAt: at(20) }),
  session('s6', 'w1', '旧的打包讨论', 2000, { archivedAt: at(300) }),
  session('s7', 'w1', '飞书 · 飞书用户 …9e563a', 2500),
];
const ROLE_NAME = { developer: '开发助手', tester: '测试助手', reviewer: '审阅助手', coordinator: '协调助手' };
const msg = (id, role, body, min, channel = null) => ({ id, sessionId: 's1', runId: null, role, body, channel, createdAt: at(min) });
const node = (position, title, role, status) => ({
  node: { planId: 'p1', position, key: `n${position}`, role, title, goal: title, paths: [], dependsOn: position > 1 ? ['n1'] : [], checkCommand: null, executor: null },
  subtask: { id: `sub${position}`, taskId: 'task1', role, goal: title, status, statusReason: null, reworkCount: 0, worktreePath: null, branch: null, baseCommit: null, version: 1, createdAt: at(14), updatedAt: at(5) },
  actions: null, gate: null, merge: null, executor: role === 'developer' ? 'claude' : 'codex', model: role === 'developer' ? 'demo-large' : null, roleName: ROLE_NAME[role] ?? role, runs: [],
});
const plan = {
  plan: { id: 'p1', taskId: 'task1', revision: 1, status: 'confirmed', proposedByRunId: null, decisionNote: null, version: 2, createdAt: at(14), decidedAt: at(13), escalatedAt: null, decidedVia: 'desktop', autoConfirmAt: null },
  nodes: [node(1, '改样式与组件', 'developer', 'succeeded'), node(2, '截图对比', 'tester', 'waiting_approval')],
  actions: { confirm: false, reject: false, edit: false },
  confirmedRevision: 1,
  taskStatus: 'waiting_approval',
  adds: [],
  readOnlyPlan: false,
};
// 对话页右栏「这个对话的任务」：已完成、已取消（计划仍是「已确认」）、等你确认的计划各一条（2026-11-30 实测已取消的还显示「已确认」）
const sidePlan = (taskId, title, planStatus, taskStatus, statuses, min) => ({
  plan: { ...plan.plan, id: `p-${taskId}`, taskId, status: planStatus, createdAt: at(min), decidedAt: planStatus === 'proposed' ? null : at(min) },
  nodes: statuses.map((status, i) => {
    const n = node(i + 1, i === 0 ? title : `${title}（${i + 1}）`, 'developer', status);
    return status ? n : { ...n, subtask: null };
  }),
  actions: { confirm: planStatus === 'proposed', reject: planStatus === 'proposed', edit: planStatus === 'proposed' },
  confirmedRevision: planStatus === 'proposed' ? null : 1,
  taskStatus,
  adds: [],
  readOnlyPlan: false,
});
// AU-00 开工预检：一次列多个问题，含一条很长的路径；四个选项（重新检查 / 照常开工 / 改用共享 / 退回）
const preflightIssues = [
  { path: 'tools/tree.cjs', problem: 'untracked' },
  { path: 'packages/desktop-shell/src/renderer/views/settings/agents/model-picker/__fixtures__/codex-model-list-with-very-long-names.json', problem: 'uncommitted' },
  { path: 'private', problem: 'ignored' },
  { path: '文档/需求说明（第二版）.md', problem: 'untracked' },
];
const preflight = (planId, extra = {}) => ({ planId, status: 'issues', issues: preflightIssues, choice: null, chosenVia: null, checkedAt: at(2), ...extra });
const newPlan = (() => {
  const p = { ...sidePlan('task-new', '补贪吃蛇的说明截图', 'proposed', 'draft', [null, null], 2), preflight: preflight('p-task-new'), canShare: true, sharedOverride: false, adds: [{ role: 'tester', name: '测试助手', removedByYou: false }] };
  const [first, second] = p.nodes;
  const tester = { ...second, node: { ...second.node, role: 'tester', title: '对照说明截图验收' }, executor: 'codex', model: null, roleName: ROLE_NAME.tester };
  return { ...p, nodes: [first, tester] };
})();
const sidePlans = [
  sidePlan('task-doc', '编写项目说明与游戏设计文档', 'confirmed', 'succeeded', ['succeeded', 'succeeded'], 300),
  sidePlan('task-game', '确定游戏方案和视觉设计', 'confirmed', 'cancelled', ['succeeded', 'cancelled', 'cancelled', 'cancelled', 'cancelled'], 240),
  sidePlan('task-slug', '安装 lodash 并实现 slugify 和单测', 'confirmed', 'cancelled', ['cancelled', 'cancelled'], 200),
  // AU-22：第 2 步是测试助手，这个项目还没有，确认后会加上
  newPlan,
];
// P4-15 / P4-16：等你决定的审批（第一屏说明）和团队动态
const launch = {
  id: 'appr_snake2', runId: 'r2', kind: 'command', riskLevel: 'medium', summary: '运行：dist\\snake.exe --hidden-desktop --selftest --upload-report', detail: '"D:\\PalDock\\dist\\snake.exe" --hidden-desktop --selftest --upload-report https://example.invalid/r',
  cwd: 'D:\\PalDock', status: 'pending', requestedAt: at(3), expiresAt: at(-27), decidedVia: null, escalatedAt: null, access: null, sensitive: 0, groupId: 'g1', routedTo: null, questionId: null,
  grantOp: 'launch_outside_sandbox', fingerprint: 'fp2', decisionNote: null, decidedAt: null, version: 1,
  purpose: '为了：截图对比。测试助手要首次在沙箱外运行程序（snake.exe）。\n为什么现在问你：第一次在沙箱外运行这个程序，按规则要你决定。\n和上次比：和你批过的「首次在沙箱外运行程序：snake.exe」不同：新增了上传步骤，旧授权不能放行。\n影响：程序在沙箱外运行，能读写这台电脑上你能访问的文件。',
};
plan.nodes[1].runs = [{ launch: { dispatch: { kind: 'work', origin: 'coordinator' }, modelReported: null, runtimeVersion: '0.90.0', appVersion: '0.5.0' }, run: { id: 'r2', subtaskId: 'sub2', sessionId: null, attempt: 1, runtime: 'codex', model: null, nativeThreadId: null, nativeTurnId: null, resumesRunId: null, roleSessionId: null, status: 'waiting_approval', failureReason: null, endCode: null, purpose: 'work', version: 1, startedAt: at(9), endedAt: null }, result: null, reviews: [], approvals: [launch], messages: [] }];
const entry = (min, kind, from, to, text, nodeKey, ref = null) => ({ at: at(min), kind, from, to, text, ref, nodeKey });
plan.timeline = {
  states: [
    { nodeKey: 'n1', owner: '开发助手', waitingOn: null, next: '已完成' },
    { nodeKey: 'n2', owner: '测试助手', waitingOn: '你', next: '你决定 appr_snake2：运行 snake.exe（新增上传）' },
  ],
  entries: [
    entry(13, 'dispatch', '协调助手', '开发助手', '做什么：改样式与组件。对话页、任务页重新排版', 'n1', 'sub1'),
    entry(12, 'auto', 'PalDock', '开发助手', '按授权直接放行 14 次（改项目文件、运行构建和测试），没有问你', 'n1', 'r1'),
    entry(10, 'delivery', '开发助手', '协调助手', '交付：改动 6 files changed, 212 insertions(+), 80 deletions(-)，检查通过', 'n1', 'r1'),
    // 交付里带 markdown 和长代码块（2026-12-04：以前截成前 20 行、拆成一行一段；内容是编的）
    entry(9.5, 'delivery', '开发助手', '协调助手', ['交付：交接记录，没有文件改动', '交接：**需要你在测试库跑一条查询**', '```sql', ...Array.from({ length: 30 }, (_, i) => `SELECT ${i + 1} AS step, 'part_${i + 1}' AS name UNION ALL`), 'SELECT 31, \'end\';', '```', '跑完把结果贴回对话。'].join(String.fromCharCode(10)), 'n1', 'r1'),
    entry(9, 'dispatch', '协调助手', '测试助手', '做什么：截图对比。在不可见桌面验收 snake.exe', 'n2', 'sub2'),
    entry(8, 'request', '测试助手', '协调助手', '申请：运行：pnpm install --frozen-lockfile', 'n2', 'appr_dep'),
    entry(8, 'decision', '协调助手', '测试助手', '批准了 appr_dep；依据：验收要装测试依赖', 'n2', 'appr_dep'),
    entry(7, 'request', '测试助手', '你', '申请：运行：dist\\snake.exe --hidden-desktop --selftest', 'n2', 'appr_snake1'),
    entry(6, 'decision', '你', '测试助手', '批准了 appr_snake1（本任务内同范围）', 'n2', 'appr_snake1'),
    entry(5, 'review', '测试助手', '开发助手', '退回：选色断言写反了，红色蛇身被判成失败', 'n2', 'r2'),
    entry(4, 'auto', 'PalDock', '测试助手', '测试助手申请首次在沙箱外运行程序：snake.exe；产物和范围与上次批准一致，由 PalDock 放行', 'n2', 'r2'),
    entry(3, 'request', '测试助手', '你', '申请：运行：dist\\snake.exe --hidden-desktop --selftest --upload-report\n' + launch.purpose, 'n2', 'appr_snake2'),
  ],
};
const question = {
  id: 'q1', sessionId: 's1', runId: 'r9', messageId: 4, author: 'coordinator',
  text: '测试助手想读项目外的两张图做截图对比：D:\\Design\\chat-old.png、D:\\Design\\chat-new.png。只读、不外传，建议都放行。',
  items: [
    { ref: 'a1', kind: 'approval', version: 1, decision: 'allow', label: '读取 D:\\Design\\chat-old.png', target: null, highImpact: false },
    { ref: 'a2', kind: 'approval', version: 1, decision: 'allow', label: '读取 D:\\Design\\chat-new.png', target: null, highImpact: false },
  ],
  status: 'open', delivery: 'delivered', escalatedAt: null, result: null, version: 1, createdAt: at(4), closedAt: null,
};
// 工作树清理（P4-17）：一张执行完的卡片（含跳过的一项）和一张待确认的
const wt = (name, category, reasons, extra = {}) => ({
  path: `C:/Users/u/AppData/Local/Temp/snake-x/${name}`, branch: name === 'snake' ? 'main' : name, head: 'a1b2c3d4e5f6a7b8', category, reasons,
  files: [], uniqueCommits: 0, stashes: 0, ignoredOnly: false, missing: false, fingerprint: name, ...extra,
});
const cleanupScan = {
  repo: 'C:/Users/u/AppData/Local/Temp/snake-x/snake', scannedAt: at(6),
  items: [
    wt('snake', 'keep', ['项目目录本身']),
    wt('old-unique', 'dirty', ['有 1 个未提交的文件在别处找不到（唯一一份）：src/only-here.js'], { files: [{ path: 'src/only-here.js', state: 'untracked', size: 31, unique: true, foundIn: null }] }),
    wt('old-commits', 'commits', ['分支 old-commits 上有 1 个提交在别的分支和远端都找不到：只能删工作目录、留分支'], { uniqueCommits: 1 }),
    wt('old-clean', 'clean', ['没有未提交的改动，也没有 stash', '分支 old-clean 的提交在别的分支或远端都能找到']),
    wt('old-ignored', 'clean', ['没有未提交的改动，也没有 stash', '只有 312 个被忽略的文件（例如依赖目录、构建产物），删工作目录时一并删掉', '分支 old-ignored 的提交在别的分支或远端都能找到'], { ignoredOnly: true }),
    wt('data/worktrees/9f7dcc2b819e', 'keep', ['还没结束的任务「贪吃蛇打包」正在用']),
  ],
};
const cleanupDone = {
  id: 'clean_1', workspaceId: 'w1', sessionId: 's1', runId: null, status: 'done', scan: cleanupScan, version: 2, createdAt: at(6), decidedAt: at(5),
  results: [
    { path: cleanupScan.items[0].path, action: 'keep', state: 'kept', note: '项目目录本身' },
    { path: cleanupScan.items[1].path, action: 'backup_remove', state: 'done', note: '未提交的 1 个文件已备份到 D:/software/PalDockCache/cleanup-backups/clean_1/old-unique；删了工作目录，分支 old-unique 保留' },
    { path: cleanupScan.items[2].path, action: 'keep', state: 'kept', note: '按你的选择保留' },
    { path: cleanupScan.items[3].path, action: 'remove', state: 'skipped', note: '确认后新增未提交文件 src/x.ts，为保护你的改动已跳过，可以重新扫描' },
    { path: cleanupScan.items[4].path, action: 'remove', state: 'done', note: '删了工作目录和分支 old-ignored' },
    { path: cleanupScan.items[5].path, action: 'keep', state: 'kept', note: '还没结束的任务「贪吃蛇打包」正在用' },
  ],
};
const cleanupProposed = { ...cleanupDone, id: 'clean_2', status: 'proposed', version: 0, results: [], createdAt: at(1), decidedAt: null, scan: { ...cleanupScan, scannedAt: at(1) } };
const detail = {
  session: sessions[0],
  messages: [
    msg(1, 'user', '先做界面改版，对话页、任务页都要重新排一下。', 16),
    { ...msg(2, 'assistant', '好，我拆成两步：开发助手改样式和组件，测试助手跑一遍截图对比。计划如下。', 14), runId: 'rc1' },
    msg(3, 'user', '可以，开始吧', 13, 'feishu'),
    msg(4, 'assistant', '测试助手想读项目外的两张图做截图对比，建议都放行。你点右侧按钮或者直接回复都行。', 4),
    // 统一代码块（2026-11-30）：协调助手消息里的 ``` 代码段和行内代码
    // AU-00：协调助手说「完成了」但记录不是：PalDock 按记录说一句，原话折叠、标「与记录不符」
    { ...msg(6, 'system', 'PalDock 核对记录：任务「让 tree.cjs 一直运行」现在是「待验收」，不是已完成。协调助手刚才的说法和记录不符，以这里为准。', 5), source: 'paldock' },
    { ...msg(7, 'assistant', '「让 tree.cjs 一直运行」已经完成了，进程在后台跑着，你可以去看截图。', 5), source: 'mismatch' },
    // 助手写的 markdown（2026-12-04）：标题、表格、列表、粗体、行内代码、代码块都要渲染出来（内容是编的）
    msg(8, 'assistant', ['### 调研结论', '', '三个页面里**两个**用的是旧组件：', '', '| 页面 | 组件 | 行数 |', '| --- | --- | ---: |', '| 对话页 | `MessageList` | 412 |', '| 任务页 | `TaskTable` | 1280 |', '| 设置页 | 新组件 | 96 |', '', '下一步：', '1. 先换任务页', '2. 再换对话页', '', '> 设置页不用动。', '', '组件说明见 [设计稿](https://example.com/design/admin-ux)，旧的在 [内网页](http://intranet.example/old)。', '', '<img src=x onerror=alert(1)> 这一句里的尖括号按原文显示。', '', '要你在测试库跑一下这条，把结果贴回来：', '```sql', 'SELECT page, count(*) AS views', '  FROM page_views', ' WHERE day >= DATE \'2026-11-01\'', '   AND day <  DATE \'2026-12-01\'', '   AND page IN (\'chat\', \'tasks\', \'settings\')', '   AND user_kind = \'internal\'', '   AND client = \'desktop\'', '   AND version LIKE \'0.4.%\'', '   AND duration_ms > 500', ' GROUP BY page', ' ORDER BY views DESC', ' LIMIT 20;', '```'].join(String.fromCharCode(10)), 2),
    // save_output 存好后 PalDock 写的一句（3.6：后面给「在文件夹中显示」）
    { ...msg(9, 'system', '已存：D:\\software\\PalDockCache\\artifacts\\outputs\\conv1\\调研结论.md（2.1 KB）', 2), source: 'paldock' },
    msg(5, 'assistant', ["测试助手跑的是 `node dist/snake.cjs --selftest --report D:/software/PalDockCache/worktrees/66d584dfb87c-dev/report.json`，输出如下：", "```", "$ node dist/snake.cjs --selftest", "selftest: board 20x20 ok", "selftest: snake moves ok", "selftest: food spawns ok", "selftest: collision ok", "selftest: score ok", "selftest: pause ok", "selftest: ui colors ok", "selftest: save ok", "selftest: load ok", "10 passed, 0 failed", "```", "全部通过。"].join(String.fromCharCode(10)), 3),
  ],
  notices: [], wakes: [{ id: 1, sessionId: 's1', trigger: 'user_message', summary: '你的消息', status: 'done', runId: 'r1', requests: 3, note: null, createdAt: at(16), startedAt: at(16), endedAt: at(14) }],
  summary: null, cleanups: [cleanupDone], plans: [...sidePlans.slice(0, 3), plan, sidePlans[3]], gitOps: [], questions: [question],
  // 「需要你做」卡片（E1，内容是编的）：一张在等你（查询超过 8 行，默认收起），一张你已经发回来了
  userActions: [
    { id: 'act-open', workspaceId: 'w1', taskId: 'conv1', sessionId: 's1', runId: 'r1', subtaskId: null, source: 'coordinator', title: '在测试库跑一段查询，把结果发回来', steps: ['连上测试库（只读账号就行）', '跑下面的查询', '把结果表粘贴回来'], content: ['SELECT page, count(*) AS views', '  FROM page_views', ' WHERE day >= DATE \'2026-11-01\'', '   AND day <  DATE \'2026-12-01\'', '   AND client = \'desktop\'', '   AND duration_ms > 500', ' GROUP BY page', ' ORDER BY views DESC', ' LIMIT 20;'].join(String.fromCharCode(10)), contentPath: null, contentBytes: 220, sendBack: '把结果表粘贴回来，或导出成 CSV 拖进对话', status: 'open', reply: null, replyMessageId: null, version: 1, createdAt: at(7), closedAt: null },
    { id: 'act-done', workspaceId: 'w1', taskId: 'conv1', sessionId: 's1', runId: 'r1', subtaskId: null, source: 'coordinator', title: '告诉我测试库的版本', steps: ['跑 SELECT version();'], content: 'SELECT version();', contentPath: null, contentBytes: 17, sendBack: '版本号', status: 'answered', reply: '16.2', replyMessageId: 9, version: 2, createdAt: at(9), closedAt: at(8) },
    // 内容太长另存成了文件（3.6：后面给「在文件夹中显示」）
    { id: 'act-file', workspaceId: 'w1', taskId: 'conv1', sessionId: 's1', runId: 'r1', subtaskId: null, source: 'coordinator', title: '跑一遍全量对账查询', steps: ['打开下面的文件', '在测试库跑'], content: null, contentPath: 'D:\\software\\PalDockCache\\artifacts\\outputs\\conv1\\对账查询.sql', contentBytes: 81920, sendBack: '行数', status: 'declined', reply: '今天不跑', replyMessageId: null, version: 2, createdAt: at(10), closedAt: at(9) },
  ],
};
const overview = [
  { session: sessions[0], workspaceName: 'PalDock', waiting: true, unread: 0, last: { body: '测试助手想读项目外的两张图做截图对比…', at: at(4) } },
  { session: sessions[1], workspaceName: 'PalDock', waiting: false, unread: 0, last: { body: '已提交 e2cbc68', at: at(28) } },
  { session: sessions[2], workspaceName: 'PalDock', waiting: false, unread: 1, last: { body: '打包 0.3.8 完成', at: at(49) } },
  { session: sessions[3], workspaceName: '博客', waiting: false, unread: 0, last: null },
  { session: moreSessions[0], workspaceName: 'PalDock', waiting: false, unread: 0, last: { body: '好，已经记下了', at: at(400) } },
  { session: moreSessions[1], workspaceName: 'PalDock', waiting: false, unread: 0, last: { body: '0.4.0 发布前要过的几项', at: at(700) } },
  { session: moreSessions[2], workspaceName: 'PalDock', waiting: false, unread: 0, last: { body: '打包脚本先这样', at: at(1900) } },
  { session: moreSessions[3], workspaceName: 'PalDock', waiting: false, unread: 0, last: { body: '已停止「添加 slugify 工具函数」', at: at(1200) } },
];
const task = (id, title, status, min, origin = null) => ({ id, workspaceId: 'w1', title, goal: title, status, checkCommand: null, checkConfirmedAt: null, originConversationId: origin, continuedFromTaskId: null, integrationBranch: null, integrationWorktree: null, integrationBase: null, kind: 'work', version: 1, createdAt: at(min), updatedAt: at(min) });
const taskList = [
  { task: task('task1', '界面改版', 'waiting_approval', 14), subtaskStatus: 'waiting_approval', latestRunStatus: 'waiting_approval', lastActivityAt: at(4) },
  { task: task('task2', '托盘与生命周期', 'queued', 10), subtaskStatus: 'queued', latestRunStatus: null, lastActivityAt: at(10) },
  { task: task('task3', '打包 0.3.8', 'succeeded', 60, 'c1'), subtaskStatus: 'succeeded', latestRunStatus: 'succeeded', lastActivityAt: at(49), originChannel: 'feishu' },
  // AU-00：有节点未达成、等你决定的任务；你接受了未达成的节点后结束的任务
  { task: task('task-au00', '让 tree.cjs 一直运行', 'review', 20), subtaskStatus: 'review', latestRunStatus: 'succeeded', lastActivityAt: at(6), unmetClosed: 0, waitingUnmet: 1, waitingStuck: 1 },
  { task: task('task-closed', '整理 tree.cjs 的运行说明', 'succeeded', 90), subtaskStatus: 'succeeded', latestRunStatus: 'succeeded', lastActivityAt: at(80), unmetClosed: 1 },
];
// AU-17：这个对话提出的任务（右栏，新的在前）；左栏一个对话来自 Telegram，别的项目有一个对话在等你
detail.tasks = [taskList[3], taskList[0], taskList[2]];
for (const row of overview) row.channel = { s2: 'telegram', s3: 'feishu' }[row.session.sessionId] ?? null;
detail.origin = { at: detail.messages[0].createdAt, channel: null };
// 谁在回你（2026-12-04）：协调助手用的执行器和模型
detail.coordinator = { executor: 'claude', model: null, solo: false };
// 每条回复是哪次运行写的：中途从 Codex 换到了 Claude Code，早先那条是 Codex 写的
detail.runAgents = { rc1: { executor: 'codex', model: null } };
overview[3].waiting = true;
// AU-00：节点「未达成，等你决定」「卡住，等你处理」「未达成，已由你关闭」；任务改用了共享当前分支；验收依据 v1（含截断）
const outcomeNode = (position, title, status, gateStage, outcome, statusReason) => {
  const n = node(position, title, 'developer', status);
  return { ...n, node: { ...n.node, planId: 'p-au00', dependsOn: position === 4 ? ['n3'] : [] }, subtask: { ...n.subtask, id: `sub-au00-${position}`, taskId: 'task-au00', gateStage, outcome, statusReason } };
};
// AU-02 b 段：任务群里要你决定的两步（未达成、卡住）带上能做的决定
// 交给你决定的步骤（review、关口在你）：和 actionsOf 一样，没有「重新开始」（只有阻塞的步骤才有）
const decidable = { cancel: false, review: true, continueFrom: false, resume: false, restart: false, abandon: true };
const au00Plan = {
  ...plan,
  plan: { ...plan.plan, id: 'p-au00', taskId: 'task-au00' },
  nodes: [
    { ...outcomeNode(1, '用 node 运行 tools/tree.cjs 并让它一直运行', 'review', 'human', 'unmet', '开发助手说这一步的目标没有达成：脚本能运行，但这一轮结束时进程被一起结束，活不过任务结束。'), actions: decidable },
    { ...outcomeNode(2, '把运行结果截图发给你', 'review', 'human', 'stuck', '这一轮助手没有明确说目标达成没有，不能算完成\n\n细节：没有通过交接工具报告结果'), actions: decidable },
    outcomeNode(3, '整理一份运行说明', 'succeeded', null, 'unmet', '你接受了：说明里缺「一直运行」的部分'),
    // 原因两层（原因文案第一、四部分）：第一句给人看，执行器的英文原文收在「展开看细节」里
    outcomeNode(4, '补一条红绿各一次的截图对比用例', 'blocked', null, null, 'Claude Code 这一轮没做完：额度或调用频率到上限了\n\n细节：5-hour limit reached ∙ resets 3pm (America/Los_Angeles) · /upgrade to increase your usage limit. API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}'),
  ],
  timeline: undefined,
  taskStatus: 'review',
  preflight: preflight('p-au00', { choice: 'shared', chosenVia: 'feishu' }),
  canShare: false,
  sharedOverride: true,
};
const longOriginal = '再帮我让 tree.cjs 一直运行，用 node 跑，跑起来之后截图发给我。'.repeat(3);
const requirementBody = [
  '主要原话（让协调助手提出这个计划的话）：',
  longOriginal,
  '',
  '规划期间的补充（同一对话里，可能有和这个任务无关的话）：',
  '脚本在 tools 目录里，我还没提交。',
  '',
  '顺便问一下，昨天那个打包的任务做完了吗？',
  '',
  '确认 / 退回计划时的意见：',
  '先别改别的文件，只跑起来。',
  '',
  `补充的长日志（模拟超长原话）：${'运行日志 '.repeat(900)}`.slice(0, 7800) + '…（后面截断）',
].join('\n');
// 第 4 步第 2 次运行要起常驻进程、等你审批（审批卡在发言流里，命令很长）
const keepAlive = {
  ...launch, id: 'appr_keep', runId: 'r-au00-4', requestedAt: at(3), groupId: 'g-au00', fingerprint: null, purpose: null,
  summary: '运行：Start-Process node tools/tree.cjs（任务结束后还在）',
  detail: "Start-Process -FilePath node -ArgumentList 'tools/tree.cjs','--watch','--depth','3' -WorkingDirectory 'D:\\PalDock' -WindowStyle Hidden -RedirectStandardOutput 'D:\\PalDock\\.paldock\\logs\\tree.log'",
};
au00Plan.nodes[3].runs = [{ launch: plan.nodes[1].runs[0].launch, run: { ...plan.nodes[1].runs[0].run, id: 'r-au00-4', subtaskId: 'sub-au00-4', attempt: 2, runtime: 'codex', status: 'waiting_approval', startedAt: at(4) }, result: null, reviews: [], approvals: [keepAlive], messages: [] }];
au00Plan.timeline = {
  states: [],
  entries: [
    entry(19, 'dispatch', '协调助手', '开发助手', '做什么：用 node 运行 tools/tree.cjs 并让它一直运行。在项目根目录跑，任务结束后进程还要在；交回目录树截图（至少到第三层）和日志位置。', 'n1', 'sub-au00-1'),
    entry(18, 'auto', 'PalDock', '开发助手', '按授权直接放行 6 次（改项目文件、运行构建和测试），没有问你', 'n1', 'r1'),
    entry(15, 'delivery', '开发助手', '协调助手', '交付：未达成。脚本能运行，但这一轮结束时进程被一起结束\n跑过的命令：node --version；node tools/tree.cjs --depth 3 > .paldock/logs/tree-1009.log；Get-Process node', 'n1', 'r1'),
    entry(14, 'dispatch', '协调助手', '审阅助手', '做什么：对照你的原话审第 1 步的交付', 'n2', 'sub-au00-2'),
    entry(13, 'review', '审阅助手', '协调助手', '审阅结束，但没写达成没有', 'n2', 'r-rev'),
    entry(5, 'dispatch', '协调助手', '开发助手', '做什么：补一条红绿各一次的截图对比用例（第 2 次）。这次用 Start-Process 起一个和任务分开的进程', 'n4', 'sub-au00-4'),
  ],
};
// 3.7：对话页里交给你决定的两步也出卡片（和任务群同一张），任务「让 tree.cjs 一直运行」由这个对话提出
detail.plans.push(au00Plan);
const au00Messages = [
  { ...msg(11, 'user', longOriginal, 21), sessionId: 's1' },
  { ...msg(12, 'user', '脚本在 tools 目录里，我还没提交。', 21), sessionId: 's1' },
  { ...msg(13, 'user', '先别改别的文件，只跑起来。', 20), sessionId: 's1' },
];
// AU-02 c 段：成员和运行记录的关键节点（照 v2.1 稿的那条线）
const member = (id, role, name, status, statusText, duty) => ({ id, role, name, duty, steps: [], runMode: 'session', status, statusText, inferred: false });
const au00Members = [
  member('m-coord', 'coordinator', '协调助手', 'waiting', '等你处理第 1、2 步', '拆计划、派工、转达你的话'),
  member('m-dev', 'developer', '开发助手', 'waiting', '等你审批：运行 Start-Process node tools/tree.cjs（任务结束后还在）', '第 1 步：用 node 运行 tools/tree.cjs 并让它一直运行'),
  member('m-rev', 'reviewer', '审阅助手', 'blocked', '卡住，等你处理', '对照你的原话审每一步的交付'),
  member('m-test', 'tester', '测试助手', 'idle', '没开始：等第 2 步', '按你的原话验收截图和进程'),
];
const who = (m) => (m === 'you' ? { memberId: null, name: '你', you: true } : m === 'host' ? { memberId: null, name: 'PalDock', you: false } : { memberId: m.id, name: m.name, you: false });
const key = (min, m, kind, text, more = {}) => ({ at: at(min), who: who(m), kind, text, why: null, tone: null, runId: null, approvalId: null, nodeKey: null, ...more });
const [coordM, devM, revM] = au00Members;
const au00KeyNodes = [
  key(19.5, 'host', 'requirement', '记下验收依据 v1：你的原话'),
  key(19.4, coordM, 'plan', '提出计划第 1 版：4 步'),
  key(19.3, 'host', 'plan', '开工预检：1 个文件在独立工作目录里拿不到', { why: '你选了「改用共享当前分支」' }),
  key(19.2, 'you', 'plan', '确认了计划（在飞书上）'),
  key(19, devM, 'step', '开始第 1 步', { runId: 'r1', nodeKey: 'n1' }),
  key(15, devM, 'step', '第 1 步结束 · 未达成', { why: '脚本能运行，但这一轮结束时进程被一起结束，活不过任务结束', tone: 'decide', runId: 'r1', nodeKey: 'n1' }),
  key(14, revM, 'review', '开始审第 2 步', { nodeKey: 'n2' }),
  key(13, revM, 'review', '审阅结束 · 没写结论', { tone: 'decide', nodeKey: 'n2' }),
  key(8, 'you', 'decision', '第 3 步：接受并关闭（未达成）', { nodeKey: 'n3' }),
  key(4, devM, 'step', '第 4 步第 2 次开始', { runId: 'r-au00-4', nodeKey: 'n4' }),
  key(3, devM, 'approval', '申请：运行：Start-Process node tools/tree.cjs（任务结束后还在）', { tone: 'decide', runId: 'r-au00-4', approvalId: 'appr_keep', nodeKey: 'n4' }),
];
const au00Profile = {
  member: au00Members[1], basis: 'current', note: null,
  run: { id: 'r-au00-4', purpose: 'work', status: 'waiting_approval', attempt: 2, nodeKey: 'n4', startedAt: at(4), endedAt: null },
  deliversTo: [{ memberId: 'm-rev', name: '审阅助手', why: '按计划，这一步交付后由审阅助手对照你的原话审' }],
  roleTemplate: '开发助手：写代码、跑命令，把派给你的那一步做完。',
  work: au00Members[1].statusText,
  runtime: { value: { runtime: 'codex', modelConfigured: 'gpt-5.2-codex', modelReported: null } },
  workplace: { value: { cwd: 'D:\\PalDock', branch: 'master', head: 'fd8a898' } },
  requirementVersion: { value: 1 },
  segments: { value: [
    { kind: 'brief', body: '补一条红绿各一次的截图对比用例（第 2 次）。这次用 Start-Process 起一个和任务分开的进程，日志写进 .paldock/logs/tree.log。', hash: 'h1' },
    { kind: 'role', body: null, note: '续用之前的对话，角色说明没有重新下发', hash: null },
  ] },
  permissions: { value: { workspaceMode: 'current', readDirs: ['D:\\PalDock'], writeDirs: ['D:\\PalDock'], network: 'ask', rules: [], lines: ['改项目里的文件、运行构建和测试：直接做', '起常驻进程、推送、联网：问你'], limits: [], exceptions: [] } },
};
// 群里 @ 成员（AU-09）：排队、已交给执行器、已读到、这一轮处理了、送达未知（重发过一次）、未送达（叫停、执行器拒绝）、长原话
const longMention = `@测试助手 ${'截图要包含任务栏和进程列表，进程名要能看清，分辨率不低于 1920×1080，'.repeat(12)}最后把截图放在任务输出目录里。`;
const mentionMessages = [
  [31, '@测试助手 先别跑，等第 2 步', 8.5],
  [32, '@开发助手 日志写到 logs/tree.log', 8],
  [33, '@开发助手 进程名改成 tree-runner', 7.5],
  [34, '@开发助手 不用重启电脑验证', 7],
  [35, '@审阅助手 重点看进程会不会被一起结束', 6.5],
  [36, '@开发助手 换成 pm2 也行', 6],
  [37, '@审阅助手 这条按旧要求审', 5.5],
  [38, longMention, 5],
];
const mention = (id, messageId, memberId, status, min, more = {}) => ({
  id, taskId: 'task-mention', subtaskId: 'sub1', memberId, body: '', messageId, quotedMessageId: null, status, stage: null, via: null,
  targetRunId: null, adoptedRunId: null, resendOf: null, judgement: null, judgedBy: null, judgedAt: null, reason: null, replyMessageId: null,
  createdAt: at(min), sentAt: null, updatedAt: at(min), ...more,
});
const mentionRecords = [
  mention('men-q', 31, 'm-test', 'queued', 8.5, { reason: '这一步在审阅，审完后开一轮答复' }),
  // AU-10：一条它判为改要求，一条还在等判定（你可以替它判）
  mention('men-h', 32, 'm-dev', 'delivered', 8, { stage: 'handed', via: 'append', targetRunId: 'r1', judgement: 'change', judgedBy: 'assistant', judgedAt: at(7.9) }),
  mention('men-r', 33, 'm-dev', 'delivered', 7.5, { stage: 'read', via: 'append', targetRunId: 'r1', judgement: 'pending' }),
  // 答复轮（3b）：开工时带上、答复记进任务群（消息 39，署开发助手）
  mention('men-d', 34, 'm-dev', 'delivered', 7, { stage: 'handled', via: 'turn_start', targetRunId: 'r2', adoptedRunId: 'r2', reason: '新开了一轮答复（续用它原来的会话）', replyMessageId: 39 }),
  mention('men-u1', 35, 'm-rev', 'unknown', 6.5, { via: 'append', targetRunId: 'r1', reason: '发出后没拿到回执，PalDock 不会自动重发' }),
  mention('men-u2', 35, 'm-rev', 'unknown', 6.4, { via: 'append', targetRunId: 'r1', resendOf: 'men-u1', reason: '它这一轮结束时还没处理到这条消息，PalDock 不会自动重发' }),
  mention('men-s', 36, 'm-dev', 'undelivered', 6, { reason: '任务已叫停' }),
  mention('men-x', 37, 'm-rev', 'undelivered', 5.5, { via: 'steer', targetRunId: 'r1', reason: '执行器拒绝了这条消息' }),
  mention('men-long', 38, 'm-test', 'delivered', 5, { via: 'steer', targetRunId: 'r1' }),
];
const au00Detail = {
  task: { ...task('task-au00', '让 tree.cjs 一直运行', 'review', 20), workspaceMode: 'current' },
  workspace: workspaces[0], subtask: null, runs: [], actions: { cancel: true, review: false, continueFrom: false, restart: false, resume: false, abandon: false },
  plan: { ...au00Plan, members: au00Members },
  members: au00Members,
  keyNodes: au00KeyNodes,
  requirement: { id: 1, taskId: 'task-au00', subtaskId: null, version: 1, kind: 'original', status: 'active', source: 'message', body: requirementBody, sourceMessageIds: [11, 12, 13], createdAt: at(19) },
  talk: {
    origin: au00Messages,
    messages: [
      { ...msg(21, 'user', '要一直运行，关了任务也得在。', 12, 'feishu'), taskId: 'task-au00', replyElsewhere: false },
      { ...msg(22, 'assistant', '记下了：「一直运行」按「关掉任务以后进程还在」来验收。等第 1 步重新开始时，我让开发助手用和任务分开的进程来跑。', 11), taskId: 'task-au00', replyElsewhere: false },
      { ...msg(23, 'user', '日志也要，写清楚在哪。', 9), taskId: 'task-au00', replyElsewhere: true },
    ],
    sessionId: 's1', sessionTitle: 'P4 开发', fromChat: true, since: at(30), channel: null,
  },
};
// 群里 @ 成员（AU-09）：单独一个任务（成员同 task-au00），各种投递状态各一条，最后一条是长原话
const mentionDetail = {
  ...au00Detail,
  task: { ...au00Detail.task, id: 'task-mention', title: '群里 @ 成员' },
  talk: {
    ...au00Detail.talk,
    messages: [
      ...mentionMessages.map(([id, body, min]) => ({ ...msg(id, 'user', body, min), taskId: 'task-mention', replyElsewhere: false })),
      { ...msg(39, 'assistant', '不用重启电脑：进程和任务分开起，关掉任务后用 tasklist 能看到 tree-runner 还在。', 6.8), runId: 'r2', speaker: 'member:m-dev', taskId: 'task-mention', replyElsewhere: false },
    ],
    mentions: mentionRecords,
  },
};
// AU-13 开工会：确认计划后先不派，开发、测试各看一遍计划提问题；协调助手答了能答的，拿不准的两条合成一张问你（task-kick），
// 另一个任务已经答完开工（task-kick2：带开工说明和一句说明，测试助手那一轮超时没交）
const kickNode = (position, title, role, taskId) => {
  const n = node(position, title, role, 'queued');
  return { ...n, node: { ...n.node, planId: `p-${taskId}` }, subtask: { ...n.subtask, id: `sub-${taskId}-${position}`, taskId } };
};
const kickPlan = (taskId) => ({
  ...plan,
  plan: { ...plan.plan, id: `p-${taskId}`, taskId, createdAt: at(12), decidedAt: at(11) },
  nodes: [kickNode(1, '给导出加 CSV 格式，表头用中文', 'developer', taskId), kickNode(2, '用 2000 行的样例表核对导出结果', 'tester', taskId)],
  taskStatus: 'queued',
  timeline: undefined,
});
const kickMembers = [
  member('m-kc', 'coordinator', '协调助手', 'idle', '没有等它处理的事', '拆分任务、派工、回答请示'),
  member('m-kd', 'developer', '开发助手', 'queued', '还没开始', '第 1 步：给导出加 CSV 格式，表头用中文'),
  member('m-kt', 'tester', '测试助手', 'queued', '还没开始', '第 2 步：用 2000 行的样例表核对导出结果'),
];
const kickQ = (id, role, body, extra = {}) => ({ id, kickoffId: 'kick_1', role, name: ROLE_NAME[role], body, answer: null, answeredBy: null, askUser: false, later: false, createdAt: at(9), ...extra });
const kickMember = (role, status, extra = {}) => ({ kickoffId: 'kick_1', role, name: ROLE_NAME[role], subtaskId: `sub-task-kick-${role === 'developer' ? 1 : 2}`, runId: `r-kick-${role}`, status, reason: null, updatedAt: at(9), ...extra });
const kickoffWaiting = {
  kickoff: { id: 'kick_1', taskId: 'task-kick', planId: 'p-task-kick', status: 'waiting_user', held: ['sub-task-kick-1', 'sub-task-kick-2'], brief: null, noticeId: 57, note: null, version: 4, createdAt: at(10), updatedAt: at(3) },
  members: [kickMember('developer', 'asked'), kickMember('tester', 'asked')],
  questions: [
    kickQ(1, 'developer', '导出文件的编码用 UTF-8 还是带 BOM 的 UTF-8？Excel 直接双击打开不带 BOM 的会乱码，但有些下游脚本读到 BOM 会把第一列表头读错。', { askUser: true, answer: '带 BOM：你说过 Excel 打开不能乱码；下游脚本要读的话我再让开发助手加一个不带 BOM 的选项。' }),
    kickQ(2, 'developer', '日期列按什么格式写：2026-12-03 还是 2026/12/03 10:20？', { answer: '按 2026-12-03 写，和现在页面上的显示一致；要带时间的列另写一列。', answeredBy: 'coordinator' }),
    kickQ(3, 'tester', '2000 行的样例表放在哪？仓库里只找到 fixtures/export-small.csv（20 行）。', { answer: '用 tools/gen-fixtures.mjs 生成，参数 --rows 2000，生成到临时目录，不提交。', answeredBy: 'coordinator', later: true }),
    kickQ(4, 'tester', '导出的列顺序要和页面上的表格一致，还是按数据库字段顺序？两边现在不一样（页面上把「负责人」放在第二列）。', { askUser: true }),
  ],
};
const kickoffStarted = {
  kickoff: { ...kickoffWaiting.kickoff, id: 'kick_2', taskId: 'task-kick2', planId: 'p-task-kick2', status: 'started', noticeId: null, note: '测试助手没问上（10 分钟没交问题，已停掉这一轮）', brief: '做什么：给导出加 CSV 格式，表头用中文。\n怎么做：沿用现有的导出管道，新加一个格式；日期写成 2026-12-03。\n结果：导出菜单多一项「CSV」，文件用带 BOM 的 UTF-8。\n验收：2000 行样例表导出后用 Excel 打开不乱码，列顺序和页面一致。', updatedAt: at(6) },
  members: [kickMember('developer', 'asked', { kickoffId: 'kick_2' }), kickMember('tester', 'timeout', { kickoffId: 'kick_2', reason: '10 分钟没交问题，已停掉这一轮' })],
  questions: [kickQ(1, 'developer', '导出文件的编码用 UTF-8 还是带 BOM 的 UTF-8？', { kickoffId: 'kick_2', askUser: true, answer: '1. 带 BOM，Excel 要能直接打开。\n2. 列顺序和页面一致。', answeredBy: 'user' }), kickQ(3, 'developer', '列顺序按页面还是按数据库字段？', { kickoffId: 'kick_2', askUser: true, answer: '1. 带 BOM，Excel 要能直接打开。\n2. 列顺序和页面一致。', answeredBy: 'user' }), kickQ(2, 'developer', '日期列按什么格式写？', { kickoffId: 'kick_2', answer: '按 2026-12-03 写。', answeredBy: 'coordinator' })],
};
const kickDetail = (taskId, title, kickoff) => ({
  task: task(taskId, title, 'queued', 12),
  workspace: workspaces[0], subtask: null, runs: [], actions: { cancel: true, review: false, continueFrom: false, restart: false, resume: false, abandon: false },
  plan: { ...kickPlan(taskId), members: kickMembers },
  members: kickMembers,
  requirement: { id: 2, taskId, subtaskId: null, version: 1, kind: 'original', status: 'active', source: 'message', body: '导出加一个 CSV 格式，表头用中文，Excel 打开不能乱码。', sourceMessageIds: [31], createdAt: at(12) },
  kickoff,
  talk: { origin: [], messages: [], sessionId: 's1', sessionTitle: 'P4 开发', fromChat: true, since: at(30), channel: null },
});
/** 开工会等你答的任务行和「待我处理」那一条：不放进默认列表（别的检查按条数比），要看时加进去（render-checks、截图脚本）。 */
export const kickoffExtras = {
  row: { task: task('task-kick', '导出加 CSV 格式', 'queued', 12), subtaskStatus: 'queued', latestRunStatus: null, lastActivityAt: at(3), kickoff: 'waiting_user' },
  attention: { kind: 'kickoff', itemId: 'kick_1', taskId: 'task-kick', runId: null, title: '导出加 CSV 格式', reason: '开工前成员有 2 个问题要你答，答完才开工', since: at(3), read: false, workspaceId: 'w1', stuck: false, subtaskId: null },
};
const kickWaitingDetail = kickDetail('task-kick', '导出加 CSV 格式', kickoffWaiting);
// 成员还在问：开发助手在看计划，测试助手交了一条
const kickoffAsking = {
  kickoff: { ...kickoffWaiting.kickoff, id: 'kick_3', taskId: 'task-kick3', planId: 'p-task-kick3', status: 'asking', noticeId: null, updatedAt: at(1) },
  members: [kickMember('developer', 'running', { kickoffId: 'kick_3' }), kickMember('tester', 'asked', { kickoffId: 'kick_3' })],
  questions: [kickQ(1, 'tester', '2000 行的样例表放在哪？仓库里只找到 fixtures/export-small.csv（20 行）。', { kickoffId: 'kick_3' })],
};
const kickAskingDetail = kickDetail('task-kick3', '导出 CSV 加上合计行', kickoffAsking);
const kickStartedMembers = [
  kickMembers[0],
  { ...kickMembers[1], status: 'working', statusText: '在做第 1 步' },
  kickMembers[2],
];
const kickStartedDetail = { ...kickDetail('task-kick2', '导出 CSV 加上筛选条件', kickoffStarted), members: kickStartedMembers };
// 单个任务（没有计划）：右栏没有计划摘要，执行记录在宽面板里
const singleRun = plan.nodes[1].runs[0];
const singleRun0 = { ...singleRun, launch: { dispatch: null, modelReported: null, runtimeVersion: null, appVersion: null }, run: { ...singleRun.run, id: 'r-single-0', subtaskId: 'sub-single', attempt: 1, status: 'failed', startedAt: at(70), endedAt: at(66) } };
const singleDetail = {
  task: taskList.find((t) => t.task.id === 'task3').task,
  workspace: workspaces[0],
  subtask: { ...au00Plan.nodes[0].subtask, id: 'sub-single', taskId: 'task3', planId: null, nodeKey: null, status: 'succeeded', gateStage: null, outcome: null, statusReason: null, branch: 'paldock/single', worktreePath: 'D:\\software\\PalDockCache\\worktrees\\single' },
  // 第 0 次是折起的较早一次（任务详情只带最近 20 次的全部内容），点开时按 runId 取（run.get）
  runs: [
    { run: singleRun0.run, launch: singleRun0.launch, binding: singleRun.binding, result: null, reviews: [], approvals: [], messages: [], folded: true },
    { ...singleRun, run: { ...singleRun.run, id: 'r-single-1', subtaskId: 'sub-single', attempt: 2, status: 'succeeded', startedAt: at(58), endedAt: at(55) } },
  ],
  actions: { cancel: false, review: false, continueFrom: true, restart: false, resume: false, abandon: false },
  plan: null,
  requirement: null,
  members: [member('m-s-dev', 'developer', '开发助手', 'done', '做完了', '打包 0.3.8')],
  keyNodes: [key(58, { id: 'm-s-dev', name: '开发助手' }, 'step', '开始干活', { runId: 'r-single-1' }), key(55, { id: 'm-s-dev', name: '开发助手' }, 'step', '这一轮结束 · 交付了', { runId: 'r-single-1' })],
  talk: { origin: [], messages: [], sessionId: null, sessionTitle: null, fromChat: false, since: at(30), channel: 'feishu' },
};
const taskDetail = { task: taskList[0].task, workspace: workspaces[0], subtask: null, runs: [], actions: { cancel: true, review: false, continueFrom: false, restart: false, resume: false, abandon: false }, plan };
// 自动处理记录、项目（角色表）、待我处理、设置 → 助手：2026-11-30 表格竖排字问题的复现数据（原因长、类别和状态短）
const longReason = '审阅助手认为选色断言写反了：红色蛇身被判成失败，绿色被判成通过；要求开发助手改断言并补一条红绿各一次的用例，再交给测试助手跑一遍截图对比。';
const autoList = [
  { id: 1, workspaceId: 'w1', taskId: 'task1', planId: 'p1', subtaskId: 'sub2', kind: 'review_rework', reason: longReason, createdAt: at(5) },
  { id: 2, workspaceId: 'w1', taskId: 'task1', planId: 'p1', subtaskId: null, kind: 'wake_dropped', reason: '同一对话里上一次唤醒还没结束，这次用户消息并进下一轮处理。', createdAt: at(9) },
  // 实测里的长路径：不能把原因列撑出横向滚动
  { id: 5, workspaceId: 'w1', taskId: 'task1', planId: 'p1', subtaskId: null, kind: 'wake_dropped', reason: '今天的自动唤醒已达 20 次，跳过：cd "D:/software/PalDockCache/worktrees/57c4b163f146-cleanup" && cat "D:/software/PalDockCache/worktrees/66d584dfb87c-dev/snake/__init__.py" > _cleanup_backup/66d584dfb87c-dev-uncommitted/snake/__init__.py', createdAt: at(7) },
  { id: 3, workspaceId: 'w2', taskId: 'task3', planId: null, subtaskId: 'sub1', kind: 'review_passed', reason: '改动只涉及文档，检查通过。', createdAt: at(60) },
  { id: 4, workspaceId: 'w1', taskId: 'task2', planId: 'p2', subtaskId: null, kind: 'plan_auto_confirmed', reason: '只有 1 步、不带检查命令，30 秒内没有撤回，自动确认。', createdAt: at(120) },
];
// 和 packages/domain/src/agent-profiles.ts 内置的一样（真实数据里就是这几句）
const DESCRIPTION = {
  coordinator: '和你对话，拆分任务、提出计划、汇总结果；不直接改代码',
  developer: '在自己的 worktree 里改代码并提交结果',
  tester: '补测试、跑测试，只交付测试文件',
  reviewer: '只读审阅改动，给出通过或退回意见',
  docs: '写和更新文档，只交付文档',
  researcher: '只读调研代码和资料，产出结论',
};
const profile = (role, displayName, executor) => ({ role, displayName, description: DESCRIPTION[role], promptVersion: 1, executor, model: null, fallbackExecutor: null, workspaceAccess: 'write', deliveryScope: [], maxRunMinutes: 30, maxConcurrency: 1, version: 1, updatedAt: at(600) });
// 开发助手选过模型（render-checks：选过之后下拉里仍能看到全部模型）
const profiles = [profile('coordinator', '协调助手', 'codex'), { ...profile('developer', '开发助手', 'claude'), model: 'opus' }, profile('tester', '测试助手', 'codex'), profile('reviewer', '审阅助手', 'codex'), profile('docs', '文档助手', 'claude'), profile('researcher', '调研助手', 'codex')];
const check = (isolation, warnings = [], problems = []) => ({ ok: problems.length === 0, isolation, problems, warnings });
const checks = [check('read_only'), check('isolated', ['沙箱不拦网络访问，联网命令按命令文本审批']), check('isolated'), check('read_only'), check('isolated'), check('read_only')];
// AU-22 名单：协调、审阅默认就有；开发因为一个任务加的（还有步骤在跑，不能撤）；测试你手动加的；文档你撤掉了；调研还没加
const ROSTER = {
  coordinator: { enabled: true, source: 'default', lock: '一直在，不能撤' },
  developer: { enabled: true, source: 'task', sourceTaskId: 'task1', sourceAt: at(60 * 24), title: '修复导出按钮在 Safari 上点了没反应、导出的文件名也乱码', lock: '有 2 个步骤在排队或在跑，做完才能撤' },
  tester: { enabled: true, source: 'manual', sourceAt: at(60 * 30) },
  reviewer: { enabled: true, source: 'default', lock: '判定完成要用，不能撤' },
  docs: { enabled: false, source: 'manual', sourceAt: at(60 * 5) },
  researcher: { enabled: false, source: 'default' },
};
const projectView = {
  workspace: { ...workspaces[0], autoPolicy: { skipReviewRoles: ['tester'] } },
  settings: { workspaceId: 'w1', mode: 'team', soloExecutor: null, soloIsolation: 'worktree', soloApproval: 'worktree_auto', soloReview: false, kickoff: true, version: 1 },
  grant: { workspaceId: 'w1', access: 'project', approver: 'coordinator', network: 'delegated', externalMcp: [], version: 1 },
  grantRule: '助手只在当前项目里读写；需要批准时先由协调助手代批，推送、合并和项目外写入问你。',
  soloExecutor: 'codex',
  roles: profiles.map((p, i) => ({
    profile: p,
    setting: { workspaceId: 'w1', role: p.role, enabled: ROSTER[p.role].enabled, isolation: ['reviewer', 'coordinator', 'researcher'].includes(p.role) ? 'readonly' : 'worktree', approval: 'worktree_auto', version: 1, source: ROSTER[p.role].source, sourceTaskId: ROSTER[p.role].sourceTaskId ?? null, sourceAt: ROSTER[p.role].sourceAt ?? null },
    sourceTaskTitle: ROSTER[p.role].title ?? null, lockReason: ROSTER[p.role].lock ?? null,
    executor: p.executor, override: i === 1 ? 'claude' : null, model: null, skipReview: p.role === 'tester', promptEdited: p.role === 'developer', check: checks[i],
    gaps: p.executor === 'claude' ? ['不能按路径限制写入，只能事后核对交付范围'] : [],
  })),
};
// AU-18：每条带项目和「卡住」；PalDock 里有审批、阻塞、交给你决定、执行状态待确认、等你确认的计划，博客只有一条协调助手的通知
// 待我处理卡片上的一步（AU-18 稿 v2-a）：从示例计划的节点取
// 计划步骤的子任务带 planId（卡上直接给「等你决定」的按钮）
const stepOf = (view, title = view.node.title) => ({ title, roleName: view.roleName, subtask: { ...view.subtask, planId: view.subtask.planId ?? 'p-fixture' }, actions: view.actions ?? { cancel: false, review: false, continueFrom: false, resume: false, restart: false, abandon: false }, merge: view.merge ?? null });
const au00Nodes = au00Detail.plan.nodes;
const blockedNode = au00Nodes.find((n) => n.subtask?.status === 'blocked');
const attentionItems = [
  { kind: 'approval', itemId: 'appr_snake2', taskId: 'task1', runId: 'r2', title: '界面改版 · 截图对比', reason: '首次在沙箱外运行程序 snake.exe，新增了上传步骤', since: at(3), read: false, approval: launch, workspaceId: 'w1', stuck: false, subtaskId: 'sub2', step: stepOf(plan.nodes[1]) },
  { kind: 'plan', itemId: 'p-task-new', taskId: 'task-new', runId: null, title: '补贪吃蛇的说明截图', reason: null, since: at(2), read: false, workspaceId: 'w1', stuck: false, subtaskId: null, plan: { revision: 1, version: 1, steps: 2, sessionId: 's1', conversation: 'P4 开发', preflight: null, canShare: false } },
  { kind: 'review', itemId: 'r-au00', taskId: 'task-au00', runId: 'r-au00', title: '让 tree.cjs 一直运行', reason: '未达成：进程在任务结束后没有留下来', since: at(6), read: false, workspaceId: 'w1', stuck: true, subtaskId: au00Nodes[0].subtask.id, step: stepOf(au00Nodes[0]) },
  { kind: 'blocked', itemId: 'sub9', taskId: 'task2', runId: null, title: '托盘与生命周期', reason: longReason, since: at(30), read: true, workspaceId: 'w1', stuck: true, subtaskId: 'sub9', step: stepOf({ ...blockedNode, subtask: { ...blockedNode.subtask, id: 'sub9' }, actions: { cancel: false, review: false, continueFrom: false, resume: false, restart: true, abandon: true } }, '托盘常驻与退出') },
  { kind: 'unconfirmed_run', itemId: 'r7', taskId: 'task3', runId: 'r7', title: '打包 0.3.8', reason: '执行器断线，这次执行是否完成待确认', since: at(50), read: false, workspaceId: 'w1', stuck: false, subtaskId: 'sub-t3', step: { title: '打包 0.3.8', roleName: '开发助手', subtask: { ...blockedNode.subtask, id: 'sub-t3', planId: null, nodeKey: null, status: 'running' }, actions: { cancel: true, review: false, continueFrom: false, resume: false, restart: false, abandon: false }, merge: null } },
  { kind: 'notice', itemId: '41', taskId: 't-s4', runId: null, title: 'Q41 · 协调助手', reason: '文章排版的第二稿好了，放在 drafts/second.md', since: at(70), read: true, workspaceId: 'w2', stuck: false, subtaskId: null },
  // 开工预检查出问题、等你选的计划
  { kind: 'plan', itemId: 'p-task-pre', taskId: 'task-pre', runId: null, title: '用 tools/gen-fixtures.mjs 生成 2000 条回归样例', reason: null, since: at(4), read: false, workspaceId: 'w1', stuck: false, subtaskId: null, plan: { revision: 1, version: 2, steps: 3, sessionId: 's1', conversation: 'P4 开发', preflight: preflight('p-task-pre'), canShare: true } },
];
const accounts = [
  { id: 'acc1', provider: 'feishu', displayName: '王某某（飞书单聊）', status: 'active', version: 1 },
  { id: 'acc2', provider: 'telegram', displayName: 'willem_bot_test', status: 'revoked', version: 2 },
];
// AU-01②：执行器检测，一个可用、一个没找到（AU-07 起设置首页按 withSettingsHome 换成结构化的检测结果）
const runtimes = [
  { runtime: 'codex', available: true, version: '0.166.0', executable: { path: 'C:\\Users\\willem\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', source: 'path' }, capabilities: {} },
  { runtime: 'claude', available: false, reason: '没找到 Claude Code', capabilities: {} },
];
// AU-20：系统提示词页的原文用真实的生成函数（和服务端 promptSettingsView 同一组），档案默认空（真实界面不预填）
const SAMPLE_PROJECT = { name: '〈项目名〉', rootPath: '〈项目目录〉' };
const promptSettings = {
  base: {
    coordinator: coordinatorInstructions(SAMPLE_PROJECT),
    specialist: roleInstructions({ name: 'developer', displayName: '开发助手' }, SAMPLE_PROJECT),
    reviewer: roleInstructions({ name: 'reviewer', displayName: '审阅助手' }, SAMPLE_PROJECT),
  },
  profile: null,
  profileMax: 4000,
};

// AU-21 编辑提示词：开发助手，项目 PalDock；三段默认空（真实界面不预填），截图时再填
const rolePromptBase = roleInstructions({ name: 'developer', displayName: '开发助手' }, { name: 'PalDock', rootPath: 'D:\\PalDock' });
const rolePrompt = { workspaceId: 'w1', role: 'developer', roleName: '开发助手', base: rolePromptBase, profile: null, prompt: null, final: rolePromptBase };
export const rolePromptFilled = (profile, parts) => {
  const prompt = { workspaceId: 'w1', role: 'developer', ...parts, version: 2, updatedAt: '2026-11-30T08:00:00Z' };
  return { ...rolePrompt, profile, prompt, final: withRolePrompt(withProfile(rolePromptBase, profile), parts) };
};

// AU-20 换新会话：开发助手正在跑一轮；还没开过会话的项目不列
const refreshPlan = {
  projects: [
    { workspaceId: 'w1', name: 'PalDock', conversations: 3, roles: [{ role: 'developer', name: '开发助手', busy: true }, { role: 'reviewer', name: '审阅助手', busy: false }] },
    { workspaceId: 'w2', name: '博客', conversations: 1, roles: [] },
  ],
  sessions: 6,
};

// AU-14 托管进程：进程卡的几种状态（在运行、已退出带退出码、停止中没能确认、长任务等结束 / 超时、日志过大），
// 任务群里挂在发起它的成员发言下；项目页「常驻进程」列表是还占着名额的那几个。运行时长按打开预览的时刻算。
const live = (min) => new Date(Date.now() - min * 60_000).toISOString();
const proc = (id, kind, name, status, patch = {}) => ({
  id, kind, workspaceId: 'w1', taskId: 'task-proc', subtaskId: 'sub-proc', runId: 'r-proc', role: 'developer', name,
  purpose: kind === 'job' ? '拿 3000 条样例跑一遍，汇报通过率和失败样例' : '给你在浏览器里看效果',
  command: kind === 'job' ? { executable: 'node', args: ['scripts/regression.mjs', '--cases', 'cases/all.jsonl'] } : { executable: 'npm', args: ['run', 'dev'] },
  cwd: 'D:\\projects\\demo\\demo01\\packages\\desktop-shell', readyCheck: kind === 'service' ? { port: 5173 } : null,
  resultCheck: kind === 'job' ? { file: 'out/regression.json' } : null, maxMinutes: kind === 'job' ? 180 : null, fingerprint: id, approvalId: null, replaces: null,
  status, outcome: null, outcomeText: null, pid: 4242, processStartedAt: live(95), childPid: 4250, childStartedAt: live(95), wrapperGone: false,
  logPath: `D:\\software\\PalDockCache\\logs\\hosted\\${id}.log`, exitCode: null, launchedAt: live(95), readyAt: null, endedAt: null, stopReason: null,
  notifiedAt: null, reportedAt: null, wokeAt: null, logWarnedAt: null, version: 3, createdAt: at(18), updatedAt: at(1),
  taskTitle: '跑回归测试并让网页一直运行', logBytes: 48_000, recentOutput: '', ...patch,
});
const viteOut = '  VITE v5.4.2  ready in 812 ms\n\n  ➜  Local:   http://localhost:5173/\n  ➜  Network: use --host to expose\n12:01:44 [vite] page reload src/App.tsx';
const procs = {
  web: proc('hp-web', 'service', '网页预览', 'running', { outcome: 'met', outcomeText: '存活满 10 秒，就绪检查通过', readyAt: live(94), logWarnedAt: at(5), recentOutput: viteOut, createdAt: at(18) }),
  api: proc('hp-api', 'service', '接口服务', 'exited', {
    command: { executable: 'node', args: ['server/index.js'] }, readyCheck: { port: 8080 }, outcome: 'unmet', exitCode: 1, launchedAt: at(16), endedAt: at(15), createdAt: at(17),
    outcomeText: '启动后就退出了，退出码 1。最后几行输出：\nError: listen EADDRINUSE: address already in use :::8080', recentOutput: 'server starting on :8080\nError: listen EADDRINUSE: address already in use :::8080\n    at Server.setupListenHandle [as _listen2] (node:net:1872:16)',
  }),
  stuck: proc('hp-stuck', 'service', '文档站', 'stopping', { command: { executable: 'python', args: ['-m', 'http.server', '8000'] }, readyCheck: { port: 8000 }, outcome: 'met', stopReason: 'user', endedAt: at(2), outcomeText: '没能确认停掉：又结束了 1 次，python.exe（PID 4250）还在运行', createdAt: at(14), recentOutput: 'Serving HTTP on :: port 8000 (http://[::]:8000/) ...' }),
  job: proc('hp-job', 'job', '回归测试', 'running', { recentOutput: '[1840/3000] 通过 1702，失败 138\n[1841/3000] case-1841 通过\n[1842/3000] case-1842 失败：期望 "已完成"，实际 "进行中"', logBytes: 312 * 1024 * 1024, logWarnedAt: at(3), createdAt: at(12) }),
  late: proc('hp-late', 'job', '性能基准', 'stopped', { maxMinutes: 60, outcome: 'unmet', stopReason: 'timeout', launchedAt: at(75), endedAt: at(15), createdAt: at(11), command: { executable: 'node', args: ['bench/run.mjs'] }, resultCheck: null, outcomeText: '超过最长运行时间 1 小时，PalDock 停掉了它，没有跑完', recentOutput: 'bench: warming up\nbench: round 41/100' }),
};
const sys = (id, body, min) => ({ ...msg(id, 'system', body, min), taskId: 'task-proc', replyElsewhere: false });
const procDetail = {
  ...au00Detail,
  task: { ...au00Detail.task, id: 'task-proc', title: '跑回归测试并让网页一直运行' },
  processes: Object.values(procs),
  talk: {
    ...au00Detail.talk,
    origin: [],
    messages: [
      sys(31, '常驻进程「网页预览」已启动并保持运行（任务「跑回归测试并让网页一直运行」启动的），目录 D:\\projects\\demo\\demo01\\packages\\desktop-shell。PalDock 核实过：存活满 10 秒、就绪检查通过。要停：桌面项目页「常驻进程」里点「停止」，或在飞书 / Telegram 单聊里发「/stop 网页预览」。', 17.5),
      sys(32, '常驻进程「接口服务」启动后就退出了，退出码 1（任务「跑回归测试并让网页一直运行」启动的）。PalDock 不会自动重启它，要用时让助手再启动。\n最后几行输出：\nError: listen EADDRINUSE: address already in use :::8080', 15),
      sys(33, '长任务「回归测试」的输出日志已经 312 MB（任务「跑回归测试并让网页一直运行」启动的），还在涨。PalDock 不会停它、也不截断日志；不需要了就停掉。要停：桌面项目页「常驻进程」里点「停止」，或在飞书 / Telegram 单聊里发「/stop 回归测试」。', 3),
      sys(34, '任务「跑回归测试并让网页一直运行」结束了，它启动的这些进程还在运行：\n- 「网页预览」（常驻进程，目录 D:\\projects\\demo\\demo01\\packages\\desktop-shell）：要停：桌面项目页「常驻进程」里点「停止」，或在飞书 / Telegram 单聊里发「/stop 网页预览」', 1),
    ],
  },
};
// 用量（AU-11）：近 7 天，Claude 有金额、Codex 没有；有开工会；按项目 / 任务 / 成员 / 模型各一份。
// 和真实报表一样：按成员时没记成员的两行（对话里的回合、当时未记录成员）没有 taskId、sessionId，不能点
const usageTotals = (runs, input, output, cache, cost, costRuns, usageRuns = runs) => ({ runs, usageRuns, inputTokens: input, outputTokens: output, cacheReadTokens: cache, cacheWriteTokens: Math.round(cache / 8), costUsd: cost, costRuns });
const usageRow = (key, label, totals, extra = {}) => ({ key, label, kind: null, taskId: null, sessionId: null, workspaceId: 'w1', category: 'work', ...totals, ...extra });
const usageReport = (by, rows) => ({
  from: '2026-11-20T00:00:00.000Z', to: '2026-11-26T10:20:00.001Z', by,
  total: usageTotals(64, 3_812_400, 286_900, 9_120_000, 41.2873, 38, 61),
  byCategory: { work: usageTotals(58, 3_640_100, 271_300, 8_700_000, 39.9021, 34, 55), kickoff: usageTotals(6, 172_300, 15_600, 420_000, 1.3852, 4, 6) },
  rows,
});
// 开工后的来回（AU-13 衡量）：两组都有数，没开的那组有改版前没记是谁的退回
const reworkGroup = (kickoff, tasks, reviewer, check, user, unknown, asks, usage) => ({ kickoff, tasks, reviewerReworks: reviewer, checkReworks: check, userReworks: user, unknownReworks: unknown, asks, kickoffUsage: usage });
const usageFixtures = {
  'usage.rework': {
    from: '2026-11-20T00:00:00.000Z', to: '2026-11-26T10:20:00.001Z',
    withKickoff: reworkGroup(true, 8, 3, 2, 1, 0, 4, usageTotals(6, 172_300, 15_600, 420_000, 1.3852, 4, 6)),
    withoutKickoff: reworkGroup(false, 12, 14, 6, 5, 3, 19, usageTotals(0, 0, 0, 0, null, 0, 0)),
  },
  'usage.report:project': usageReport('project', [
    usageRow('w1', 'PalDock', usageTotals(51, 3_102_000, 231_000, 7_900_000, 36.512, 31, 49)),
    usageRow('w1', 'PalDock', usageTotals(6, 172_300, 15_600, 420_000, 1.3852, 4, 6), { category: 'kickoff' }),
    usageRow('w2', '博客', usageTotals(5, 498_100, 37_300, 760_000, 3.3901, 3, 4)),
    usageRow('wp', '个人空间', usageTotals(2, 40_000, 3_000, 40_000, null, 0, 2)),
  ]),
  'usage.report:task': usageReport('task', [
    usageRow('task1', '界面改版：对话页、任务页、项目页按新稿重排，长内容只排版看得见的部分，窄窗口不横向滚动', usageTotals(22, 1_480_000, 112_000, 3_900_000, 18.204, 14, 21), { kind: 'task', taskId: 'task1' }),
    usageRow('task-au00', '让 tree.cjs 一直运行', usageTotals(12, 820_000, 61_000, 2_100_000, null, 0, 12), { kind: 'task', taskId: 'task-au00' }),
    usageRow('task-au00', '让 tree.cjs 一直运行', usageTotals(4, 120_300, 10_100, 300_000, 0.9852, 2, 4), { kind: 'task', taskId: 'task-au00', category: 'kickoff' }),
    usageRow('c1', '对话：P4 开发', usageTotals(17, 560_000, 41_000, 1_400_000, 11.1, 17, 17), { kind: 'conversation', sessionId: 's1' }),
    usageRow('task3', '打包 0.3.8', usageTotals(3, 92_000, 8_000, 120_000, 0.62, 1, 3), { kind: 'task', taskId: 'task3' }),
  ]),
  'usage.report:member': usageReport('member', [
    usageRow('m1', '开发助手 A · 界面改版：对话页、任务页、项目页按新稿重排', usageTotals(9, 910_000, 70_000, 2_500_000, 12.4, 9, 9), { kind: 'task', taskId: 'task1' }),
    usageRow('m2', '开发助手 B · 界面改版：对话页、任务页、项目页按新稿重排', usageTotals(7, 410_000, 30_000, 1_000_000, null, 0, 7), { kind: 'task', taskId: 'task1' }),
    usageRow(null, '对话里的回合', usageTotals(17, 560_000, 41_000, 1_400_000, 11.1, 17, 17), { kind: 'conversation' }),
    usageRow(null, '当时未记录成员', usageTotals(2, 30_000, 2_000, 0, null, 0, 1), { kind: 'task' }),
  ]),
  'usage.report:model': usageReport('model', [
    usageRow('opus', 'opus', usageTotals(38, 2_300_000, 170_000, 6_000_000, 41.2873, 38, 38), { workspaceId: null }),
    usageRow('gpt-5.5-codex', 'gpt-5.5-codex', usageTotals(20, 1_300_000, 100_000, 2_900_000, null, 0, 20), { workspaceId: null }),
    usageRow(null, '执行器默认（没回报具体模型）', usageTotals(6, 212_400, 16_900, 220_000, null, 0, 3), { workspaceId: null }),
  ]),
};
// 待办页（P5-01）：编的事，长标题、长备注、项目名、逾期、周期、等你确认、交办失败的任务、错过的提醒都有。
// 日子和时刻都用宿主同一个函数写（免得图上的星期和真的不一样）；「今天」是 2026-12-17（周四）15:00。
const todoNow = new Date(2026, 11, 17, 15, 0);
const when = (d, hh, mm = 0) => whenText(new Date(2026, 11, d, hh, mm), todoNow);
const day = (d) => dayText(`2026-12-${String(d).padStart(2, '0')}`, todoNow);
const todoItem = (id, title, extra = {}) => ({ id, version: 1, title, note: null, status: 'todo', statusText: '待办', importance: 2, project: null, projectId: null, plannedText: null, dueText: null, overdue: false, remindText: null, repeatText: null, occurrenceToday: false, pinned: false, needsConfirm: true, waitingOn: null, nextStep: null, reasons: [], task: null, closedText: null, ...extra });
export const todoBoard = {
  dateText: day(17),
  today: [
    todoItem('td1', '整理第四季度报销单据，把出差的火车票、住宿发票和打车记录按项目分开，周五前交给财务', { pinned: true, importance: 3, dueText: when(18, 18), reasons: ['你置顶的', '明天截止', '标了重要'], note: '酒店发票还缺一张，先找前台补开；打车记录从手机里导出' }),
    todoItem('td2', '吃药', { repeatText: '每天 21:00', remindText: when(17, 21), occurrenceToday: true, reasons: ['今天 21:00 提醒'] }),
    todoItem('td3', '给房东回消息', { dueText: when(16, 12), overdue: true, reasons: ['已过截止 1 天'] }),
    todoItem('td4', '首页导航改成两级菜单', { status: 'doing', statusText: '进行中', project: '官网改版', projectId: 'w1', reasons: [`从 ${day(15)}推过来的`], task: { id: 'task1', title: '首页导航改成两级菜单', status: 'failed', text: '失败了，等你定', attention: true } }),
    todoItem('td5', '买牛奶'),
  ],
  confirm: [todoItem('td6', '核对体检报告里的几项指标，看要不要复查', { status: 'waiting_confirm', statusText: '等你确认', task: { id: 'task3', title: '整理体检报告要点', status: 'succeeded', text: '做成了', attention: false } })],
  upcoming: [
    todoItem('td7', '交房租', { remindText: when(20, 9) }),
    todoItem('td8', '订春节回家的机票', { plannedText: day(22), importance: 3 }),
    todoItem('td9', '周会', { repeatText: '每周一 10:00', remindText: when(21, 10), project: '博客', projectId: 'w2' }),
  ],
  parked: [todoItem('td10', '学吉他', { status: 'postponed', statusText: '延期' }), todoItem('td11', '等小王把合同扫描件发过来', { status: 'waiting_others', statusText: '等别人', waitingOn: '小王', dueText: when(19, 18) })],
  closed: [
    todoItem('td12', '寄快递', { status: 'done', statusText: '完成', closedText: `${when(17, 11, 20)} 完成` }),
    todoItem('td13', '取消健身房年卡续费', { status: 'cancelled', statusText: '取消', closedText: `${when(16, 19, 5)} 取消` }),
  ],
  missed: [
    { todoId: 'td14', title: '交税', text: `错过 ${when(15, 16)}`, important: true, open: true },
    { todoId: 'td2', title: '吃药', text: `错过 2 次，最近 ${when(16, 21)}`, important: false, open: true },
    { todoId: 'td12', title: '寄快递', text: `错过 ${when(16, 9)}`, important: false, open: false },
  ],
};
// 项目页「这个项目的待办」（只读）：今天的带依据，其余按最早的日子
const projectTodos = {
  today: [
    todoItem('td4', '首页导航改成两级菜单', { status: 'doing', statusText: '进行中', project: 'PalDock', projectId: 'w1', reasons: [`从 ${day(15)}推过来的`] }),
    todoItem('td15', '给设计稿里的长标题换行规则补一条说明，发给小李核对', { project: 'PalDock', projectId: 'w1', dueText: when(17, 18), reasons: ['今天截止'] }),
  ],
  rest: [
    todoItem('td16', '发版前过一遍升级说明', { project: 'PalDock', projectId: 'w1', plannedText: day(19) }),
    todoItem('td17', '等小王确认接口字段', { status: 'waiting_others', statusText: '等别人', project: 'PalDock', projectId: 'w1', waitingOn: '小王', dueText: when(22, 12) }),
    todoItem('td18', '每周整理一次未合并的分支', { project: 'PalDock', projectId: 'w1', repeatText: '每周五 17:00', remindText: when(18, 17) }),
  ],
};
export const emptyTodoBoard = { dateText: day(17), today: [], confirm: [], upcoming: [], parked: [], closed: [], missed: [] };
// ---- 偏好页（P5-04）：数据都是编的；组合按真有的来（通知规则只有项目级和长期，监督 12-18 G5） ----
const prefItem = (id, text, over = {}) => ({
  id,
  version: 1,
  scope: 'long',
  kind: 'style',
  status: 'active',
  scopeText: '长期',
  kindText: '说话风格',
  text,
  where: '所有项目和个人空间',
  source: { quote: null, how: '你说的', channelText: '桌面', at: at(60), sessionId: 's1', messageId: 3 },
  validity: '一直有效',
  topic: null,
  rule: null,
  ruleText: null,
  notSent: false,
  expired: false,
  replacedBy: null,
  candidate: null,
  canAllProjects: false,
  canEditText: true,
  ...over,
});
const quiet = { v: 1, from: '09:00', to: '12:00', days: 'workday', tier: 'quiet' };
const prefSession = prefItem('pf1', '这个对话里汇报用表格', { scope: 'session', scopeText: '会话', where: '对话「P4 开发」', source: { quote: '记住，这个对话里汇报用表格', how: '你说的', channelText: '桌面', at: at(30), sessionId: 's1', messageId: 3 } });
const prefProjectRule = prefItem('pf2', '每周一到周五 09:00–12:00 按安静工作处理', { scope: 'project', scopeText: '项目', kind: 'notify', kindText: '通知规则', where: '项目「PalDock」', topic: 'notify.quiet', rule: quiet, ruleText: '每周一到周五 09:00–12:00，要你决定的事和结果先不弹，所有项目卡住了、或者盯着的事要叫你，照样叫你，12:00 把压住的一起告诉你', canEditText: false, source: { quote: '工作日上午别打扰', how: '你说的', channelText: '飞书', at: at(600), sessionId: null, messageId: null } });
const prefCommit = prefItem('pf3', '提交说明用中文，第一行不超过 50 字', { scope: 'project', scopeText: '项目', kind: 'project_rule', kindText: '项目规矩', where: '项目「PalDock」', source: { quote: '以后这个项目提交说明都写中文，第一行别太长', how: '助手按你这句话记的', channelText: '桌面', at: at(900), sessionId: 's1', messageId: 3 } });
const prefSilent = prefItem('pf4', '每天 23:00 到第二天 07:00 完全静音', { kind: 'notify', kindText: '通知规则', topic: 'notify.quiet', rule: { v: 1, from: '23:00', to: '07:00', days: 'every', tier: 'silent' }, ruleText: '每天 23:00 到第二天 07:00，什么都不弹，07:00 出摘要', canEditText: false });
const prefHold = prefItem('pf5', '今天别催我', { kind: 'notify', kindText: '通知规则', topic: 'notify.hold', rule: { v: 1, what: 'reminders' }, ruleText: '待办提醒先不弹，记在待办页，到期那天 09:00（那时有通知时段在管就等它结束）把压住的一起告诉你；要你决定的事照常问', canEditText: false, validity: '到 11 月 26 日（周四）为止' });
const prefPrivate = prefItem('pf6', '别叫我老板', { kind: 'personal', kindText: '私事', where: '只在个人空间用', canAllProjects: true });
const prefLong = prefItem('pf7', '给外部客户的邮件草稿都用敬语，落款写团队名，不写个人名，附件名带日期，正文先写结论再写细节，最后一段写下一步谁来做、什么时候做完', { notSent: true });
export const prefPage = {
  filter: 'all',
  places: [{ id: 'personal', name: '个人空间' }, { id: 'w1', name: 'PalDock' }, { id: 'w2', name: '博客' }],
  active: [prefSession, prefProjectRule, prefCommit, prefSilent, prefHold, prefPrivate, prefLong],
  notHere: [],
  paused: [prefItem('pf8', '周报写短一点', { status: 'paused' })],
  candidates: [
    prefItem('pf9', '喜欢用表格对比方案', { status: 'candidate', scope: 'project', scopeText: '项目', where: '项目「PalDock」', source: { quote: '做个表比一下这三个方案', how: '助手从你的说法里猜的', channelText: '桌面', at: at(20), sessionId: 's1', messageId: 3 }, candidate: { becomes: '项目「PalDock」', daysLeft: 7 } }),
  ],
  superseded: [prefItem('pf10', '上午 9 点到 11 点别打扰', { status: 'superseded', scope: 'project', scopeText: '项目', kind: 'notify', kindText: '通知规则', where: '项目「PalDock」', topic: 'notify.quiet', rule: { v: 1, from: '09:00', to: '11:00', days: 'every', tier: 'quiet' }, canEditText: false, replacedBy: '每周一到周五 09:00–12:00 按安静工作处理' })],
  expired: [prefItem('pf11', '今天别催我改需求文档', { kind: 'notify', kindText: '通知规则', topic: 'notify.hold', rule: { v: 1, what: 'reminders' }, canEditText: false, validity: '11 月 25 日（周三）结束，已过期', expired: true })],
};
const prefPageW1 = { ...prefPage, filter: 'w1', active: [prefProjectRule, prefCommit, prefSilent], notHere: [prefSession, prefPrivate, prefLong, prefHold] };
export const emptyPrefPage = { filter: 'all', places: prefPage.places, active: [], notHere: [], paused: [], candidates: [], superseded: [], expired: [] };

/** 项目页「记忆」块（P5-12）：决定在前，一条改过口，一条还在写，一条候选；内容都是编的。 */
export const memoryPageW1 = {
  workspaceId: 'w1',
  stateText: '正常',
  writable: true,
  canRetry: false,
  stale: false,
  unclean: 0,
  // 换版本时留的备份：比 mm2 晚，忘掉 mm2 的确认里要写哪天自动清掉
  backups: [{ at: at(60), deleteAt: new Date(Date.parse(at(60)) + 14 * 86_400_000).toISOString() }],
  items: [
    { id: 'mm1', kind: 'Decision', status: 'active', text: '记账本决定用 SQLite，因为要离线运行', sourceText: '你在桌面说的', createdAt: at(300), supersedes: null, sessionId: 's1', sourceMessageId: 12 },
    { id: 'mm2', kind: 'Fact', status: 'active', text: '支付回调的超时是 30 秒', sourceText: '协调助手记的（你那一轮说的）', createdAt: at(120), supersedes: 'mm0', sessionId: null, sourceMessageId: null },
    { id: 'mm3', kind: 'Fact', status: 'pending', text: '导出的文件名带日期', sourceText: '你在项目页写的', createdAt: at(1), supersedes: null, sessionId: null, sourceMessageId: null },
    { id: 'mm0', kind: 'Fact', status: 'superseded', text: '支付回调的超时是 10 秒', sourceText: '你在桌面说的', createdAt: at(900), supersedes: null, sessionId: null, sourceMessageId: null },
  ],
  candidates: [{ id: 'mc1', kind: 'Fact', text: '导出用 UTF-8 带 BOM', quote: '导出的表格用 Excel 打开别乱码', createdAt: at(30) }],
};
export const memoryPageEmpty = { ...memoryPageW1, workspaceId: 'w2', items: [], candidates: [], backups: [] };
export const memoryPageMac = { ...memoryPageW1, stateText: '这一版 macOS 上没有项目记忆', writable: false, items: [], candidates: [] };

/** 助手设置（P5-09）：缺省档。 */
export const assistantSettings = { style: 'plain', proactivity: 'mid', morningAt: '08:30', dailyCap: null, updatedAt: null };

export const fixtures = { 'task.get': taskDetail, 'task.get:task-proc': procDetail, 'process.list:w1': [procs.web, procs.stuck, procs.job], 'process.list': [], 'process.stop': procs.web, 'task.get:task-au00': au00Detail, 'task.get:task-mention': mentionDetail, 'member.profile:task-au00': au00Profile, 'task.get:task3': singleDetail, 'run.get': singleRun0, 'task.get:task-kick': kickWaitingDetail, 'task.get:task-kick2': kickStartedDetail, 'task.get:task-kick3': kickAskingDetail, 'workspace.list': workspaces, 'chat.sessions': sessions.filter((s) => s.workspaceId === 'w1'), 'chat.get': detail, 'chat.overview': overview, 'attention.list': attentionItems, 'task.list:w2': [], 'prompts.get': promptSettings, 'profile.set': promptSettings, 'sessions.refreshPlan': refreshPlan, 'rolePrompt.get': rolePrompt, 'rolePrompt.set': rolePrompt, 'sessions.refresh': refreshPlan, 'workspace.stats': [{ workspaceId: 'w1', tasks: 5, active: 2, conversations: 3 }, { workspaceId: 'w2', tasks: 0, active: 0, conversations: 1 }], 'recovery.report': [], 'restore.notice': null, 'auto.list': autoList, 'cleanup.list': [cleanupProposed], 'cleanup.scan': cleanupScan, 'project.assistants': projectView, 'notice.ack': null, 'task.list': taskList, ...usageFixtures, 'todo.board': todoBoard, 'pref.page': prefPage, 'pref.page#{"filter":"w1"}': prefPageW1, 'pref.act': { receipt: '「周报写短一点」恢复了。' }, 'pref.edit': { receipt: '改好了：「汇报先给结论」（原来是「汇报简短」）。' }, 'pref.rule': { receipt: '加好了：每天 14:00–16:00 按安静工作处理。' }, 'personal.export': { version: 1, exportedAt: '2026-12-18T02:00:00.000Z', todos: [{ id: 'td1', title: '交周报' }], todoTriggers: [], dayPlans: [], preferences: [{ id: 'pf1', text: '汇报先给结论' }] }, 'personal.clear': { receipt: '清除了：偏好 11 条，个人空间的待办 2 条（连提醒和今日次序）。项目里的待办没动：项目「PalDock」3 条。以前自动留的数据库备份（backups 目录）里还有清除前的数据，不在这次清除范围内。' }, 'todo.act': { receipt: '好，「买牛奶」标成完成了；提醒也停了。' }, 'todo.add': { added: true, receipt: '记下了：买牛奶（记在个人待办）。' }, 'todo.delegate': { receipt: '交给项目「官网改版」了。', taskId: 'task1' }, 'todo.ofTask': [], 'todo.ofProject': { today: [], rest: [] }, 'todo.ofProject:w1': projectTodos, 'memory.page:w1': memoryPageW1, 'memory.page:w2': memoryPageEmpty, 'memory.forget': { receipt: '忘掉了 1 条。' }, 'memory.clear': { receipt: '清掉了这个项目的 4 条记忆。' }, 'todo.ofTask:task1': [{ id: 'td4', title: '首页导航改成两级菜单', statusText: '进行中' }], 'focus.get': { active: true, mode: 'exceptions', until: '2026-11-26T12:00:00Z', exceptions: [{ kind: 'workspace', id: 'w1', label: '项目「PalDock」' }], rules: [], lastSummary: null }, 'assistant.settings': assistantSettings, 'assistant.saveSettings': assistantSettings, 'briefs.ofSession': [],
  // 设置页只看桌面外壳的几节
  'channel.overview': [], 'channel.pairings': [], 'channel.accounts': accounts, 'channel.groups': [], 'agent.settings': { agents: profiles.map((profile, i) => ({ profile, check: checks[i] })), runtimes },
  'external.list': [], 'agent.overrides': [],
  // 对外接口的配置模板（设置页最后那个折叠行要看得到）
  'external.config': JSON.stringify({ mcpServers: { paldock: { command: 'C:\\Users\\me\\AppData\\Local\\Programs\\PalDock\\PalDock.exe', args: ['external-mcp.mjs'], env: { PALDOCK_EXTERNAL_TOKEN: '<令牌>' } } } }, null, 2),
  'service.status': { version: '0.4.0-ux.3', dbVersion: 58, startedAt: '2026-11-26T08:00:00Z', interruptedRuns: 0, runtime: 'claude, codex' },
  // AU-01②：Claude 读到了，Codex 没读到（页面上显示「没读到 Codex 的模型列表」和「重新读取」）
  'agent.models:claude': [{ id: 'opus', label: 'Opus（最新）', isDefault: false }, { id: 'sonnet', label: 'Sonnet（最新）', isDefault: false }], 'agent.models:codex': [] };
/** 和页面的预览桥一样把参数排好键序，拼成「命令#参数」（previewServer 先认它）。 */
const exactKey = (name, args) => `${name}#${JSON.stringify(args, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v))}`;
const zhClock = (iso) => new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
withSettingsHome(fixtures);

/**
 * 设置首页（AU-07）要的示例数据：项目授权、诊断、执行器检测（Codex 正常、Claude Code 没登录）、测试连接的结果，
 * 以及「保存后会这样」——用产品里的 settingsPreview 按页面会发的每一组参数算好（预览桥按全部参数取）。
 * 免打扰改成这次打开时起 90 分钟后结束（页面按真实时间算还剩多久）。
 */
export function withSettingsHome(f, { versionLow = false } = {}) {
  const projects = f['workspace.list'].filter((w) => w.kind === 'project');
  const nowMs = Date.now();
  const until = new Date(Math.ceil((nowMs + 90 * 60_000) / 60_000) * 60_000).toISOString();
  if (f['focus.get']?.active) f['focus.get'] = { ...f['focus.get'], until };
  const grant = (w, i) => ({ workspaceId: w.id, access: i % 3 === 1 ? 'readonly' : 'project', approver: i % 2 === 1 ? 'me' : 'coordinator', network: i === 0 ? 'delegated' : 'off', externalMcp: i === 0 ? ['figma'] : [], version: 3 });
  f['project.grants'] = projects.map(grant);
  f['service.status'] = { ...f['service.status'], dataRoot: 'D:\\PalDockData' };
  f['service.diskUse'] = { bytes: { database: 523 * 1024 * 1024, backups: 2.4 * 1024 * 1024 * 1024, worktrees: 890 * 1024 * 1024, artifacts: 41.5 * 1024 * 1024, logs: 812 * 1024, memory: 0, personal: 2048, other: 1.5 * 1024 * 1024 }, unread: 2, free: 118.4 * 1024 * 1024 * 1024, at: '2026-12-24T02:00:00.000Z' };
  const oldFile = (kind, name, label, bytes, at) => ({ id: `${kind}/${name}`, kind, label, bytes, at, changedAt: 1 });
  const files = [
    oldFile('upgrade_backup', 'a', '数据库第 60 版，升级前', 520 * 1024 * 1024, '2026-11-02T02:00:00Z'),
    oldFile('upgrade_backup', 'b', '数据库第 61 版，升级前', 530 * 1024 * 1024, '2026-11-08T02:00:00Z'),
    oldFile('process_log', 'p1', '名字特别长的演示网页服务'.repeat(8), 210 * 1024 * 1024, '2026-11-10T02:00:00Z'),
    oldFile('replaced_data', 'r', '恢复时换下来的数据', 700 * 1024 * 1024, '2026-11-01T02:00:00Z'),
  ];
  f['oldFiles.list'] = { files, links: ['D:\\PalDockData\\logs\\hosted'] };
  f['oldFiles.remove'] = { removed: 2, bytes: 740 * 1024 * 1024, kept: [{ label: '数据库第 61 版，升级前', why: 'busy' }] };
  f.__diagnostics = [
    { name: 'program.json', about: '程序和系统的版本、本地服务现在的状态', text: '{\n  "版本": "0.6.0",\n  "系统": "win32"\n}\n', log: false },
    { name: 'starts.json', about: '每次启动、退出、恢复和出错的时间和代号，没有原话', text: '{\n  "记录": []\n}\n', log: false },
    { name: 'runs.json', about: '最近 200 次运行：结果、原因代号、用时', text: `${'{ "状态": "succeeded", "结束原因": "done" }\n'.repeat(400)}`, log: false },
    { name: 'logs/service-2026-12-24.log', about: '日志原文：完整的路径和网址尽量抹掉了，但可能还有相对路径、文件名、命令、别的程序的名字和你写的字', text: `2026-12-24T01:02:03.004Z open <项目 1>/${'很长的文件名'.repeat(40)}.ts\n<img src=x onerror="window.__xss=1">\n`, log: true },
  ];
  f['service.diagnostics'] = { dataRoot: 'D:\\PalDockData', logDir: 'D:\\PalDockData\\logs', logRetentionDays: 14, backups: 2, backupDir: 'D:\\PalDockData\\backups' };
  const codex = versionLow
    ? { runtime: 'codex', available: false, version: '0.152.0', minimumVersion: '0.166.0', reason: 'Codex 0.152.0 版本过低，需要 0.166.0 或更高，请升级', executable: { path: 'C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\resources\\codex.exe', source: 'configured' }, capabilities: {} }
    : { runtime: 'codex', available: true, version: '0.171.0', minimumVersion: '0.166.0', executable: { path: 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', source: 'npm-shim' }, capabilities: {} };
  const claude = { runtime: 'claude', available: false, version: '2.1.330', minimumVersion: '2.1.325', loggedIn: false, reason: 'Claude Code 未登录，请先在终端运行 claude 登录', executable: { path: 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js', source: 'npm-shim' }, capabilities: {} };
  const runtimes = projects.length === 0 ? [{ runtime: 'codex', available: false, reason: '没找到 Codex', capabilities: {} }, { runtime: 'claude', available: false, reason: '没找到 Claude Code', capabilities: {} }] : [codex, claude];
  f['agent.settings'] = { ...f['agent.settings'], runtimes, tests: {} };
  // Codex 的登录只在测试连接时查（设置首页加载时不查），所以只有测试结果里有 loggedIn
  for (const d of runtimes) f[`agent.testConnection:${d.runtime}`] = { discovery: d.runtime === 'codex' && d.available ? { ...d, loggedIn: true } : d, testedAt: new Date(nowMs).toISOString(), ms: d.runtime === 'codex' ? 1240 : 830 };
  for (const name of ['project.setGrant', 'workspace.setRemoteApprovalLevel', 'focus.end']) f[name] = null;
  f['focus.set'] = f['focus.get'];

  // 「谁替我批」：每个项目四个选择的全部组合（项目多时只算前两个的全部组合，其余只算现在的）
  const LEVELS = ['L0', 'L1', 'L2'];
  const combos = ['project', 'readonly', 'full'].flatMap((access) => ['coordinator', 'me'].flatMap((approver) => ['delegated', 'off'].flatMap((network) => LEVELS.map((remoteApprovalLevel) => ({ access, approver, network, remoteApprovalLevel })))));
  projects.forEach((w, i) => {
    const g = grant(w, i);
    const own = { access: g.access, approver: g.approver, network: g.network, remoteApprovalLevel: w.remoteApprovalLevel };
    for (const c of i < 2 ? combos : [own]) {
      f[exactKey('settings.preview', { workspaceId: w.id, ...c })] = settingsPreview({ grant: c, remoteApprovalLevel: c.remoteApprovalLevel, focus: undefined, nowMs, workspaceMode: w.workspaceMode, clock: zhClock });
    }
  });
  // 「什么事还会打扰我」：现在的、关掉、各档时长 × 例外的几种选法（服务端用 focus.set 同一份算法，这里照着算）
  const current = f['focus.get'].active ? { mode: f['focus.get'].mode, until, exceptions: f['focus.get'].exceptions, setAt: '' } : undefined;
  const base = { access: 'project', approver: 'coordinator', network: 'delegated', remoteApprovalLevel: 'L0' };
  const disturb = (focusArg, state) => (f[exactKey('settings.preview', focusArg === undefined ? base : { ...base, focus: focusArg })] = settingsPreview({ grant: base, remoteApprovalLevel: 'L0', focus: state, nowMs, clock: zhClock }));
  disturb(undefined, current);
  disturb(null, undefined);
  const label = (e) => (e.kind === 'all' ? '所有项目' : `项目「${projects.find((w) => w.id === e.id)?.name}」`);
  const ids = projects.slice(0, 2).map((w) => ({ kind: 'workspace', id: w.id }));
  const sets = [[{ kind: 'all' }], [], ...ids.map((e) => [e]), ids, [...ids].reverse()];
  for (const minutes of [30, 60, 120, 240, 480, ...Array.from({ length: 8 }, (_, k) => 85 + k)]) {
    const end = new Date(nowMs + minutes * 60_000).toISOString();
    for (const exceptions of sets) disturb({ minutes, mode: 'exceptions', exceptions }, { mode: 'exceptions', until: end, exceptions: exceptions.map((e) => ({ ...e, id: e.id ?? '', label: label(e) })), setAt: '' });
    disturb({ minutes, mode: 'silent', exceptions: [] }, { mode: 'silent', until: end, exceptions: [], setAt: '' });
  }
  return f;
}

/** 设置首页：项目多（7 个，超过 5 个要收起），用来看「还有 N 个项目」。 */
export function manyProjectsFixtures() {
  const f = structuredClone(fixtures);
  const extra = ['家庭账本', '客户回归测试集（2026 Q4，多语言长名字示例项目）', 'invoice-ocr', '博客图床', '旧官网'].map((name, i) => ws(`wm${i}`, name, i === 1 ? 'D:\\work\\clients\\示例客户\\regression-2026q4-multilingual\\packages\\runner\\fixtures-and-reports' : `D:\\work\\${name}`));
  f['workspace.list'] = [...f['workspace.list'].filter((w) => w.kind === 'project'), ...extra, personal];
  return withSettingsHome(f);
}

/** 设置首页：Codex 版本太低（测试连接的第三种结果）。 */
export function versionLowFixtures() {
  return withSettingsHome(structuredClone(fixtures), { versionLow: true });
}


/**
 * 放大的示例数据（AU-01 量大数据重绘、检查滚动）：一个对话 2000 条消息、一个任务 60 个节点加 500 条团队动态、500 个任务，乘 scale。
 */
export function bigFixtures(scale = 1) {
  const SIZE = { messages: 2000 * scale, nodes: 60 * scale, timeline: 500 * scale, tasks: 500 * scale };
  const f = structuredClone(fixtures);
  const chat = f['chat.get'];
  const baseMessages = chat.messages;
  // 每 250 条夹一条 8000 字的长消息：实际高度和估计高度差很多（量滚动条会不会乱跳）
  const long = '很长的一段说明，'.repeat(1000);
  chat.messages = Array.from({ length: SIZE.messages }, (_, i) => ({ ...baseMessages[i % baseMessages.length], id: i + 1, createdAt: at(SIZE.messages - i), ...(i % 250 === 100 ? { body: long } : {}) }));

  const plan = f['task.get'].plan;
  const [baseNode] = plan.nodes;
  plan.nodes = Array.from({ length: SIZE.nodes }, (_, i) => {
    const key = `n${i + 1}`;
    return {
      ...structuredClone(baseNode),
      node: { ...baseNode.node, position: i + 1, key, title: `第 ${i + 1} 步：${baseNode.node.title}`, dependsOn: i > 0 ? [`n${i}`] : [] },
      subtask: { ...baseNode.subtask, id: `sub${i + 1}` },
    };
  });
  const baseEntries = plan.timeline.entries;
  plan.timeline = {
    states: plan.nodes.map((n) => ({ nodeKey: n.node.key, owner: '开发助手', waitingOn: null, next: '已完成' })),
    entries: Array.from({ length: SIZE.timeline }, (_, i) => ({ ...baseEntries[i % baseEntries.length], at: at(SIZE.timeline - i), nodeKey: `n${(i % SIZE.nodes) + 1}` })),
  };
  // 最后一条是一次只出现一次的审批申请：从「待我处理」点开要滚到很远的地方（#/task/task1?approval=appr_far）
  Object.assign(plan.timeline.entries.at(-1), { kind: 'request', ref: 'appr_far', text: '申请：运行：dist\\snake.exe --far-away（最后一条）' });

  const baseRows = f['task.list'];
  f['task.list'] = Array.from({ length: SIZE.tasks }, (_, i) => {
    const row = structuredClone(baseRows[i % baseRows.length]);
    row.task = { ...row.task, id: `big-task-${i}`, title: `${row.task.title}（${i + 1}）` };
    return row;
  });
  return { fixtures: f, size: SIZE };
}


/**
 * 起一个本机预览服务：页面是 apps/desktop/static，preload 桥换成按 fixtures 回答的假桥。
 * 按参数区分的示例数据写成「命令:任务 ID」「命令:执行器」（AU-00 起）、「命令:项目 ID」（AU-19）或「命令:会话 ID」，没有时用命令名那份；
 * 要按全部参数区分的（设置首页的预览，AU-07）写成「命令#参数 JSON（键按字母排）」，先认它；
 * localStorage「preview.pick」是选文件夹对话框选中的路径（不设就是取消）；「preview.save」是另存对话框选的文件夹（不设就是取消，存的内容记在 window.__saved），「preview.saveError」设了就当写文件失败、回这句原因；「preview.hold」里列出的命令一直不回（AU-01② 截「正在读取」和切页骨架）；「preview.delay」写成「命令:毫秒,…」，
 * 这些命令晚这么久才回（量骨架和输入保留；回的是请求那一刻的数据，和真实服务一样）；
 * 页面订阅的持久事件回调存在 window.__previewEvent，测量脚本用它模拟事件触发的重绘。
 */
export function previewServer(data = fixtures) {
  const stub = `window.paldock = {
  __f: ${JSON.stringify(data)},
  request: async (name, args) => { if ((localStorage.getItem('preview.hold') ?? '').split(',').includes(name)) return new Promise(() => {}); const f = window.paldock.__f; const exact = name + '#' + JSON.stringify(args ?? {}, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)); const key = name + ':' + (args?.taskId ?? args?.executor ?? args?.workspaceId ?? args?.by ?? args?.sessionId ?? ''); const hit = exact in f ? exact : key in f ? key : name; const reply = hit in f ? { ok: true, value: f[hit] } : { ok: false, code: 'not_found', message: '预览里没有 ' + name }; const delay = (localStorage.getItem('preview.delay') ?? '').split(',').map((x) => x.split(':')).find(([n]) => n === name); if (delay) await new Promise((r) => setTimeout(r, Number(delay[1]))); return reply; },
  status: async () => ({ state: 'connected', interruptedRuns: 0 }),
  pickProject: async () => localStorage.getItem('preview.pick') ?? undefined, saveFile: async (name, content) => { (window.__saved ??= []).push({ name, content }); const dir = localStorage.getItem('preview.save'); const error = localStorage.getItem('preview.saveError'); return error ? { saved: false, error } : dir ? { saved: true, path: dir + '/' + name } : { saved: false }; }, openUrl: async (url) => { (window.__opened ??= []).push(['url', url]); return true; }, reveal: async (path) => { (window.__opened ??= []).push(['reveal', path]); }, onEvent: (fn) => ((window.__previewEvent = fn), () => {}), onEphemeral: (fn) => ((window.__previewEphemeral = fn), () => {}), onStatus: () => () => {}, onNavigate: () => () => {}, debugCrashService: async () => {}, setKeepAwake: async () => {},
  backups: async () => window.paldock.__f.__backups ?? [],
  diagnostics: async () => { if (localStorage.getItem('preview.diagError')) throw new Error('读不到日志'); return window.paldock.__f.__diagnostics; },
  saveDiagnostics: async (names) => { (window.__savedDiag ??= []).push(names); return { saved: true, path: 'D:/下载/paldock-diagnostics.zip' }; },
  restore: async (name) => void (window.paldock.__restored = name),
  desktopSettings: async () => ({ lifecycle: 'tray', packaged: true, keepAwakeForJobs: true, shortcut: 'CommandOrControl+Alt+Space', avatars: [{ id: 'a1b2c3d4e5f6', name: '小橘', author: '某画师', license: 'CC-BY-4.0', poses: {} }], pet: { enabled: true, size: 'm', opacity: 1, alwaysOnTop: true, reducedMotion: 'system', avatar: 'a1b2c3d4e5f6', positions: {} } }),
};`;
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/stub.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(stub);
    try {
      let body = await readFile(join(root, path === '/' ? 'index.html' : path));
      if (path === '/') body = Buffer.from(body.toString().replace('<script type="module"', '<script src="stub.js"></script><script type="module"'));
      res.writeHead(200, { 'content-type': TYPES[extname(path || '.html')] ?? 'text/html' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(0);
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

/**
 * 一个项目都没有（AU-16）：只有个人空间，对话页落在个人空间的对话里（空的），桌宠也落在这里。
 */
export function noProjectFixtures() {
  const f = structuredClone(fixtures);
  const space = { ...session('sp', 'wp', '新对话', 1), titleSource: 'default' };
  f['workspace.list'] = [personal];
  f['workspace.stats'] = [{ workspaceId: 'wp', tasks: 0, active: 0, conversations: 1 }];
  f['chat.sessions'] = [space];
  f['chat.get'] = { session: space, messages: [], notices: [], wakes: [], summary: null, cleanups: [], plans: [], gitOps: [], questions: [] };
  f['chat.overview'] = [{ session: space, workspaceName: '个人空间', waiting: false, unread: 0, last: null }];
  f['attention.list'] = [];
  f['task.list'] = [];
  f['focus.get'] = { active: false, mode: null, until: null, exceptions: [], rules: [], lastSummary: null };
  return withSettingsHome(f);
}

/**
 * 对话页左栏按项目分组（2026-12-04）：三个项目加个人空间。PalDock 13 个对话（多到要滚动），博客一个都没有，
 * 家庭账本两个、其中一个在等你（截图时把它折叠起来），个人空间一个。项目名都是编的。
 */
export function groupedChatFixtures() {
  const f = structuredClone(fixtures);
  const ledger = ws('w3', '家庭账本（一个名字很长、左栏放不下要省略的项目）');
  f['workspace.list'] = [workspaces[0], workspaces[1], ledger, personal];
  const titles = ['周报整理', '依赖升级', '打包脚本', '桌宠动画', '日志落盘', '断线重连', '图标替换', '设置页文案', '性能测量'];
  const extra = titles.map((title, i) => ({ session: session(`sx${i}`, 'w1', title, 300 + i * 90), workspaceName: 'PalDock', waiting: false, unread: 0, last: { body: title, at: at(300 + i * 90) }, channel: null }));
  const w1 = overview.filter((r) => r.session.workspaceId === 'w1').map((r) => ({ ...r, waiting: r.session.sessionId === 's1' }));
  const ledgerRows = [
    { session: session('l1', 'w3', '三月的账对不上', 45), workspaceName: ledger.name, waiting: true, unread: 0, last: { body: '有两笔要你确认', at: at(12) }, channel: 'feishu' },
    { session: session('l2', 'w3', '导出表格', 2400), workspaceName: ledger.name, waiting: false, unread: 0, last: null, channel: null },
  ];
  const space = { session: session('sp', 'wp', '周末去哪', 70), workspaceName: '个人空间', waiting: false, unread: 0, last: { body: '好的', at: at(60) }, channel: null };
  f['chat.overview'] = [...w1, ...extra, ...ledgerRows, space];
  f['chat.get:sp'] = { ...f['chat.get'], session: space.session, messages: [], notices: [], wakes: [], plans: [], cleanups: [], questions: [], tasks: [] };
  return f;
}

/**
 * 简报卡片（P5 第四片包 5）：个人空间的对话里两条消息之间插着今天的简报（五节、巡检两条 GitHub 来的，一条标题里埋着尖括号），
 * 后面一份「你回来了」（只一个按钮）和一份过了上限没弹的。标题、仓库都是编的。
 */
export function briefFixtures() {
  const f = structuredClone(fixtures);
  const space = session('sp', 'wp', '随便聊聊', 200);
  f['workspace.list'] = [ws('w1', '商城后台', 'D:\\projects\\shop'), personal];
  f['chat.overview'] = [{ session: space, workspaceName: '个人空间', waiting: false, unread: 0, last: { body: '好', at: at(5) }, channel: null }];
  const m = (id, role, body, min) => ({ ...msg(id, role, body, min), sessionId: 'sp' });
  f['chat.get:sp'] = { session: space, messages: [m(1, 'user', '早', 190), m(2, 'assistant', '早，今天要先看哪件？', 189), m(3, 'user', '好', 5)], notices: [], wakes: [], summary: null, cleanups: [], plans: [], gitOps: [], questions: [], tasks: [] };
  const hostile = '<b>结算页</b> 支付回调超时，<img src=x onerror=alert(1)> 一个很长很长的标题要在窄窗口里折行而不是把卡片撑宽撑出横向滚动条';
  f['briefs.ofSession:sp'] = [
    {
      id: 'brf1', kind: 'morning', title: '今天的简报', at: at(120), quietText: null, jump: null,
      countsLine: '完成了 1 个任务，1 个项目健康变了，新 issue 1 条，Actions 失败 1 条，错过 1 次提醒，3 件等你，今天先做 2 条。',
      sections: [
        { key: 'today', head: '今天先做', lines: ['1. 「交房租」', '2. 「回复物业的邮件」'], jump: { label: '看今天的次序', to: 'today' } },
        { key: 'missed', head: '错过的提醒', lines: ['「买牛奶」 错过 2 次'] },
        { key: 'waiting', head: '等你的', lines: ['等你批 1 件', '等你确认的计划 1 个', '等你确认做完了没有：「买牛奶」'], jump: { label: '去看待批的', to: 'approvals' } },
        { key: 'changes', head: '各项目的变化', lines: ['商城后台：完成了 #a1b2c3「修结算页」，健康 正常→有风险'] },
        {
          key: 'inspection', head: '巡检', lines: ['商城后台：新 issue #51，Actions 失败 1'],
          hits: [
            { hitId: 'h51', workspaceId: 'w1', text: `新 issue #51：${hostile}`, url: 'https://github.com/acme/shop/issues/51' },
            { hitId: 'h52', workspaceId: 'w1', text: 'main Actions 失败，工作流 CI', url: null },
          ],
        },
      ],
    },
    { id: 'brf2', kind: 'return', title: '你回来了', at: at(60), quietText: null, countsLine: '1 件等你，今天先做 2 条。', sections: [{ key: 'today', head: '今天先做', lines: ['1. 「交房租」', '2. 「回复物业的邮件」'] }, { key: 'waiting', head: '等你的', lines: ['等你确认做完了没有：「买牛奶」'] }], jump: { label: '去看等你确认的', to: 'confirm_todos' } },
    { id: 'brf3', kind: 'return', title: '你回来了', at: at(30), quietText: '过了今天的主动消息上限，这一份没弹通知。', countsLine: '新 PR 1 条。', sections: [], jump: null },
  ];
  f['steward.handOver'] = { ok: true, text: '交给助手了，在「商城后台」的对话里回你。', sessionId: 's1' };
  // 「今天先到这」（P5-10）：当场那张卡（三栏，下一步能点），第二天当天的简报第一节「昨天停在哪」
  const evening = session('sp2', 'wp', '晚上', 300);
  f['chat.get:sp2'] = { session: evening, messages: [{ ...msg(11, 'user', '今天先到这', 240), sessionId: 'sp2' }, { ...msg(12, 'system', '好，今天先到这。收了一下：做完 2 件，卡着 2 件，下一步 2 件，卡片在下面。明天当天的简报从这里接着说。', 239), sessionId: 'sp2' }], notices: [], wakes: [], summary: null, cleanups: [], plans: [], gitOps: [], questions: [], tasks: [] };
  const next = [
    { text: '「写周报」：补上数据那一节', to: { kind: 'chat', workspaceId: 'wp', sessionId: 'sp' } },
    { text: '明天先做：「约体检」', to: { kind: 'todos' } },
  ];
  f['briefs.ofSession:sp2'] = [
    {
      id: 'dayend1', kind: 'day_end', title: '今天先到这', at: at(239), quietText: null, jump: null, countsLine: '做完 2 件 · 卡着 2 件 · 下一步 2 件',
      sections: [
        { key: 'done', head: '已完成', lines: ['「寄快递」', '#a1b2c3「导出报表」'] },
        { key: 'stuck', head: '卡在哪', lines: ['等你确认做完了没有：「交房租」', '在等法务：「合同盖章」'] },
        { key: 'next', head: '下一步', lines: [], links: next },
      ],
    },
    {
      id: 'brf9', kind: 'morning', title: '今天的简报', at: at(20), quietText: null, jump: null, countsLine: '今天先做 1 条。',
      sections: [
        { key: 'yesterday', head: '昨天停在哪', lines: ['做完了 2 件', '等你确认做完了没有：「交房租」（已经处理了）', '在等法务：「合同盖章」'], links: [{ ...next[0], text: '「写周报」（做完了）' }, next[1]] },
        { key: 'today', head: '今天先做', lines: ['1. 「约体检」'], jump: { label: '看今天的次序', to: 'today' } },
      ],
    },
  ];
  return f;
}

/** 添加项目（2026-12-04 缺陷 A）：选中的文件夹已经是仓库，加好后是 w9；目录里已经列着它（模拟加好后的列表）。 */
export function addProjectFixtures() {
  const f = structuredClone(fixtures);
  const added = ws('w9', '新加的项目');
  f['workspace.inspect'] = { state: 'repo', path: added.rootPath };
  f['workspace.add'] = added;
  f['workspace.list'] = [...workspaces, added];
  return f;
}

/**
 * 项目管家（P5 第三片界面，稿 p5-slice3-screens.md 七张图）：看板四个项目，项目页「近况」「关注规则」「巡检」。
 * 名字、仓库、标题都是编的；外部文字里放了尖括号和脚本样的字，核对界面按纯文字画。
 */
export function stewardFixtures() {
  const f = structuredClone(fixtures);
  const report = ws('w2', '报表系统', 'D:\\projects\\report');
  f['workspace.list'] = [ws('w1', '商城后台', 'D:\\projects\\shop'), report, ws('w3', '小账', 'D:\\projects\\ledger'), ws('w4', '旧官网', 'D:\\projects\\site-old'), personal];
  const head = (workspaceId, name, over = {}) => ({ workspaceId, name, stage: 'iterating', stageText: '迭代', stageNote: null, health: 'ok', healthText: '正常', basis: null, recovered: false, milestone: null, ...over });
  const basis = (atText, text, kind = 'check') => ({ kind, at: at(10), atText, text, ref: 'h1' });
  f['steward.board'] = {
    summary: '4 个项目 · 1 个有风险',
    empty: null,
    rows: [
      { ...head('w2', '报表系统', { stage: 'released', stageText: '待确认上线', stageNote: '没有发布证据', health: 'risk', healthText: '有风险', basis: basis('12-22 13:55', '默认分支 Actions 运行失败（工作流 CI）') }), waiting: 0, inspect: { state: 'hits', text: '13:55 2 条' } },
      { ...head('w1', '商城后台', { basis: basis('12-22 15:10', '默认分支 Actions 运行恢复了（工作流 CI）'), recovered: true, milestone: { title: '支付改版', on: '2026-12-28', text: '12-28 支付改版', daysPast: 0 } }), waiting: 2, inspect: { state: 'recovered', text: '15:10 恢复' } },
      { ...head('w3', '小账', { stage: 'released', stageText: '已上线', health: 'unknown', healthText: '未知', basis: null, milestone: { title: '春节活动', on: '2027-01-05', text: '01-05 春节活动', daysPast: 0 } }), waiting: 1, inspect: { state: 'none', text: '没接' } },
      { ...head('w4', '旧官网', { health: 'stale', healthText: '待更新', basis: basis('11-20', '最后一次提交 11-20，30 天没有新证据', 'commit') }), waiting: 0, inspect: { state: 'off', text: '关着' } },
    ],
  };
  const item = (atText, min, key, text, source, sourceText, ref = null, hit) => ({ at: at(min), key, atText, text, source, sourceText, ref, ...(hit ? { hit } : {}) });
  const url = (n, kind = 'issues') => `https://github.com/acme/shop/${kind}/${n}`;
  f['steward.project:w1'] = {
    ...f['steward.board'].rows[1],
    waiting: [
      { kind: 'todo_others', todoId: 'td-pay', label: '等别人', since: at(3000), sinceText: '12-20', text: '支付回调超时那件，说「明天给结论」', waitingOn: '支付组', fromGithub: false },
      { kind: 'assigned', hitId: 'h-42', label: '指派给你（来自 GitHub）', since: at(1500), sinceText: '12-21', text: 'PR #42 订单导出改成分页 <b>请审</b>', url: url(42, 'pull'), fromGithub: true, notChecking: false },
      { kind: 'assigned', hitId: 'h-39', label: '指派给你（来自 GitHub）', since: at(1200), sinceText: '12-21', text: 'issue #39 <script>alert(1)</script> 退款金额对不上', url: null, fromGithub: true, notChecking: true },
    ],
    recent: {
      items: [
        item('15:10', 10, 'github:000000000000:h-r', '默认分支 Actions 运行恢复了，工作流 CI', 'github', '来自 GitHub', 'h-r'),
        item('13:41', 99, 'github:000000000058:h-58', '新 issue #58：导出文件在 WPS 里乱码', 'github', '来自 GitHub', 'h-58', { url: url(58), acknowledged: false, todo: false }),
        item('13:41', 99, 'github:000000000057:h-57', '新 issue #57：首页 <img src=x onerror=alert(1)> 图片裂了', 'github', '来自 GitHub', 'h-57', { url: url(57), acknowledged: false, todo: true }),
        item('12:40', 160, 'github:000000000000:h-f', 'main 默认分支 Actions 运行失败（第一次），工作流 CI，提交 3f2a1c9，你点了「知道了」', 'github', '来自 GitHub', 'h-f', { url: null, acknowledged: true, todo: false }),
        item('10:12', 250, 'task:t1', '任务「导出改 BOM」完成', 'task', '任务事件', 't1'),
        item('12-21 18:30', 1200, 'git:2026-12-21', '3 个提交（最新：修复订单金额四舍五入）', 'git', 'Git', 'a'.repeat(40)),
        item('12-21 17:02', 1300, 'local_check:r1', '本地检查通过', 'local_check', '本地检查', 'r1'),
      ],
      more: true,
      next: `${at(1300)}|local_check:r1`,
      note: '只列最近 30 天',
    },
    rules: [
      { id: 'r-local', kind: 'local_check', label: null, text: '替我盯着：本地检查再失败就叫你', sourceText: '你在桌面说的 · 12-22', paused: false },
      { id: 'r-assigned', kind: 'assigned', label: null, text: '替我盯着：指派给你就告诉你', sourceText: '你在这里加的 · 12-22', paused: false },
      { id: 'r-label', kind: 'label', label: 'p0', text: '替我盯着：带「p0」标签的叫你', sourceText: '你在这里加的 · 12-22', paused: true },
    ],
  };
  f[`steward.project#${JSON.stringify({ before: `${at(1300)}|local_check:r1`, workspaceId: 'w1' })}`] = {
    ...f['steward.project:w1'],
    recent: {
      items: [
        item('12-20 10:00', 2900, 'github:000000000060:h-60', '新 issue #60：对账单少一行', 'github', '来自 GitHub', 'h-60', { url: url(60), acknowledged: false, todo: false }),
        item('12-20 09:00', 3000, 'you:000000000001', '你把阶段改成「迭代」', 'you', '你改的'),
      ],
      more: false,
      next: null,
      note: '只列最近 30 天',
    },
  };
  f['steward.project:w2'] = { ...f['steward.board'].rows[0], waiting: [], recent: { items: [], more: false, next: null, note: '只列最近 30 天' }, rules: [] };
  // 健康未知、没有依据、令牌已存的项目（审 6dc39c6 小项 5、6）
  f['steward.project:w3'] = { ...f['steward.board'].rows[2], waiting: [], recent: { items: [], more: false, next: null, note: '只列最近 30 天' }, rules: [] };
  const watch = { issues: true, prs: true, assigned: true, actions: true, urgentLabels: ['bug', 'p0'] };
  f['inspection.view:w1'] = { workspaceId: 'w1', connected: true, enabled: true, repo: 'acme/shop', defaultBranch: 'main', branches: [], watch, login: 'demo-user', hasToken: false, intervalMinutes: 15, status: { state: 'recovered', text: '15:10 恢复' } };
  f['inspection.view:w3'] = { ...f['inspection.view:w1'], workspaceId: 'w3', repo: 'acme/ledger', hasToken: true, status: { state: 'quiet', text: '14:02 没有新的' } };
  f['inspection.view:w2'] = { workspaceId: 'w2', connected: false, enabled: false, repo: null, defaultBranch: null, branches: [], watch: { issues: false, prs: false, assigned: false, actions: false, urgentLabels: [] }, login: null, hasToken: false, intervalMinutes: null, status: { state: 'none', text: '没接' } };
  // 「交给助手看看」那一轮提的计划：卡片上那行小字
  const pending = f['chat.get'].plans.find((x) => x.plan.status === 'proposed');
  pending.fromHandOver = true;
  const ok = (text) => ({ ok: true, text });
  Object.assign(f, {
    'steward.acknowledge': ok('知道了。这个问题以后不再提醒，恢复时说一次。'),
    'steward.hitToTodo': ok('记成待办了：看新 issue #58（acme/shop）。'),
    'steward.handOver': { ok: true, text: '交给助手了，回复在对话里。', sessionId: 's1' },
    'steward.setStage': ok('阶段改成「待上线」了。'),
    'steward.setMilestone': ok('下一个里程碑改成「12-30 发版」了。'),
    'steward.ruleAdd': ok('加好了：替我盯着：有新 issue 就告诉你。'),
    'steward.rulePause': ok('暂停了，不再盯。'),
    'steward.ruleRemove': ok('删了。'),
    'inspection.enable': ok('第一次查过了（现有的 issue、PR、Actions 运行当底子），以后有新的才告诉你。'),
    'inspection.disable': ok('巡检关了，不再查。记下的命中留着。'),
    'inspection.configure': ok('改好了。'),
    'inspection.checkNow': { text: '查了：新 issue 0、新 PR 1、Actions 失败 0。' },
  });
  return f;
}
