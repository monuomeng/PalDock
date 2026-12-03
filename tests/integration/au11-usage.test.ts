/**
 * 用量（AU-11 数据层）：只读命令 usage.report 的口径。离线，真实数据库（内存），Run 直接按表写入（只有用量要的列）。
 * - 时间范围按 Run 的开始时间 [from, to)；按项目 / 任务 / 成员 / 角色 / 执行器 / 模型拆分，可按模型筛选；
 * - token 只合计回报了用量的 Run，费用只合计有金额的，缺金额的不算成 0，一次都没有为 null；
 * - 成员按稳定成员 ID 分，同项目同角色的 A / B 分开；改版前没记成员的单列「当时未记录成员」；
 * - 查询走索引（runs_by_start）。
 */
import { TaskService, usageReport } from '@paldock/application';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let store: Store;
let seq = 0;
const at = (day: number, hour = 9) => `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;

beforeEach(async () => {
  store = await openStore(':memory:', () => new Date(at(2)));
  seq = 0;
});
afterEach(() => store.close());

const sql = (text: string, ...args: (string | number | null)[]) => store.db.run(text, ...args);

function task(workspaceId: string, title: string) {
  const id = `task-${++seq}`;
  sql(`INSERT INTO tasks (id, workspace_id, title, status, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?)`, id, workspaceId, title, at(1), at(1));
  return id;
}
function member(taskId: string, role: string, n: number) {
  const id = `m-${++seq}`;
  sql(`INSERT INTO task_members (id, task_id, role, seq, created_at) VALUES (?, ?, ?, ?, ?)`, id, taskId, role, n, at(1));
  return id;
}
/** 一次 Run：用量、费用、配置和回报的模型都可以没有。 */
function run(taskId: string, o: { day: number; runtime?: string; role?: string; member?: string; tokens?: number; cost?: number; model?: string; reported?: string; kickoff?: boolean }) {
  const n = ++seq;
  const [subtask, session, id] = [`st-${n}`, `s-${n}`, `r-${n}`];
  sql(`INSERT INTO subtasks (id, task_id, role, goal, status, created_at, updated_at) VALUES (?, ?, ?, '', 'succeeded', ?, ?)`, subtask, taskId, o.role ?? 'developer', at(1), at(1));
  sql(`INSERT INTO sessions (id, kind, subtask_id, role, created_at) VALUES (?, 'agent', ?, ?, ?)`, session, subtask, o.role ?? 'developer', at(1));
  sql(
    `INSERT INTO runs (id, subtask_id, session_id, attempt, purpose, kickoff, runtime, status, started_at, member_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?, ?)`,
    // 开工会那一轮（AU-13，迁移 054）：库里是 purpose = review、attempt < 0 加标记
    id, subtask, session, o.kickoff ? -1 : 1, o.kickoff ? 'review' : 'work', o.kickoff ? 1 : 0, o.runtime ?? 'codex', at(o.day), o.member ?? null, o.model ?? null,
    o.tokens ?? null, o.tokens === undefined ? null : Math.round(o.tokens / 10), o.tokens === undefined ? null : o.tokens * 2, o.tokens === undefined ? null : 0, o.cost ?? null,
  );
  if (o.reported) sql(`INSERT INTO run_launches (run_id, segments, runtime, model_reported, created_at) VALUES (?, '[]', ?, ?, ?)`, id, o.runtime ?? 'codex', o.reported, at(o.day));
}

const nameOf = (role: string) => ({ developer: '开发助手', tester: '测试助手', coordinator: '协调助手' })[role] ?? role;
const report = (by: Parameters<typeof usageReport>[1]['by'], model?: string | null) =>
  usageReport(store, { from: at(1, 0), to: at(8, 0), by, ...(model === undefined ? {} : { model }) }, nameOf);

function seed() {
  const a = store.tasks.ensureWorkspace('PalDock', '/work/paldock').id;
  const b = store.tasks.ensureWorkspace('官网', '/work/site').id;
  const login = task(a, '登录页加记住我');
  const devA = member(login, 'developer', 1);
  const devB = member(login, 'developer', 2);
  const tester = member(login, 'tester', 1);
  // 开发 A：Claude 两次都有金额；开发 B：Codex 有 token 没金额；测试：Claude 一次没回报用量
  run(login, { day: 2, runtime: 'claude', member: devA, tokens: 1000, cost: 0.5, model: 'opus', reported: 'claude-opus-x' });
  run(login, { day: 3, runtime: 'claude', member: devA, tokens: 3000, cost: 1.25, model: 'opus', reported: 'claude-opus-x' });
  run(login, { day: 3, member: devB, tokens: 2000, model: 'gpt-x' });
  run(login, { day: 4, runtime: 'claude', role: 'tester', member: tester });
  // 改版前没记成员的一次（官网项目）；范围外的一次（不算）
  const site = task(b, '首页改版');
  run(site, { day: 5, tokens: 500 });
  run(site, { day: 9, tokens: 99_999, cost: 9 });
  return { a, b, login, site, devA, devB, tester };
}

describe('AU-11 用量', () => {
  it('总计：范围内的 Run，token 只合计回报了的，费用只合计有金额的（覆盖 2/5 次）', () => {
    seed();
    expect(report('project').total).toEqual({ runs: 5, usageRuns: 4, inputTokens: 6500, outputTokens: 650, cacheReadTokens: 13_000, cacheWriteTokens: 0, costUsd: 1.75, costRuns: 2 });
  });

  it('按项目、任务拆分：带项目和能点回去的任务', () => {
    const { a, b, login, site } = seed();
    expect(report('project').rows.map((r) => [r.key, r.label, r.runs, r.costUsd, r.workspaceId])).toEqual([
      [a, 'PalDock', 4, 1.75, a],
      [b, '官网', 1, null, b],
    ]);
    expect(report('task').rows.map((r) => [r.label, r.taskId, r.workspaceId, r.runs])).toEqual([
      ['登录页加记住我', login, a, 4],
      ['首页改版', site, b, 1],
    ]);
  });

  it('按成员：稳定成员 ID，同角色的 A / B 分开；没记成员的单列，不按推断归', () => {
    const { devA, devB, tester, login } = seed();
    const rows = report('member').rows.map((r) => [r.key, r.label, r.runs, r.inputTokens, r.costUsd, r.costRuns, r.taskId]);
    expect(rows).toEqual([
      [devA, '开发助手 A · 登录页加记住我', 2, 4000, 1.75, 2, login],
      [null, '当时未记录成员', 1, 500, null, 0, null],
      [devB, '开发助手 B · 登录页加记住我', 1, 2000, null, 0, login],
      [tester, '测试助手 · 登录页加记住我', 1, 0, null, 0, login],
    ]);
    expect(report('member').rows.every((r) => r.category === 'work')).toBe(true);
  });

  it('开工会那一轮单独分类：同一个成员的一般运行和开工会分两行，另给各分类合计；不开会时只有一般运行', () => {
    const { devA, tester, login } = seed();
    expect(report('project').byCategory).toEqual({ work: report('project').total });
    run(login, { day: 2, runtime: 'claude', member: devA, tokens: 100, cost: 0.05, kickoff: true });
    run(login, { day: 2, runtime: 'claude', role: 'tester', member: tester, tokens: 200, kickoff: true });
    const r = report('member');
    expect(r.rows.filter((x) => x.key === devA).map((x) => [x.category, x.runs, x.inputTokens, x.costUsd])).toEqual([
      ['work', 2, 4000, 1.75],
      ['kickoff', 1, 100, 0.05],
    ]);
    expect(r.byCategory.kickoff).toMatchObject({ runs: 2, usageRuns: 2, inputTokens: 300, costUsd: 0.05, costRuns: 1 });
    expect(r.byCategory.work).toMatchObject({ runs: 5, inputTokens: 6500 });
    expect(r.total).toMatchObject({ runs: 7, inputTokens: 6800, costUsd: 1.8 });
    expect(report('project').rows.map((x) => [x.label, x.category, x.runs])).toEqual([
      ['PalDock', 'work', 4],
      ['PalDock', 'kickoff', 2],
      ['官网', 'work', 1],
    ]);
  });

  it('按角色、执行器、模型；按模型筛选（null 只看执行器默认且没回报的）', () => {
    seed();
    expect(report('role').rows.map((r) => [r.label, r.runs])).toEqual([
      ['开发助手', 4],
      ['测试助手', 1],
    ]);
    expect(report('executor').rows.map((r) => [r.label, r.runs, r.usageRuns, r.costRuns])).toEqual([
      ['Claude Code', 3, 2, 2],
      ['Codex', 2, 2, 0],
    ]);
    // 回报的模型优先，没回报用配置的，都没有是执行器默认
    expect(report('model').rows.map((r) => [r.key, r.label, r.runs])).toEqual([
      [null, '执行器默认（没回报具体模型）', 2],
      ['claude-opus-x', 'claude-opus-x', 2],
      ['gpt-x', 'gpt-x', 1],
    ]);
    expect(report('member', 'claude-opus-x').total).toMatchObject({ runs: 2, costUsd: 1.75, costRuns: 2 });
    expect(report('project', null).total).toMatchObject({ runs: 2, inputTokens: 500, costUsd: null });
    expect(report('project', '没有这个模型')).toMatchObject({ total: { runs: 0, costUsd: null }, rows: [] });
  });

  it('范围两端按时间比，不按字符串：不带毫秒的写法也不漏不多', () => {
    const { a } = seed();
    const login = task(a, '边界');
    sql(`INSERT INTO subtasks (id, task_id, role, goal, status, created_at, updated_at) VALUES ('st-x', ?, 'developer', '', 'succeeded', ?, ?)`, login, at(1), at(1));
    sql(`INSERT INTO runs (id, subtask_id, attempt, runtime, status, started_at) VALUES ('r-x', 'st-x', 1, 'codex', 'succeeded', '2026-12-06T00:00:00.300Z')`);
    const day = (from: string, to: string) => usageReport(store, { from, to, by: 'task' }, nameOf).rows.filter((r) => r.label === '边界').length;
    expect(day('2026-12-06T00:00:00Z', '2026-12-07T00:00:00Z')).toBe(1);
    expect(day('2026-12-05T00:00:00Z', '2026-12-06T00:00:00Z')).toBe(0);
    // 0.1 + 0.2 这类浮点和收成整的
    sql(`UPDATE runs SET cost_usd = 0.1 WHERE id = 'r-x'`);
    expect(usageReport(store, { from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z', by: 'role' }, nameOf).total.costUsd).toBe(1.85);
  });

  it('对话回合和任务分开：对话点回对话，代批回合算在成员所在的任务；没记成员的对话回合单列「协调助手（对话）」', () => {
    const a = store.tasks.ensureWorkspace('PalDock', '/work/paldock').id;
    const chat = store.coordinator.createMainSession(a, '默认会话').record;
    const gone = store.coordinator.createMainSession(a, '删掉的会话').record;
    const desk = store.coordinator.delegateSession(a).record;
    const work = task(a, '登录页加记住我');
    const coordinator = member(work, 'coordinator', 1);
    /** 主会话里的一次回合：挂在主会话那条对话任务的子任务下。 */
    const inSession = (session: { sessionId: string; subtaskId: string }, memberId: string | null, tokens: number) => {
      const id = `r-${++seq}`;
      sql(
        `INSERT INTO runs (id, subtask_id, session_id, attempt, runtime, status, started_at, member_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
         VALUES (?, ?, ?, ?, 'codex', 'succeeded', ?, ?, ?, 0, 0, 0)`,
        id, session.subtaskId, session.sessionId, seq, at(3), memberId, tokens,
      );
    };
    inSession(chat, null, 100); // 对话里的协调回合
    inSession(gone, null, 10); // 对话后来删了
    inSession(desk, coordinator, 1000); // 任务里的代批回合：挂代批席位，成员是这个任务的协调助手
    run(work, { day: 3, tokens: 7 }); // 改版前的任务 Run：没记成员
    store.coordinator.deleteMainSession(gone.sessionId);

    const byTask = report('task').rows.map((r) => [r.label, r.kind, r.taskId, r.sessionId, r.inputTokens]);
    expect(byTask).toEqual(
      expect.arrayContaining([
        ['对话：默认会话', 'conversation', null, chat.sessionId, 100],
        ['已删除的对话', 'conversation', null, null, 10],
        ['代批席位', 'conversation', null, null, 1000],
        ['登录页加记住我', 'task', work, null, 7],
      ]),
    );
    expect(byTask).toHaveLength(4);
    expect(report('member').rows.map((r) => [r.label, r.kind, r.taskId, r.sessionId, r.inputTokens])).toEqual([
      ['协调助手（对话）', 'conversation', null, null, 110],
      ['当时未记录成员', 'task', null, null, 7],
      ['协调助手 · 登录页加记住我', 'task', work, null, 1000],
    ]);
    expect(report('role').rows.map((r) => [r.label, r.inputTokens])).toEqual([
      ['协调助手', 1110],
      ['开发助手', 7],
    ]);
  });

  it('TaskService 按角色名取标签；命令参数要求开始早于结束', async () => {
    seed();
    const tasks = new TaskService({ store, publish: () => {}, log: () => {} } as never);
    expect(tasks.usageReport({ from: at(1, 0), to: at(8, 0), by: 'role' }).rows[0]!.label).toBe('开发助手');
    const { CommandArgs } = await import('@paldock/contracts');
    expect(CommandArgs['usage.report'].safeParse({ from: at(3), to: at(2), by: 'task' }).success).toBe(false);
    expect(CommandArgs['usage.report'].safeParse({ from: '2026-12-02T00:00:00.5Z', to: '2026-12-02T00:00:00Z', by: 'task' }).success).toBe(false);
    expect(CommandArgs['usage.report'].safeParse({ from: at(2), to: at(3), by: 'task', model: null }).success).toBe(true);
  });

  it('查询走索引：范围用 runs_by_start，其余按主键连', () => {
    const plan = store.db.raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT count(*) FROM runs r JOIN subtasks st ON st.id = r.subtask_id JOIN tasks t ON t.id = st.task_id
           LEFT JOIN sessions s ON s.id = r.session_id LEFT JOIN task_members m ON m.id = r.member_id LEFT JOIN run_launches l ON l.run_id = r.id
          WHERE r.started_at >= '2026-12-01' AND r.started_at < '2026-12-08' GROUP BY t.workspace_id`,
      )
      .all()
      .map((r) => String(r.detail));
    expect(plan.find((d) => d.includes(' r '))).toContain('runs_by_start');
    expect(plan.filter((d) => /^SCAN/.test(d) && !d.includes('TEMP'))).toEqual([]);
  });
});
