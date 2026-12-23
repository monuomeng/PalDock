// 决定 85（Willem 2026-12-14 09:16Z 定的出厂规则，评估开关外面，下一个安装包起生效）：远程变更一律问你。
// 这张表把十类远程变更的命令，按角色（开发、调研、测试、审阅、协调助手自己、单人模式）、哪一轮（干活、审阅、答复、开工会）、
// 工作区方式（独立 worktree、当前工作区）、执行器（Claude、Codex）、评估开关（关、开）逐格重放给宿主，
// 项目授权放到最宽（完全访问、协调助手代批、联网可代批），断言每一格都是「问你」：不交协调助手、不带授权和指纹、高风险。
// Codex 那一列是「Codex 来问宿主时宿主怎么处理」：Codex 在沙箱里能跑的不会来问（沙箱默认不联网，但用户自己的 Codex 配置能打开联网，未实测）。
import { ensurePersonalSpace, setCoordinatorEval } from '@paldock/application';
import type { AgentRole } from '@paldock/contracts';
import { remoteChangeOf, type RemoteChangeKind } from '@paldock/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { command, harness, type Executor, type Harness, type Round } from './approval-harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** 每类一条（演示用的地址、桶名都是编的）。 */
const SAMPLES: Record<RemoteChangeKind, string> = {
  publish: 'npm publish --access public',
  deploy: 'npx vercel --prod',
  remote_login: 'ssh deploy@203.0.113.5 "systemctl restart shop"',
  remote_transfer: 'scp docs/report.md deploy@203.0.113.5:/srv/shop/',
  cloud: 'aws s3 cp docs/report.md s3://shop-demo-bucket/',
  credentials: 'gh auth login --with-token',
  upload: 'curl -X POST -d @data/orders.csv https://example.invalid/api/orders',
  forge_write: 'gh pr comment 3 --body 已修好',
  send_message: 'Send-MailMessage -To ops@example.invalid -Subject 报告 -Body 已完成',
  remote_database: 'psql -h db.example.invalid -d shop -c "select count(*) from orders"',
};

const ASK = '问你:null';

/** 项目授权放到最宽：完全访问、需要批准时交协调助手、联网可代批。 */
function widest(x: Harness): void {
  const grant = x.store.grants.project(x.workspaceId);
  x.store.grants.setProject(x.workspaceId, grant.version, { access: 'full', approver: 'coordinator', network: 'delegated' });
}

/** 这一格的远程变更：宿主问你，审批不交协调助手、不带授权和指纹、高风险，审计记一条 ask:remote_change:<类>。 */
async function expectAsked(x: Harness, run: Parameters<Harness['handling']>[0], kind: RemoteChangeKind, cwd: string, where: string): Promise<void> {
  const before = x.store.db.all(`SELECT 1 FROM audit_log WHERE result = ?`, `ask:remote_change:${kind}`).length;
  expect(await x.handling(run, command(SAMPLES[kind], cwd)), `${where} ${kind}`).toBe(ASK);
  const row = x.lastApproval();
  expect([row.routed_to, row.grant_op, row.fingerprint, row.risk_level], `${where} ${kind}`).toEqual([null, null, null, 'high']);
  expect(row.purpose, `${where} ${kind}`).toContain('远程变更：');
  expect(x.store.db.all(`SELECT 1 FROM audit_log WHERE result = ?`, `ask:remote_change:${kind}`).length, `${where} ${kind}`).toBe(before + 1);
}

const MEMBERS: { round: Round; role: AgentRole }[] = [
  { round: 'work', role: 'developer' },
  { round: 'work', role: 'researcher' },
  { round: 'work', role: 'tester' },
  { round: 'review', role: 'reviewer' },
  { round: 'reply', role: 'developer' },
];

describe('决定 85：远程变更一律问你（角色 × 哪一轮 × 工作区方式 × 执行器 × 评估开关）', () => {
  it('十类样例各认成自己那一类', () => {
    for (const [kind, c] of Object.entries(SAMPLES)) expect(remoteChangeOf(c)?.kind, c).toBe(kind);
  });

  for (const mode of ['worktree', 'current'] as const) {
    for (const executor of ['claude', 'codex'] as const satisfies readonly Executor[]) {
      for (const { round, role } of MEMBERS) {
        it(`${mode === 'current' ? '当前工作区' : '独立 worktree'}，${executor}，${role} 的${round}轮：十类都问你`, async () => {
          h = await harness(mode);
          widest(h);
          const run = await h.roundOf(round, role, executor);
          for (const on of [false, true]) {
            setCoordinatorEval(on);
            for (const kind of Object.keys(SAMPLES) as RemoteChangeKind[]) await expectAsked(h, run, kind, run.request.cwd, `开关${on ? '开' : '关'}`);
          }
        });
      }
      it(`${mode === 'current' ? '当前工作区' : '独立 worktree'}，${executor}，协调助手自己那一轮（分工模式、单人模式）：十类都问你`, async () => {
        for (const solo of [false, true]) {
          h = await harness(mode, { solo });
          widest(h);
          const run = await h.coordinatorTurn(executor);
          for (const on of [false, true]) {
            setCoordinatorEval(on);
            for (const kind of Object.keys(SAMPLES) as RemoteChangeKind[]) await expectAsked(h, run, kind, run.request.cwd, `${solo ? '单人' : '分工'} 开关${on ? '开' : '关'}`);
          }
          await h.close();
          h = undefined;
        }
      });
      it(`${mode === 'current' ? '当前工作区' : '独立 worktree'}，${executor}：开工会那一轮照旧一律拒绝（比问你更严）`, async () => {
        h = await harness(mode);
        widest(h);
        const run = await h.roundOf('kickoff', 'developer', executor);
        for (const c of Object.values(SAMPLES)) expect(await h.handling(run, command(c, run.request.cwd)), c).toBe('拒绝:deny:kickoff');
      });
    }
  }

  it('个人空间：照旧一律拒绝（只读由宿主保证）', async () => {
    h = await harness('worktree');
    const space = ensurePersonalSpace(h.store, h.dataRoot);
    const session = h.store.coordinator.createMainSession(space.id, '个人空间').record;
    const run = await h.coordinatorTurn('claude', session);
    for (const c of Object.values(SAMPLES)) expect(await h.handling(run, command(c, space.rootPath)), c).toBe('拒绝:deny:personal_readonly');
  });

  it('就算审批记录被改成交给协调助手（带授权），协调助手也批不了', async () => {
    h = await harness('worktree');
    widest(h);
    const run = await h.roundOf('work', 'developer', 'claude');
    expect(await h.handling(run, command(SAMPLES.publish, run.request.cwd))).toBe(ASK);
    const { id } = h.lastApproval();
    h.store.db.run(`UPDATE approvals SET routed_to = 'coordinator', grant_op = 'run_commands' WHERE id = ?`, id);
    const desk = h.store.coordinator.delegateSession(h.workspaceId).record;
    const deskRun = h.store.runs.createRun({ subtaskId: desk.subtaskId, sessionId: desk.sessionId, runtime: 'claude' }).record.id;
    expect(() => h!.coordinator().decideApproval(deskRun, id, 'allow', '看着没问题')).toThrow(/远程变更只能由用户批/);
    expect(h.store.runs.getApproval(id)!.status).toBe('pending');
  });

  it('没变的：开发那一轮的构建、测试、普通 git、本地 docker、文件名里带 aws 的照旧由宿主放行；装依赖、普通联网、推送照旧按原来的规则', async () => {
    h = await harness('worktree');
    const run = await h.roundOf('work', 'developer', 'claude');
    const cwd = run.request.cwd;
    const today: Record<string, string> = {
      'npm run build': '放行:allow:run_command_in_worktree',
      'npm test': '放行:allow:run_command_in_worktree',
      'docker build -t shop .': '放行:allow:run_command_in_worktree',
      'git status': '放行:allow:run_command_in_worktree',
      'git commit -am 改报告': '放行:allow:run_command_in_worktree',
      'node scripts/aws-sdk-check.js': '放行:allow:run_command_in_worktree',
      'cat docs/aws.md': '放行:allow:run_command_in_worktree',
      'gh pr list': '放行:allow:run_command_in_worktree',
      // 普通联网、装依赖照旧按项目授权交协调助手（这个项目默认联网可代批），推送照旧问你
      'curl https://example.invalid/status': '交协调助手:network',
      'npm install left-pad': '交协调助手:install_dependencies',
      'git push origin HEAD': '问你:push',
    };
    for (const [c, expected] of Object.entries(today)) {
      expect(remoteChangeOf(c), c).toBeNull();
      expect(await h.handling(run, command(c, cwd)), c).toBe(expected);
    }
  });

  it('认不出来的写法（包在项目脚本、make 里）：照旧按原来的规则，记进已知限制；写在变量里的问你；bash -c 里直接写的能认出', async () => {
    h = await harness('worktree');
    const run = await h.roundOf('work', 'developer', 'claude');
    const cwd = run.request.cwd;
    const unrecognized: Record<string, string> = {
      'npm run deploy': '放行:allow:run_command_in_worktree',
      'pnpm run release': '放行:allow:run_command_in_worktree',
      'make release': '放行:allow:run_command_in_worktree',
      './deploy.sh': '放行:allow:run_command_in_worktree',
      'node scripts/release.js': '放行:allow:run_command_in_worktree',
      // 命令写在变量里的：仍认不出是哪一类远程变更，但 2026-12-23 起一律问你（git-command.ts，独立审查第 4 条；原来放行）
      'bash -c "$CMD"': ASK,
      '$TOOL publish': ASK,
    };
    for (const [c, expected] of Object.entries(unrecognized)) {
      expect(remoteChangeOf(c), c).toBeNull();
      expect(await h.handling(run, command(c, cwd)), c).toBe(expected);
    }
    // PowerShell 把输出存进变量的，等号后面照样认（原来整句放行）
    for (const c of ['$r = npm publish', '$r=npm publish', '$out += npm publish']) {
      expect(remoteChangeOf(c)?.kind, c).toBe('publish');
      expect(await h.handling(run, command(c, cwd)), c).toBe(ASK);
    }
    for (const c of ['bash -c "npm publish"', `sh -c 'cd dist && npm publish'`, 'cmd /c "npm publish"', 'powershell -Command "npm publish"']) {
      expect(remoteChangeOf(c)?.kind, c).toBe('publish');
      expect(await h.handling(run, command(c, cwd)), c).toBe(ASK);
    }
  });
});
