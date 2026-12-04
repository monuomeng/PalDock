/**
 * 开工后的来回（AU-13 衡量）：只读命令 usage.rework 的口径。离线，真实数据库（内存），按表直接写入（只有要用的列）。
 * - 只算两个节点以上的计划任务，按任务创建时间 [from, to)；对话、单节点任务、范围外的不算；
 * - 开过开工会（走到「已开工」）和没开的分两组；开了没走完的算没开；
 * - 退回按谁退回分：审阅、检查没过自动退回、你退回，改版前没记的单列；只数退回，不数通过；
 * - 反问只数助手问协调助手的（agent_requests）；开工会那几轮的用量只算在开过的那组。
 */
import { reworkReport } from '@paldock/application';
import { openStore, REWORK_SQL, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let store: Store;
let seq = 0;
const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T09:00:00.000Z`;

beforeEach(async () => {
  store = await openStore(':memory:', () => new Date(at(2)));
  seq = 0;
});
afterEach(() => store.close());

const sql = (text: string, ...args: (string | number | null)[]) => store.db.run(text, ...args);

interface Shape {
  day?: number;
  nodes?: number;
  kind?: 'work' | 'conversation';
  kickoff?: 'started' | 'asking';
  reworks?: ('reviewer' | 'host' | 'user' | null)[];
  accepts?: number;
  asks?: number;
  kickoffRun?: { tokens: number; cost?: number };
}

/** 一个任务：计划节点数、开工会、几次退回（按谁）、几次通过、几次反问、开工会那一轮的用量。 */
function task(ws: string, o: Shape = {}) {
  const id = `task-${++seq}`;
  const day = o.day ?? 3;
  sql(`INSERT INTO tasks (id, workspace_id, title, status, kind, created_at, updated_at) VALUES (?, ?, 't', 'running', ?, ?, ?)`, id, ws, o.kind ?? 'work', at(day), at(day));
  const plan = `plan-${seq}`;
  sql(`INSERT INTO plans (id, task_id, revision, status, created_at) VALUES (?, ?, 1, 'confirmed', ?)`, plan, id, at(day));
  const subtasks = Array.from({ length: o.nodes ?? 2 }, (_, i) => {
    const st = `st-${++seq}`;
    sql(`INSERT INTO subtasks (id, task_id, role, goal, status, plan_id, created_at, updated_at) VALUES (?, ?, 'developer', '', 'succeeded', ?, ?, ?)`, st, id, plan, at(day), at(day));
    return st;
  });
  const run = (subtask: string, kickoff = false, tokens: number | null = null, cost: number | null = null) => {
    const n = ++seq;
    sql(`INSERT INTO sessions (id, kind, subtask_id, role, created_at) VALUES (?, 'agent', ?, 'developer', ?)`, `s-${n}`, subtask, at(day));
    sql(
      `INSERT INTO runs (id, subtask_id, session_id, attempt, purpose, kickoff, runtime, status, started_at, input_tokens, output_tokens, cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, 'codex', 'succeeded', ?, ?, ?, ?)`,
      `r-${n}`, subtask, `s-${n}`, kickoff ? -1 : 1, kickoff ? 'review' : 'work', kickoff ? 1 : 0, at(day), tokens, tokens === null ? null : tokens / 10, cost,
    );
    return `r-${n}`;
  };
  const work = run(subtasks[0]!);
  for (const by of o.reworks ?? []) sql(`INSERT INTO run_reviews (id, run_id, decision, decided_at, decided_by) VALUES (?, ?, 'rework', ?, ?)`, `rv-${++seq}`, work, at(day), by);
  for (let i = 0; i < (o.accepts ?? 0); i++) sql(`INSERT INTO run_reviews (id, run_id, decision, decided_at, decided_by) VALUES (?, ?, 'accept', ?, 'reviewer')`, `rv-${++seq}`, work, at(day));
  for (let i = 0; i < (o.asks ?? 0); i++)
    sql(`INSERT INTO agent_requests (id, task_id, subtask_id, run_id, from_role, body, created_at) VALUES (?, ?, ?, ?, 'developer', '改哪个文件？', ?)`, `ar-${++seq}`, id, subtasks[1]!, work, at(day));
  if (o.kickoff) sql(`INSERT INTO kickoffs (id, task_id, plan_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`, `k-${++seq}`, id, plan, o.kickoff, at(day), at(day));
  if (o.kickoffRun) run(subtasks[1]!, true, o.kickoffRun.tokens, o.kickoffRun.cost ?? null);
  return id;
}

const report = () => reworkReport(store, { from: at(1), to: at(8) });

describe('AU-13 开工后的来回', () => {
  it('两组都有：退回按谁分开数（你退回单列、改版前没记的另算），通过不算；反问照数；开工会用量只在开过的那组', () => {
    const ws = store.tasks.ensureWorkspace('PalDock', '/work/paldock').id;
    task(ws, { kickoff: 'started', reworks: ['reviewer'], asks: 1, kickoffRun: { tokens: 1000, cost: 0.4 } });
    task(ws, { kickoff: 'started', reworks: ['user'], accepts: 2, kickoffRun: { tokens: 3000 } });
    task(ws, { reworks: ['reviewer', 'reviewer', 'host', 'user'], asks: 3 });
    task(ws, { reworks: [null, null], asks: 1 });
    const r = report();
    expect(r.withKickoff).toMatchObject({ tasks: 2, reviewerReworks: 1, checkReworks: 0, userReworks: 1, unknownReworks: 0, asks: 1 });
    expect(r.withKickoff.kickoffUsage).toMatchObject({ runs: 2, usageRuns: 2, inputTokens: 4000, outputTokens: 400, costUsd: 0.4, costRuns: 1 });
    expect(r.withoutKickoff).toMatchObject({ tasks: 2, reviewerReworks: 2, checkReworks: 1, userReworks: 1, unknownReworks: 2, asks: 4 });
    expect(r.withoutKickoff.kickoffUsage).toMatchObject({ runs: 0, costUsd: null });
  });

  it('只有一组：另一组任务数为 0；开工会开了没走完的算没开', () => {
    const ws = store.tasks.ensureWorkspace('PalDock', '/work/paldock').id;
    task(ws, { kickoff: 'asking', reworks: ['host'] });
    const r = report();
    expect(r.withKickoff).toMatchObject({ tasks: 0, reviewerReworks: 0, asks: 0 });
    expect(r.withoutKickoff).toMatchObject({ tasks: 1, checkReworks: 1 });
  });

  it('单节点任务、对话、范围外创建的任务不算', () => {
    const ws = store.tasks.ensureWorkspace('PalDock', '/work/paldock').id;
    task(ws, { nodes: 1, reworks: ['reviewer'] });
    task(ws, { kind: 'conversation', reworks: ['reviewer'] });
    task(ws, { day: 9, reworks: ['reviewer'] });
    task(ws, { reworks: ['reviewer'] });
    expect(report().withoutKickoff).toMatchObject({ tasks: 1, reviewerReworks: 1 });
  });

  it('查询走索引：任务按创建时间，子任务、Run、验收结论、请示、开工会都按已有索引连，不扫整表', () => {
    const plan = store.db.raw
      .prepare(`EXPLAIN QUERY PLAN ${REWORK_SQL}`)
      .all(at(1), at(8))
      .map((r) => String((r as { detail: unknown }).detail));
    expect(plan.find((d) => d.includes('t USING'))).toContain('tasks_by_created');
    expect(plan.filter((d) => /^SCAN/.test(d) && !/TEMP|SCAN (p|w|a|k)$|CO-ROUTINE/.test(d))).toEqual([]);
  });
});
