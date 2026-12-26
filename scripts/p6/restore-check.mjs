/**
 * 从备份恢复时文件被别的程序占着（P6-02）：要么整体换好，要么整体退回原样并说清是哪个文件；放开以后再打开正常，同一份备份也恢复得成。先要 pnpm build。
 *   node scripts/p6/restore-check.mjs              只在 Windows 上有意义（别的系统上开着的文件照样改得了名），两分钟左右；没达到预期退出码为 1
 *   node scripts/p6/restore-check.mjs --rehearse   在 Linux 上以 root 演练脚本自己走不走得通：占着换成「不许改动」标记（chattr +i）。拦不住读，独占备份的两种演练不了
 *   加 --out <文件> 把结果另存一份
 * 起的是产品自己的服务进程，占文件的是另外起的 PowerShell 和 node；数据都在新建的临时目录里，跑完删掉，只结束这个脚本自己带起来的进程。
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { boot, gone, hold as holdOnWindows, openStore, runCases, same, seed, shot, stop, track, until, windows } from './service-kit.mjs';

const rehearse = process.argv.includes('--rehearse');
if (!windows && !rehearse) {
  console.error('只在 Windows 上跑；在 Linux 上演练加 --rehearse');
  process.exit(2);
}

const STAMP = '2026-12-24T00-00-00-000Z';
const LATER = '2026-12-24T01-00-00-000Z';
const ASIDE = join('backups', `before-restore-${STAMP}`);
const STAGING = `restore-${STAMP}.partial`;
const MEMORY = join('memory', 'proj-demo.db');

/** 占住一个文件，返回放开它的函数；文件还没有就等它出现。folder：连它所在的文件夹也改不了名（演练时要另外标，Windows 上本来就这样）。 */
async function hold(file, { share = 'rw', folder = false } = {}) {
  if (windows) return holdOnWindows(file, share);
  if (!(await until(() => existsSync(file), 60_000))) throw new Error(`${file} 一直没出现`);
  const marked = folder ? [file, dirname(file)] : [file];
  execFileSync('chattr', ['+i', ...marked]);
  return async () => void execFileSync('chattr', ['-i', ...marked]);
}

/** 另一个程序用 SQLite 开着这个库，写过一条、没并回主库：-wal、-shm 都在。返回的函数把它强行结束，文件原样留着。 */
async function openElsewhere(file, insert) {
  const code = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0'); db.exec(process.argv[2]); console.log('HELD'); setInterval(() => db, 1000)`;
  const child = track(spawn(process.execPath, ['--no-warnings', '-e', code, file, insert], { windowsHide: true }));
  let text = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (text += d));
  if (!(await until(() => text.includes('HELD') || gone(child), 30_000)) || gone(child)) throw new Error(`没开着：${text}`);
  const marked = windows ? undefined : await hold(file);
  return async () => {
    await marked?.();
    child.kill('SIGKILL');
    if (!(await until(() => gone(child), 10_000))) throw new Error('占着的那个没结束');
  };
}

const say = (body) => `INSERT INTO messages (session_id, role, body, created_at) VALUES ('check', 'user', '${body}', '2026-12-24T00:00:00.000Z')`;
const note = (body) => `INSERT INTO notes VALUES ('${body}')`;
function change(file, ...statements) {
  const db = new DatabaseSync(file);
  for (const sql of statements) db.exec(sql);
  db.close();
}
const read = (file, sql) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all().map((row) => row.body);
  } finally {
    db.close();
  }
};

/** 数据目录里现在是哪一份：三样都写着自己是备份时的还是后来的。服务停着时看。 */
const contents = (data) => ({
  数据库: read(join(data, 'paldock.db'), `SELECT body FROM messages WHERE session_id = 'check' ORDER BY id`),
  产物: readFileSync(join(data, 'artifacts', 'a.txt'), 'utf8'),
  记忆: read(join(data, MEMORY), 'SELECT body FROM notes'),
});
const OLD = { 数据库: ['备份时的'], 产物: '产物', 记忆: ['备份时的'] };
const NOW = { 数据库: ['备份时的', '后来的'], 产物: '后来的产物', 记忆: ['备份时的', '后来的'] };

/** 备份一份以后又用了一阵的数据，返回备份的名字。 */
async function used(data) {
  await seed(data, () => {
    change(join(data, 'paldock.db'), say('备份时的'));
    mkdirSync(join(data, 'memory'));
    change(join(data, MEMORY), 'CREATE TABLE notes (body TEXT)', note('备份时的'));
  });
  change(join(data, 'paldock.db'), say('后来的'));
  change(join(data, MEMORY), note('后来的'));
  writeFileSync(join(data, 'artifacts', 'a.txt'), '后来的产物');
  return readdirSync(join(data, 'backups')).find((name) => name.startsWith('manual-'));
}

/** 除了 -shm（SQLite 的共享内存，谁打开都会重写）和临时文件夹（占着时删不掉，下次启动删）之外的每个文件。 */
const files = (data) => shot(data, /-shm$|^restore-/);

/** 没恢复成：停下、说没改动、说得出是哪个文件，每个文件都和原来一样；放开以后照常打开，再选同一份就恢复成了。 */
async function backAsItWas(data, seen, check, { run, before, backup, file, now = NOW }) {
  seen.said = run.end;
  seen.ms = run.ms;
  const message = run.end.message ?? '';
  check(run.end.type === 'fatal', '没有停下');
  check(message.includes('数据没有改动'), '没说数据没有改动');
  check(message.includes(file) || (rehearse && message.includes(dirname(file))), `没说是 ${file}`);
  if (windows) check(message.includes('被别的程序占着'), '没说是被占着');
  const after = files(data);
  if (!same(after, before)) check(false, `动了文件：${after.filter((x) => !before.includes(x)).concat(before.filter((x) => !after.includes(x)).map((x) => `没了 ${x}`)).join('；')}`);
  const again = await boot(data);
  check(again.end.type === 'ready', `放开以后没起来：${JSON.stringify(again.end)}`);
  await stop(again);
  check(same(contents(data), now), `再打开以后不是原来的：${JSON.stringify(contents(data))}`);
  check(!readdirSync(data).some((name) => name.startsWith('restore-') && name !== 'restore-undone'), `留下了半份：${readdirSync(data)}`);
  check(!existsSync(join(data, ASIDE)), '留下了空的换下来的文件夹');
  await restored(data, seen, check, { run: await boot(data, { restore: { backup, stamp: LATER } }), stamp: LATER, now });
}

/** 恢复成了：三样都是备份里的，换下来的三样都在，没有半份。 */
async function restored(data, seen, check, { run, stamp = STAMP, now = NOW }) {
  check(run.end.type === 'ready', `没恢复成：${JSON.stringify(run.end)}`);
  if (run.end.type !== 'ready') return;
  await stop(run);
  check(same(contents(data), OLD), `不是备份里的：${JSON.stringify(contents(data))}`);
  const aside = join(data, 'backups', `before-restore-${stamp}`);
  check(existsSync(join(aside, 'paldock.db')) && same(contents(aside), now), '换下来的那份不全');
  check(!readdirSync(data).some((name) => name.startsWith('restore-') && name !== 'restore-undone'), `留下了半份：${readdirSync(data)}`);
}

/** 占着 file 时恢复，放开后看是不是原样。 */
const heldThroughout = (file, options) => async (data, seen, check) => {
  if (options?.share === 'none' && !windows) return '演练不了：拦不住读';
  const backup = await used(data);
  const held = file(backup);
  const before = files(data);
  const release = await hold(join(data, held), options);
  let run;
  try {
    run = await boot(data, { restore: { backup, stamp: STAMP } });
  } finally {
    await release();
  }
  await backAsItWas(data, seen, check, { run, before, backup, file: held });
};

const CASES = {
  /** 上次没退干净的进程还开着库：最后几条在 -wal 里，换不动也不能丢。 */
  async 别的进程用着数据库(data, seen, check) {
    const backup = await used(data);
    const close = await openElsewhere(join(data, 'paldock.db'), say('只在 -wal 里的'));
    const before = files(data);
    let run;
    try {
      run = await boot(data, { restore: { backup, stamp: STAMP } });
    } finally {
      await close();
    }
    await backAsItWas(data, seen, check, { run, before, backup, file: 'paldock.db', now: { ...NOW, 数据库: [...NOW.数据库, '只在 -wal 里的'] } });
  },

  /** 主库换下来了，-wal 换不动：主库要放回去，-wal 里那条不能丢。 */
  async 只有wal被占着(data, seen, check) {
    const backup = await used(data);
    await (await openElsewhere(join(data, 'paldock.db'), say('只在 -wal 里的')))();
    check(existsSync(join(data, 'paldock.db-wal')), '没造出 -wal');
    const before = files(data);
    const release = await hold(join(data, 'paldock.db-wal'));
    let run;
    try {
      run = await boot(data, { restore: { backup, stamp: STAMP } });
    } finally {
      await release();
    }
    await backAsItWas(data, seen, check, { run, before, backup, file: 'paldock.db-wal', now: { ...NOW, 数据库: [...NOW.数据库, '只在 -wal 里的'] } });
  },

  备份的数据库被独占: heldThroughout((backup) => join('backups', backup, 'paldock.db'), { share: 'none' }),
  备份里的产物被独占: heldThroughout((backup) => join('backups', backup, 'artifacts', 'a.txt'), { share: 'none' }),

  /** 只是开着、让别人读：备份本来就只读一遍，照样恢复。 */
  async 备份开着但让人读(data, seen, check) {
    const backup = await used(data);
    const release = await hold(join(data, 'backups', backup, 'paldock.db'));
    try {
      await restored(data, seen, check, { run: await boot(data, { restore: { backup, stamp: STAMP } }) });
    } finally {
      await release();
    }
  },

  /** 数据库和产物都换下来了，轮到记忆库时换不动。 */
  async 别的进程用着记忆库(data, seen, check) {
    const backup = await used(data);
    const close = await openElsewhere(join(data, MEMORY), note('记忆进程写的'));
    const before = files(data);
    let run;
    try {
      run = await boot(data, { restore: { backup, stamp: STAMP } });
    } finally {
      await close();
    }
    await backAsItWas(data, seen, check, { run, before, backup, file: MEMORY, now: { ...NOW, 记忆: [...NOW.记忆, '记忆进程写的'] } });
  },

  产物文件夹里有文件开着: heldThroughout(() => join('artifacts', 'a.txt'), { folder: true }),

  /**
   * 原来的都换下来了、数据库和产物也换进来了，最后一个放不进来。
   * 先占着原来的记忆库，让它停在那里反复试；这时占住临时文件夹里的那份，再放开原来的。临时文件夹这时也删不掉，退回去的不能说成没退完。
   */
  async 换到最后一个放不进来(data, seen, check) {
    const backup = await used(data);
    const before = files(data);
    const releaseOld = await hold(join(data, MEMORY));
    const holdingNew = hold(join(data, STAGING, MEMORY));
    const running = boot(data, { restore: { backup, stamp: STAMP } });
    const releaseNew = await holdingNew;
    let run;
    try {
      check(await until(() => existsSync(join(data, ASIDE, 'artifacts')), 20_000), '没换到记忆库那一步');
      await releaseOld();
      run = await running;
    } finally {
      await releaseNew();
    }
    await backAsItWas(data, seen, check, { run, before, backup, file: join(STAGING, MEMORY) });
  },

  /** 杀毒软件扫一眼就放开的：等一会儿再试就成了。 */
  async 占了三秒就放开(data, seen, check) {
    const backup = await used(data);
    const release = await hold(join(data, 'paldock.db'));
    const running = boot(data, { restore: { backup, stamp: STAMP } });
    await until(() => existsSync(join(data, 'restore-journal.json')), 20_000);
    await sleep(3000);
    check(existsSync(join(data, 'paldock.db')), '占着的文件换走了');
    await release();
    const run = await running;
    seen.ms = run.ms;
    await restored(data, seen, check, { run });
  },

  /** 换到一半被强杀，再打开时换下来的那份又被占着：停下说清，不能在空目录上开一个新的；放开以后换回原来的。 */
  async 换到一半强杀又被占着(data, seen, check) {
    const backup = await used(data);
    const release = await hold(join(data, MEMORY));
    const cut = boot(data, { restore: { backup, stamp: STAMP } });
    let letGo;
    try {
      check(await until(() => existsSync(join(data, ASIDE, 'artifacts')), 20_000), '没换到一半');
      killBoot(data);
      await cut;
      letGo = await hold(join(data, ASIDE, 'paldock.db'));
    } finally {
      await release();
    }
    let run;
    try {
      run = await boot(data);
      check(!existsSync(join(data, 'paldock.db')), '没有数据库的地方开了一个新的');
    } finally {
      await letGo();
    }
    seen.said = run.end;
    const message = run.end.message ?? '';
    check(run.end.type === 'fatal' && message.includes('上次恢复换到一半'), '没说上次恢复换到一半');
    check(message.includes(join(ASIDE, 'paldock.db')), `没说是哪个文件`);
    const again = await boot(data);
    check(again.end.type === 'ready' && again.end.restoreUndone === true, `放开以后没起来，或者没告诉他换回来了：${JSON.stringify(again.end)}`);
    await stop(again);
    check(same(contents(data), NOW), `没换回原来的：${JSON.stringify(contents(data))}`);
    check(!existsSync(join(data, ASIDE)) && !readdirSync(data).some((name) => name.startsWith('restore-')), `留下了半份：${readdirSync(data)}`);
  },
};

/** 强杀正在这个目录上启动的服务：进程号从它的锁文件里读。 */
function killBoot(data) {
  process.kill(Number(readFileSync(join(data, 'paldock.lock'), 'utf8').split('\n')[0]), 'SIGKILL');
}

await runCases('paldock-restore-', CASES, { atOnce: 4 });
