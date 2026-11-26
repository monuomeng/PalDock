/**
 * P4-10 界面预览：不启动 Electron 和本地服务，用一份固定的示例数据替代 preload 桥，
 * 在浏览器里打开管理窗口各页并截图，用来对照界面稿、检查深浅色和缩放。
 * 用法：pnpm build 之后 `node scripts/p4/ui-preview.mjs <输出目录> [dark]`（需要 playwright）。
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(fileURLToPath(import.meta.url), '../../../apps/desktop/static');
const out = resolve(process.argv[2] ?? 'ui-preview');
const dark = process.argv[3] === 'dark';
const now = Date.parse('2026-11-26T10:20:00Z');
const at = (min) => new Date(now - min * 60_000).toISOString();

const ws = (id, name) => ({ id, name, rootPath: `D:\\${name}`, remoteApprovalLevel: 'L1', prepareCommand: null, autoPolicy: {}, workspaceMode: 'current', pausedReason: null, resumedAt: null, version: 1 });
const workspaces = [ws('w1', 'PalDock'), ws('w2', '博客')];
const session = (sessionId, workspaceId, title, min) => ({ sessionId, taskId: `t-${sessionId}`, subtaskId: `st-${sessionId}`, workspaceId, title, createdAt: at(min) });
const sessions = [session('s1', 'w1', 'P4 开发', 30), session('s2', 'w1', '路线图整理', 90), session('s3', 'w1', '飞书 · 单聊', 200), session('s4', 'w2', '文章排版', 1500)];
const msg = (id, role, body, min, channel = null) => ({ id, sessionId: 's1', runId: null, role, body, channel, createdAt: at(min) });
const node = (position, title, role, status) => ({
  node: { planId: 'p1', position, key: `n${position}`, role, title, goal: title, paths: [], dependsOn: position > 1 ? ['n1'] : [], checkCommand: null, executor: null },
  subtask: { id: `sub${position}`, taskId: 'task1', role, goal: title, status, statusReason: null, reworkCount: 0, worktreePath: null, branch: null, baseCommit: null, version: 1, createdAt: at(14), updatedAt: at(5) },
  actions: null, gate: null, merge: null, executor: role === 'developer' ? 'claude' : 'codex', runs: [],
});
const plan = {
  plan: { id: 'p1', taskId: 'task1', revision: 1, status: 'confirmed', proposedByRunId: null, decisionNote: null, version: 2, createdAt: at(14), decidedAt: at(13), escalatedAt: null, decidedVia: 'desktop', autoConfirmAt: null },
  nodes: [node(1, '改样式与组件', 'developer', 'succeeded'), node(2, '截图对比', 'tester', 'waiting_approval')],
  actions: { confirm: false, reject: false, edit: false },
  confirmedRevision: 1,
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
const detail = {
  session: sessions[0],
  messages: [
    msg(1, 'user', '先做界面改版，对话页、任务页都要重新排一下。', 16),
    msg(2, 'assistant', '好，我拆成两个节点：开发助手改样式和组件，测试助手跑一遍截图对比。计划如下。', 14),
    msg(3, 'user', '可以，开始吧', 13, 'feishu'),
    msg(4, 'assistant', '测试助手想读项目外的两张图做截图对比，建议都放行。你点右侧按钮或者直接回复都行。', 4),
  ],
  notices: [], wakes: [{ id: 1, sessionId: 's1', trigger: 'user_message', summary: '你的消息', status: 'done', runId: 'r1', requests: 3, note: null, createdAt: at(16), startedAt: at(16), endedAt: at(14) }],
  summary: null, plans: [plan], gitOps: [], questions: [question],
};
const overview = [
  { session: sessions[0], workspaceName: 'PalDock', waiting: true, unread: 0, last: { body: '测试助手想读项目外的两张图做截图对比…', at: at(4) } },
  { session: sessions[1], workspaceName: 'PalDock', waiting: false, unread: 0, last: { body: '已提交 e2cbc68', at: at(28) } },
  { session: sessions[2], workspaceName: 'PalDock', waiting: false, unread: 1, last: { body: '打包 0.3.8 完成', at: at(49) } },
  { session: sessions[3], workspaceName: '博客', waiting: false, unread: 0, last: null },
];
const task = (id, title, status, min, origin = null) => ({ id, workspaceId: 'w1', title, goal: title, status, checkCommand: null, checkConfirmedAt: null, originConversationId: origin, continuedFromTaskId: null, integrationBranch: null, integrationWorktree: null, integrationBase: null, kind: 'work', version: 1, createdAt: at(min), updatedAt: at(min) });
const taskList = [
  { task: task('task1', '界面改版', 'waiting_approval', 14), subtaskStatus: 'waiting_approval', latestRunStatus: 'waiting_approval', lastActivityAt: at(4) },
  { task: task('task2', '托盘与生命周期', 'queued', 10), subtaskStatus: 'queued', latestRunStatus: null, lastActivityAt: at(10) },
  { task: task('task3', '打包 0.3.8', 'succeeded', 60, 'c1'), subtaskStatus: 'succeeded', latestRunStatus: 'succeeded', lastActivityAt: at(49) },
];
const taskDetail = { task: taskList[0].task, workspace: workspaces[0], subtask: null, runs: [], actions: { cancel: true, review: false, continueFrom: false, restart: false, resume: false, abandon: false }, plan };
const fixtures = { 'task.get': taskDetail, 'workspace.list': workspaces, 'chat.sessions': sessions.filter((s) => s.workspaceId === 'w1'), 'chat.get': detail, 'chat.overview': overview, 'attention.list': [{}, {}], 'notice.ack': null, 'task.list': taskList, 'focus.get': { active: true, mode: 'exceptions', until: '2026-11-26T12:00:00Z', exceptions: [{ kind: 'workspace', id: 'w1', label: '项目「PalDock」' }], lastSummary: null },
  // 设置页只看桌面外壳的几节
  'channel.overview': [], 'channel.pairings': [], 'channel.accounts': [], 'channel.groups': [], 'agent.settings': { agents: [], runtimes: [] }, 'external.list': [], 'external.config': null, 'agent.overrides': [], 'agent.models': [] };

const stub = `window.paldock = {
  request: async (name) => { const f = ${JSON.stringify(fixtures)}; return name in f ? { ok: true, value: f[name] } : { ok: false, code: 'not_found', message: '预览里没有 ' + name }; },
  status: async () => ({ state: 'connected', interruptedRuns: 0 }),
  pickProject: async () => undefined, onEvent: () => () => {}, onEphemeral: () => () => {}, onStatus: () => () => {}, onNavigate: () => () => {}, debugCrashService: async () => {},
  desktopSettings: async () => ({ lifecycle: 'tray', packaged: true, shortcut: 'CommandOrControl+Alt+Space', avatars: [{ id: 'a1b2c3d4e5f6', name: '小橘', author: '某画师', license: 'CC-BY-4.0', poses: {} }], pet: { enabled: true, size: 'm', opacity: 1, alwaysOnTop: true, reducedMotion: 'system', avatar: 'a1b2c3d4e5f6', positions: {} } }),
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
const url = `http://127.0.0.1:${server.address().port}/`;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: dark ? 'dark' : 'light' });
page.on('pageerror', (e) => console.error('页面错误', e.message));
for (const view of ['chat', 'tasks', 'task/task1', 'attention', 'settings']) {
  await page.goto(`${url}#/${view}`);
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(out, `${view.replace('/', '-')}${dark ? '-dark' : ''}.png`) });
}
await page.goto(`${url}#/chat`);
await page.waitForTimeout(400);
await page.keyboard.press('Control+k');
await page.waitForTimeout(300);
await page.screenshot({ path: join(out, `switcher${dark ? '-dark' : ''}.png`) });
await browser.close();
server.close();
