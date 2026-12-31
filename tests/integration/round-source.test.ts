// 单人助手能改文件时，不是用户本人说话开的那一轮从只读起步：看和跑测试照常，要写的问用户、写明来源，不交代批席位；
// 他再说话以后照常。团队的协调助手本来只读：交席位的只能是只读范围里的事。
import { join } from 'node:path';
import type { Executor } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { setCoordinatorEval } from '../../packages/application/src/coordinator-eval.js';
import { command, harness, until, type FakeRun, type Harness } from './approval-harness.js';

let h: Harness;
afterEach(() => h.close());

const edit = () => ({ kind: 'file_change' as const, summary: '改', paths: [join(h.repo, 'README.md')] });
const LOOKS = ['git status', 'cat README.md | head -5', 'grep -rn orders packages'];
const TESTS = ['npm test', 'npm test 2>&1 | tail -20', 'node --test'];
const WRITES = ['echo a > f', 'mkdir -p x', 'rm README.md', 'touch a && git status', 'sed -i s/a/b/ README.md', './run.sh', 'node -e "console.log(1)"', 'node scripts/check-report.mjs', 'npm run build'];
const start = (solo: boolean) => harness('current', { solo, scripts: { test: 'node --test', build: 'tsc -b' } });
const lastText = () => h.store.db.get<{ background: string; ask_why: string }>(`SELECT background, ask_why FROM approvals ORDER BY rowid DESC LIMIT 1`)!;
/** 这一轮收完，再开下一轮。 */
async function next(run: FakeRun, open: () => void): Promise<FakeRun> {
  const before = h.runsOf('claude').length;
  run.finish();
  open();
  return until(() => h.runsOf('claude')[before], (r) => r !== undefined, '下一轮开始');
}

describe('单人助手：外部客户端说的话开的那一轮', () => {
  it.each<[Executor, boolean]>([['claude', false], ['claude', true], ['codex', false]])('%s（评估开关 %s）：看照常，写的都问用户并写明来源，不交席位、不能按同范围记住', async (executor, evalOn) => {
    h = await start(true);
    setCoordinatorEval(evalOn);
    const run = await h.coordinatorTurn(executor, undefined, 'Outside');
    expect(run.request.readOnly).toBe(true);
    for (const c of LOOKS) expect(await h.handling(run, command(c, h.repo)), c).toMatch(/^放行/);
    // Codex 来问的都是要越过沙箱：只读的轮次跑测试先交代批
    for (const c of TESTS) expect(await h.handling(run, command(c, h.repo)), c).toMatch(executor === 'claude' ? /^放行/ : /^交协调助手/);
    const seated = executor === 'claude' ? 0 : TESTS.length;
    for (const c of [...WRITES, 'curl https://example.com', 'cat /etc/hosts']) {
      expect(await h.handling(run, command(c, h.repo)), c).toMatch(/^问你/);
      expect(h.lastApproval().fingerprint, c).toBeNull();
    }
    expect(await h.handling(run, edit())).toBe('问你:null');
    expect(lastText()).toMatchObject({ background: expect.stringContaining('这一轮是外部客户端「Outside」发来的话开的'), ask_why: expect.stringContaining('不是你本人说话开的') });
    expect(h.store.db.get(`SELECT count(*) AS n FROM approvals WHERE routed_to IS NOT NULL`)).toEqual({ n: seated });
  });

  it('装依赖：先说明这一轮不装，再来问用户，也不交席位', async () => {
    h = await start(true);
    const run = await h.coordinatorTurn('claude', undefined, 'Outside');
    expect(await h.handling(run, command('npm install left-pad', h.repo))).toBe('拒绝:deny:readonly_install');
    expect(await h.handling(run, command('npm install left-pad', h.repo))).toBe('问你:install_dependencies');
  });

  it('设置里本来就只读的单人助手：改文件照旧直接拒绝，不因为来源变成可以批', async () => {
    h = await start(true);
    h.store.projectSettings.set(h.workspaceId, h.store.projectSettings.get(h.workspaceId).version, { soloIsolation: 'readonly' });
    const run = await h.coordinatorTurn('claude', undefined, 'Outside');
    expect(await h.handling(run, edit())).toBe('拒绝:deny:readonly');
  });
});

describe('哪些来源算用户本人', () => {
  const channel = (kind: 'dm' | 'group') => {
    const talk = h.store.channels.upsertConversation({ provider: 'feishu', account: 'app', tenant: '', chatId: `c-${kind}`, threadKey: '', kind }, null, '聊天');
    h.store.channels.setMainSession(talk.id, h.main.sessionId);
    h.coordinator().receiveExternal(h.main.sessionId, '帮我改一下', 'feishu', `e-${kind}`);
  };
  it.each<[string, () => void, string | null]>([
    ['桌面', () => void h.coordinator().send(h.main.sessionId, '帮我改一下', 'k1'), null],
    ['绑定的单聊', () => channel('dm'), null],
    ['群', () => channel('group'), '群里的话'],
    ['外部客户端', () => void h.coordinator().send(h.main.sessionId, '帮我改一下', 'k1', 'Outside'), '外部客户端「Outside」'],
  ])('%s', async (_name, say, source) => {
    h = await start(true);
    h.store.agents.setOverride(h.workspaceId, 'coordinator', 'claude');
    say();
    const run = await until(() => h.runsOf('claude')[0], (r) => r !== undefined, '开始');
    expect(run.request.readOnly ?? false).toBe(source !== null);
    expect(await h.handling(run, edit())).toBe(source ? '问你:null' : '放行:allow:write_in_worktree');
    if (source) expect(lastText().background).toContain(source);
  });

  it('任务事件开的那一轮跟着最后说话的人走：外部客户端说过话之后不算他，他再说话以后照常', async () => {
    h = await start(true);
    let n = 0;
    const coordinator = h.coordinator() as unknown as { limits: { eventWakeMinIntervalMs: number }; schedule(sessionId: string): void };
    coordinator.limits = { ...coordinator.limits, eventWakeMinIntervalMs: 0 };
    const event = () => {
      h.store.coordinator.addWake({ sessionId: h.main.sessionId, trigger: 'task_event', dedupeKey: `ev-${++n}`, summary: '有一步做完了' });
      coordinator.schedule(h.main.sessionId);
    };
    const say = (source: string | null) => () => void h.coordinator().send(h.main.sessionId, '看看', `s-${++n}`, source);
    let run = await h.coordinatorTurn('claude', undefined, 'Outside');
    run = await next(run, event);
    expect(await h.handling(run, edit())).toBe('问你:null');
    expect(lastText().background).toContain('你上次说话之后，外部客户端「Outside」又发过话');
    run = await next(run, say(null));
    expect(await h.handling(run, edit())).toBe('放行:allow:write_in_worktree');
    run = await next(run, event);
    expect(await h.handling(run, edit())).toBe('放行:allow:write_in_worktree');
  });
});

describe('团队：协调助手的轮次', () => {
  it.each<[string, Executor]>([['外部客户端', 'claude'], ['外部客户端', 'codex'], ['用户本人', 'claude'], ['用户本人', 'codex']])('%s、%s：用户本人的交席位的只有只读范围里的；外部客户端的只交认得的查看和跑测试，别的直接问用户', async (who, executor) => {
    h = await start(false);
    const run = await h.coordinatorTurn(executor, undefined, who === '外部客户端' ? 'Outside' : undefined);
    expect(run.request.readOnly).toBe(true);
    const ways: Record<string, string> = {};
    for (const c of [...LOOKS, ...TESTS, ...WRITES, 'npm install a', 'npm install a', 'curl https://example.com', 'cat /etc/hosts', 'git commit -am x']) ways[c] = await h.handling(run, command(c, h.repo));
    expect(await h.handling(run, edit())).toBe('拒绝:deny:readonly');
    // Codex 跑项目里的脚本文件交代批
    for (const c of WRITES.slice(0, executor === 'codex' && who === '用户本人' ? 5 : 6)) expect(ways[c], c).toMatch(/^问你/);
    expect(ways['npm install a']).toBe('问你:install_dependencies');
    const seat = h.store.db.all<{ grant_op: string }>(`SELECT DISTINCT grant_op FROM approvals WHERE routed_to = 'coordinator'`).map((r) => r.grant_op);
    expect(seat.filter((op) => !['run_commands', 'network', 'read_outside', ...(executor === 'codex' ? ['launch_outside_sandbox'] : [])].includes(op))).toEqual([]);
    const seated = Object.keys(ways).filter((c) => ways[c]!.startsWith('交协调助手'));
    if (who === '用户本人') expect(seated).toEqual(expect.arrayContaining([...TESTS, 'node -e "console.log(1)"', 'curl https://example.com', 'cat /etc/hosts']));
    else {
      expect(seated.filter((c) => !LOOKS.includes(c) && !TESTS.includes(c))).toEqual([]);
      expect(seated).toEqual(TESTS);
      expect(lastText().background).toContain('这一轮是外部客户端「Outside」发来的话开的');
    }
  });

  it.each([[false, '交协调助手:run_commands'], [true, '拒绝:deny:coordinator_test']])('自己跑测试（接管道的也算）：评估开关 %s 时 %s', async (evalOn, way) => {
    h = await start(false);
    setCoordinatorEval(evalOn);
    const run = await h.coordinatorTurn('claude');
    for (const c of TESTS) expect(await h.handling(run, command(c, h.repo)), c).toBe(way);
    if (evalOn) expect(run.notes.at(-1)).toContain('交给测试助手跑');
  });
});
