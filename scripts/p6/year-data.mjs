#!/usr/bin/env node
/**
 * 造一份「用了一年」的数据目录（P6-04）：给长跑脚本、升级、备份恢复和页面速度当底子。全是编的内容，不联网、不起服务。
 *   node scripts/p6/year-data.mjs --out <空目录> [--repo <git 仓库>] [--days 365] [--messages 20000] [--runs 7000] [--events 500000]
 *
 * 走产品自己的仓储写（时间用假时钟往前推），所以状态表和事件对得上；只有补足条数的事件是直接追加的（run.notice，挂在真的运行上）。
 * 对话、任务、运行、运行快照、审批、待办、检查输出、每日日志都有；没有工作目录和分支（它们的大小取决于项目，量不出普遍的数）。
 * 目录里已经有库就不动、退出码 2。要在 PalDock 仓库里、`pnpm build` 之后运行。
 */
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const YEAR = { days: 365, messages: 20_000, runs: 7_000, events: 500_000 };
const RUNS_PER_TASK = 4;
const DAY = 24 * 60 * 60 * 1000;
const LOG_DAYS = 14;

const text = (seed, chars) => `第 ${seed} 条：` + '先看清现在的写法，再改这一处，改完把用例补上，跑一遍。'.repeat(Math.ceil(chars / 27)).slice(0, chars);

/** 一次运行开始时发给执行器的话：角色说明大家共用一份，任务的那段各不相同（和真的快照一样去重后存）。 */
const launch = (run, i) => ({
  runId: run.id,
  segments: [
    { kind: 'role', body: text(0, 4000) },
    { kind: 'sent', body: text(i, 6000) },
  ],
  requirementVersion: null,
  runtime: run.runtime,
  modelConfigured: null,
  cwd: null,
  branch: null,
  head: null,
});

/**
 * 往空的数据目录里造数据；openStore 由调用方给（命令行用构建产物，用例用源码）。
 * endAt 是「现在」：最后一天落在它之前，后面接着跑服务时时间不会倒着走。返回各项条数和用时。
 */
export async function buildYear(dataRoot, { openStore, size = YEAR, repo = 'D:/demo/year', endAt = new Date(), onDay = () => {} }) {
  if (existsSync(join(dataRoot, 'paldock.db'))) throw new Error(`${dataRoot} 里已经有库，不动它`);
  mkdirSync(join(dataRoot, 'artifacts', 'checks'), { recursive: true });
  const startedAt = Date.now();
  const first = endAt.getTime() - size.days * DAY;
  let nowMs = first;
  const store = await openStore(dataRoot, () => new Date(nowMs));
  try {
    const workspace = store.tasks.ensureWorkspace('用了一年的项目', repo);
    const personal = store.tasks.ensurePersonalSpace(join(dataRoot, 'personal'));
    const sessions = [];
    const runIds = [];
    let messages = 0;
    let tasks = 0;

    /** 一个任务从排队到通过，中间若干次运行；每三次运行带一次审批。 */
    const doTask = (session) => {
      const n = ++tasks;
      let { task, subtask, session: agent } = store.tasks.createTask({
        workspaceId: workspace.id, title: `任务 ${n}`, goal: text(n, 200), role: 'developer',
        checkCommand: { executable: 'pnpm', args: ['test'] }, checkConfirmed: true, idempotencyKey: `year-task-${n}`,
      }).record;
      task = store.tasks.transitionTask(task.id, task.version, 'running').record;
      for (let k = 0; k < RUNS_PER_TASK && runIds.length < size.runs; k++) {
        const i = runIds.length;
        subtask = store.tasks.transitionSubtask(subtask.id, subtask.version, 'running').record;
        let run = store.runs.createRun({ subtaskId: subtask.id, sessionId: agent.id, runtime: 'codex' }).record;
        store.launches.record(launch(run, i));
        run = store.runs.transitionRun(run.id, run.version, 'running').record;
        nowMs += 60_000;
        run = store.runs.transitionRun(run.id, run.version, 'succeeded').record;
        writeFileSync(join(dataRoot, 'artifacts', 'checks', `${run.id}.log`), text(i, 3000));
        subtask = store.tasks.transitionSubtask(subtask.id, subtask.version, 'review').record;
        const last = k === RUNS_PER_TASK - 1 || runIds.length + 1 === size.runs;
        subtask = store.tasks.transitionSubtask(subtask.id, subtask.version, last ? 'succeeded' : 'queued').record;
        runIds.push(run.id);
      }
      store.tasks.transitionTask(task.id, task.version, 'succeeded');
      store.messages.append(session, 'system', `任务 ${n} 做完了`, null, null, 'paldock', undefined, task.id);
      messages++;
    };

    for (let day = 0; day < size.days; day++) {
      nowMs = first + day * DAY + 1;
      const due = (total) => Math.round((total * (day + 1)) / size.days);
      store.transaction(() => {
        if (day % 5 === 0) sessions.push(store.coordinator.createMainSession(workspace.id, `对话 ${sessions.length + 1}`).record.sessionId);
        const session = sessions.at(-1);
        while (runIds.length < due(size.runs)) doTask(session);
        while (messages < due(size.messages)) {
          store.messages.append(session, messages % 2 ? 'assistant' : 'user', text(messages, 120));
          messages++;
        }
        const todo = store.todos.create({ workspaceId: personal.id, title: `待办 ${day + 1}`, source: 'desk' }, null).record;
        if (day < size.days - 20) store.todos.update(todo.id, todo.version, { status: 'done' });
        for (let i = 0; store.events.headSeq() < due(size.events); i++) {
          store.events.append(runIds[Math.max(0, runIds.length - 1 - (i % 20))], { type: 'run.notice', payload: { code: 'output_truncated', detail: text(i, 200) } });
        }
      });
      onDay(day + 1);
    }

    // 真用过的库，事件早就看过了；不推到头，服务第一次启动会把 50 万条当成没处理的过一遍
    store.coordinator.advanceWakeCursor(store.events.headSeq());

    const logs = join(dataRoot, 'logs');
    mkdirSync(logs, { recursive: true });
    for (let i = 0; i < LOG_DAYS; i++) writeFileSync(join(logs, `service-${new Date(endAt.getTime() - (i + 1) * DAY).toISOString().slice(0, 10)}.log`), `${text(i, 80)}\n`.repeat(2000));
    return { ms: Date.now() - startedAt, tasks, runs: runIds.length, messages, sessions: sessions.length, events: store.events.headSeq() };
  } finally {
    store.close();
  }
}

/** 一个目录占多少字节（不跟着链接走）。 */
export function sizeOf(path) {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path, { withFileTypes: true }).filter((e) => !e.isSymbolicLink()).reduce((sum, e) => sum + sizeOf(join(path, e.name)), 0);
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const out = opt('out');
  if (!out) {
    console.error('用法：node scripts/p6/year-data.mjs --out <空目录> [--repo <git 仓库>] [--days 365] [--messages 20000] [--runs 7000] [--events 500000]');
    process.exit(2);
  }
  const dataRoot = resolve(out);
  const dist = fileURLToPath(new URL('../../packages/storage-sqlite/dist/index.js', import.meta.url));
  const { openStore } = await import(pathToFileURL(dist).href);
  const size = Object.fromEntries(Object.entries(YEAR).map(([key, value]) => [key, Number(opt(key, value))]));
  try {
    const done = await buildYear(dataRoot, { openStore, size, ...(opt('repo') ? { repo: resolve(opt('repo')) } : {}) });
    console.log(JSON.stringify({ ...done, bytes: Object.fromEntries(readdirSync(dataRoot).map((name) => [name, sizeOf(join(dataRoot, name))])) }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
