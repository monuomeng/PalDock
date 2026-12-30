/**
 * 从备份恢复以后（P6-02 第 3、9 节）：整个本地服务 + 只记账的执行器 + 假的飞书。
 * 同一份数据走三遍：没换过时该跑的照常跑、该发的照常发；换回备份以后一样都不自动做；之后正常重启也还是不做，他点了才动。
 */
import { execFileSync } from 'node:child_process';
import fs, { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Card, ChannelAdapter, ChannelAddress, ChannelSink, CommandArgsOf, CommandName, CommandResultOf, PersistentEvent, RunStartRequest, RuntimeAdapter } from '@paldock/contracts';
import { clearPersonalData, exportPersonalData, restoreNotice, voidAfterRestore } from '@paldock/application';
import { LocalService, type ServiceOptions } from '@paldock/local-service';
import { IpcClient, createIpcPath, createToken } from '@paldock/platform';
import { INDEX_PAUSE } from '@paldock/domain';
import { DataDamagedError, Database, migrate, MIGRATIONS, openStore, restoreBackup, unopenedRestoreAt, unopenedRestoreMark, type Store } from '@paldock/storage-sqlite';
import { RestoreGuard } from '../../apps/local-service/src/restore-guard.js';
import { beforeRestore } from '../../packages/application/src/restore-cutoff.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectSendableEvents } from './sendable-events.js';

const HOUR = 60 * 60 * 1000;

/** 只记账：谁被叫起来、提示词是什么；一直不结束。 */
class CountingRuntime implements RuntimeAdapter {
  readonly name = 'claude';
  prompts: string[] = [];
  async discover() {
    return { runtime: this.name, available: true, capabilities: { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false } };
  }
  async start(request: RunStartRequest) {
    this.prompts.push(request.prompt);
    return { cancel: async () => {}, respondApproval: () => {}, dispose: async () => {} };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

class FakeFeishu implements ChannelAdapter {
  readonly provider = 'feishu' as const;
  readonly account = 'cli_test';
  sink: ChannelSink | undefined;
  cards: Card[] = [];
  async start(sink: ChannelSink) {
    this.sink = sink;
    sink.state('connected');
  }
  async stop() {}
  async send(_address: ChannelAddress, card: Card) {
    this.cards.push(card);
    return `om_${randomUUID()}`;
  }
  async edit(_address: ChannelAddress, _ref: string, card: Card) {
    this.cards.push(card);
  }
  private from() {
    return { address: { provider: 'feishu' as const, account: this.account, tenant: 't1', chatId: 'oc_w', threadKey: '', kind: 'dm' as const }, sender: { externalId: 'ou_w', displayName: 'w' } };
  }
  say(text: string, eventId: string = randomUUID(), sentAt = new Date().toISOString()) {
    this.sink!.inbound({ eventId, ...this.from(), sentAt, body: { kind: 'text', text, mentionsBot: false } });
  }
  click(token: string) {
    this.sink!.inbound({ eventId: randomUUID(), ...this.from(), body: { kind: 'action', token } });
  }
  async clock() {
    return Date.now();
  }
}

let root: string;
let dataRoot: string;
let repo: string;
let guardPath: string;
let runtime: CountingRuntime;
let feishu: FakeFeishu;
let service: LocalService | undefined;
let client: IpcClient | undefined;
let logs: string[];
const secrets = new Map<string, { user: string; secret: string }>();

const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const db = () => join(dataRoot, 'paldock.db');
const backup = () => join(root, 'backup.db');
const marker = () => join(root, 'started.txt');
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'paldock-restore-'));
  dataRoot = join(root, 'data');
  repo = join(root, 'repo');
  guardPath = join(root, 'user', 'restore-guard.json');
  mkdirSync(dataRoot);
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  runtime = new CountingRuntime();
  feishu = new FakeFeishu();
  logs = [];
  secrets.clear();
  secrets.set('paldock/feishu', { user: 'cli_test', secret: 's' });
});
afterEach(async () => {
  await quit();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function start(more: Partial<ServiceOptions> = {}): Promise<void> {
  runtime.prompts = [];
  feishu.cards = [];
  const token = createToken();
  const ipcPath = createIpcPath(dataRoot);
  service = await LocalService.start({
    dataRoot,
    ipcPath,
    token,
    runtime,
    restoreGuardPath: guardPath,
    log: (m) => logs.push(m),
    limits: { expiryScanMs: 50 },
    ...more,
    channels: {
      createAdapter: async () => feishu,
      credentials: { read: async (t) => secrets.get(t), write: async (t, c) => void secrets.set(t, c), remove: async (t) => void secrets.delete(t) },
      limits: { outboxSpacingMs: 0, escalationScanMs: 50 },
    },
  });
  client = new IpcClient(() => {}, () => {});
  await client.connect(ipcPath, token);
}
async function quit(): Promise<void> {
  await client?.close();
  await service?.stop();
  client = service = undefined;
}
const call = <N extends CommandName>(name: N, args: CommandArgsOf<N>) => client!.request(name, args) as Promise<CommandResultOf<N>>;
const titles = () => feishu.cards.map((c) => c.title);

async function until(ok: () => unknown, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}；叫起来的：${runtime.prompts.map((p) => p.slice(0, 40)).join(' | ')}；卡片：${titles().join(' / ')}；日志：${logs.slice(-8).join(' / ')}`);
    await pause(20);
  }
}
async function withStore<T>(work: (s: Store) => T | Promise<T>, now?: () => Date): Promise<T> {
  const store = await openStore(dataRoot, now);
  try {
    return await work(store);
  } finally {
    expectSendableEvents(store);
    store.close();
  }
}

async function bindFeishu(): Promise<void> {
  await start();
  const [ch] = await call('channel.overview', {});
  await call('channel.configure', { provider: 'feishu', expectedVersion: ch!.settings.version, enabled: true });
  await until(() => feishu.sink, '飞书连上');
  feishu.say('你好');
  await until(() => titles().includes('请在电脑上确认绑定'), '配对码');
  const [pairing] = await call('channel.pairings', {});
  await call('channel.decidePairing', { code: pairing!.code, approve: true });
  await until(() => titles().includes('绑定成功'), '绑定成功');
  await quit();
}

interface Seeded {
  taskId: string;
  sessionId: string;
  todo: string;
  weekly: string;
  asking: string;
  approved: string;
  /** 手机卡片上没过期的「新建任务」；等他确认的合并和暂存区两张 Git 卡片。 */
  button: string;
  gitOps: string[];
}

/** 备份那一刻的样子：每一种会自己往下走的都欠着一件。时间是 26 小时前。 */
async function seed(): Promise<Seeded> {
  const past = Date.now() - 26 * HOUR;
  let tick = 0;
  return withStore((s) => {
    const ws = s.tasks.ensureWorkspace('repo', repo);
    s.tasks.setAutoPolicy(ws.id, ws.version, { ...ws.autoPolicy, autoConfirmSimplePlans: true });
    const session = s.coordinator.createMainSession(ws.id, '主对话').record;
    const round = s.runs.createRun({ subtaskId: session.subtaskId, sessionId: session.sessionId, runtime: 'claude' }).record;
    s.runs.transitionRun(round.id, round.version, 'failed', '测试');
    const node = (key: string, dependsOn: string[] = []) => ({ key, role: 'developer', title: key, goal: `做 ${key}`, paths: [], dependsOn });

    const plan = s.plans.propose({ workspaceId: ws.id, title: '大活', goal: '做完', proposedByRunId: round.id, nodes: [node('running'), node('queued'), node('done'), node('ready', ['done']), node('later', ['running']), node('review'), node('gate'), node('merge')] }).record;
    s.plans.confirm(plan.id, s.plans.getPlan(plan.id)!.version);
    const at = (key: string) => s.tasks.listSubtasks(plan.taskId).find((x) => x.nodeKey === key)!;
    const set = (key: string, sql: string) => s.db.run(`UPDATE subtasks SET ${sql} WHERE id = ?`, at(key).id);
    const runOf = (key: string) => s.runs.createRun({ subtaskId: at(key).id, sessionId: s.tasks.getSessionOfSubtask(at(key).id)!.id, runtime: 'claude' }).record;
    for (const key of ['running', 'done', 'review', 'gate', 'merge']) runOf(key);
    s.db.run(`UPDATE runs SET status = 'succeeded' WHERE subtask_id IN (?, ?, ?, ?)`, at('done').id, at('review').id, at('gate').id, at('merge').id);
    set('running', `status = 'running'`);
    set('done', `status = 'succeeded'`);
    set('review', `status = 'review', gate_stage = 'review'`);
    set('gate', `status = 'review'`);
    set('merge', `status = 'review', gate_stage = 'review'`);
    s.db.run(`UPDATE tasks SET status = 'running' WHERE id = ?`, plan.taskId);
    s.merges.start({ taskId: plan.taskId, subtaskId: at('merge').id, sourceSha: git('rev-parse', 'HEAD'), targetOld: git('rev-parse', 'HEAD') });

    // 检查的输出：一个在盘上，一个不在
    mkdirSync(join(dataRoot, 'artifacts', 'checks'), { recursive: true });
    writeFileSync(join(dataRoot, 'artifacts', 'checks', 'here.log'), '好');
    for (const [key, ref] of [['done', 'checks/here.log'], ['gate', 'checks/gone.log']] as const) {
      s.db.run(`INSERT INTO run_results (run_id, check_status, check_output_ref, collected_at) VALUES (?, 'passed', ?, 't')`, s.runs.latestRun(at(key).id)!.id, ref);
    }

    // 到了自动确认时间的简单计划
    const simple = s.plans.propose({ workspaceId: ws.id, title: '小活', goal: '小', proposedByRunId: round.id, nodes: [node('auto')] }).record;
    s.plans.setPreflight(simple.id, 'clear', []);
    s.plans.setAutoConfirm(simple.id, s.plans.getPlan(simple.id)!.version, new Date(past).toISOString());

    // 他说过、还没处理的一句；等着发的卡片；收到没处理的外部消息
    s.messages.append(session.sessionId, 'user', '帮我看看日志');
    s.coordinator.addWake({ sessionId: session.sessionId, trigger: 'user_message', dedupeKey: 'msg:1', summary: '用户说：帮我看看日志' });
    const dm = s.channels.activeDirectConversations()[0]!;
    s.outbox.enqueue('feishu', dm.id, { title: '旧卡片', color: 'blue', lines: ['旧'], buttons: [] } as Card);

    // 通知、「需要你做」卡片：桌面没人看就外发
    s.coordinator.addNotice({ sessionId: session.sessionId, runId: null, kind: 'info', body: '旧通知' });

    // 提醒：一次性的、每天的
    const todo = s.todos.create({ workspaceId: ws.id, title: '交周报', source: 'desk' }, { kind: 'once', rule: null, fireAt: new Date(past + HOUR).toISOString(), nextFireAt: new Date(past + HOUR).toISOString() }).record;
    const weekly = s.todos.create({ workspaceId: ws.id, title: '浇花', source: 'desk' }, { kind: 'recurring', rule: { every: 'day', at: '09:00' }, fireAt: null, nextFireAt: new Date(past + HOUR).toISOString() }).record;

    // 常驻进程：批过没启动的，还在等他批的
    const ask = (name: string) => {
      const p = s.processes.create({ kind: 'service', workspaceId: ws.id, taskId: plan.taskId, subtaskId: at('running').id, runId: s.runs.latestRun(at('running').id)!.id, role: 'developer', name, purpose: '演示', command: { executable: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker())}, ${JSON.stringify(name)})`] }, cwd: repo, readyCheck: null, fingerprint: name, replaces: null }).record;
      const a = s.runs.requestApproval({ runId: p.runId, kind: 'command', riskLevel: 'medium', summary: `启动 ${name}`, detail: 'x', cwd: repo, nativeRequestId: null, ttlMs: 100 * HOUR, grantOp: 'start_process', fingerprint: name }).record;
      s.processes.mark(p.id, { approvalId: a.id });
      return { process: p.id, approval: a };
    };
    const approved = ask('批过的');
    s.runs.decideApproval(approved.approval.id, approved.approval.version, 'approved', 'desktop');
    const asking = ask('等他批的');

    // 手机上还能点的按钮、任务里的授权例外、等他确认的 Git 卡片（暂存区那张连着项目的暂停）
    const button = s.channels.createAction({ conversationId: dm.id, kind: 'create_task', targetId: 'prop_1', payload: JSON.stringify({ workspaceId: ws.id, goal: '旧卡片上的新任务' }), ttlMs: 100 * HOUR }).token;
    s.grants.addException(plan.taskId, { op: 'start_process', fingerprint: 'fp', label: '启动 x', decidedBy: 'you' });
    const other = s.tasks.ensureWorkspace('另一个项目', join(root, 'other'));
    s.tasks.setPaused(other.id, `${INDEX_PAUSE}（a.txt），先暂停，请在对话里的暂存区卡片上选「保留」或「恢复」`);
    const head = git('rev-parse', 'HEAD');
    const gitOps = [
      s.git.proposeOp({ workspaceId: ws.id, sessionId: session.sessionId, runId: null, request: { kind: 'merge', source: 'feat', target: 'main', sourceSha: head, targetSha: head, commits: [], totalCommits: 1, fastForward: true } }).record.id,
      s.git.proposeOp({ workspaceId: other.id, sessionId: null, runId: null, request: { kind: 'index', branch: 'main', head, before: head, after: head, paths: ['a.txt'] } as never }).record.id,
    ];

    // 免打扰早过点了，还压着一条
    s.focus.track({ matterKey: 'x:1', class: 'result', workspaceId: ws.id, taskId: null, sessionId: null, title: '压着的事' });
    s.focus.markHeld('x:1');
    s.focus.set({ mode: 'silent', until: new Date(past + HOUR).toISOString(), exceptions: [] });
    return { taskId: plan.taskId, sessionId: session.sessionId, todo: todo.id, weekly: weekly.id, asking: asking.process, approved: approved.process, button, gitOps };
  }, () => new Date(past + tick++));
}

/** 换回备份：和指南里写的一样，-wal、-shm 一起挪走。 */
function putBack(): void {
  for (const f of ['paldock.db-wal', 'paldock.db-shm']) rmSync(join(dataRoot, f), { force: true });
  copyFileSync(backup(), db());
  rmSync(marker(), { force: true });
}
const statuses = (s: Store, taskId: string) => Object.fromEntries(s.tasks.listSubtasks(taskId).map((x) => [x.nodeKey, x.gateStage ? `${x.status}/${x.gateStage}` : x.status]));
/** 他点「都还是我的，继续用」。 */
const keep = async () => call('restore.keepAccounts', { accountIds: (await call('restore.notice', {}))!.accounts.map((a) => a.id) });
const quiet = () => {
  expect(runtime.prompts).toEqual([]);
  expect(titles()).toEqual([]);
  expect(existsSync(marker())).toBe(false);
};

describe('从备份恢复以后', () => {
  it('没换过照常接着做、照常发；换过以后一样都不自动做，之后正常重启也一样；他点了才动', async () => {
    await bindFeishu();
    const ids = await seed();
    copyFileSync(db(), backup());

    // 一、没换过：该做的都做，免得把正常的也压掉了
    await start();
    const asked = (text: string) => runtime.prompts.some((p) => p.includes(text));
    await until(() => asked('做 running') && asked('做 queued') && asked('做 ready') && asked('做 auto') && asked('帮我看看日志'), '照常叫起执行器');
    await until(() => existsSync(marker()), '批过的进程照常启动');
    await until(() => titles().includes('旧卡片') && feishu.cards.some((c) => JSON.stringify(c).includes('旧通知')), '照常外发');
    expect(await call('restore.notice', {})).toBeNull();
    await quit();
    await withStore((s) => expect(s.db.all(`SELECT * FROM todo_fires`).length).toBeGreaterThan(0));

    // 二、换回备份
    putBack();
    await start();
    await pause(1500);
    quiet();
    const notice = (await call('restore.notice', {}))!;
    const text = notice.lines.join('\n');
    expect(text).toMatch(/这份数据和上次用的不是同一份，最后一条记录在 \d+ 月 \d+ 日/);
    expect(text).toContain('有 2 条提醒的时间已过，没有补发：「交周报」「浇花」。');
    expect(text).toContain('1 张没发出的卡片作废了；1 句没处理完的话没有接着处理。');
    expect(text).toContain('6 步计划里的活停下来等你选');
    expect(text).toContain('1 份计划取消了自动开始');
    expect(text).toContain('1 个批准过的进程没有启动，要用时再让助手提一次：「批过的」。');
    expect(text).toContain('1 张等你批的审批、2 张等你确认的 Git 卡片作废了，要的话让助手重新提。');
    expect(text).toContain('1 条「这个任务里都允许」撤掉了');
    expect(text).toContain('手机上以前那些卡片的按钮都失效了');
    expect(text).toContain('有 1 个文件找不到了（检查的输出、助手存下的文件）');
    expect(text).not.toContain('清单对不上');
    // 手机上点旧卡片：只说失效了
    await keep();
    feishu.click(ids.button);
    await until(() => titles().includes('这个按钮已失效'), '旧按钮失效');
    expect(runtime.prompts).toEqual([]);
    expect(text).toContain('项目仓库和分支没有动');
    const held = { running: 'blocked', queued: 'blocked', done: 'succeeded', ready: 'blocked', later: 'blocked', review: 'review/human', gate: 'review/human', merge: 'review/human' };
    await quit();
    await withStore((s) => {
      expect(statuses(s, ids.taskId)).toEqual(held);
      expect(s.merges.open()).toEqual([]);
      expect(s.todos.triggersOf(ids.todo)[0]!.nextFireAt).toBeNull();
      expect(Date.parse(s.todos.triggersOf(ids.weekly)[0]!.nextFireAt!)).toBeGreaterThan(Date.now());
      expect(s.processes.get(ids.approved)!.status).toBe('denied');
      expect(s.processes.get(ids.asking)!.status).toBe('denied');
      expect(s.runs.getApproval(s.processes.get(ids.asking)!.approvalId!)!.status).toBe('cancelled');
      expect(s.tasks.listTasks(50).map((t) => t.task.title).join()).not.toContain('旧卡片上的新任务');
      expect(s.grants.exceptions(ids.taskId)).toEqual([]);
      expect(ids.gitOps.map((id) => s.git.getOp(id)!.status)).toEqual(['stale', 'stale']);
      expect(s.tasks.listWorkspaces().find((w) => w.name === '另一个项目')!.pausedReason).toContain('到「项目」页点继续');
      expect(s.focus.current()).toBeUndefined();
      expect(s.focus.held()).toEqual([]);
      expect(s.coordinator.recentMessages(ids.sessionId, 5).at(-1)!.body).toBe('从备份恢复后，最后这句话没有接着处理，需要的话再说一次。');
      expect(s.coordinator.sessionsWithPendingWakes()).toEqual([]);
    });

    // 三、之后正常重启：还是一样都不自动做，卡片还在
    await start();
    await pause(1500);
    quiet();
    expect((await call('restore.notice', {}))!.seq).toBe(notice.seq);
    await call('restore.acknowledge', { seq: notice.seq });
    expect(await call('restore.notice', {})).toBeNull();
    // 导出个人数据带上恢复过几次
    expect((await call('personal.export', {})).restores).toMatchObject([{ seq: notice.seq, summary: { reminders: 2 } }]);

    // 他点「重来」才动
    const detail = await call('task.get', { taskId: ids.taskId });
    const ready = detail.plan!.nodes.map((x) => x.subtask).find((x) => x.nodeKey === 'ready')!;
    expect(ready.statusReason).toBe('数据换成了另一份（从备份恢复），没有自动接着做');
    await call('run.recover', { subtaskId: ready.id, expectedVersion: ready.version, action: 'restart' });
    await until(() => runtime.prompts.some((p) => p.includes('做 ready')), '点了才叫起来');
    expect(runtime.prompts).toHaveLength(1);
  });

  it('第一次在这台电脑上打开一份旧数据：说接着用的照常接着做；说是旧备份的一样都不自动做，连着重启也一样', async () => {
    await bindFeishu();
    const ids = await seed();
    copyFileSync(db(), backup());
    // 换了一台电脑：桌面设置目录是新的，没有编号
    rmSync(guardPath);
    await start();
    await until(() => runtime.prompts.some((p) => p.includes('做 running')) && titles().includes('旧卡片'), '搬过来的照常接着做');
    expect(await call('restore.notice', {})).toBeNull();
    await quit();

    putBack();
    rmSync(guardPath);
    // 桌面记着他说的，直到打开成功：中间服务自己重启，会再带一次
    for (const more of [{ oldCopy: true }, { oldCopy: true }, {}]) {
      await start(more);
      await pause(700);
      quiet();
      expect((await call('restore.notice', {}))!.lines[0]).toMatch(/^这份数据你说是旧备份，最后一条记录在 \d+ 月 \d+ 日/);
      await quit();
    }
    await withStore((s) => {
      expect(statuses(s, ids.taskId)).toMatchObject({ running: 'blocked', ready: 'blocked' });
      expect(s.db.all(`SELECT 1 FROM deliveries WHERE matter_key LIKE 'restore:%'`)).toHaveLength(1);
    });
  });

  it('换进来以后没能打开（升级失败）：记着已经换过，再起还是记着；选换下来的那份就回去了，打开了才不记', async () => {
    const unopened = () => existsSync(join(dataRoot, 'restore-unopened.json'));
    const name = 'manual-2026-12-22T02-00-00-000Z';
    const stamp = '2026-12-23T10-00-00-000Z';
    await start();
    await quit();
    mkdirSync(join(dataRoot, 'backups', name), { recursive: true });
    const copy = join(dataRoot, 'backups', name, 'paldock.db');
    copyFileSync(db(), copy);
    // 少记最后几版：程序以为还要升，073 的列已经在了，升级失败
    const old = new DatabaseSync(copy);
    const applied = old.prepare('SELECT * FROM schema_migrations WHERE version >= 73').all() as { version: number; name: string; applied_at: string }[];
    old.exec('DELETE FROM schema_migrations WHERE version >= 73');
    old.close();
    await start();
    await call('todo.add', { text: '备份以后才记的' });
    await quit();

    await expect(start({ restore: { backup: name, stamp } })).rejects.toThrow('升级数据没成功');
    expect(unopened()).toBe(true);
    await expect(start()).rejects.toThrow('升级数据没成功');
    expect(unopened()).toBe(true);
    // 没换成的那次不改记着的
    await expect(start({ restore: { backup: 'manual-2026-12-01T02-00-00-000Z', stamp: '2026-12-23T10-30-00-000Z' } })).rejects.toThrow('不在了');
    expect(JSON.parse(readFileSync(join(dataRoot, 'restore-unopened.json'), 'utf8'))).toMatchObject({ backup: name, stamp });

    // 又恢复了一次、还是没打开：他原来的数据还是第一次换下来的那份
    await expect(start({ restore: { backup: name, stamp: '2026-12-23T10-45-00-000Z', broken: true } })).rejects.toThrow('升级数据没成功');
    const record = JSON.parse(readFileSync(join(dataRoot, 'restore-unopened.json'), 'utf8')) as Record<string, unknown>;
    expect(record).toMatchObject({ stamp: '2026-12-23T10-45-00-000Z', original: `before-restore-${stamp}` });
    expect(record.broken).toBeUndefined();

    await start({ restore: { backup: `before-restore-${stamp}`, stamp: '2026-12-23T11-00-00-000Z' } });
    expect(unopened()).toBe(false);
    expect((await call('restore.notice', {}))!.lines[0]).toMatch(/^数据是从 /);
    expect(JSON.stringify(await call('todo.board', {}))).toContain('备份以后才记的');
    await quit();

    // 换进来的那份后来能打开了：不带恢复再起，卡片照样写从哪一份来的
    await expect(start({ restore: { backup: name, stamp: '2026-12-23T12-00-00-000Z' } })).rejects.toThrow('升级数据没成功');
    const fixed = new DatabaseSync(db());
    for (const m of applied) fixed.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, m.applied_at);
    fixed.close();
    await start();
    expect((await call('restore.notice', {}))!.lines[0]).toMatch(/^数据是从 .*12 月 2[12] 日/);
    expect(unopened()).toBe(false);
  });

  it('只换数据库的恢复：项目记忆自己和记忆文件对一遍，说明卡写补回几条、去掉几条', async () => {
    await start({ memoryFake: true });
    const { id: workspaceId } = service!.store.tasks.ensureWorkspace('repo', repo);
    const add = async (text: string) => {
      await call('memory.add', { workspaceId, text });
      const item = async () => (await call('memory.page', { workspaceId })).items.find((i) => i.text === text)!;
      await vi.waitFor(async () => expect((await item()).status).toBe('active'), 10_000);
      return (await item()).id;
    };
    const gone = await add('端口是 3000');
    await quit();
    const name = 'manual-2026-12-22T02-00-00-000Z';
    mkdirSync(join(dataRoot, 'backups', name), { recursive: true });
    copyFileSync(db(), join(dataRoot, 'backups', name, 'paldock.db'));
    await start({ memoryFake: true });
    await call('memory.forget', { workspaceId, ids: [gone] });
    await add('周五下午不发版');
    await quit();

    await start({ memoryFake: true, restore: { backup: name, stamp: '2026-12-23T10-00-00-000Z' } });
    const page = await call('memory.page', { workspaceId });
    expect(page.items.map((i) => [i.text, i.sourceText])).toEqual([['周五下午不发版', '恢复数据时从记忆文件里补回来的，原来在哪说的没有记下']]);
    expect((await call('restore.notice', {}))!.lines.filter((l) => l.includes('记忆'))).toEqual([expect.stringContaining('有 1 条项目记忆这份数据里没有'), expect.stringContaining('有 1 条项目记忆后来忘掉了')]);
  });

  it('恢复记录读不懂：不打开数据库，什么都不动', async () => {
    await start();
    await quit();
    writeFileSync(join(dataRoot, 'restore-journal.json'), '{');
    const before = readFileSync(db());
    await expect(start()).rejects.toThrow('恢复记录读不懂，没有动任何文件');
    expect(readFileSync(db()).equals(before)).toBe(true);
  });

  it.each([
    { swapped: false, name: '没换过：审批过期照常叫醒助手' },
    { swapped: true, name: '换过：恢复前提的审批已经作废，之后不再过期，不叫醒助手、不开一轮' },
  ])('$name', async ({ swapped }) => {
    await bindFeishu();
    const ids = await seed();
    copyFileSync(db(), backup());
    if (swapped) {
      await start();
      await quit();
      putBack();
      await start();
      await quit();
    }
    // 过了有效期：从恢复以后往后拨，不改提出的时间
    await withStore((s) => s.db.run(`UPDATE approvals SET expires_at = ? WHERE status = 'pending'`, new Date(Date.now() + 800).toISOString()));
    await start();
    const look = (sql: string, ...args: string[]) => {
      const reader = new DatabaseSync(db(), { readOnly: true });
      try {
        return reader.prepare(sql).get(...args);
      } finally {
        reader.close();
      }
    };
    if (!swapped) await until(() => look(`SELECT 1 FROM approvals WHERE status = 'expired'`), '审批过期');
    const woken = () => look(`SELECT 1 FROM wakes WHERE summary LIKE '%过期（自动拒绝）%'`);
    if (swapped) {
      await pause(1000);
      quiet();
      expect(woken()).toBeUndefined();
    } else await until(woken, '照常叫醒');
    expect(look(`SELECT status FROM hosted_processes WHERE id = ?`, ids.asking)).toEqual({ status: 'denied' });
  });

  it('备份以后在手机上说过、做过的话，恢复后又投来一次：不照做，电脑上看得到，点了才交；恢复以后说的照常', async () => {
    await bindFeishu();
    copyFileSync(db(), backup());
    await start();
    const saidAt = new Date().toISOString();
    feishu.say('把登录页改了', 'om_1', saidAt);
    await until(() => runtime.prompts.length === 1, '当时照常做');
    await quit();

    putBack();
    await start();
    await until(() => feishu.sink, '飞书连上');
    await keep();
    feishu.say('把登录页改了', 'om_1', saidAt);
    await until(() => titles().includes('这句没有照做'), '拦下来');
    await pause(500);
    expect(runtime.prompts).toEqual([]);
    const held = await call('restore.held', {});
    expect(held).toMatchObject([{ provider: 'feishu', text: '把登录页改了' }]);

    // 重启以后还在；再恢复一次，没点的那句算进「没接着处理的话」
    await quit();
    copyFileSync(db(), join(root, 'again.db'));
    await start();
    expect(await call('restore.held', {})).toEqual(held);
    await call('restore.settleHeld', { token: held[0]!.token, forward: true });
    await until(() => runtime.prompts.some((p) => p.includes('把登录页改了')), '点了才交');
    expect(await call('restore.held', {})).toEqual([]);
    await quit();

    for (const f of ['paldock.db-wal', 'paldock.db-shm']) rmSync(join(dataRoot, f), { force: true });
    copyFileSync(join(root, 'again.db'), db());
    await start();
    expect(await call('restore.held', {})).toEqual([]);
    expect((await call('restore.notice', {}))!.lines.join('\n')).toContain('1 句没处理完的话没有接着处理');
    await keep();
    await pause(2100);
    feishu.say('看看日志');
    await until(() => runtime.prompts.some((p) => p.includes('看看日志')), '恢复以后说的照常');
  });

  it('从界面选一份恢复：一样都不自动做，卡片写从哪一份恢复的；换下来的留着，还能恢复回来；换到一半断过的先换回来', async () => {
    await bindFeishu();
    const ids = await seed();
    const name = 'manual-2026-12-22T02-00-00-000Z';
    mkdirSync(join(dataRoot, 'backups', name), { recursive: true });
    copyFileSync(db(), join(dataRoot, 'backups', name, 'paldock.db'));
    const spoiled = new DatabaseSync(join(dataRoot, 'backups', name, 'paldock.db'));
    spoiled.exec(`PRAGMA foreign_keys = OFF; INSERT INTO user_notices (session_id, run_id, kind, body, created_at) VALUES ('没有的会话', NULL, 'info', 'x', 't')`);
    spoiled.close();
    // 清单上写着两个产物，备份里没有
    writeFileSync(join(dataRoot, 'backups', name, 'backup.json'), JSON.stringify({ format: 1, contents: { database: { bytes: statSync(db()).size }, artifacts: { files: 2, bytes: 9 }, memory: [], desktopSettings: null }, failedMemory: [] }));
    await start();
    await until(() => existsSync(marker()), '批过的进程照常启动');
    const later = (await call('todo.add', { text: '备份以后才记的' })) as { added: boolean };
    expect(later.added).toBe(true);
    expect((await call('maintenance.lossSince', { since: '2026-12-22T02:00:00.000Z', backup: name }))).toMatchObject({ brokenLinks: 1, todos: expect.any(Number) });
    expect((await call('maintenance.lossSince', { since: '2026-12-22T02:00:00.000Z' })).todos).toBeGreaterThan(0);
    await quit();
    rmSync(marker());

    const stamp = '2026-12-23T10-00-00-000Z';
    await start({ restore: { backup: name, stamp } });
    await pause(1500);
    quiet();
    const { lines } = (await call('restore.notice', {}))!;
    expect(lines[0]).toMatch(/^数据是从 .*12 月 2[12] 日.*的备份恢复的，最后一条记录在/);
    expect(lines).toContain('这份数据里有 1 处记录互相对不上（指着已经没有的记录），个别地方可能显示不全。');
    expect(lines).toContain('这份备份和它自己的清单对不上，做完以后可能被动过，里面的内容可能不全。');
    await quit();
    await withStore((s) => {
      expect(s.todos.exportRows().todos.map((t) => t.title)).not.toContain('备份以后才记的');
      expect(s.tasks.listSubtasks(ids.taskId).filter((x) => x.status === 'running' || x.status === 'queued')).toEqual([]);
    });

    // 再恢复回来：同样算换过，不自动做；备份以后记的又在了
    await start({ restore: { backup: `before-restore-${stamp}`, stamp: '2026-12-23T11-00-00-000Z' } });
    await pause(1000);
    quiet();
    await quit();
    await withStore((s) => expect(s.todos.exportRows().todos.map((t) => t.title)).toContain('备份以后才记的'));

    // 没换成的：原来的照常用，不算换过
    await expect(start({ restore: { backup: 'manual-2026-12-01T02-00-00-000Z', stamp: '2026-12-23T12-00-00-000Z' } })).rejects.toThrow('这份备份不在了');
    await start();
    await keep();
    await call('restore.acknowledge', { seq: (await call('restore.notice', {}))!.seq });
    await quit();
    await start();
    expect(await call('restore.notice', {})).toBeNull();
  });

  it('恢复一份旧版本的备份，断在哪一步，之后连着重启两次：旧的一样都不自己起来，说明卡最多一张，还退得回去', { timeout: 120_000 }, async () => {
    await bindFeishu();
    copyFileSync(db(), join(root, 'clean.db'));
    const ids = await seed();
    const name = 'manual-2026-12-22T02-00-00-000Z';
    const stamp = '2026-12-23T10-00-00-000Z';
    const source = join(dataRoot, 'backups', name);
    mkdirSync(join(source, 'artifacts'), { recursive: true });
    writeFileSync(join(source, 'artifacts', 'a.txt'), '旧的产物');
    copyFileSync(db(), join(source, 'paldock.db'));
    // 退回第 72 版：换进来以后还要升级，升级也是会断的一步
    const old = new DatabaseSync(join(source, 'paldock.db'));
    old.exec(`DROP INDEX wakes_kept; ALTER TABLE wakes DROP COLUMN handling; ALTER TABLE wakes DROP COLUMN into_wake; ALTER TABLE run_launches DROP COLUMN runtime_version; ALTER TABLE run_launches DROP COLUMN app_version; ALTER TABLE runs DROP COLUMN end_code; DELETE FROM schema_migrations WHERE version > 72`);
    old.close();
    // 现在用的这份：没有欠着的事，多一条备份以后才记的
    copyFileSync(join(root, 'clean.db'), db());
    await start();
    await call('todo.add', { text: '备份以后才记的' });
    await quit();

    /** 断在这里时盘上是什么样：等于进程这时被结束。锁由下一个进程接过去，不拷。 */
    const cuts: { at: string; dir: string }[] = [];
    const cut = (at: string) => {
      const dir = join(root, 'cuts', String(cuts.length));
      for (const part of ['data', 'user']) cpSync(join(root, part), join(dir, part), { recursive: true, preserveTimestamps: true, filter: (from) => !/paldock\.(lock|db-shm)$/.test(from) });
      cuts.push({ at, dir });
    };
    // 和服务启动时一样的次序：换文件、升级、作废
    let moves = 0;
    await restoreBackup(dataRoot, { backup: name, stamp }, {
      rename: async (from, to) => {
        cut(`第 ${++moves} 次改名之前`);
        renameSync(from, to);
      },
    });
    cut('换完了、还没打开');
    const raw = Database.open(db());
    const slow = MIGRATIONS.map((m) => ({ ...m, get sql() {
      if (m.version > 72) cut(`升级前的备份做好了、正要升到第 ${m.version} 版`);
      return m.sql;
    } }));
    await migrate(raw, { backupDir: join(dataRoot, 'backups'), migrations: slow });
    raw.close();
    cut('升完了、还没作废');
    const swappedFrom = unopenedRestoreAt(dataRoot);
    const store = await openStore(dataRoot);
    let writes = 0;
    const guard = new RestoreGuard(store, guardPath, dataRoot, (m) => logs.push(m), (path, text) => {
      cut(`作废时第 ${++writes} 次写外面的编号之前`);
      writeFileSync(path, text);
    });
    expect(guard.begin()).toBe(true);
    guard.finish(() => {
      voidAfterRestore(store, new Date(), store.restores.lastRecordAt(), swappedFrom);
      store.restores.noteVoided(unopenedRestoreMark(dataRoot)!);
      cut('正在作废、还没提交');
    }, true);
    cut('作废完了、服务还没起来');
    store.close();
    // 库和产物，换下来、换进来
    expect(moves).toBe(4);
    expect(writes).toBe(2);

    const swapped: boolean[] = [];
    for (const { at, dir } of cuts) {
      for (const part of ['data', 'user']) {
        rmSync(join(root, part), { recursive: true, force: true });
        cpSync(join(dir, part), join(root, part), { recursive: true, preserveTimestamps: true });
      }
      // 拷一遍，修改时间会丢掉毫秒以下的；程序靠它认出库没变过，照着盘上现在的写回去
      const attempt = join(dataRoot, 'upgrade-attempt.json');
      if (existsSync(attempt)) {
        const noted = JSON.parse(readFileSync(attempt, 'utf8')) as { mtimeMs: number };
        const now = statSync(db()).mtimeMs;
        expect(Math.abs(now - noted.mtimeMs), at).toBeLessThan(2);
        writeFileSync(attempt, JSON.stringify({ ...noted, mtimeMs: now }));
      }
      const seqs: (number | null)[] = [];
      for (const round of [1, 2]) {
        await start();
        await pause(300);
        expect({ at, round, prompts: runtime.prompts, titles: titles(), started: existsSync(marker()) }).toEqual({ at, round, prompts: [], titles: [], started: false });
        seqs.push((await call('restore.notice', {}))?.seq ?? null);
        await quit();
      }
      // 第二次没有再作废一遍、再出一张
      expect(seqs[1], at).toBe(seqs[0]);
      swapped.push(seqs[0] !== null);
      const before = join(dataRoot, 'backups', `before-restore-${stamp}`);
      const mine = seqs[0] === null ? dataRoot : before;
      expect(existsSync(before), at).toBe(seqs[0] !== null);
      const his = new DatabaseSync(join(mine, 'paldock.db'), { readOnly: true });
      expect(his.prepare(`SELECT title FROM todos WHERE title LIKE '备份以后%'`).all(), at).toHaveLength(1);
      his.close();
      await withStore((s) => expect(s.tasks.listSubtasks(ids.taskId).filter((x) => x.status === 'running' || x.status === 'queued'), at).toEqual([]));
      expect(readdirSync(join(dataRoot, 'backups')).filter((f) => f.startsWith('paldock-v')).length, at).toBe(seqs[0] === null ? 0 : 1);
    }
    // 换文件换到一半的都换回来了，换完以后断的都算换过
    expect(swapped).toEqual(cuts.map((_, i) => i >= moves));

    // 最后这一份还能退回去：他原来的数据在，照样什么都不自己起来
    await start({ restore: { backup: `before-restore-${stamp}`, stamp: '2026-12-23T11-00-00-000Z' } });
    await pause(300);
    quiet();
    expect(JSON.stringify(await call('todo.board', {}))).toContain('备份以后才记的');
  });

  it('在这里从头开始：新库是空的，没有卡片；接着正常重启也没有', async () => {
    await start();
    await quit();
    writeFileSync(db(), 'not a database, just some text that is long enough'.repeat(200));
    for (const f of ['paldock.db-wal', 'paldock.db-shm']) rmSync(join(dataRoot, f), { force: true });
    await expect(start({ openedBefore: true })).rejects.toThrow();
    rmSync(join(dataRoot, 'paldock.lock')); // 真的跑起来时进程已经退了，锁由下一个进程接过去
    await start({ openedBefore: true, repair: { kind: 'start_over', stamp: '2026-12-23T10-00-00Z', seen: 'damaged' } });
    expect(await call('restore.notice', {})).toBeNull();
    await quit();
    await start({ openedBefore: true });
    expect(await call('restore.notice', {})).toBeNull();
  });
});

/**
 * 独立审查 2026-12-27 P6-2：备份是在同一次启动里做的，外面的编号认不出换过。断在换完文件、还没作废的时候，
 * 下次普通启动只认编号，就把旧的都接着做了。换过没有看换文件时留下的记录，作废过没有看库里记的编号。
 */
describe('明着恢复的一定作废，只作废一次', () => {
  const NAME = 'manual-2026-12-22T02-00-00-000Z';
  const STAMP = '2026-12-23T10-00-00-000Z';
  const record = () => join(dataRoot, 'restore-unopened.json');
  let ids: Seeded;

  /** 欠着一堆事的那份备份，编号和现在的一样。 */
  beforeEach(async () => {
    await bindFeishu();
    await start();
    await quit();
    ids = await seed();
    mkdirSync(join(dataRoot, 'backups', NAME), { recursive: true });
    copyFileSync(db(), join(dataRoot, 'backups', NAME, 'paldock.db'));
  });

  type Hook = (op: 'rename' | 'rm', path: string) => void;
  /** 改名、删文件之前先看一眼；抛错就是没做成。 */
  async function watching<T>(hook: Hook, work: () => Promise<T>): Promise<T> {
    const real = { rename: fs.renameSync, rm: fs.rmSync };
    const spies = [
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => (hook('rename', String(to)), real.rename(from, to))),
      vi.spyOn(fs, 'rmSync').mockImplementation((path, options) => (hook('rm', String(path)), real.rm(path, options))),
    ];
    syncBuiltinESMExports();
    try {
      return await work();
    } finally {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    }
  }
  /** 那份记录被别的程序占着，删不掉。 */
  const heldRecord = <T>(work: () => Promise<T>) =>
    watching((op, path) => {
      if (op === 'rm' && path === record()) throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${path}'`), { code: 'EBUSY' });
    }, work);

  /** 库还开着没有：关好的 -wal 会并进去删掉；Linux 上再看本进程手里的文件。Windows 上开着的文件改不了名，下一次恢复就换不成。 */
  const stillOpen = () => [
    ...readdirSync(dataRoot).filter((f) => /^paldock\.db-(wal|shm)$/.test(f)),
    ...(process.platform === 'linux' ? readdirSync('/proc/self/fd').flatMap((fd) => {
      try {
        return [readlinkSync(`/proc/self/fd/${fd}`)].filter((f) => f.startsWith(join(dataRoot, 'paldock.db')));
      } catch {
        return []; // 列目录自己用的那个，列完就没了
      }
    }) : []),
  ];

  const openOps = () => withStore((s) => s.tasks.listWorkspaces().flatMap((w) => s.git.openOps(w.id).map((o) => o.id)));
  /** 恢复以后才提出来的一张 Git 卡片：不能跟着作废。 */
  const newCard = () =>
    withStore((s) => {
      const head = git('rev-parse', 'HEAD');
      return s.git.proposeOp({ workspaceId: s.tasks.getTask(ids.taskId)!.workspaceId, sessionId: ids.sessionId, runId: null, request: { kind: 'merge', source: 'later', target: 'main', sourceSha: head, targetSha: head, commits: [], totalCommits: 1, fastForward: true } }).record.id;
    });
  /** 起一次、等一会儿、退出：旧的一样都没自己起来，说明卡是哪一张。 */
  async function calmStart(more: Partial<ServiceOptions> = {}): Promise<number> {
    await start(more);
    // 恢复程序跑完、外发扫过几轮
    await pause(400);
    quiet();
    const notice = await call('restore.notice', {});
    await quit();
    return notice?.seq ?? 0;
  }
  /** 从现在盘上的样子连着起两次，中间提一张新卡片：旧的作废一次，新的不动。 */
  async function voidedOnce(at: string): Promise<void> {
    const first = await calmStart();
    expect(first, at).toBeGreaterThan(0);
    expect(await openOps(), at).toEqual([]);
    const later = await newCard();
    expect(await calmStart(), at).toBe(first);
    expect(await openOps(), at).toEqual([later]);
    await withStore((s) => {
      expect(s.restores.list().map((r) => r.summary.from), at).toEqual(['2026-12-22T02:00:00.000Z']);
      expect(s.db.all(`SELECT 1 FROM approvals WHERE status = 'pending'`), at).toEqual([]);
      expect(s.db.all(`SELECT 1 FROM outbox WHERE status = 'pending'`), at).toEqual([]);
    });
  }

  it('换完文件就断了，再正常打开：照样作废', async () => {
    await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
    await voidedOnce('换完就断');
    expect(existsSync(record())).toBe(false);
  });

  it('不记外面编号的也一样', async () => {
    await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
    expect(await calmStart({ restoreGuardPath: undefined } as unknown as Partial<ServiceOptions>)).toBeGreaterThan(0);
    expect(await openOps()).toEqual([]);
  });

  it('断在哪一步（写外面的编号、作废提交了、记录还没删），之后连着起两次：都只作废一次', { timeout: 60_000 }, async () => {
    const cuts: { at: string; dir: string }[] = [];
    const cut = (at: string) => {
      const dir = join(root, 'cuts', String(cuts.length));
      for (const part of ['data', 'user']) cpSync(join(root, part), join(dir, part), { recursive: true, preserveTimestamps: true, filter: (from) => !/(paldock\.(lock|db-shm)|\.sock)$/.test(from) });
      cuts.push({ at, dir });
    };
    await watching(
      (op, path) => {
        if (op === 'rename' && path === guardPath) cut(`第 ${cuts.length + 1} 次写外面的编号之前`);
        if (op === 'rm' && path === record()) cut('删记录之前');
      },
      () => start({ restore: { backup: NAME, stamp: STAMP } }),
    );
    await quit();
    // 认成没换过、换新编号写两次；作废前后各一次；最后删记录
    expect(cuts.map((c) => c.at)).toEqual([...[1, 2, 3, 4].map((n) => `第 ${n} 次写外面的编号之前`), '删记录之前']);
    for (const { at, dir } of cuts) {
      for (const part of ['data', 'user']) {
        rmSync(join(root, part), { recursive: true, force: true });
        cpSync(join(dir, part), join(root, part), { recursive: true, preserveTimestamps: true });
      }
      await voidedOnce(at);
    }
  });

  it('换进来以后第一次没打开（从头查的时候断了），再正常打开：照样作废', async () => {
    let checks = 0;
    const onChecking = () => {
      if (++checks === 2) throw new Error('断在这里');
    };
    await expect(start({ restore: { backup: NAME, stamp: STAMP }, check: true, onChecking })).rejects.toThrow('断在这里');
    expect(existsSync(record())).toBe(true);
    await voidedOnce('检查时断');
  });

  it('换进来以后第一次没打开（升级失败），后来能打开了：照样作废', async () => {
    const copy = new DatabaseSync(join(dataRoot, 'backups', NAME, 'paldock.db'));
    const applied = copy.prepare('SELECT * FROM schema_migrations WHERE version >= 73').all() as { version: number; name: string; applied_at: string }[];
    copy.exec('DELETE FROM schema_migrations WHERE version >= 73');
    copy.close();
    await expect(start({ restore: { backup: NAME, stamp: STAMP } })).rejects.toThrow('升级数据没成功');
    const fixed = new DatabaseSync(db());
    for (const m of applied) fixed.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, m.applied_at);
    fixed.close();
    await voidedOnce('升级失败');
  });

  it('记录删不掉：之后再起几次都不再作废，新做的事不动；能删了就删掉', async () => {
    await heldRecord(async () => {
      const first = await calmStart({ restore: { backup: NAME, stamp: STAMP } });
      expect(first).toBeGreaterThan(0);
      const later = await newCard();
      for (const round of [1, 2]) {
        expect(await calmStart(), `第 ${round} 次`).toBe(first);
        expect(await openOps()).toEqual([later]);
        expect(existsSync(record())).toBe(true);
      }
    });
    await calmStart();
    expect(existsSync(record())).toBe(false);
  });

  it('记录读不懂、也删不掉：当成换过，作废一次，之后不再作废', async () => {
    await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
    writeFileSync(record(), '{ 半份');
    await heldRecord(async () => {
      const first = await calmStart();
      expect(first).toBeGreaterThan(0);
      const later = await newCard();
      expect(await calmStart()).toBe(first);
      expect(await openOps()).toEqual([later]);
    });
  });

  describe('两次恢复靠编号分辨，不靠文件时间（复查 2026-12-30）', () => {
    const SAME = new Date('2026-12-24T12:00:00.000Z');
    const AGAIN = 'manual-2026-12-23T10-30-00-000Z';
    const mark = () => unopenedRestoreMark(dataRoot)!;
    const pin = (at = SAME) => (fs.utimesSync(record(), at, at), mark());
    const timeOf = (m: { file: string }) => m.file.split('-')[0];
    /** 记录被占着：读不出来，也删不掉。 */
    async function lockedRecord<T>(work: () => Promise<T>): Promise<T> {
      const read = fs.readFileSync;
      const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((path: string, options: never) => {
        if (path === record()) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${path}'`), { code: 'EBUSY' });
        return read(path, options);
      }) as never);
      syncBuiltinESMExports();
      try {
        return await heldRecord(work);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    }
    /** 现在这份再做一份备份，马上恢复它：里面带着上一次作废的记录，和上一次以后新提的卡片。 */
    const restoreAgain = async () => {
      mkdirSync(join(dataRoot, 'backups', AGAIN));
      copyFileSync(db(), join(dataRoot, 'backups', AGAIN, 'paldock.db'));
      await restoreBackup(dataRoot, { backup: AGAIN, stamp: '2026-12-24T11-00-00-000Z' });
    };

    it.each([['上一次的记录删掉了', false], ['上一次的记录一直删不掉', true]] as const)('编号不同、时间一样（%s）：第二次照样作废，只作废一次', async (_what, held) => {
      await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
      const a = pin();
      await (held ? heldRecord(calmStart) : calmStart());
      expect(existsSync(record())).toBe(held);
      await newCard();
      await restoreAgain();
      const b = pin();
      expect(a.id).not.toBe(b.id);
      expect(timeOf(a)).toBe(timeOf(b));
      const second = await calmStart();
      expect(await openOps()).toEqual([]);
      const later = await newCard();
      expect(await calmStart()).toBe(second);
      expect(await openOps()).toEqual([later]);
    });

    it('编号一样、文件时间变了：还是同一次，不再作废', async () => {
      await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
      await heldRecord(async () => {
        const first = await calmStart();
        const later = await newCard();
        pin();
        expect(await calmStart()).toBe(first);
        expect(await openOps()).toEqual([later]);
      });
    });

    it('先读不出来、后来读得出来：同一次，不作废第二遍；认下编号以后，再来一次时间一样的照样作废', async () => {
      await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
      pin();
      const first = await lockedRecord(() => (expect(mark().id).toBeNull(), calmStart()));
      expect(first).toBeGreaterThan(0);
      expect(await openOps()).toEqual([]);
      const later = await newCard();
      await heldRecord(async () => {
        expect(mark().id).not.toBeNull();
        expect(await calmStart()).toBe(first);
        // 编号补上了：文件时间再变也认得
        pin(new Date('2026-12-24T13:00:00.000Z'));
        expect(await calmStart()).toBe(first);
      });
      expect(await openOps()).toEqual([later]);
      await restoreAgain();
      pin();
      expect(await calmStart()).toBeGreaterThan(first);
      expect(await openOps()).toEqual([]);
    });

    it('先读得出来、后来读不出来：同一次，不再作废', async () => {
      await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
      const first = await heldRecord(calmStart);
      const later = await newCard();
      expect(await lockedRecord(calmStart)).toBe(first);
      expect(await openOps()).toEqual([later]);
    });

    it.each([['上一次的记录删掉了', false], ['上一次的记录一直删不掉', true]] as const)('第二次的记录读不出来、时间和上一次一样（%s）：说不准，照样作废', async (_what, held) => {
      await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
      pin();
      await (held ? lockedRecord(calmStart) : calmStart());
      await newCard();
      await restoreAgain();
      pin();
      const second = await lockedRecord(calmStart);
      expect(await openOps()).toEqual([]);
      const later = await newCard();
      expect(await lockedRecord(calmStart)).toBe(second);
      expect(await openOps()).toEqual([later]);
    });
  });

  it('上一次作废完、外面的编号还没收尾就断了，接着恢复那时做的一份：编号对得上也照样作废', async () => {
    let saves = 0;
    await watching(
      (op, path) => {
        // 认成没换过写两次，作废之前一次，作废之后这一次
        if (op === 'rename' && path === guardPath && ++saves === 4) throw new Error('断在这里');
      },
      () => expect(start({ restore: { backup: NAME, stamp: STAMP } })).rejects.toThrow('断在这里'),
    );
    expect(stillOpen()).toEqual([]);
    expect(await openOps()).toEqual([]);
    await newCard();
    const again = 'manual-2026-12-23T10-30-00-000Z';
    mkdirSync(join(dataRoot, 'backups', again));
    copyFileSync(db(), join(dataRoot, 'backups', again, 'paldock.db'));
    await calmStart({ restore: { backup: again, stamp: '2026-12-23T11-00-00-000Z' } });
    expect(await openOps()).toEqual([]);
    await withStore((s) => expect(s.restores.list()).toHaveLength(2));
  });

  it('启动断在半路，库也关不上：说的还是原来的错，锁照旧放掉，关不上的只记日志', async () => {
    let saves = 0;
    let left: DatabaseSync | undefined;
    const real = DatabaseSync.prototype.close;
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    try {
      await watching(
        (op, path) => {
          if (op !== 'rename' || path !== guardPath || ++saves !== 4) return;
          close.mockImplementationOnce(function (this: DatabaseSync) {
            left = this;
            throw new Error('关不上');
          });
          throw new Error('断在这里');
        },
        () => expect(start({ restore: { backup: NAME, stamp: STAMP } })).rejects.toThrow('断在这里'),
      );
    } finally {
      close.mockRestore();
      if (left) real.call(left);
    }
    expect(left).toBeDefined();
    expect(logs).toContainEqual(expect.stringContaining('关不上'));
    expect(existsSync(join(dataRoot, 'paldock.lock'))).toBe(false);
  });

  it('启动断在半路，是因为库坏了：不关它（关的时候会把 -wal 并进坏库），锁留着', async () => {
    let saves = 0;
    const open = vi.spyOn(Database, 'open');
    let db: Database | undefined;
    try {
      await watching(
        (op, path) => {
          if (op !== 'rename' || path !== guardPath || ++saves !== 4) return;
          db = open.mock.results.at(-1)!.value as Database;
          throw Object.assign(new Error('database disk image is malformed'), { code: 'ERR_SQLITE_ERROR', errcode: 11 });
        },
        () => expect(start({ restore: { backup: NAME, stamp: STAMP } })).rejects.toBeInstanceOf(DataDamagedError),
      );
      expect(db!.raw.isOpen).toBe(true);
      expect(statSync(join(dataRoot, 'paldock.db-wal')).size).toBeGreaterThan(0);
      expect(existsSync(join(dataRoot, 'paldock.lock'))).toBe(true);
    } finally {
      open.mockRestore();
      // 真的服务进程这时就退了；这里不关，Windows 上目录删不掉
      if (db?.raw.isOpen) db.close();
    }
  });

  it('换进来的打不开、改成在这里从头开始：新库没有要作废的，记录删不掉也不动以后新做的', async () => {
    await restoreBackup(dataRoot, { backup: NAME, stamp: STAMP });
    writeFileSync(db(), 'not a database, just some text that is long enough'.repeat(200));
    for (const f of ['paldock.db-wal', 'paldock.db-shm']) rmSync(join(dataRoot, f), { force: true });
    await heldRecord(async () => {
      expect(await calmStart({ openedBefore: true, repair: { kind: 'start_over', stamp: '2026-12-23T12-00-00Z', seen: 'damaged' } })).toBe(0);
      expect(await calmStart({ openedBefore: true })).toBe(0);
    });
  });
});

describe('作废这一步（不起服务）', () => {
  const NOW = new Date('2026-12-23T06:00:00.000Z');
  const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
  let store: Store;
  beforeEach(async () => {
    store = await openStore(':memory:', () => NOW);
  });
  afterEach(() => {
    expectSendableEvents(store);
    store.close();
  });
  const personal = () => store.tasks.ensureWorkspace('个人', '/tmp/p').id;
  const remind = (title: string, minutes: number) => store.todos.create({ workspaceId: personal(), title, source: 'desk' }, { kind: 'once', rule: null, fireAt: at(minutes), nextFireAt: at(minutes) }).record;
  const next = (id: string) => store.todos.triggersOf(id)[0]!.nextFireAt;

  it('提醒卡在恢复那一刻两边：一分钟前、正好、一分钟后', () => {
    const [before, exact, after] = [remind('前', -1), remind('正好', 0), remind('后', 1)];
    const record = voidAfterRestore(store, NOW, null);
    expect([next(before.id), next(exact.id), next(after.id)]).toEqual([null, null, at(1)]);
    expect(record.summary.reminders).toBe(2);
    expect(store.todos.dueTriggers(at(0))).toEqual([]);
    expect(store.todos.dueTriggers(at(2))).toHaveLength(1);
  });

  it('什么都没欠：卡片只剩三行；没恢复过时没有卡片，也不算「恢复之前」', () => {
    expect(restoreNotice(store)).toBeNull();
    expect(beforeRestore(store, at(-1000))).toBe(false);
    voidAfterRestore(store, NOW, at(-60));
    expect(restoreNotice(store)!.lines).toEqual([expect.stringContaining('不是同一份'), expect.stringContaining('项目的授权、手机上能批到哪'), '项目仓库和分支没有动，个别任务的状态可能和代码对不上。']);
    expect([beforeRestore(store, at(-1)), beforeRestore(store, at(0)), beforeRestore(store, at(1))]).toEqual([true, true, false]);
  });

  it('不叫醒协调助手：恢复写的事件都在游标之前', () => {
    remind('前', -1);
    voidAfterRestore(store, NOW, null);
    expect(store.db.get<{ seq: number }>('SELECT seq FROM event_wake_cursor WHERE id = 1')!.seq).toBeGreaterThanOrEqual(store.events.headSeq());
  });

  it('个人数据：导出带上恢复记录；清除待办以后，卡片和库里的恢复记录都不留标题', () => {
    remind('体检报告', -1);
    const { seq } = voidAfterRestore(store, NOW, null);
    expect(exportPersonalData(store, NOW).restores).toMatchObject([{ seq, acknowledgedAt: null, summary: { reminders: 1 } }]);
    expect(restoreNotice(store)!.lines.join()).toContain('「体检报告」');
    const event = JSON.stringify(store.events.since(seq - 1, 1));
    expect(event).not.toContain('体检报告');
    for (const t of store.todos.exportRows().todos) store.todos.removeAllOf(t.workspaceId);
    clearPersonalData(store, () => {});
    expect(restoreNotice(store)!.lines.join()).not.toContain('体检报告');
    expect(restoreNotice(store)!.lines).toContain('有 1 条提醒的时间已过，没有补发。');
  });

  it('作废排着的几条语句走索引，不整表扫', () => {
    const plan = (sql: string) => store.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail).join(' | ');
    for (const sql of [
      `UPDATE outbox SET status = 'failed' WHERE status = 'pending'`,
      `UPDATE inbox SET status = 'rejected' WHERE status IN ('pending', 'processing')`,
      `UPDATE wakes SET status = 'dropped' WHERE id IN (SELECT id FROM wakes WHERE status = 'pending' UNION ALL SELECT id FROM wakes WHERE status = 'running')`,
      `UPDATE deliveries SET held = 0 WHERE held = 1`,
      `UPDATE deliveries SET held_by = NULL WHERE held_by IS NOT NULL`,
      `UPDATE plans SET auto_confirm_at = NULL WHERE status = 'proposed' AND auto_confirm_at IS NOT NULL`,
      `UPDATE channel_actions SET status = 'void' WHERE status = 'pending' RETURNING target_id`,
      `UPDATE grant_exceptions SET revoked_at = 'x' WHERE revoked_at IS NULL`,
      `SELECT token FROM channel_actions WHERE status = 'pending' AND target_id >= 'held:' AND target_id < 'held:' || char(0x10ffff) AND expires_at > 'x' ORDER BY created_at, rowid`,
      `SELECT created_at FROM deliveries WHERE matter_key >= 'restore:' AND matter_key < 'restore;'`,
    ]) expect(plan(sql), sql).not.toMatch(/SCAN (?!.*USING (COVERING )?INDEX)/);
  });
});
