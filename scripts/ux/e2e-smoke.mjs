// 端到端冒烟（管理端改版起，每个关口和 AU-12 验收必跑）：真实 Electron 窗口 + 本地服务 + 离线模拟执行器 + 临时数据目录和临时 git 仓库。
// 不调模型、不联网，不碰真实数据。取代 scripts/p1/e2e-check.mjs。
// 用法：先 `pnpm install && pnpm build`，再在仓库根目录运行
//   node scripts/ux/e2e-smoke.mjs [--out 目录] [--keep]
// 结果写到 <out>/e2e-smoke.json，关键页面各存一张截图（<out>/e2e-*.png）；有失败时退出码 1，临时目录保留，
// 这次的报告和截图另存到 <out>/failed-<时间>/，后面再跑不会覆盖。上一次留在 <out> 的截图开跑时挪到 <out>/previous/。
// 检查没过的那一刻当场取证（报告里该项的 evidence）：地址、当前任务、所有任务状态和审批卡的状态、窗口状态、
// 刚才那次等待的经过（等了多久、轮询几次、单次 evaluate 最慢多久），并当场截图 e2e-fail-NN-at-check.png；
// 整轮结束前再拍一张 e2e-end-of-run.png。
// 页面元素只认 data-e2e / data-action / data-status 这类标记（见 apps/desktop/renderer/src），不认样式类名。
// 覆盖：启动连接与隔离、表单建任务到完成、审批（允许 / 拒绝、待我处理、重载后还在）、服务被结束后自动重启并恢复任务、
// 开工预检卡片出现并能选（AU-00）、未达成节点的显示（AU-00）、没有项目时落在个人空间（AU-16）、「全部项目」看板能打开（P5 第三片）、用量页点回任务（AU-11）、关掉再打开后数据还在。后续界面改动把自己的关键路径加进来。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive, harness, lastWait, makeRepo, request, root, sleep, stopApp, waitFor } from './harness.mjs';

const argv = process.argv.slice(2);
const at = argv.indexOf('--out');
const out = resolve(at >= 0 && argv[at + 1] ? argv[at + 1] : 'e2e-results');
mkdirSync(out, { recursive: true });
// 上一次留下的截图挪到 previous/（不删），免得这次没拿到的图被上一次的同名图顶替
const stale = readdirSync(out).filter((name) => name.startsWith('e2e-') && name.endsWith('.png'));
if (stale.length) {
  mkdirSync(join(out, 'previous'), { recursive: true });
  for (const name of stale) renameSync(join(out, name), join(out, 'previous', name));
}
const { work, dataRoot, ports, launch, connectPage, closeMainWindow, mainWindowState, warnings } = harness({ prefix: 'pd-e2e-' });

/** 数据目录 logs 下的服务日志，和其中每次启动记下的 pid。 */
function serviceStarts() {
  const logDir = join(dataRoot, 'logs');
  const files = existsSync(logDir) ? readdirSync(logDir).filter((name) => /^service-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort() : [];
  const text = files.map((name) => readFileSync(join(logDir, name), 'utf8')).join('');
  return { files, text, starts: [...text.matchAll(/ starting \(pid (\d+)\)/g)].map((m) => Number(m[1])) };
}
const repo = join(work, 'demo repo');

const results = [];
let firstOutput = '';
let page = null;
let shots = 0;
// 截图超时不算失败，记进报告的 warnings（harness.mjs）
const screenshot = async (name) => page?.screenshot(join(out, `e2e-${name}.png`)).catch(() => {});

/** 记一项检查；没过时当场留证据（见 evidence）。 */
async function check(name, pass, detail = '') {
  const entry = { name, pass: Boolean(pass), detail: String(detail ?? '') };
  results.push(entry);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!pass) entry.evidence = await evidence(`fail-${String(++shots).padStart(2, '0')}-at-check`);
}

/**
 * 没过的那一刻：地址、当前任务、页面上所有任务状态和审批卡的状态、窗口状态（最小化、可见、在前台）、
 * 刚才那次等待等了多久、轮询几次、有没有单次 evaluate 卡住，再当场截一张图（记下截图用了多久、拿没拿到）。
 * 每样各自限时，拿不到就写拿不到，不让取证本身把冒烟挂住。
 */
async function evidence(shot) {
  const wait = { ...lastWait, endedAgoMs: lastWait.endedAt ? Date.now() - lastWait.endedAt : null };
  const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => `${ms / 1000} 秒没拿到`)]).catch((e) => `拿不到（${e.message}）`);
  const pageState = await within(
    page.evaluate(`({
      hash: location.hash,
      taskId: ${currentTaskId},
      shown: ${q('#content')}?.dataset.shown ?? null,
      visibility: document.visibilityState,
      hasFocus: document.hasFocus(),
      taskStatus: [...document.querySelectorAll('[data-e2e="task-status"]')].map((e) => e.textContent),
      approvals: [...document.querySelectorAll('[data-e2e="approval"]')].map((e) => e.dataset.status),
      streams: [...document.querySelectorAll('.tg-stream')].map((e) => e.dataset.task),
      error: ${q('#content .error[role="alert"]')}?.textContent ?? '',
    })`),
    10_000,
  );
  const windowState = await within(mainWindowState(), 10_000);
  const at = Date.now();
  const file = `e2e-${shot}.png`;
  const shotOk = (await page?.screenshot(join(out, file)).catch(() => false)) === true;
  const found = { at: new Date().toISOString(), wait, page: pageState, window: windowState, screenshot: { file, ok: shotOk, ms: Date.now() - at } };
  console.log(`      证据：${JSON.stringify(found)}`);
  return found;
}

// ---- 页面表达式：只用稳定标记 ----
const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const text = (selector) => `(${q(selector)}?.textContent ?? '')`;
const click = (selector) => `(() => { const el = ${q(selector)}; if (!el || el.disabled) return false; el.click(); return true; })()`;
const goto = (hash) => `(location.hash = ${JSON.stringify(hash)}, true)`;
const connected = `${q('#connection')}?.dataset.state === 'connected'`;
const taskStatus = text('[data-e2e="task-status"]');
const currentTaskId = `decodeURIComponent(location.hash.split('/')[2]?.split('?')[0] ?? '')`;
/** 建任务（走本地服务命令，和界面上的表单是同一个命令），返回任务 id。 */
const createTask = (goal, key) => page.evaluate(`${request('task.create', { rootPath: repo, goal, idempotencyKey: key })}.then((r) => r.ok ? r.value.task.id : 'error: ' + r.message)`);
const value = (name, args) => page.evaluate(`${request(name, args)}.then((r) => r.ok ? r.value : { error: r.message })`);

/**
 * 切到某个地址，等到页面真的换成它：切页取数据期间旧页面还留着、上面的按钮也还能点，切完直接找元素可能找到（点到）旧页面上的。
 * 主窗口画好新页面后在 #content 上记下这次的地址（data-shown）。
 */
async function open(hash) {
  await page.evaluate(goto(hash));
  return waitFor(page.evaluate, `${q('#content')}.dataset.shown === location.hash`);
}
/** 去任务页并等到真的是这个任务（地址、发言流都是它的），再找页面上的元素。 */
async function openTask(taskId) {
  await open(`#/task/${taskId}`);
  return waitFor(page.evaluate, `${currentTaskId} === ${JSON.stringify(taskId)} && !!${q(`.tg-stream[data-task="${taskId}"]`)}`);
}

/** 打开右栏「执行记录 N 次」的宽面板（各次执行的输出、改动、检查）：等按钮出现再点，等面板里有执行记录。 */
async function openRuns(taskId) {
  // 先等这个任务的页面换上来，免得点到上一个任务页上的按钮
  await waitFor(page.evaluate, `${currentTaskId} === ${JSON.stringify(taskId)} && !!document.querySelector('.tg-side[data-task="' + ${JSON.stringify(taskId)} + '"] [data-action="open-runs"]')`);
  await waitFor(page.evaluate, click('[data-action="open-runs"]'));
  return waitFor(page.evaluate, `!!${q('[data-e2e="run"]')}`);
}

/** 新建任务表单：项目路径由脚本填（真实使用时由系统对话框选择）。 */
async function createViaForm(goal) {
  await open('#/new');
  await waitFor(page.evaluate, `!!${q('form.new-task')}`);
  return page.evaluate(`(() => {
    const form = ${q('form.new-task')};
    form.querySelector('#project').value = ${JSON.stringify(repo)};
    form.querySelector('#goal').value = ${JSON.stringify(goal)};
    form.querySelector('#check-exe').value = ${JSON.stringify(process.execPath)};
    form.querySelector('#check-args').value = "-e\\nconsole.log('password=hunter2 ok')";
    form.querySelector('#check-confirmed').checked = true;
    form.requestSubmit();
    return true;
  })()`);
}

async function reconnect() {
  page = await connectPage();
  return waitFor(page.evaluate, connected, 60_000);
}

/** 锁文件里记的本地服务进程号（没起来或已正常退出时没有）。 */
const lockPid = () => {
  const file = join(dataRoot, 'paldock.lock');
  return existsSync(file) ? Number.parseInt(readFileSync(file, 'utf8'), 10) || undefined : undefined;
};

makeRepo(repo);
let app = launch();
/** 应用没起来（连不上调试端口）：和「检查没过」分开报，一项检查都没跑。 */
let startFailure = null;
try {
  try {
    page = await connectPage();
  } catch (error) {
    startFailure = { message: '应用没起来，检查一项都没跑', error: error.message, ports: ports(), electronStillRunning: app.exitCode === null && app.signalCode === null, electronExit: { code: app.exitCode, signal: app.signalCode }, servicePid: lockPid() ?? null, serviceStillRunning: alive(lockPid()) };
    throw error;
  }
  await check('启动后连上本地服务', await waitFor(page.evaluate, connected, 60_000));

  // ---- 隔离 ----
  await check('渲染进程拿不到 Node', (await page.evaluate(`typeof require + ',' + typeof process`)) === 'undefined,undefined');
  const keys = await page.evaluate(`Object.keys(window.paldock).sort().join(',')`);
  await check(
    'preload 只暴露白名单方法',
    keys === 'backups,debugCrashService,desktopSettings,diagnostics,importAvatar,onEphemeral,onEvent,onNavigate,onStatus,openUrl,pet,pickProject,recover,removeAvatar,request,restore,reveal,saveDiagnostics,saveFile,setKeepAwake,setLifecycle,setPet,status',
    keys,
  );
  // 另存（P5 个人数据导出）：主进程只收简单的 .json 文件名；不合规的不弹对话框直接拒（弹不弹对话框本身在验收单上看）
  await check(
    '另存只收简单的 .json 文件名，别的直接拒',
    (await page.evaluate(`Promise.all(['../x.json', 'a.txt', 'C:/x.json'].map((n) => window.paldock.saveFile(n, '{}').then(() => 'allowed', () => 'rejected'))).then((r) => r.join(','))`)) === 'rejected,rejected,rejected',
  );
  // 诊断导出（P6-06）：真的收集一次，六份加日志；默认带的里没有数据目录和个人文件夹；没勾的、不认识的名字不弹对话框直接拒
  const diag = await page.evaluate(`window.paldock.diagnostics()`);
  const plain = diag.filter((e) => !e.log);
  await check(
    '收集诊断：六份加日志原文，默认带的几份里没有路径，认得出这次启动',
    plain.map((e) => e.name).join(',') === 'program.json,starts.json,data.json,settings.json,executors.json,runs.json' && diag.some((e) => e.log && e.name.startsWith('logs/service-')) && !diag.some((e) => e.text.includes(dataRoot)) && !plain.some((e) => e.text.includes(homedir())) && plain[1].text.includes('starting (pid '),
    JSON.stringify(plain.map((e) => [e.name, e.text.length])) + plain[1].text.slice(0, 600),
  );
  await check('看看能清什么：新装的没有可清的，编的编号清不掉', (await page.evaluate(`Promise.all([window.paldock.request('oldFiles.list', {}), window.paldock.request('oldFiles.remove', { files: [{ id: 'upgrade_backup/../paldock.db', bytes: 1, changedAt: 1 }] })]).then(([l, r]) => l.value.files.length + l.value.links.length + ',' + r.value.removed + ',' + r.value.kept[0].why)`)) === '0,0,gone');
  await check('存诊断只认刚才那几份的名字', (await page.evaluate(`Promise.all([[], ['../x'], 'program.json'].map((n) => window.paldock.saveDiagnostics(n).then(() => 'allowed', () => 'rejected'))).then((r) => r.join(','))`)) === 'rejected,rejected,rejected');
  await check('未登记的命令被拒绝', (await page.evaluate(`window.paldock.request('fs.deleteAll',{}).then((r) => r.ok ? 'allowed' : 'rejected', () => 'rejected')`)) === 'rejected');
  await check('页面经自定义协议加载', (await page.evaluate('location.protocol')) === 'paldock:');
  if (process.platform !== 'win32') {
    const sock = join(dataRoot, 'paldock.sock');
    const mode = existsSync(sock) ? (statSync(sock).mode & 0o777).toString(8) : 'missing';
    await check('Unix 套接字权限为 600', mode === '600', `mode=${mode}`);
  }

  // ---- 个人空间（AU-16）：全新数据目录第一次启动就有，还没有项目时对话页落在这里 ----
  await page.evaluate(`location.hash = '#/chat'`);
  await check(
    '还没有项目时对话页落在个人空间，写明只聊天不改代码、给「添加项目」',
    await waitFor(page.evaluate, `!!${q('[data-e2e="personal-note"] [data-e2e="chat-add-project"]')} && ${text('.chat-head .tag')} === '个人空间'`),
    await page.evaluate(`location.hash + ' ' + (${q('.chat-head')}?.textContent ?? '')`),
  );
  await screenshot('personal');
  await check('个人空间目录在数据目录下、不是 git 仓库', existsSync(join(dataRoot, 'personal')) && !existsSync(join(dataRoot, 'personal', '.git')));

  // ---- 表单建任务 → 执行 → 待命中 → 结束任务 ----
  await createViaForm('加一个文件');
  await check('提交后跳到任务详情', await waitFor(page.evaluate, `location.hash.startsWith('#/task/')`), await page.evaluate(`location.hash + ' ' + (${q('.error')}?.textContent ?? '')`));
  await check('执行完成后进入待命中', await waitFor(page.evaluate, `${taskStatus} === '待命中'`), await page.evaluate(taskStatus));
  // 各次执行的完整记录在右栏「执行记录 N 次」打开的宽面板里（AU-02 c 段）
  await openRuns(await page.evaluate(currentTaskId));
  await check('输出回显到页面', (await page.evaluate(text('[data-e2e="run"][open] [data-e2e="run-output"]'))).includes('完成'));
  await check('证据含改动统计', (await page.evaluate(text('[data-e2e="run-diffstat"]'))).includes('mock-change.txt'));
  await check('检查命令通过', (await page.evaluate(`${q('[data-e2e="check-status"]')}?.dataset.status`)) === 'passed');
  await page.evaluate(click('[data-action="show-check-output"]'));
  const checkOutput = await waitFor(page.evaluate, `${text('[data-e2e="check-output"] pre')} || false`);
  await check('检查输出已脱敏', typeof checkOutput === 'string' && checkOutput.includes('password=') && !checkOutput.includes('hunter2'), checkOutput);
  await screenshot('review');
  await page.evaluate(click('[data-action="finish"]'));
  await check('结束任务后任务完成', await waitFor(page.evaluate, `${taskStatus} === '已完成'`), await page.evaluate(taskStatus));

  // ---- 审批：A、B 都等命令审批（装依赖要联网，协调助手不能代批），C 待命中 ----
  const a = await createTask('[mock:command] 审批 A', 'e2e-a-0001');
  const b = await createTask('[mock:command] 审批 B', 'e2e-b-0001');
  const c = await createTask('普通任务 C', 'e2e-c-0001');
  await open('#/attention');
  const kinds = await waitFor(
    page.evaluate,
    `(() => { const k = [...document.querySelectorAll('[data-e2e="attention-item"]')].map((e) => e.dataset.kind).sort().join(','); return k === 'approval,approval,review' ? k : false; })()`,
  );
  await check('「待我处理」列出两个审批和一个待命中', kinds, kinds ?? (await page.evaluate(`[...document.querySelectorAll('[data-e2e="attention-item"]')].map((e) => e.dataset.kind).join(',')`)));
  await screenshot('attention');
  await page.evaluate(`[...document.querySelectorAll('[data-e2e="attention-item"][data-kind="approval"] .attention-item')].find((x) => x.textContent.includes('审批 A'))?.click()`);
  await check('点开审批直达 A 的详情', await waitFor(page.evaluate, `${currentTaskId} === ${JSON.stringify(a)} && ${q('#content')}.dataset.shown === location.hash && !!${q('[data-e2e="approval"][data-status="pending"]')}`));
  await screenshot('approval');
  await open('#/attention');
  await check('点开后只记已读，待办仍在', await waitFor(page.evaluate, `!!${q('[data-e2e="attention-item"][data-kind="approval"][data-read="true"]')}`));

  await page.send('Page.reload', { ignoreCache: true });
  await sleep(1500);
  await reconnect();
  await open('#/attention');
  await check('窗口重载后审批仍在', await waitFor(page.evaluate, `document.querySelectorAll('[data-e2e="attention-item"][data-kind="approval"]').length === 2`));

  await openTask(a);
  await waitFor(page.evaluate, `!!${q('[data-e2e="approval"][data-status="pending"]')}`);
  await page.evaluate(click('[data-e2e="approval"][data-status="pending"] [data-action="deny"]'));
  await check('拒绝 A 后 A 进入待命中', await waitFor(page.evaluate, `${taskStatus} === '待命中' && !!${q('[data-e2e="approval"][data-status="denied"]')}`), await page.evaluate(taskStatus));
  await openTask(b);
  await waitFor(page.evaluate, `!!${q('[data-e2e="approval"][data-status="pending"]')}`);
  await page.evaluate(click('[data-e2e="approval"][data-status="pending"] [data-action="allow-once"]'));
  await check(
    '允许 B 一次后 B 做完进入待命中',
    await waitFor(page.evaluate, `${taskStatus} === '待命中' && !!${q('[data-e2e="approval"][data-status="approved"]')}`),
    await page.evaluate(taskStatus),
  );
  await open('#/attention');
  await check('处理完的审批从「待我处理」移除', await waitFor(page.evaluate, `!${q('[data-e2e="attention-item"][data-kind="approval"]')}`));

  // ---- 继续 C：旧证据保留，新一轮成为当前这一轮 ----
  await openTask(c);
  await waitFor(page.evaluate, `!!${q('#review-note')}`);
  await page.evaluate(`(${q('#review-note')}.value = '补测试', true)`);
  await page.evaluate(click('[data-action="continue"]'));
  await openRuns(c);
  await check('继续后 C 再跑一轮并回到待命中，旧证据仍在', await waitFor(page.evaluate, `document.querySelectorAll('[data-e2e="run"]').length === 2 && ${taskStatus} === '待命中'`));

  // ---- 服务被结束：进行中的执行被中断，自动重启后显示阻塞原因，可以恢复 ----
  const crash = await createTask('[mock:slow] 崩溃中的任务', 'e2e-crash-1');
  await openTask(crash);
  await openRuns(crash);
  await waitFor(page.evaluate, `!!${q('[data-e2e="run"][data-status="running"]')}`);
  // 从外面结束服务进程（锁文件里的 pid）：装好的包里没有 debugCrashService（2026-12-04 对 mac 包跑冒烟时这一段因此全没过）
  // SIGKILL：Windows 上结束进程就是这样，别的系统上也照这个来，重启后才会去核实上次的执行器
  process.kill(lockPid(), 'SIGKILL');
  await check('服务被结束后显示断开', await waitFor(page.evaluate, `!(${connected})`, 5000));
  // 断开期间切到任务列表：页面写清是连接断了、正在重连（2026-12-04 以前整页只剩「IPC 未连接」），连上后自己重画
  await page.evaluate(`location.hash = '#/tasks'`);
  await check('断开期间打开的页面写着连接断了、正在重连', await waitFor(page.evaluate, `${text('[data-e2e="disconnected"]')}.includes('正在重连')`, 5000), await page.evaluate(text('#content')));
  await check('自动重启并重连', await waitFor(page.evaluate, connected, 30_000));
  await check('重连后这一页自己重画', await waitFor(page.evaluate, `!${q('[data-e2e="disconnected"]')} && ${q('#content')}.dataset.shown === '#/tasks'`, 15_000));
  await openTask(crash);
  await openRuns(crash);
  await check('被中断的任务显示阻塞与原因', await waitFor(page.evaluate, `${text('[data-e2e="blocked-panel"]')}.includes('服务重启')`), await page.evaluate(text('[data-e2e="blocked-panel"]')));
  await screenshot('blocked');
  await page.evaluate(click('[data-action="resume"]'));
  const resumed = await waitFor(page.evaluate, `${taskStatus} === '待命中' && ${text('[data-e2e="run"][open]')}.includes('续做自')`, 30_000);
  await check('恢复后续做完成（新的执行指回原来那次）', resumed, await page.evaluate(taskStatus));
  // 没过多半是在等上次的执行器：页面上写的原因、服务核实它时记的几行，直接打出来，在构建机上也读得到
  if (!resumed) {
    console.log(`      页面：${await page.evaluate(text('#content'))}`);
    for (const line of serviceStarts().text.split('\n').filter((l) => /old run|recover|starting \(pid|migration/.test(l))) console.log(`      日志：${line}`);
  }

  // ---- AU-00：开工预检、未达成节点 ----
  // 协调助手和开发助手用模拟 Claude（它能调 MCP 工具：提计划、交接「没达成」）；tools/tree.cjs 只在项目里、没提交
  // 服务存的是规范化后的路径：runner 的临时目录是 8.3 短名（RUNNER~1），服务存的是长名（2026-12-04 [win-pack] 第 1 次这里取不到项目）
  const canonical = (path) => (process.platform === 'win32' ? realpathSync.native(path).toLowerCase() : realpathSync.native(path));
  const ws = (await value('workspace.list', {})).find((w) => canonical(w.rootPath) === canonical(repo));
  for (const role of ['coordinator', 'developer']) await value('agent.setOverride', { workspaceId: ws.id, role, executor: 'claude' });
  // 新项目默认共享当前分支（不查预检）；改成独立工作目录才会查
  await value('workspace.setMode', { workspaceId: ws.id, expectedVersion: ws.version, mode: 'worktree' });
  mkdirSync(join(repo, 'tools'), { recursive: true });
  writeFileSync(join(repo, 'tools', 'tree.cjs'), "console.log('tree');\n");
  const sessionId = (await value('chat.sessions', { workspaceId: ws.id }))[0]?.sessionId;
  await value('chat.send', { sessionId, text: '[mock:propose-plan] 用 tools/tree.cjs 生成项目目录树', idempotencyKey: 'e2e-plan-0001' });
  await open(`#/chat?session=${encodeURIComponent(sessionId)}`);
  const preflight = await waitFor(page.evaluate, `${text('[data-e2e="preflight"]')} || false`, 30_000);
  await check('开工预检卡片出现，列出没提交的 tools/tree.cjs', preflight && preflight.includes('tools/tree.cjs'), preflight);
  await screenshot('preflight');
  await page.evaluate(click('[data-e2e="preflight"] [data-action="preflight-ignore"]'));
  await check('选「照常开工」后预检卡片消失', await waitFor(page.evaluate, `!${q('[data-e2e="preflight"]')}`));
  const planTask = (await value('task.list', {})).find((t) => t.task.title === '生成目录树')?.task.id;
  await openTask(planTask);
  // 对话页的计划卡片里也有同样标记的节点：先等任务详情真的换上来（有任务状态），否则可能在对话页上就对上了
  await check(
    '没达成的节点显示「未达成，等你决定」',
    await waitFor(page.evaluate, `!!${q('[data-e2e="task-status"]')} && ${text('[data-e2e="plan-node"][data-node-key="dev"] [data-e2e="node-status"]')} === '未达成，等你决定'`, 40_000),
    await page.evaluate(text('[data-e2e="plan-node"] [data-e2e="node-status"]')),
  );
  const status = await page.evaluate(taskStatus);
  await check('任务状态写着等你决定', status.includes('等你决定：1 个未达成'), status);
  await screenshot('unmet');
  await open('#/tasks');
  await check(
    '任务列表里这一行也写着等你决定',
    await waitFor(page.evaluate, `${text(`[data-e2e="task-row"][data-task-id="${planTask}"] [data-e2e="task-row-status"]`)}.includes('等你决定：1 个未达成')`),
  );

  // ---- AU-13 开工会：两步、两个助手的计划，点「确认，开工」→ 成员交问题 → 协调助手作答、问你 → 你答 → 派工 ----
  // 2026-12-04 他电脑上点开工后整页「IPC 未连接」：开工会那一轮的 run.created 过不了契约，主进程断开后不再重连。
  // 这一段全程记下连接状态的每一次变化，并查主进程和服务的输出里没有跳过坏帧、没有发不出去的事件
  await page.evaluate(`(window.__e2eStates = [], window.paldock.onStatus((s) => window.__e2eStates.push(s.state)), true)`);
  const outputBefore = app.output.length;
  await value('chat.send', { sessionId, text: '[mock:propose-team] 写一个改动，再写一份说明', idempotencyKey: 'e2e-team-0001' });
  await open(`#/chat?session=${encodeURIComponent(sessionId)}`);
  const teamTask = await waitFor(page.evaluate, `${request('task.list', {})}.then((r) => (r.ok && r.value.find((t) => t.task.title === '写改动和说明')?.task.id) || false)`, 30_000);
  await check('两个助手的计划提出来了', !!teamTask);
  // 对话里可能还有前面那版计划的卡片：点最后一个「确认」
  const confirmLast = `(() => { const el = [...document.querySelectorAll('[data-action="plan-confirm"]')].at(-1); if (!el || el.disabled) return false; el.click(); return true; })()`;
  await check('点「确认，开工」', await waitFor(page.evaluate, confirmLast, 30_000));
  // 开工会卡片在任务群里（task-group.ts）
  await openTask(teamTask);
  const kickoffSel = '[data-e2e="kickoff-card"][data-status="waiting_user"]';
  await check('开工会：成员交了问题、协调助手作答，第一条问你', await waitFor(page.evaluate, `!!${q(`${kickoffSel} [data-e2e="kickoff-reply"]`)}`, 60_000), await page.evaluate(text('[data-e2e="kickoff-card"]')));
  await screenshot('kickoff');
  await page.evaluate(`(() => { const box = ${q(`${kickoffSel} [data-e2e="kickoff-reply"]`)}; box.value = '放在 docs/ 下面'; box.dispatchEvent(new Event('input')); return true; })()`);
  await page.evaluate(click(`${kickoffSel} [data-e2e="kickoff-send"]`));
  await check('你答完开工会开工', await waitFor(page.evaluate, `!!${q('[data-e2e="kickoff-card"][data-status="started"]')}`, 30_000), await page.evaluate(`${q('[data-e2e="kickoff-card"]')}?.dataset.status ?? '没有开工会卡片'`));
  const workStarted = `${request('task.get', { taskId: teamTask })}.then((r) => r.ok && !!r.value.plan?.nodes.find((n) => n.node.key === 'dev')?.runs.some((x) => x.run.purpose === 'work'))`;
  await check('开工后开发节点派出去了', await waitFor(page.evaluate, workStarted, 30_000));
  const states = await page.evaluate('window.__e2eStates');
  await check('开工会全程和本地服务的连接没断', states.every((state) => state === 'connected'), states.join(' → ') || '没有变化');
  const output = app.output.slice(outputBefore);
  await check('主进程没有跳过坏帧，服务没有发不出去的事件', !/\[ipc\] 跳过|event not sendable|ipc frame too large/.test(output));

  // ---- 项目管家（P5 第三片）：「全部项目」能打开，前面建的项目在看板里一行；巡检默认没接（打开前一次请求都不发） ----
  await page.evaluate(`location.hash = '#/project?ws=all'`);
  await check(
    '「全部项目」能打开，项目在看板里，巡检那一列写没接',
    await waitFor(page.evaluate, `${q('#content')}.dataset.shown === '#/project?ws=all' && document.querySelectorAll('[data-e2e="board-row"]').length >= 1 && [...document.querySelectorAll('[data-e2e="board-inspect"]')].every((x) => x.textContent === '没接')`),
    await page.evaluate(text('#content')),
  );
  // ---- 用量（AU-11）：前面跑过的几轮都算进来，按任务能点回任务 ----
  // AU-12：设置页「关于」的版本就是 apps/desktop/package.json 的版本（版本号只写在那一处），数据库是当前版本
  await page.evaluate(`location.hash = '#/settings?tier=advanced'`);
  const version = JSON.parse(readFileSync(join(root, 'apps/desktop/package.json'), 'utf8')).version;
  const { MIGRATIONS } = await import(pathToFileURL(join(root, 'packages/storage-sqlite/dist/index.js')).href);
  const about = `PalDock ${version} · 数据库第 ${MIGRATIONS.at(-1).version} 版`;
  await check(
    '设置页「关于」的版本和安装包一致',
    await waitFor(page.evaluate, `${text('[data-e2e="about-version"]')} === ${JSON.stringify(about)}`),
    await page.evaluate(text('[data-e2e="about-version"]')),
  );
  await page.evaluate(`location.hash = '#/usage?by=task'`);
  await check(
    '用量页列出前面跑过的运行，按任务的行能点回任务',
    await waitFor(page.evaluate, `${q('[data-e2e="usage-summary"]')} !== null && !!${q('[data-e2e="usage-row"] [data-e2e="usage-link"][href^="#/task/"]')}`),
    await page.evaluate(`${text('[data-e2e="usage-summary"]')} + ' | ' + ${text('.usage-page')}.slice(0, 200)`),
  );
  await screenshot('usage');

  // ---- 第二个实例、外部网址 ----
  const second = launch({ debug: false });
  const secondExit = await Promise.race([second.exited, sleep(15_000).then(() => 'timeout')]);
  if (secondExit === 'timeout') second.kill();
  await check('第二个实例立即退出', secondExit !== 'timeout', JSON.stringify(secondExit));
  await check('页面不能跳转到外部网址', (await page.evaluate(`(location.href='https://example.com', await new Promise(r=>setTimeout(r,1000)), location.protocol)`)) === 'paldock:');

  // ---- 正常退出、关掉再打开 ----
  // 默认关窗口是收到托盘；冒烟要验真正退出，改成「关窗口即退出」（设置存在临时 userData 里）
  await page.evaluate(`window.paldock.setLifecycle('exit')`);
  const before = (await value('task.list', {})).length;
  await check('找到主窗口并点了关闭', await closeMainWindow());
  const closedAt = Date.now();
  const exit = await Promise.race([app.exited, sleep(40_000).then(() => 'timeout')]);
  // 退出要等服务收尾，最多 35 秒后强制结束服务（restart-policy.ts SHUTDOWN_GRACE_MS）：用时接近 35 秒说明服务没正常收尾
  await check('关闭窗口后应用在 40 秒内退出', exit !== 'timeout', `${JSON.stringify(exit)}，用时 ${((Date.now() - closedAt) / 1000).toFixed(1)} 秒`);
  firstOutput = app.output;
  // 没退出就结束掉它，否则重新打开会撞上单实例锁
  if (exit === 'timeout') app.kill(), await app.exited;
  const left = readdirSync(dataRoot);
  await check('正常退出后 PID 锁与套接字已清理', !left.includes('paldock.lock') && !left.includes('paldock.sock'), left.join(' '));
  // 服务的输出落盘（2026-12-04 他电脑上出问题时装好的版本里没有任何记录）：每次启动记一行，中途服务被结束过所以至少两次
  const { files: serviceLogs, starts } = serviceStarts();
  await check('服务日志落在数据目录的 logs 下，每次启动都记了', starts.length >= 2, `${serviceLogs.join(' ')}，启动 ${starts.length} 次`);
  // 主进程每次连上（服务就绪、重连成功）记一行：中途服务被结束过，所以至少连上两次
  const logDir = join(dataRoot, 'logs');
  const desktopLogs = existsSync(logDir) ? readdirSync(logDir).filter((name) => /^desktop-\d{4}-\d{2}-\d{2}\.log$/.test(name)) : [];
  const connects = desktopLogs.map((name) => readFileSync(join(logDir, name), 'utf8')).join('').match(/ ipc (connected|reconnected) /g)?.length ?? 0;
  await check('主进程的连接日志落在 logs 下，每次连上都记了', connects >= 2, `${desktopLogs.join(' ')}，连上 ${connects} 次`);

  app = launch();
  await check('重新打开后连上本地服务', await reconnect());
  await open('#/tasks');
  await check('重新打开后任务列表仍在', await waitFor(page.evaluate, `document.querySelectorAll('[data-e2e="task-row"]').length === ${before}`), `应有 ${before} 个`);
  await screenshot('tasks');
  // 有没过的检查时整轮结束前再拍一张，名字写明是结束时拍的，和没过那一刻的图（fail-NN-at-check）分开
  if (results.some((r) => !r.pass)) await screenshot('end-of-run');
  // ---- 安装程序要它退出（P6-08）：再起一次只负责传话，开着的那个照平常退出；没有开着的，起来就退，不碰数据 ----
  const asker = launch({ debug: false, args: ['--quit-for-install'] });
  const asked = await Promise.race([Promise.all([asker.exited, app.exited]), sleep(40_000).then(() => 'timeout')]);
  const quits = readdirSync(logDir).filter((name) => name.startsWith('desktop-')).map((name) => readFileSync(join(logDir, name), 'utf8')).join('');
  await check('安装程序请它退出时正常收尾', asked !== 'timeout' && quits.includes('quit: installer') && !readdirSync(dataRoot).includes('paldock.lock'), JSON.stringify(asked));
  const startsBefore = serviceStarts().starts.length;
  const alone = await Promise.race([launch({ debug: false, args: ['--quit-for-install'] }).exited, sleep(15_000).then(() => 'timeout')]);
  await check('没有开着的时候带着它起，直接就退', alone !== 'timeout' && serviceStarts().starts.length === startsBefore, JSON.stringify(alone));
} catch (error) {
  // 先截图再退出
  await screenshot('error');
  if (!startFailure) await check('冒烟脚本运行', false, error.stack ?? error.message);
}
await stopApp(app);
// 结束后不该有残留：Electron 主进程、锁文件里记的本地服务进程都应已退出
const servicePid = lockPid() ?? null;
const leftovers = { electron: alive(app.pid), service: servicePid !== null && alive(servicePid) ? servicePid : null };

const failed = results.filter((r) => !r.pass).length + (startFailure ? 1 : 0);
const report = {
  checkedAt: new Date().toISOString(),
  platform: `${process.platform}-${process.arch}`,
  node: process.version,
  passed: results.filter((r) => r.pass).length,
  failed,
  ...(startFailure ? { startFailure } : {}),
  results,
  warnings,
  leftovers,
  appOutputTail: app.output.split('\n').slice(-60),
  // 关掉之前那次的完整输出（含本地服务日志）：查「关窗后锁没清」这类问题用
  ...(failed ? { firstRunOutput: firstOutput.split('\n').filter((l) => !l.includes('dbus')) } : {}),
  // 应用没起来时那段时间的完整输出（假数据，可以打出来）
  ...(startFailure ? { startOutput: app.output.split('\n').filter((l) => !l.includes('dbus')) } : {}),
};
if (startFailure) {
  console.log(`\n${startFailure.message}：${startFailure.error}；Electron ${startFailure.electronStillRunning ? '当时还在运行' : `已退出 ${JSON.stringify(startFailure.electronExit)}`}；本地服务${startFailure.serviceStillRunning ? `在运行（${startFailure.servicePid}）` : '没在运行'}`);
  console.log(app.output.split('\n').filter((l) => !l.includes('dbus')).slice(-40).join('\n'));
}
if (leftovers.electron || leftovers.service) console.log(`结束后有残留进程：${JSON.stringify(leftovers)}`);
writeFileSync(join(out, 'e2e-smoke.json'), JSON.stringify(report, null, 2));
// 有失败时把这次的报告和截图另存一份到带时间的目录，后面再跑不会覆盖（AU-18 监督线程第 3 条）
if (failed) {
  const keep = join(out, `failed-${report.checkedAt.replace(/[:.]/g, '-')}`);
  mkdirSync(keep, { recursive: true });
  for (const name of readdirSync(out)) if (name === 'e2e-smoke.json' || (name.startsWith('e2e-') && name.endsWith('.png'))) copyFileSync(join(out, name), join(keep, name));
  console.log(`\n没过的：\n${results.filter((r) => !r.pass).map((r) => `- ${r.name}${r.detail ? `（${r.detail}）` : ''}`).join('\n')}\n这次的报告和截图另存在：${keep}`);
}
console.log(`\n${report.passed} passed, ${failed} failed${warnings.length ? `, ${warnings.length} warnings` : ''}${startFailure ? '（应用没起来）' : ''} → ${join(out, 'e2e-smoke.json')}`);
if (failed === 0 && !argv.includes('--keep')) {
  await sleep(1000);
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
} else console.log(`临时目录留着：${work}`);
process.exit(failed === 0 ? 0 : 1);
