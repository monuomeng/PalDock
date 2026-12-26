/**
 * 诊断导出（P6-06）：每张表的每个文字列都埋一个词，日志里埋一批带路径、网址、命令的错误，收集以后全文搜，一个都不许出现。
 * 表和列从库里现查：以后加了新表，这条用例自动带上它。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync } from 'node:zlib';
import type { ChannelOverview, RuntimeDiscovery } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diagnosticEntries, readLogs, scrubLog, startsAndExits } from '../../apps/desktop/src/diagnostic-bundle.js';
import { zip } from '../../apps/desktop/src/zip.js';
import { diagnosticFacts } from '../../apps/local-service/src/diagnostic-facts.js';

const WORD = '埋词';
const AT = '2026-12-24T01:02:03.004Z';
let dir: string;
let store: Store;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'paldock-诊断-'));
  store = await openStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 每张表插一行，文字列全是埋的词；外键和取值限制都先关掉。返回埋了几处。 */
function plant(): number {
  const db = new DatabaseSync(join(dir, 'paldock.db'), { enableForeignKeyConstraints: false });
  try {
    db.exec('PRAGMA ignore_check_constraints = ON');
    // 触发器会照着正文再写别的表，和埋词无关
    for (const { name } of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as { name: string }[]) db.exec(`DROP TRIGGER "${name}"`);
    const tables = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts%' AND name <> 'schema_migrations'`).all() as { name: string; sql: string }[];
    let planted = 0;
    for (const { name, sql } of tables) {
      const columns = (db.prepare(`SELECT name, type, hidden FROM pragma_table_xinfo(?)`).all(name) as { name: string; type: string; hidden: number }[]).filter((c) => c.hidden === 0);
      const values = columns.map((c) => {
        if (!/TEXT/i.test(c.type)) return 1;
        planted++;
        const word = `${name}.${c.name}.${WORD}`;
        // 对得上别的表的编号照对上，不然连出来是空的，等于没测
        if ((name === 'runs' && c.name === 'subtask_id') || (name === 'subtasks' && c.name === 'id')) return `s-${WORD}`;
        if (c.name === 'run_id' || (name === 'runs' && c.name === 'id')) return `r-${WORD}`;
        return new RegExp(`json_valid\\s*\\(\\s*${c.name}\\s*\\)`, 'i').test(sql) ? JSON.stringify({ [word]: word }) : word;
      });
      // 有的表开库时就放了一行（设置），主键撞上就换掉它
      db.prepare(`INSERT OR REPLACE INTO "${name}" (${columns.map((c) => `"${c.name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...values);
    }
    return planted;
  } finally {
    db.close();
  }
}

const channel = { settings: { provider: `渠道${WORD}`, enabled: true, proxyUrl: `http://${WORD}:1` }, status: { state: `状态${WORD}`, since: `时间${WORD}`, detail: WORD } } as unknown as ChannelOverview;
const runtime = { runtime: `执行器${WORD}`, available: true, version: `9.9.9 ${WORD}`, minimumVersion: WORD, testedVersion: WORD, loggedIn: true, path: `C:/${WORD}` } as unknown as RuntimeDiscovery;
const facts = () => diagnosticFacts({ store, dataRoot: dir, dbVersion: 74, startedAt: AT, runtimes: async () => [runtime], channels: () => [channel] });
const PROGRAM = '/opt/PalDock/resources/app.asar';
const ERRORS = `
${AT} starting (pid 412)
${AT} start failed (data_damaged): SqliteError: database disk image is malformed C:\\Users\\${WORD}\\data
    at open (file://${PROGRAM}/packages/storage-sqlite/dist/index.js:10:5)
    at read (/home/${WORD}/别的/x.js:3:1)
    at ${WORD} (${PROGRAM}/${WORD}/x.js:3:1)
${AT} caused by: Error: ENOENT: no such file or directory, open '/home/${WORD}/a.txt'
第二行还是 ${WORD}
  [cause]: Error: ${WORD}
${AT} command chat.send failed: Error
${AT} command chat.send failed: ${WORD}
${AT} time zone changed: ${WORD} → ${WORD}
${AT} 启动 ${WORD} --token=${WORD}
${AT} stopped cleanly after 12 ms
`.trim();

it('每张表、每个文字列、一批带原话的错误里都埋了词：默认带的几份里一个都没有', async () => {
  expect(plant()).toBeGreaterThan(300);
  const answered = await facts();
  const entries = diagnosticEntries({ program: { 版本: '0.6.0' }, facts: answered, logs: [{ name: 'service-2026-12-24.log', text: ERRORS }], programDir: PROGRAM, places: [] });
  expect(entries.map((e) => [e.name, e.log])).toEqual([['program.json', false], ['starts.json', false], ['data.json', false], ['settings.json', false], ['executors.json', false], ['runs.json', false], ['logs/service-2026-12-24.log', true]]);
  for (const { name, text } of entries.filter((e) => !e.log)) expect([name, text.includes(WORD), text.includes('/home/'), text.includes('Users')]).toEqual([name, false, false, false]);

  // 确实读到了埋的那几行，不是空的
  expect(answered.executors).toEqual([expect.objectContaining({ 能用: true, 没测过这个版本: true })]);
  expect(answered.runs).toEqual([expect.objectContaining({ 运行: '（认不得的值）', 状态: '（认不得的值）', 执行器版本: '（认不得的值）' })]);
  expect(JSON.stringify(answered.settings)).toContain('（认不得的值）');
  expect((answered.data as { 各表行数: Record<string, number> }).各表行数).toMatchObject({ messages: 1, todos: 1, memory_ops: 1 });
});

it('真的编号原样留着：运行和任务对得上', async () => {
  const space = store.tasks.ensureWorkspace('R', dir);
  const chat = store.coordinator.createMainSession(space.id, '对话').record;
  const run = store.runs.createRun({ subtaskId: chat.subtaskId, sessionId: chat.sessionId, runtime: 'claude' }).record;
  expect((await facts()).runs).toEqual([expect.objectContaining({ 运行: run.id, 任务: chat.taskId, 状态: 'starting', 执行器: 'claude' })]);
});

it('启动和退出：认得的行原样留，出错的只留代号、类名和自己程序里的位置，别的只数有几行', () => {
  const at = { 时间: AT, 来自: '本地服务' };
  expect(startsAndExits([{ name: 'service-2026-12-24.log', text: ERRORS }], PROGRAM)).toEqual({
    记录: [
      { ...at, 什么: 'starting (pid 412)' },
      { ...at, 什么: 'start failed (data_damaged) SqliteError', 位置: ['packages/storage-sqlite/dist/index.js:10:5'] },
      { ...at, 什么: 'caused by Error ENOENT' },
      { ...at, 什么: 'command chat.send failed: Error' },
      { ...at, 什么: 'stopped cleanly after 12 ms' },
    ],
    没带的行数: 3,
  });
  const windows = startsAndExits([{ name: 'desktop-2026-12-24.log', text: `${AT} uncaughtException: TypeError: x\r\n    at f (file:///D:/Program%20Files/PalDock/resources/app.asar/apps/desktop/dist/main.js:7:9)\r\n` }], 'D:\\Program Files\\PalDock\\resources\\app.asar');
  expect(windows.记录).toEqual([{ 时间: AT, 来自: '桌面', 什么: 'uncaughtException TypeError', 位置: ['apps/desktop/dist/main.js:7:9'] }]);
});

describe('日志原文（他勾了才带）', () => {
  const places = [
    { path: 'C:\\Users\\王 五', name: '个人文件夹' },
    { path: 'C:\\Users\\王 五\\代码\\商城', name: '项目 1' },
    { path: 'D:\\PalDockData', name: '数据目录' },
    { path: 'WANG-PC', name: '这台电脑' },
  ];
  const cases: [string, string, string][] = [
    ['项目在个人文件夹里：按长的换', 'open C:\\Users\\王 五\\代码\\商城\\src\\a.ts', 'open <项目 1>\\src\\a.ts'],
    ['正斜杠、大小写不同、JSON 里写两遍的反斜杠', 'c:/users/王 五/x "D:\\\\PalDockData\\\\logs"', '<个人文件夹>/x "<数据目录>\\\\logs"'],
    ['前几个字一样的别的目录不算数据目录', 'D:\\PalDockData2\\a', '<路径>'],
    ['不认识的绝对路径', "read '/srv/客户/a.txt' E:\\客户\\b.txt \\\\nas\\客户\\c", "read '<路径>' <路径>"],
    ['名字里有空格：抹到引号、行尾', 'open D:\\My Work\\客户甲 合同\\报价.docx failed\nopen "D:\\My Work\\客户甲 合同\\报价.docx" failed\nspawn \\\\nas01\\财务 部\\表.xlsx ENOENT', 'open <路径>\nopen "<路径>" failed\nspawn <路径>'],
    ['单引号括着的，名字里也有单引号', "open '/srv/O'Brien 的/a b.txt' failed", "open '<路径>' failed"],
    ['冒号、方括号、反引号、等号后面的', 'path:D:\\客户甲\\a.txt\n[D:\\客户甲\\a.txt]\n`D:\\客户甲\\a b.txt`\ncwd=/srv', 'path:<路径>\n[<路径>\n`<路径>`\ncwd=<路径>'],
    ['冒号后面的行号和错误原因留着，连着写的几个路径都抹', 'at D:\\客户甲\\a.js:7:9\nPATH=/a/b c:/d/客户 e:C:\\x', 'at <路径>:7:9\nPATH=<路径>:<路径>'],
    ['file:// 和家目录', 'file:///D:/客户甲/我的 文件/a.ts:3\ncat ~/客户甲/a', '<路径>:3\ncat <路径>'],
    ['带账号的地址整段抹，密码里有斜杠也一样', 'proxy http://user:pa/ss@10.0.0.2:7890 down\ngit@github.com:monuo/secret-project.git 失败', 'proxy <地址> down\n<地址> 失败'],
    ['网址里的电脑名：先抹网址', 'http://wang-pc:80/客户?a=1', 'http://<这台电脑>:80/…'],
    ['相对路径和一般的斜杠不动', 'worktree 客户甲/src/a.ts 待办/提醒 1 / 2 "a\\\\nb"', 'worktree 客户甲/src/a.ts 待办/提醒 1 / 2 "a\\\\nb"'],
    ['网址只留到主机名', 'GET https://api.example.com/v1/客户?token=abc 失败', 'GET https://api.example.com/… 失败'],
    ['电脑名', 'connected from wang-pc', 'connected from <这台电脑>'],
  ];
  it.each(cases)('%s', (_, from, to) => expect(scrubLog(from, places)).toBe(to));

  it('密钥按已有的规则盖掉', () => {
    expect(scrubLog('Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', [])).not.toContain('abcdefghijklmnop');
  });

  it('只读每天的那几份，旧的在前；太大的从整行开始只留最后一段；没有日志目录是空的', () => {
    const logs = join(dir, 'logs');
    mkdirSync(join(logs, 'hosted'), { recursive: true });
    writeFileSync(join(logs, 'service-2026-12-24.log'), `${'旧的一行\n'.repeat(200_000)}最后一行\n`);
    writeFileSync(join(logs, 'service-2026-12-23.log'), '昨天\n');
    writeFileSync(join(logs, 'notes.log'), WORD);
    const read = readLogs(logs);
    expect(read.map((l) => l.name)).toEqual(['service-2026-12-23.log', 'service-2026-12-24.log']);
    expect(Buffer.byteLength(read[1]!.text)).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect([read[1]!.text.startsWith('旧的一行\n'), read[1]!.text.endsWith('旧的一行\n最后一行\n')]).toEqual([true, true]);
    expect(readLogs(join(dir, '没有'))).toEqual([]);
  });
});

it('服务没起来：少四份，程序那份里写明', () => {
  const entries = diagnosticEntries({ program: { 停下的原因: 'data_damaged' }, facts: undefined, logs: [], programDir: homedir(), places: [] });
  expect(entries.map((e) => e.name)).toEqual(['program.json', 'starts.json']);
  expect(JSON.parse(entries[0]!.text)).toEqual({ 停下的原因: 'data_damaged', 问到了本地服务: false });
});

describe('zip', () => {
  const files = [
    { name: 'program.json', data: Buffer.from('{"版本":"0.6.0"}\n') },
    { name: 'logs/空的.log', data: Buffer.alloc(0) },
    { name: 'logs/大的.log', data: Buffer.from('一行又一行\n'.repeat(50_000)) },
  ];

  it('按中央目录读出来，名字和每个字节都一样', () => {
    const packed = zip(files, new Date(2026, 11, 24, 15, 30, 8));
    const end = packed.length - 22;
    expect([packed.readUInt32LE(end), packed.readUInt16LE(end + 10)]).toEqual([0x06054b50, 3]);
    let at = packed.readUInt32LE(end + 16);
    const read = files.map(() => {
      const [size, nameLength, offset] = [packed.readUInt32LE(at + 20), packed.readUInt16LE(at + 28), packed.readUInt32LE(at + 42)];
      const name = packed.toString('utf8', at + 46, at + 46 + nameLength);
      at += 46 + nameLength;
      const body = offset + 30 + packed.readUInt16LE(offset + 26);
      return { name, data: inflateRawSync(packed.subarray(body, body + size)) };
    });
    expect([read, at]).toEqual([files, end]);
  });

  it('系统自带的解压打得开', () => {
    // 包里的名字都是英文的：命令行解压认不认中文名看系统的编码，不在这里量
    const plain = files.map(({ data }, i) => ({ name: `logs/${i}.log`, data }));
    writeFileSync(join(dir, 'd.zip'), zip(plain, new Date(2026, 11, 24)));
    mkdirSync(join(dir, 'out'));
    // Windows 10 起和 macOS 自带的 tar 认 zip；Linux 的不认，用 unzip
    const [tool, ...args] = process.platform === 'linux' ? ['unzip', '-q', 'd.zip', '-d', 'out'] : [process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar', '-xf', 'd.zip', '-C', 'out'];
    execFileSync(tool!, args, { cwd: dir });
    for (const { name, data } of plain) expect(readFileSync(join(dir, 'out', name)).equals(data)).toBe(true);
  });
});
