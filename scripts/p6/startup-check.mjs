/**
 * 启动和数据文件的几种坏情形，在真的系统上跑一遍（P6-01、P6-02、P6-03）：强杀、只读目录、文件被别的程序占着、大库从头检查要多久。先要 pnpm build。
 *   node scripts/p6/startup-check.mjs            不带大库，一分钟以内；没达到预期退出码为 1
 *   node scripts/p6/startup-check.mjs --big      再造 500 MB、2 GB 两份编的数据，量冷热两种检查用时（只量不判，要几分钟、约 5 GB 的地方）
 *   加 --out <文件> 把结果另存一份
 * 起的是产品自己的服务进程（apps/local-service/dist/main.js），数据都在新建的临时目录里，跑完删掉；只结束这个脚本自己带起来的进程。
 * 「占着」两种只在 Windows 上有：别的系统上开着的文件照样读得了、改得了名。只读目录以 root 跑时跳过（权限拦不住它）。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { boot, checkBeforeOpen, encoded, gone, hold, IpcClient, openStore, runCases, same, say, seed, shot, stop, until, windows } from './service-kit.mjs';
import { buildYear, YEAR } from './year-data.mjs';

const STAMP = '2026-12-24T00-00-00-000Z';

const CASES = {
  /** 一边写一边强杀，五次：说写好了的一条都不能少，下次从头查过、照常打开。 */
  async 写着的时候强杀(data, seen, check) {
    await seed(data);
    let kept = 0;
    seen.times = [];
    for (let i = 0; i < 5; i++) {
      const run = await boot(data);
      check(run.end.type === 'ready', `第 ${i + 1} 次没起来：${JSON.stringify(run.end)}`);
      check(run.checked === i > 0, `第 ${i + 1} 次${run.checked ? '不该' : '该'}从头查`);
      seen.times.push(run.ms);
      const client = new IpcClient(() => {});
      await client.connect(run.init.ipcPath, run.init.token);
      let wrote = 0;
      const writing = (async () => {
        for (;;) if ((await client.request('todo.add', { text: `记一下第 ${i}-${wrote} 件事` })).added) wrote++;
      })().catch(() => {});
      await until(() => wrote >= 20, 20_000);
      run.child.kill('SIGKILL');
      await writing;
      await until(() => gone(run.child), 10_000);
      check(existsSync(join(data, 'paldock.lock')), '强杀以后锁文件不在了');
      kept += wrote;
    }
    const last = await boot(data);
    check(last.end.type === 'ready' && last.checked, `最后一次：${JSON.stringify(last.end)}`);
    await stop(last);
    check(!existsSync(join(data, 'paldock.lock')), '正常退出以后锁文件还在');
    const store = await openStore(data);
    const { n } = store.db.get(`SELECT count(*) AS n FROM todos`);
    store.close();
    Object.assign(seen, { acknowledged: kept, found: n });
    // 最后一条可能写进去了、还没来得及说
    check(n >= kept && n <= kept + 5, `说写好了 ${kept} 条，库里 ${n} 条`);
  },

  /** 整个数据目录不许写：停下、说得清，一个文件都不多不少，放开以后照常。 */
  async 只读目录(data, seen, check) {
    if (!windows && process.getuid() === 0) return 'root 不受权限限制';
    await seed(data);
    const user = windows ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : '';
    const lock = () => (windows ? execFileSync('icacls', [data, '/deny', `${user}:(OI)(CI)(WD,AD,WEA,WA,DE,DC)`], { stdio: 'pipe' }) : (chmodSync(join(data, 'paldock.db'), 0o444), chmodSync(data, 0o555)));
    const unlock = () => (windows ? execFileSync('icacls', [data, '/remove:d', user], { stdio: 'pipe' }) : (chmodSync(data, 0o755), chmodSync(join(data, 'paldock.db'), 0o644)));
    const before = shot(data);
    lock();
    try {
      const run = await boot(data);
      seen.said = run.end;
      check(run.end.type === 'fatal' && run.end.reason === 'error', '没有停下');
      check(/权限|只读/.test(run.end.message ?? ''), '没说是权限的事');
      if (!gone(run.child)) await stop(run);
    } finally {
      unlock();
    }
    check(same(shot(data), before), '动了文件');
    const again = await boot(data);
    check(again.end.type === 'ready', `放开以后没起来：${JSON.stringify(again.end)}`);
    await stop(again);
  },

  /** 只有数据库文件带「只读」属性（从光盘、网盘拷回来的常这样）。 */
  async 数据库文件只读(data, seen, check) {
    if (!windows && process.getuid() === 0) return 'root 不受权限限制';
    await seed(data);
    const db = join(data, 'paldock.db');
    const before = shot(data);
    chmodSync(db, 0o444);
    const run = await boot(data);
    seen.said = run.end;
    check(run.end.type === 'fatal' && /只读|权限/.test(run.end.message), '没说是只读');
    chmodSync(db, 0o644);
    check(same(shot(data), before), '动了文件');
    const again = await boot(data);
    check(again.end.type === 'ready', `改回来以后没起来：${JSON.stringify(again.end)}`);
    await stop(again);
  },

  async 数据库被别的程序独占(data, seen, check) {
    if (!windows) return '只有 Windows 上占得住';
    await seed(data);
    const before = shot(data);
    const release = await hold(join(data, 'paldock.db'), 'none');
    try {
      const run = await boot(data);
      seen.said = run.end;
      check(run.end.type === 'fatal' && run.end.reason === 'error', '没有停下，或说成了库坏了、库不见了');
      check(/占着|权限/.test(run.end.message ?? ''), '没说可能是被占着');
    } finally {
      await release();
    }
    check(same(shot(data), before), '动了文件');
    const again = await boot(data);
    check(again.end.type === 'ready', `放开以后没起来：${JSON.stringify(again.end)}`);
    await stop(again);
  },

  /** 杀毒、备份软件开着数据库时点恢复：换不动就原样不动，说得清；放开以后同一份能恢复。 */
  async 恢复时数据库被占着(data, seen, check) {
    if (!windows) return '只有 Windows 上占得住';
    const backup = (await seed(data)).split(/[\\/]/).at(-1);
    const before = shot(data);
    const release = await hold(join(data, 'paldock.db'), 'rw');
    try {
      const run = await boot(data, { restore: { backup, stamp: STAMP } });
      Object.assign(seen, { said: run.end, ms: run.ms });
      check(run.end.type === 'fatal' && /数据没有改动/.test(run.end.message), '没说数据没有改动');
    } finally {
      await release();
    }
    check(same(shot(data), before), '动了文件');
    const again = await boot(data, { restore: { backup, stamp: STAMP } });
    check(again.end.type === 'ready', `放开以后没恢复成：${JSON.stringify(again.end)}`);
    await stop(again);
    check(existsSync(join(data, 'backups', `before-restore-${STAMP}`, 'paldock.db')), '换下来的那份不在');
  },

  /** 库坏了、又被占着时点「在这里从头开始」：不能只移走一半。 */
  async 从头开始时数据库被占着(data, seen, check) {
    if (!windows) return '只有 Windows 上占得住';
    await seed(data);
    writeFileSync(join(data, 'paldock.db'), '不是数据库'.repeat(1000));
    const before = shot(data);
    const repair = { kind: 'start_over', stamp: STAMP, seen: 'damaged' };
    const release = await hold(join(data, 'paldock.db'), 'rw');
    try {
      const run = await boot(data, { repair });
      seen.said = run.end;
      check(run.end.type === 'fatal' && /数据没有改动/.test(run.end.message), '没说数据没有改动');
    } finally {
      await release();
    }
    check(same(shot(data), before), '动了文件');
    const again = await boot(data, { repair });
    check(again.end.type === 'ready', `放开以后没成：${JSON.stringify(again.end)}`);
    await stop(again);
    check(existsSync(join(data, `paldock-old-${STAMP}`, 'paldock.db')), '移开的那份不在');
  },
};

/** 把这个文件从系统缓存里请出去，量出来的才是关机重开以后的用时；做不到返回 false。 */
function chill(file) {
  try {
    if (windows) {
      // 0x20000000 是 FILE_FLAG_NO_BUFFERING：这样打开一次，系统会丢掉这个文件缓存着的页
      execFileSync('powershell.exe', encoded(`$ErrorActionPreference='Stop'; $f=[IO.FileStream]::new('${file.replaceAll("'", "''")}',[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite,4096,[Enum]::ToObject([IO.FileOptions],0x20000000)); $f.Close()`), { windowsHide: true });
    } else if (process.platform === 'linux') {
      execFileSync('dd', [`of=${file}`, 'oflag=nocache', 'conv=notrunc,fdatasync', 'count=0'], { stdio: 'pipe' });
    } else return false;
    return true;
  } catch {
    return false;
  }
}

async function big(root) {
  for (const [name, times] of [['500 MB', 1], ['2 GB', 4]]) {
    const data = join(root, name.replace(' ', ''));
    const built = await buildYear(data, { openStore, size: { ...YEAR, messages: YEAR.messages * times, runs: YEAR.runs * times, events: YEAR.events * times } });
    const file = join(data, 'paldock.db');
    const check = () => {
      const from = performance.now();
      checkBeforeOpen(data, { unclean: true });
      return Math.round(performance.now() - from);
    };
    const cold = chill(file) ? check() : null;
    say({ 从头检查: name, MB: Math.round(statSync(file).size / 1e6), 造数据毫秒: built.ms, 冷: cold, 热: check() });
    rmSync(data, { recursive: true, force: true, maxRetries: 5 });
  }
}

await runCases('paldock-startup-', CASES, { after: async (root) => void (process.argv.includes('--big') && (await big(root))) });
