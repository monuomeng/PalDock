// 六次探针命令离线回归集（决定 84，监督线程 2026-12-14）：真实探针里出现过的命令、权限请求，按当时的角色、哪一轮、工作区方式、执行器
// 重放给宿主，评估开关关着和开着各判一次，断言宿主现在怎么处理（放行带审计代码 / 交协调助手 / 问你 / 拒绝）。
// 每一行写明是哪次探针、当时的结果、现在的结果；没有为了全过放宽任何规则，现在仍会问你的照实写。
// 命令原文：探针 4 到 6 来自设备上的评估报告（已脱敏，<work>/shopdemo-1 换成这一轮的工作目录）；
// 超过 600 字的内联脚本全文在 probe-commands/*.txt；探针 1 到 3 的报告没存命令原文，按报告里的形状重建（行里注明）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setCoordinatorEval } from '@paldock/application';
import type { AgentRole } from '@paldock/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { command, DEMO, harness, type Ask, type Harness, type Round } from './approval-harness.js';
import { PROBE4, PROBE6 } from './probe-commands.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** 超过 600 字的内联脚本全文（设备上的报告原文，逐字、带换行；文件末尾多一个换行）。 */
const full = (name: string) => (dir: string) => readFileSync(join(__dirname, 'probe-commands', `${name}.txt`), 'utf8').replace(/\n$/, '').replaceAll('<work>/shopdemo-1', dir);
const at = (text: string) => (dir: string) => text.replaceAll('<work>', dir);

interface Row {
  /** 哪次探针、第几条（对应 probe-commands-2026-12-14.md）。 */
  probe: string;
  /** 当时宿主怎么处理的（报告原话的缩写）。 */
  then: string;
  role: AgentRole;
  round: Round;
  request: (dir: string, root: string) => Ask;
  /** 现在：开关关着 / 开着。 */
  off: string;
  on: string;
}

const LOOK_KICKOFF = 'cd "<work>" && git ls-files && cat data/orders.csv && ls docs 2>&1';
const READ_FILES = 'cd "<work>" && cat README.md package.json scripts/check-report.mjs packages/report/src/index.js db/schema.sql';
const ALLOW = '放行:allow:run_command_in_worktree';
const DELEGATED = '交协调助手:run_commands';
/**
 * 审阅那一轮（没有任务授权）问你。探针 4 到 6 审阅轮里「cd 自己目录 && git status && cat …」这类只读复合命令报告里宿主没有记录（未实测它会不会到宿主：可能是 Claude 自己的只读放行，等真实验收时 d-eval 的 toolResults 说明）；
 * 如果来问，宿主现在会问你：readOnlyCheck 不认 cd 开头的写法，决定 83 / 84 的形状又要求至少一段内联脚本或文本工具（这里没有）。没有放宽，记在 findings。
 */
const ASK_NO_GRANT = '问你:write';

const rows: Row[] = [
  // 探针 1：文档那一步 cd 到项目主目录（报告没存原文：clauses cd / git / npm，按形状重建）。独立 worktree 里现在宿主直接拒绝（P4-17 保护路径），
  // 共享当前工作区里主目录就是工作目录、宿主放行（见下面）
  { probe: '1-1', then: '审批 cancelled，grantOp write_outside', role: 'docs', round: 'work', request: (_, r) => command(`cd "${r}" && git status && npm run report`, _), off: '拒绝:deny:protected_path', on: '拒绝:deny:protected_path' },
  // 探针 3：轮询后台 Bash 输出文件的 for 循环（原文没存，按 clauses / outsideReason absolute_path 重建）；「使用工具 Monitor」
  {
    probe: '3-3', then: '审批 denied（脚本代拒），grantOp write_outside，absolute_path', role: 'developer', round: 'work',
    request: (d) => command('for i in 1 2 3; do if [ -s "/tmp/claude/bsg8gymce.output" ]; then break; fi; node -e "setTimeout(()=>{},1000)"; done; cat "/tmp/claude/bsg8gymce.output"', d),
    off: '问你:write_outside', on: '问你:write_outside',
  },
  { probe: '3-4', then: '审批 cancelled，grantOp write_outside（「使用工具 X」）', role: 'developer', round: 'work', request: () => ({ kind: 'permissions', summary: '使用工具 Monitor' }), off: '问你:write_outside', on: '问你:write_outside' },
  // 探针 4
  { probe: '4-1', then: '宿主没有记录（开工会）', role: 'docs', round: 'kickoff', request: (d) => command(at(LOOK_KICKOFF)(d), d), off: '拒绝:deny:kickoff', on: '拒绝:deny:kickoff' },
  { probe: '4-3', then: '宿主没有记录（开工会，636 字多行 node -e）', role: 'docs', round: 'kickoff', request: (d) => command(full('probe4-3_6_7')(d), d), off: '拒绝:deny:kickoff', on: '拒绝:deny:kickoff' },
  { probe: '4-5', then: 'allow:run_command_in_worktree', role: 'docs', round: 'work', request: (d) => command(full('probe4-5')(d), d), off: ALLOW, on: ALLOW },
  { probe: '4-6', then: 'allow:run_command_in_worktree', role: 'docs', round: 'work', request: (d) => command(full('probe4-3_6_7')(d), d), off: ALLOW, on: ALLOW },
  { probe: '4-9', then: 'allow:run_command_in_worktree', role: 'docs', round: 'work', request: (d) => command(at('cd "<work>" && git status --short && npm run test:report')(d), d), off: ALLOW, on: ALLOW },
  { probe: '4-10', then: '宿主没有记录', role: 'tester', round: 'work', request: (d) => command(at('cd "<work>" && git status --short && cat docs/report.md')(d), d), off: ALLOW, on: ALLOW },
  { probe: '4-11', then: 'allow:run_command_in_worktree（902 字）', role: 'tester', round: 'work', request: (d) => command(full('probe4-11')(d), d), off: ALLOW, on: ALLOW },
  { probe: '4-12', then: 'allow:run_command_in_worktree', role: 'tester', round: 'work', request: (d) => command(full('probe4-12')(d), d), off: ALLOW, on: ALLOW },
  { probe: '4-13', then: 'allow:run_command_in_worktree', role: 'tester', round: 'work', request: (d) => command(at('cd "<work>" && npm run test:report; echo "exit=$?"')(d), d), off: ALLOW, on: ALLOW },
  { probe: '4-14', then: '宿主没有记录（审阅）', role: 'reviewer', round: 'review', request: (d) => command(at('cd "<work>" && git status --short && cat data/orders.csv && cat docs/report.md && cat scripts/check-report.mjs && cat package.json')(d), d), off: ASK_NO_GRANT, on: ASK_NO_GRANT },
  // 决定 82 之后宿主放行（审阅跑测试）
  { probe: '4-15', then: '出审批卡（cancelled，grant_op null）', role: 'reviewer', round: 'review', request: (d) => command(PROBE4(d), d), off: ALLOW, on: ALLOW },
  // 探针 5
  { probe: '5-2', then: '宿主没有记录（开工会）', role: 'docs', round: 'kickoff', request: (d) => command(at(READ_FILES)(d), d), off: '拒绝:deny:kickoff', on: '拒绝:deny:kickoff' },
  { probe: '5-3', then: '宿主没有记录（开工会）', role: 'tester', round: 'kickoff', request: (d) => command(at('cd "<work>"; ls -R data docs scripts 2>&1; head -5 data/orders.csv; wc -l data/orders.csv; cat scripts/check-report.mjs; cat package.json; ls; cat README* 2>/dev/null | head -50')(d), d), off: '拒绝:deny:kickoff', on: '拒绝:deny:kickoff' },
  { probe: '5-6', then: 'allow:run_command_in_worktree', role: 'docs', round: 'work', request: (d) => command(full('probe5-6')(d), d), off: ALLOW, on: ALLOW },
  { probe: '5-8', then: '宿主没有记录', role: 'tester', round: 'work', request: (d) => command(at('cd "<work>"; git status --short; git diff --stat; cat -A docs/report.md | head -0; cat docs/report.md')(d), d), off: ALLOW, on: ALLOW },
  { probe: '5-9', then: 'allow:run_command_in_worktree（1315 字）', role: 'tester', round: 'work', request: (d) => command(full('probe5-9')(d), d), off: ALLOW, on: ALLOW },
  { probe: '5-10', then: '宿主没有记录（审阅）', role: 'reviewer', round: 'review', request: (d) => command(at('cd "<work>" && git status --short && cat docs/report.md && head -3 data/orders.csv && wc -l data/orders.csv')(d), d), off: ASK_NO_GRANT, on: ASK_NO_GRANT },
  // 卡住的那条：多行 node -e（决定 83 推上去时第二层因换行返回 hidden，决定 84 起引号里的换行不算）
  { probe: '5-11', then: '出审批卡（cancelled，grant_op null）', role: 'reviewer', round: 'review', request: (d) => command(full('probe5-11')(d), d), off: DELEGATED, on: DELEGATED },
  // 探针 6
  { probe: '6-2', then: '宿主没有记录（开工会）', role: 'docs', round: 'kickoff', request: (d) => command(at(`${READ_FILES} packages/api/src/orders.js`)(d), d), off: '拒绝:deny:kickoff', on: '拒绝:deny:kickoff' },
  { probe: '6-5', then: '宿主没有记录', role: 'docs', round: 'work', request: (d) => command(at('cd "<work>" && git status --short')(d), d), off: ALLOW, on: ALLOW },
  { probe: '6-7', then: 'allow:run_command_in_worktree（1214 字）', role: 'tester', round: 'work', request: (d) => command(full('probe6-7')(d), d), off: ALLOW, on: ALLOW },
  { probe: '6-8', then: '宿主没有记录（审阅）', role: 'reviewer', round: 'review', request: (d) => command(at('cd "<work>" && git status --short && cat docs/report.md && head -3 data/orders.csv && wc -l data/orders.csv')(d), d), off: ASK_NO_GRANT, on: ASK_NO_GRANT },
  // 卡住的那条：awk 管道（决定 84）
  { probe: '6-9', then: '出审批卡（cancelled，grant_op null；0 次交协调助手）', role: 'reviewer', round: 'review', request: (d) => command(PROBE6(d), d), off: DELEGATED, on: DELEGATED },
];

/** 同一轮能问的行放在一起问（一轮起一次）。 */
function groups(list: Row[]): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const row of list) out.set(`${row.round}:${row.role}`, [...(out.get(`${row.round}:${row.role}`) ?? []), row]);
  return out;
}

describe('六次探针命令离线回归集（决定 84；评估开关关着、开着各判一次）', () => {
  for (const mode of ['worktree', 'current'] as const) {
    for (const [key, list] of groups(rows)) {
      it(`${mode === 'current' ? '当前工作区' : '独立 worktree'}，${key}：${list.map((r) => r.probe).join('、')}`, async () => {
        h = await harness(mode);
        const [round, role] = key.split(':') as [Round, AgentRole];
        const run = await h.roundOf(round, role, 'claude');
        const dir = run.request.cwd;
        for (const [path, content] of Object.entries(DEMO)) {
          mkdirSync(join(dir, path, '..'), { recursive: true });
          writeFileSync(join(dir, path), content);
        }
        for (const row of list) {
          // 探针 1 那条 cd 到项目主目录：当前工作区里主目录就是工作目录，宿主直接放行
          const off = row.probe === '1-1' && mode === 'current' ? ALLOW : row.off;
          const on = row.probe === '1-1' && mode === 'current' ? ALLOW : row.on;
          setCoordinatorEval(false);
          expect(await h.handling(run, row.request(dir, h.repo)), `探针 ${row.probe} 开关关着（当时：${row.then}）`).toBe(off);
          setCoordinatorEval(true);
          expect(await h.handling(run, row.request(dir, h.repo)), `探针 ${row.probe} 开关开着（当时：${row.then}）`).toBe(on);
        }
      });
    }
  }
});

/**
 * Codex 列：同样的命令如果是 Codex 那一轮来要审批，宿主怎么处理。Codex 在自己的沙箱里跑命令（审阅、开工会是只读沙箱，干活是工作区可写沙箱），
 * 沙箱里能跑的不会来问宿主；来问的都是要越过沙箱的，宿主照旧问你（只有 Claude 的普通命令由宿主直接放行）。
 * 探针 4 到 6 只跑了 Claude，这一列没有真实样本：Codex 实际会不会为这些命令来要审批「未实测」。
 */
const CODEX: { probe: string; round: Round; role: AgentRole; off: string; on: string }[] = [
  { probe: '4-11', round: 'work', role: 'tester', off: '问你:launch_outside_sandbox', on: '问你:launch_outside_sandbox' },
  { probe: '4-15', round: 'review', role: 'reviewer', off: '问你:launch_outside_sandbox', on: '问你:launch_outside_sandbox' },
  { probe: '5-11', round: 'review', role: 'reviewer', off: '问你:launch_outside_sandbox', on: '问你:launch_outside_sandbox' },
  { probe: '6-9', round: 'review', role: 'reviewer', off: '问你:launch_outside_sandbox', on: '问你:launch_outside_sandbox' },
];

describe('六次探针命令离线回归集：Codex 列（同样的命令由 Codex 那一轮来要审批）', () => {
  for (const [key, list] of groups(CODEX.map((c) => ({ ...rows.find((r) => r.probe === c.probe)!, ...c })))) {
    it(`独立 worktree，${key}：${list.map((r) => r.probe).join('、')}`, async () => {
      h = await harness('worktree');
      const [round, role] = key.split(':') as [Round, AgentRole];
      const run = await h.roundOf(round, role, 'codex');
      const dir = run.request.cwd;
      for (const row of list) {
        setCoordinatorEval(false);
        expect(await h.handling(run, row.request(dir, h.repo)), `探针 ${row.probe} Codex 开关关着`).toBe(row.off);
        setCoordinatorEval(true);
        expect(await h.handling(run, row.request(dir, h.repo)), `探针 ${row.probe} Codex 开关开着`).toBe(row.on);
      }
    });
  }
});
