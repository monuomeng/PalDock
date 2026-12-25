import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PersistentEvent, RuntimeAdapter } from '@paldock/contracts';
import { IpcClient, createIpcPath, createToken, readFrames, writeFrame } from '@paldock/platform';
import { INDEX_PAUSE } from '@paldock/domain';
import { DataDamagedError, DataMissingError, MIGRATIONS, openStore } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataRootLockedError, LocalService } from './service.js';

let dir: string;
let repo: string;
let token: string;
let ipcPath: string;
let service: LocalService | undefined;

/** 不启动任何执行器：start 直接失败，用于只测 IPC 的场景。 */
const offlineRuntime: RuntimeAdapter = {
  name: 'offline',
  discover: async () => ({ runtime: 'offline', available: false, capabilities: {} as never }),
  start: async () => {
    throw new Error('offline');
  },
  checkTurn: async () => ({ status: 'not_found' }),
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-svc-'));
  repo = join(dir, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  token = createToken();
  ipcPath = createIpcPath(join(dir, 'data'));
  mkdirSync(join(dir, 'data'));
  service = await LocalService.start({ dataRoot: join(dir, 'data'), ipcPath, token, runtime: offlineRuntime });
});
afterEach(async () => {
  await service?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function connectClient(events: PersistentEvent[] = []) {
  const client = new IpcClient((e) => events.push(e));
  await client.connect(ipcPath, token);
  return client;
}

const newTask = (client: IpcClient, key: string) =>
  client.request('task.create', { rootPath: repo, goal: '样例任务', idempotencyKey: key }) as Promise<{ task: { id: string } }>;

describe('本地服务 IPC', () => {
  it('错误令牌被断开，收不到 welcome', async () => {
    const socket = connect(ipcPath);
    const frames: unknown[] = [];
    readFrames(socket, (f) => frames.push(f), () => {});
    socket.once('connect', () => writeFrame(socket, { kind: 'hello', schemaVersion: 1, token: 'x'.repeat(43), client: 'evil' }));
    await new Promise((resolve) => socket.once('close', resolve));
    expect(frames).toEqual([]);
  });

  it('命令执行并广播事件；断线重连按序号补发', async () => {
    const seen: PersistentEvent[] = [];
    const a = await connectClient(seen);
    await newTask(a, 'key-aaaaaaaa');
    await a.close();
    const before = seen.length;
    // 第一次登记的项目先记一条工作区方式（默认当前工作区），然后才是建任务
    expect(seen.map((e) => e.type).slice(0, 2)).toEqual(['workspace.mode_changed', 'task.created']);

    // 离线期间由另一个客户端再建一个任务
    const b = await connectClient();
    await newTask(b, 'key-bbbbbbbb');
    await b.close();

    // 同一个客户端重连：connect 返回时已补齐断线期间的事件
    await a.connect(ipcPath, token);
    expect(seen.slice(before).map((e) => e.type)).toContain('task.created');
    await a.close();

    // 全新客户端不补发历史（连接期间后台 Run 启动失败的新事件可能到达，那不是历史）
    const fresh: PersistentEvent[] = [];
    await (await connectClient(fresh)).close();
    expect(fresh.filter((e) => e.type === 'task.created')).toEqual([]);
  });

  it('令牌错误时 connect 被拒绝而不是一直挂起', async () => {
    await expect(new IpcClient(() => {}).connect(ipcPath, createToken())).rejects.toThrow();
  });

  it('业务错误带错误码返回，参数错误为 bad_request', async () => {
    const client = await connectClient();
    await expect(client.request('task.get', { taskId: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(client.request('task.create', { rootPath: '', goal: '', idempotencyKey: 'x' })).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(client.request('task.create', { rootPath: join(dir, 'missing'), goal: 'g', idempotencyKey: 'key-cccccccc' })).rejects.toMatchObject({
      code: 'bad_request',
    });
    // 没有任何提交的仓库在建任务时就被拒绝，而不是等执行时创建 worktree 失败
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    execFileSync('git', ['init', '-q', empty]);
    await expect(client.request('task.create', { rootPath: empty, goal: 'g', idempotencyKey: 'key-eeeeeeee' })).rejects.toThrow(/还没有任何提交/);
    await client.close();
  });

  it('执行器启动失败时任务进入阻塞并带原因', async () => {
    const client = await connectClient();
    const { task } = await newTask(client, 'key-dddddddd');
    for (let i = 0; i < 100; i++) {
      const detail = (await client.request('task.get', { taskId: task.id })) as { subtask: { status: string; statusReason: string }; runs: { run: { id: string } }[] };
      if (detail.subtask.status === 'blocked') {
        expect(detail.subtask.statusReason).toBe('没能启动 offline\n\n细节：offline');
        // 运行快照（AU-03）在发给执行器之前就存了：启动失败也能看到当时发了什么
        const launch = (await client.request('run.launch', { runId: detail.runs[0]!.run.id })) as { runtime: string; segments: { kind: string; body: string | null }[] };
        expect(launch.runtime).toBe('offline');
        expect(launch.segments.find((x) => x.kind === 'sent')!.body).toContain('样例任务');
        // 任务群成员（AU-04）：单子任务的任务一步一个成员；Run 挂着它；能改显示名
        const members = (await client.request('task.members', { taskId: detail.task.id })) as { id: string; role: string; name: string; status: string; steps: string[] }[];
        expect(members.map((m) => [m.role, m.status, m.steps])).toEqual([[detail.subtask.role, 'blocked', [detail.subtask.id]]]);
        expect(detail.runs[0]!.run.memberId).toBe(members[0]!.id);
        await client.request('task.renameMember', { memberId: members[0]!.id, name: '小开' });
        expect(((await client.request('task.members', { taskId: detail.task.id })) as { name: string }[])[0]!.name).toBe('小开');
        return client.close();
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('任务没有进入阻塞');
  });

  it('项目记忆：主进程给的运行时目录不全（或不是 Windows）时，项目页说用不了、不能改，服务照常', async () => {
    await service?.stop();
    const runtimeDir = join(dir, 'memory-runtime');
    mkdirSync(runtimeDir);
    service = await LocalService.start({ dataRoot: join(dir, 'data'), ipcPath, token, runtime: offlineRuntime, memoryRuntimeDir: runtimeDir });
    const client = await connectClient();
    await newTask(client, 'key-mmmmmmmm');
    const workspaces = (await client.request('workspace.list', {})) as { id: string; rootPath: string }[];
    const workspace = workspaces.find((w) => w.rootPath !== null && realpathSync.native(w.rootPath) === realpathSync.native(repo));
    const page = (await client.request('memory.page', { workspaceId: workspace!.id })) as { stateText: string; writable: boolean; canRetry: boolean };
    const reason = process.platform === 'win32' ? '这台电脑上的记忆组件不全，项目记忆用不了' : '这一版 macOS 上没有项目记忆';
    expect(page).toMatchObject({ stateText: reason, writable: false, canRetry: false });
    await client.close();
  });

  it('没正常退出又坏了一页：停下，再开一次还是停下；换回好的库照常打开，正常退出后不再查', async () => {
    await service?.stop();
    service = undefined;
    const data = join(dir, 'data');
    const db = join(data, 'paldock.db');
    const lock = join(data, 'paldock.lock');
    const good = readFileSync(db);
    const raw = new DatabaseSync(db);
    const page = (raw.prepare(`SELECT rootpage AS n FROM sqlite_master WHERE name = 'messages'`).get() as { n: number }).n;
    raw.close();
    const spoiled = Buffer.from(good).fill(0x5a, (page - 1) * 4096, page * 4096);
    writeFileSync(db, spoiled);
    const checking = vi.fn();
    const start = () => LocalService.start({ dataRoot: data, ipcPath, token, runtime: offlineRuntime, onChecking: checking });
    // 进程号早就没了的锁：上次没正常退出
    for (let i = 0; i < 2; i++) {
      if (i === 0) writeFileSync(lock, '999999');
      // 第二次开是另一个进程：把留下的锁换成已经没了的号
      else writeFileSync(lock, readFileSync(lock, 'utf8').replace(/^\d+/, '999999'));
      await expect(start()).rejects.toBeInstanceOf(DataDamagedError);
      expect(existsSync(lock)).toBe(true);
      expect(readFileSync(db).equals(spoiled)).toBe(true);
    }
    expect(checking).toHaveBeenCalledTimes(2);
    writeFileSync(db, good);
    writeFileSync(lock, '999999');
    service = await start();
    expect(checking).toHaveBeenCalledTimes(3);
    await service.stop();
    expect(existsSync(lock)).toBe(false);
    service = await start();
    expect(checking).toHaveBeenCalledTimes(3);
  });

  it('在这里从头开始：旧库改名留着，新库是空的；带着同一步再启动，好好的库不会再被挪走', async () => {
    await service?.stop();
    service = undefined;
    const data = join(dir, 'data');
    writeFileSync(join(data, 'paldock.db'), '');
    const start = (stamp: string) => LocalService.start({ dataRoot: data, ipcPath, token, runtime: offlineRuntime, openedBefore: true, repair: { kind: 'start_over', stamp, seen: 'data_missing' } });
    service = await start('2026-12-23T10-00-00-000Z');
    expect(readFileSync(join(data, 'paldock-old-2026-12-23T10-00-00-000Z', 'paldock.db'))).toHaveLength(0);
    const client = await connectClient();
    await newTask(client, 'key-ssssssss');
    await client.close();
    await service.stop();
    service = await start('2026-12-23T11-00-00-000Z');
    expect(readdirSync(data).filter((name) => name.startsWith('paldock-old'))).toEqual(['paldock-old-2026-12-23T10-00-00-000Z']);
    const again = await connectClient();
    expect(await again.request('task.list', {})).toHaveLength(1);
    await again.close();
  });

  it('恢复页上点「再试一次」：没有锁文件也从头查一遍', async () => {
    await service?.stop();
    const checking = vi.fn();
    service = await LocalService.start({ dataRoot: join(dir, 'data'), ipcPath, token, runtime: offlineRuntime, check: true, onChecking: checking });
    expect(checking).toHaveBeenCalledOnce();
  });

  it('系统关机：马上关库、删锁，下次启动不用从头查', async () => {
    const data = join(dir, 'data');
    service!.closeNow();
    expect(existsSync(join(data, 'paldock.lock'))).toBe(false);
    expect(existsSync(join(data, 'paldock.db-wal'))).toBe(false);
    const checking = vi.fn();
    const next = await LocalService.start({ dataRoot: data, ipcPath: createIpcPath(dir), token, runtime: offlineRuntime, onChecking: checking });
    expect(checking).not.toHaveBeenCalled();
    await next.stop();
    // 真用时关完库进程就退出了；这里还在同一个进程里，把定时器停掉（走到要读库的那步会报错）
    await service!.stop().catch(() => {});
    service = undefined;
  });

  it('库不见了、目录里有用过的痕迹：停下，不新建，锁放掉', async () => {
    await service?.stop();
    service = undefined;
    const data = join(dir, 'data');
    rmSync(join(data, 'paldock.db'));
    await expect(LocalService.start({ dataRoot: data, ipcPath, token, runtime: offlineRuntime })).rejects.toBeInstanceOf(DataMissingError);
    expect(readdirSync(data).filter((name) => name.startsWith('paldock.'))).toEqual([]);
  });

  it('数据比程序新（P5.10）：服务不启动，报两个版本号；不留锁、不留半份文件，库改回认得的版本后照常启动', async () => {
    const latest = MIGRATIONS.at(-1)!.version;
    const newer = join(dir, 'newer');
    mkdirSync(newer);
    const first = await LocalService.start({ dataRoot: newer, ipcPath: createIpcPath(newer), token, runtime: offlineRuntime });
    await first.stop();
    const raw = new DatabaseSync(join(newer, 'paldock.db'));
    raw.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(latest + 1, 'newer', '2026-12-24T08:00:00Z');
    raw.close();
    const files = readdirSync(newer).sort();

    const start = () => LocalService.start({ dataRoot: newer, ipcPath: createIpcPath(newer), token, runtime: offlineRuntime });
    await expect(start()).rejects.toMatchObject({ name: 'NewerDataError', found: latest + 1, supported: latest });
    // 第二次还是同一个原因，不是「数据目录被占用」：锁放掉了
    await expect(start()).rejects.toMatchObject({ name: 'NewerDataError' });
    // 没有锁文件、没有只读看版本时 SQLite 建的空 -wal 和 -shm，也没有对外 MCP 的端点文件
    expect(readdirSync(newer).sort()).toEqual(files);
    expect(existsSync(join(newer, 'backups'))).toBe(false);

    const back = new DatabaseSync(join(newer, 'paldock.db'));
    back.prepare('DELETE FROM schema_migrations WHERE version = ?').run(latest + 1);
    back.close();
    const ok = await start();
    await ok.stop();
  });

  it('启动时收尾上次没执行完的 Git 卡片：一次就起来，两张都记失败，暂停原因换成到项目页继续，被打断的运行不丢（P5.10，独立审查）', async () => {
    const data = join(dir, 'unfinished');
    mkdirSync(data);
    const store = await openStore(data);
    const ws = store.tasks.ensureWorkspace('demo', repo);
    for (const kind of ['push', 'index']) {
      const op = store.git.proposeOp({ workspaceId: ws.id, sessionId: null, runId: null, request: { kind } as never }).record;
      store.git.confirmOp(op.id, op.version);
    }
    store.tasks.setPaused(ws.id, `${INDEX_PAUSE}，请在卡片上点`);
    const { subtask, session } = store.tasks.createTask({
      workspaceId: ws.id,
      title: '做到一半',
      goal: '做到一半',
      role: 'developer',
      checkCommand: null,
      checkConfirmed: true,
      idempotencyKey: 'unfinished-1',
    }).record;
    store.runs.createRun({ subtaskId: subtask.id, sessionId: session.id, runtime: 'offline' });
    store.close();

    const logs: string[] = [];
    const started = await LocalService.start({ dataRoot: data, ipcPath: createIpcPath(data), token, runtime: offlineRuntime, log: (m) => void logs.push(m) });
    expect(started.interruptedRuns).toBe(1);
    await started.stop();

    const after = await openStore(data);
    expect(after.db.all(`SELECT kind, status FROM git_ops ORDER BY kind`)).toEqual([
      { kind: 'index', status: 'failed' },
      { kind: 'push', status: 'failed' },
    ]);
    expect(after.tasks.getWorkspace(ws.id)!.pausedReason).toContain('再到「项目」页点继续');
    after.close();
  });

  it('同一数据根不能启动第二个服务', async () => {
    await expect(LocalService.start({ dataRoot: join(dir, 'data'), ipcPath: createIpcPath(dir), token })).rejects.toBeInstanceOf(
      DataRootLockedError,
    );
  });
});
