/**
 * P5-12 M1 项目记忆（离线，假进程）：队列、离线时先写再改或删、重放不把旧内容写回来、没清干净重试、清项目、W2。
 * 垫片用 apps/desktop/memory/fake-memshim.mjs（和 memshim.py 同一套协议，数据落文件），由真的 MemoryHost 看管。
 */
import { readFileSync, readdirSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryService } from '@paldock/application';
import type { MemoryEnginePort, MemoryEngineReply } from '@paldock/contracts';
import { MemoryHost } from '@paldock/platform';
import { manualBackupHasMemory, openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, describe, expect, it } from 'vitest';

const FAKE = fileURLToPath(new URL('../../apps/desktop/memory/fake-memshim.mjs', import.meta.url));
let store: Store | undefined;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  store?.close();
  store = undefined;
});

/** 能拔线的垫片：offline 时回「用不了」；unclean 时忘掉回没清干净。 */
class Switchable implements MemoryEnginePort {
  offline = false;
  unclean = false;
  calls: string[] = [];
  constructor(private readonly host: MemoryHost) {}
  async call(method: Parameters<MemoryEnginePort['call']>[0], params: Record<string, unknown>, timeoutMs?: number): Promise<MemoryEngineReply> {
    this.calls.push(method);
    if (this.offline) return { ok: false, code: 'unavailable', message: '拔线了' };
    const reply = await this.host.call(method, params, timeoutMs);
    if (method === 'forget' && this.unclean && reply.ok) return { ok: true, result: { ...reply.result, clean: false } };
    return reply;
  }
  state = () => this.host.state();
  retry = () => this.host.retry();
  stop = () => this.host.stop();
  backups = (project: string) => this.host.backups(project);
  dropBackups = (project: string) => this.host.dropBackups(project);
}

async function setup(fakeArgs: string[] = []) {
  store = await openStore(':memory:');
  const db = store;
  const root = mkdtempSync(join(tmpdir(), 'paldock-memsvc-'));
  const host = new MemoryHost({ launch: { file: process.execPath, args: [FAKE, ...fakeArgs], env: { PATH: process.env.PATH } }, root });
  const engine = new Switchable(host);
  cleanups.push(async () => {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const ws = db.tasks.ensureWorkspace('商城后台', 'D:/a').id;
  const service = new MemoryService({ store: db, engine, publish: () => {} });
  /** 上游（假进程的文件）里有几条、什么状态。 */
  const upstream = () => {
    const file = join(root, `proj-${ws}.json`);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).items as { mem_id: string; text: string; state: string }[]) : [];
  };
  const own = { source: 'own_words' as const, channel: 'desk' as const };
  /** 按字节：数据目录里所有文件都不含这段字。 */
  const bytesFree = (text: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).every((e) => !readFileSync(join(e.parentPath, e.name)).includes(Buffer.from(text)));
  return { db, ws, service, engine, upstream, own, root, host, bytesFree };
}

const texts = (r: Awaited<ReturnType<MemoryService['recall']>>) => ('items' in r ? r.items.map((i) => i.text) : r);

describe('项目记忆：写、查、改口、忘掉', () => {
  it('记住以后能查到；种类按决定词分；审计只有编号', async () => {
    const { service, ws, db, own } = await setup();
    const a = service.remember(ws, '商城后台决定用 SQLite，因为要离线运行', own);
    service.remember(ws, '支付回调的超时是 30 秒', own);
    expect(a.kind).toBe('Decision');
    expect(texts(await service.recall(ws, '商城后台用什么数据库'))).toEqual(['商城后台决定用 SQLite，因为要离线运行']);
    expect(db.memory.getItem(a.id)?.status).toBe('active');
    const audit = JSON.stringify(db.db.all("SELECT * FROM audit_log WHERE action LIKE 'memory.%'"));
    expect(audit).toContain(a.id);
    expect(audit).not.toContain('SQLite');
  });

  it('正文压成一行；带密码值的、超长的不记', async () => {
    const { service, ws, own } = await setup();
    expect(service.remember(ws, '两行\n文字', own).text).toBe('两行 文字');
    expect(() => service.remember(ws, '测试库的密码是 Abc12345', own)).toThrow(/密码/);
    expect(() => service.remember(ws, '字'.repeat(301), own)).toThrow(/超过 300 字/);
  });

  it('改口：旧的成历史、查不到；页面列出两条', async () => {
    const { service, ws, own } = await setup();
    const a = service.remember(ws, '小账的图标用蓝色', own);
    await service.drain(ws);
    const b = service.correct(ws, a.id, '小账的图标用绿色', own);
    expect(texts(await service.recall(ws, '小账的图标什么颜色'))).toEqual(['小账的图标用绿色']);
    const listed = await service.list(ws);
    expect('items' in listed && listed.items.map((i) => [i.text, i.status])).toEqual([
      ['小账的图标用绿色', 'active'],
      ['小账的图标用蓝色', 'superseded'],
    ]);
    expect(b.supersedes).toBe(a.id);
    expect(() => service.correct(ws, a.id, '再改', own)).toThrow(/不是当前/);
  });

  it('忘掉：真删，上游一条不剩，墓碑干净，行删掉', async () => {
    const { service, ws, db, upstream, own } = await setup();
    const a = service.remember(ws, '客户叫张总，喜欢先看数字', own);
    await service.drain(ws);
    expect(upstream()).toHaveLength(1);
    service.forget(ws, [a.id], 'user');
    expect(await service.drain(ws)).toBe(true);
    expect(upstream()).toEqual([]);
    expect(db.memory.getItem(a.id)).toBeUndefined();
    expect(db.memory.uncleanTombstones()).toEqual([]);
    expect(texts(await service.recall(ws, '客户叫张总'))).toEqual([]);
  });
});

describe('项目记忆：离线时的队列（设计 Q7，监督审：一步步照做，不合并）', () => {
  it('离线时存、改：查回一句明白话；恢复后按顺序补写，查只有新的', async () => {
    const { service, ws, engine, upstream, own } = await setup();
    engine.offline = true;
    const a = service.remember(ws, '接口前缀是 /api/v1', own);
    service.correct(ws, a.id, '接口前缀是 /api/v2', own);
    expect(await service.recall(ws, '接口前缀是什么')).toEqual({ unavailable: '项目记忆这会儿读不到' });
    engine.offline = false;
    expect(texts(await service.recall(ws, '接口前缀是什么'))).toEqual(['接口前缀是 /api/v2']);
    expect(upstream().map((i) => [i.text, i.state])).toEqual([
      ['接口前缀是 /api/v1', 'superseded'],
      ['接口前缀是 /api/v2', 'current'],
    ]);
  });

  it('离线时存了又忘：恢复后上游一条都没多', async () => {
    const { service, ws, engine, upstream, own, db } = await setup();
    engine.offline = true;
    const a = service.remember(ws, '订单号统一用 18 位数字', own);
    service.forget(ws, [a.id], 'user');
    engine.offline = false;
    expect(await service.drain(ws)).toBe(true);
    expect(upstream()).toEqual([]);
    // 拔线时试过一次记住；恢复后一次都没调（那条写入作废了，忘掉也不用交给垫片）
    expect(engine.calls).toEqual(['remember']);
    expect(db.memory.getItem(a.id)).toBeUndefined();
  });

  it('离线时改口又忘掉新的那条：改口作废，旧的回到当前', async () => {
    const { service, ws, engine, upstream, own, db } = await setup();
    const a = service.remember(ws, '数据库选了 MySQL', own);
    await service.drain(ws);
    engine.offline = true;
    const b = service.correct(ws, a.id, '数据库选了 PostgreSQL', own);
    expect(db.memory.getItem(a.id)?.status).toBe('superseded');
    service.forget(ws, [b.id], 'user');
    // 改口没写成就作废，忘掉那步也不用交给垫片：拔着线也能走完
    expect(await service.drain(ws)).toBe(true);
    expect(db.memory.getItem(a.id)?.status).toBe('active');
    expect(db.memory.getItem(b.id)).toBeUndefined();
    engine.offline = false;
    expect(texts(await service.recall(ws, '数据库选了什么'))).toEqual(['数据库选了 MySQL']);
    expect(upstream().map((i) => i.text)).toEqual(['数据库选了 MySQL']);
  });
});

describe('项目记忆：重放旧写入不把旧内容写回来（两层）', () => {
  it('第一层：做过的一步改回待做再补写，上游条数不变', async () => {
    const { service, ws, db, upstream, own } = await setup();
    const a = service.remember(ws, '我们不支持 IE', own);
    await service.drain(ws);
    db.db.run("UPDATE memory_ops SET state = 'pending', payload = ? WHERE memory_id = ?", JSON.stringify({ op: 'remember', text: '我们不支持 IE', kind: 'Decision' }), a.id);
    expect(await service.drain(ws)).toBe(true);
    expect(upstream()).toHaveLength(1);
  });

  it('第二层：墓碑里的记忆重放记住，上游不出现', async () => {
    const { service, ws, db, upstream, own } = await setup();
    const a = service.remember(ws, '本项目用 pnpm 不用 npm', own);
    await service.drain(ws);
    service.forget(ws, [a.id], 'user');
    await service.drain(ws);
    db.db.run("INSERT INTO memory_ops (op_id, memory_id, workspace_id, op, payload, state, created_at) VALUES ('op_00000000-0000-4000-8000-0000000000aa', ?, ?, 'remember', ?, 'pending', '2026-12-22T00:00:00.000Z')", a.id, ws, JSON.stringify({ op: 'remember', text: '本项目用 pnpm 不用 npm', kind: 'Decision' }));
    expect(await service.drain(ws)).toBe(true);
    expect(upstream()).toEqual([]);
    expect(db.db.get<{ state: string; payload: null }>("SELECT state, payload FROM memory_ops WHERE op_id = 'op_00000000-0000-4000-8000-0000000000aa'")).toEqual({ state: 'dropped', payload: null });
  });
});

describe('项目记忆：没清干净、清项目、用不了', () => {
  it('没清干净：标 unclean、页面不列、查不到；按当初的 op_id 重放后清掉', async () => {
    const { service, ws, engine, db, own } = await setup();
    const a = service.remember(ws, '病历模块的接口都要脱敏', own);
    await service.drain(ws);
    engine.unclean = true;
    service.forget(ws, [a.id], 'user');
    await service.drain(ws);
    expect(db.memory.getItem(a.id)?.status).toBe('unclean');
    expect(await service.list(ws)).toEqual({ items: [] });
    engine.unclean = false;
    expect(await service.retryUnclean(true)).toBe(1);
    expect(db.memory.getItem(a.id)).toBeUndefined();
    expect(db.memory.uncleanTombstones()).toEqual([]);
  });

  it('清掉这个项目的记忆：库文件删掉，条目、队列、候选都没了，墓碑只一条', async () => {
    const { service, ws, db, root, own } = await setup();
    service.remember(ws, '支付走微信', own);
    await service.drain(ws);
    expect(existsSync(join(root, `proj-${ws}.json`))).toBe(true);
    expect(await service.clearProject(ws)).toEqual({ count: 1 });
    expect(existsSync(join(root, `proj-${ws}.json`))).toBe(false);
    expect(db.memory.itemsOf(ws)).toEqual([]);
    expect(db.db.all('SELECT memory_id AS id FROM memory_tombstones')).toEqual([{ id: `workspace:${ws}` }]);
  });

  it('换版本时留的备份里还有：忘掉的回执写明哪天自动清掉，页面列出备份；清掉这个项目连备份里的一起删（V20）', async () => {
    const { service, ws, own, root } = await setup();
    const a = service.remember(ws, '发票抬头统一写全称', own);
    await service.drain(ws);
    // 备份目录名就是留下的时刻：比这条晚
    const at = new Date(Date.now() + 60_000);
    const dir = join(root, 'backups', `${at.toISOString().replaceAll(':', '-')}-1.0.7`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `proj-${ws}.db`), 'x');
    const deleteAt = new Date(at.getTime() + 14 * 86_400_000);
    expect((await service.page(ws)).backups).toEqual([{ at: at.toISOString(), deleteAt: deleteAt.toISOString() }]);
    expect((await service.pageForget(ws, [a.id])).receipt).toBe(`忘掉了 1 条。换版本时留的记忆库备份里还有，${deleteAt.getMonth() + 1} 月 ${deleteAt.getDate()} 日自动清掉。`);
    expect(existsSync(join(dir, `proj-${ws}.db`))).toBe(true);
    await service.pageClear(ws, '商城后台');
    expect(existsSync(join(dir, `proj-${ws}.db`))).toBe(false);
    expect((await service.page(ws)).backups).toEqual([]);
  });

  it('手动备份里还有：忘掉的回执提醒要他自己删，备份不动；做到一半的也算；早于这条的、没有这个项目的不提', async () => {
    const { ws, own, root, host } = await setup();
    const manual = (ms: number, tail = '', project = ws) => {
      const dir = join(root, 'data', 'backups', `manual-${new Date(ms).toISOString().replace(/[:.]/g, '-')}${tail}`, 'memory');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `proj-${project}.db`), 'x');
      return join(dir, `proj-${project}.db`);
    };
    const service = new MemoryService({ store: store!, engine: host, publish: () => {}, manualBackup: (id, since) => manualBackupHasMemory(join(root, 'data'), id, since) });
    const a = service.remember(ws, '发票抬头统一写全称', own);
    const b = service.remember(ws, '支付走微信', own);
    await service.drain(ws);
    manual(Date.now() - 3_600_000);
    manual(Date.now() + 60_000, '', 'w-other');
    expect((await service.pageForget(ws, [a.id])).receipt).toBe('忘掉了 1 条。');
    // 做到一半被结束的：记忆已经抄进去了，下次备份才清
    const kept = manual(Date.now() + 120_000, '.partial');
    expect((await service.pageForget(ws, [b.id])).receipt).toBe('忘掉了 1 条。你手动做的备份里也有，要清就删那份备份。');
    expect(existsSync(kept)).toBe(true);
  });

  it('没有晚于这条的备份：回执不多那句', async () => {
    const { service, ws, own, root } = await setup();
    const dir = join(root, 'backups', `${new Date(Date.now() - 60_000).toISOString().replaceAll(':', '-')}-1.0.7`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `proj-${ws}.db`), 'x');
    const a = service.remember(ws, '发票抬头统一写全称', own);
    await service.drain(ws);
    expect((await service.pageForget(ws, [a.id])).receipt).toBe('忘掉了 1 条。');
  });

  it('项目编号不是 ws_<UUID>：一句明白话，不是报错（监督审 W2）；个人空间不建', async () => {
    const { service, db, own } = await setup();
    db.db.run("INSERT INTO workspaces (id, name, root_path, created_at) VALUES ('ws-old', '旧项目', 'D:/old', '2026-01-01T00:00:00.000Z')");
    expect(await service.recall('ws-old', '随便问问')).toEqual({ unavailable: '这个项目用不了记忆（项目编号是旧的写法），别的照常。' });
    expect(() => service.remember('ws-old', '一句', own)).toThrow('这个项目用不了记忆');
    const personal = db.tasks.ensurePersonalSpace('D:/data/personal').id;
    expect(() => service.remember(personal, '一句', own)).toThrow(/个人空间不建/);
  });
});

/** 等看管那边退避结束（真实时间，最多 3 秒）。 */
async function afterBackoff(host: MemoryHost): Promise<void> {
  for (const end = Date.now() + 3_000; host.state().state === 'backoff'; ) {
    if (Date.now() > end) throw new Error('退避一直没结束');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('项目记忆：写进去了、回话丢了（监督 12-22）', () => {
  it('没有忘掉：恢复后拿同一个 op_id 重写，上游只有一条', async () => {
    const { service, ws, upstream, own, host, db } = await setup(['--die-after', 'remember']);
    const a = service.remember(ws, '支付回调的超时是 30 秒', own);
    expect(await service.drain(ws)).toBe(false);
    await afterBackoff(host);
    expect(await service.drain(ws)).toBe(true);
    expect(upstream().map((i) => i.mem_id)).toEqual([a.id]);
    expect(db.memory.getItem(a.id)?.status).toBe('active');
  });

  it('写入在路上时忘掉：按可能写进去了处理，恢复后到垫片真删，上游和文件里都没有', async () => {
    const { service, ws, upstream, own, host, db, bytesFree } = await setup(['--die-after', 'remember']);
    const a = service.remember(ws, '客户的测试环境在三号机房', own);
    service.forget(ws, [a.id], 'user');
    expect(await service.drain(ws)).toBe(false);
    // 写入提交了、回话丢了：本地不作废了事，留着等垫片
    expect(upstream().map((i) => i.mem_id)).toEqual([a.id]);
    expect(db.memory.getItem(a.id)?.status).toBe('unclean');
    expect(bytesFree('客户的测试环境在三号机房')).toBe(false); // 对照：按字节查得出来
    await afterBackoff(host);
    expect(await service.drain(ws)).toBe(true);
    expect(upstream()).toEqual([]);
    expect(bytesFree('客户的测试环境在三号机房')).toBe(true);
    expect(db.memory.getItem(a.id)).toBeUndefined();
    expect(db.memory.uncleanTombstones()).toEqual([]);
  });
});

describe('项目记忆：独立审查 6add282 第 1、7 条', () => {
  it('清掉时队列里还有没写的：排着的作废，清完以后上游和文件里都没有；清的过程中不收新的', async () => {
    const { service, ws, engine, upstream, own, db, bytesFree } = await setup();
    for (let i = 0; i < 6; i++) service.remember(ws, `第 ${i} 条机密约定`, own);
    const clearing = service.clearProject(ws);
    expect(() => service.remember(ws, '清的时候又说了一条', own)).toThrow('正在清掉这个项目的记忆，等清完再用');
    expect(await clearing).toEqual({ count: 6 });
    expect(await service.drain(ws)).toBe(true);
    expect(engine.calls.at(-1)).toBe('drop');
    expect(upstream()).toEqual([]);
    expect(db.memory.itemsOf(ws)).toEqual([]);
    expect(bytesFree('机密约定')).toBe(true);
    // 清完以后照常能记
    service.remember(ws, '清完以后记的', own);
    expect(await service.drain(ws)).toBe(true);
    expect(upstream().map((i) => i.text)).toEqual(['清完以后记的']);
  });

  it('清掉没成（垫片用不了）：排着的还在，恢复后照常写进去', async () => {
    const { service, ws, engine, upstream, own } = await setup();
    engine.offline = true;
    service.remember(ws, '接口前缀是 /api/v2', own);
    expect(await service.clearProject(ws)).toEqual({ unavailable: '项目记忆这会儿读不到' });
    engine.offline = false;
    expect(await service.drain(ws)).toBe(true);
    expect(upstream().map((i) => i.text)).toEqual(['接口前缀是 /api/v2']);
  });

  /** 正文是 text 的那一步每次都超时，别的照常。 */
  const poison = (engine: Switchable, text: string) => {
    const real = engine.call.bind(engine);
    let tries = 0;
    engine.call = async (method, params, ms) => {
      if (params.text !== text) return real(method, params, ms);
      tries += 1;
      return { ok: false, code: 'timeout', message: '超时' };
    };
    return () => tries;
  };

  it('一条每次都让垫片超时：试够次数后跳过、在对话里说一句，后面的照常写', async () => {
    const { service, ws, engine, upstream, own, db } = await setup();
    const tries = poison(engine, '会让垫片超时的一句');
    const { sessionId } = db.coordinator.createMainSession(ws, '商城').record;
    const bad = service.remember(ws, '会让垫片超时的一句', { ...own, sessionId });
    service.remember(ws, '接口前缀是 /api/v2', own);
    for (let i = 0; i < 6; i++) await service.drain(ws);
    expect(tries()).toBe(4);
    expect(db.memory.pendingOps(ws)).toEqual([]);
    expect(db.memory.getItem(bad.id)).toBeUndefined();
    expect(upstream().map((i) => i.text)).toEqual(['接口前缀是 /api/v2']);
    expect(db.db.all<{ body: string }>('SELECT body FROM messages WHERE session_id = ?', sessionId).map((m) => m.body)).toEqual(['这条没能记进项目记忆，试了几次都没成：会让垫片超时的一句。换个说法再说一次。']);
  });

  it('改口那一步每次都超时：跳过以后原来那条回到当前', async () => {
    const { service, ws, engine, own, db } = await setup();
    const a = service.remember(ws, '小账的图标用蓝色', own);
    await service.drain(ws);
    poison(engine, '小账的图标用绿色');
    service.correct(ws, a.id, '小账的图标用绿色', own);
    for (let i = 0; i < 6; i++) await service.drain(ws);
    expect(db.memory.getItem(a.id)?.status).toBe('active');
    expect(texts(await service.recall(ws, '小账的图标什么颜色'))).toEqual(['小账的图标用蓝色']);
  });

  it('垫片用不了不算试过：断多久都留着，恢复后写进去；整个垫片都超时也留着，好了照样写', async () => {
    const { service, ws, engine, upstream, own, db } = await setup();
    engine.offline = true;
    service.remember(ws, '客户叫张总', own);
    for (let i = 0; i < 10; i++) await service.drain(ws);
    expect(db.memory.pendingOps(ws)[0]?.attempts).toBe(0);
    engine.offline = false;
    const real = engine.call.bind(engine);
    engine.call = async () => ({ ok: false, code: 'timeout', message: '超时' });
    for (let i = 0; i < 10; i++) await service.drain(ws);
    expect(db.memory.pendingOps(ws)).toHaveLength(1);
    engine.call = real;
    expect(await service.drain(ws)).toBe(true);
    expect(upstream().map((i) => i.text)).toEqual(['客户叫张总']);
  });

  it('忘掉那一步每次都超时：标 unclean、不显示，后面的照常；之后按原来的 op_id 清掉', async () => {
    const { service, ws, engine, upstream, own, db } = await setup();
    const a = service.remember(ws, '客户叫张总', own);
    await service.drain(ws);
    const real = engine.call.bind(engine);
    engine.call = async (method, params, ms) => (method === 'forget' ? { ok: false, code: 'timeout', message: '超时' } : real(method, params, ms));
    service.forget(ws, [a.id], 'user');
    service.remember(ws, '接口前缀是 /api/v2', own);
    for (let i = 0; i < 6; i++) await service.drain(ws);
    expect(db.memory.getItem(a.id)?.status).toBe('unclean');
    expect(upstream().map((i) => i.text)).toEqual(['客户叫张总', '接口前缀是 /api/v2']);
    engine.call = real;
    expect(await service.retryUnclean(true)).toBe(1);
    expect(upstream().map((i) => i.text)).toEqual(['接口前缀是 /api/v2']);
  });

  it('查回来的日期按本机的日历（不是 UTC）', async () => {
    const { service, ws, own, db } = await setup();
    const a = service.remember(ws, '接口前缀是 /api/v2', own);
    await service.drain(ws);
    // 本机 12-23 的头一刻和最后一刻：不管在哪个时区跑，总有一个的 UTC 日期不是 23（UTC 本身除外）
    for (const at of [new Date(2026, 11, 23, 0, 30), new Date(2026, 11, 23, 23, 30)]) {
      db.db.run('UPDATE memory_items SET created_at = ? WHERE id = ?', at.toISOString(), a.id);
      expect((await service.toolRecall({ query: '接口前缀是什么' }, ws)).items.map((i) => i.date)).toEqual(['2026-12-23']);
    }
  });
});
