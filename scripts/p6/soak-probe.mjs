#!/usr/bin/env node
/**
 * 长跑里两个数是怎么来的（P6-04），只量不判：备份以后内存那一步，项目看板的时间花在哪。一两分钟，先要 pnpm build。
 *   node scripts/p6/soak-probe.mjs --data <year-data 造的目录> [--backups 6]
 *
 * 备份：同一个进程里打开这份数据，先随便异步读一个小文件（只为把后台线程起起来），再连着备份几次，每一步之后量一次。备份写在数据目录的 backups 里，量完删掉这次做的。
 * 看板：一个只有一次提交的临时仓库，看板要的三个 git 各跑 20 次：call 是起进程那一下（整个服务都停着），total 是到拿着结果。再量查库那一半。
 */
import { rmSync, mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo, percentile, processUse } from './soak.mjs';

const load = (path) => import(new URL(`../../${path}/dist/index.js`, import.meta.url).href);
const { openStore } = await load('packages/storage-sqlite');
const { InspectionService, StewardService } = await load('packages/application');

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
if (!opt('data')) {
  console.error('用法：node scripts/p6/soak-probe.mjs --data <数据目录> [--backups 6]');
  process.exit(2);
}
const mb = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;
const middle = (values) => ({ 中位: percentile(values, 0.5), 第95: percentile(values, 0.95), 最长: Math.max(...values) });
const ms = (from) => Math.round((performance.now() - from) * 10) / 10;

const store = await openStore(resolve(opt('data')));
const work = mkdtempSync(join(tmpdir(), 'pd-probe-'));
try {
  const look = (step, more = {}) => {
    const { heapUsed, external, arrayBuffers } = process.memoryUsage();
    const { rssMb, privateMb, threads, handles } = processUse(process.pid);
    console.log(JSON.stringify({ step, rssMb, privateMb, threads, handles, heapUsedMb: mb(heapUsed), externalMb: mb(external), arrayBuffersMb: mb(arrayBuffers), ...more }));
  };
  look('打开以后');
  await readFile(fileURLToPath(import.meta.url));
  look('异步读过一个小文件');
  for (let i = 1; i <= Number(opt('backups', 6)); i++) {
    const from = performance.now();
    const { path } = await store.backup();
    look(`第 ${i} 次备份`, { ms: ms(from) });
    rmSync(path, { recursive: true, force: true, maxRetries: 5 });
  }

  const repo = join(work, 'repo');
  makeRepo(repo);
  const COMMANDS = { 提交: ['log', '--max-count=200', '--format=%H%x09%cI%x09%s'], 合到一半: ['rev-parse', '--git-path', 'MERGE_HEAD'], 冲突: ['ls-files', '-u', '-z'] };
  for (const [name, args] of Object.entries(COMMANDS)) {
    const calls = [];
    const totals = [];
    for (let i = 0; i < 20; i++) {
      const from = performance.now();
      await new Promise((done, fail) => {
        execFile('git', ['-C', repo, ...args], { windowsHide: true }, (error) => (error ? fail(error) : done()));
        calls.push(ms(from));
      });
      totals.push(ms(from));
    }
    console.log(JSON.stringify({ git: name, call: middle(calls), total: middle(totals) }));
  }
  const nothing = { publish: () => {}, log: () => {}, changed: () => {} };
  const quick = { lastCommit: async () => null, repoState: async () => ({ readable: true, conflicts: [], inProgress: null }) };
  const steward = new StewardService({ store, inspection: new InspectionService({ store, reader: {}, token: async () => null, ...quick, ...nothing }), ...nothing });
  const reads = [];
  for (let i = 0; i < 20; i++) {
    const from = performance.now();
    await steward.board();
    reads.push(ms(from));
  }
  console.log(JSON.stringify({ 看板查库那一半: middle(reads), 项目: store.tasks.listWorkspaces().filter((w) => w.kind === 'project').length }));
} finally {
  store.close();
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
