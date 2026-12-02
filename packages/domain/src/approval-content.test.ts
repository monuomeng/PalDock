import type { ApprovalRecord, GitOpRecord } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { approvalStatusText, approvalView, gitOpStatusText, requestContent } from './approval-content.js';

const SECRET = 'D:\\Users\\willem\\.aws\\credentials';

const approval = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id: 'appr_1',
  runId: 'run_1',
  kind: 'command',
  riskLevel: 'high',
  summary: `运行：type ${SECRET}`,
  detail: `type ${SECRET}\n理由（执行器自述）：要看 ${SECRET} 里的区域`,
  cwd: 'D:\\PalDock',
  status: 'pending',
  requestedAt: '2026-12-02T10:00:00.000Z',
  expiresAt: '2026-12-02T10:30:00.000Z',
  shownAt: null,
  decidedVia: null,
  escalatedAt: null,
  access: 'read',
  sensitive: 1,
  groupId: null,
  routedTo: null,
  questionId: null,
  grantOp: null,
  fingerprint: null,
  purpose: `为了：部署。要读 ${SECRET}`,
  decisionNote: null,
  reason: `要看 ${SECRET} 里的区域`,
  routeReason: null,
  routedAt: null,
  decidedAt: null,
  outcome: null,
  outcomeText: null,
  outcomeAt: null,
  version: 1,
  ...requestContent({ kind: 'command', summary: `运行：type ${SECRET}`, paths: [SECRET], goal: '部署', who: '开发助手', reason: `要看 ${SECRET} 里的区域`, read: 'sensitive', risk: 'high' }),
  suggestion: null,
  ...over,
});

const everything = (view: ReturnType<typeof approvalView>) => Object.values(view).filter((v) => typeof v === 'string').join('\n');

describe('审批内容（AU-06）', () => {
  it('敏感路径的读取：桌面看得清对象和理由；外部卡片和系统通知只写「需到桌面确认」，哪一段都不带路径和文件名', () => {
    const a = approval();
    const desk = approvalView(a, 'desktop');
    expect(desk.change).toBe(`开发助手要读项目外的文件：${SECRET}`);
    expect(desk.background).toContain(`开发助手说：要看 ${SECRET} 里的区域`);
    expect(desk.raw).toContain('目录：D:\\PalDock');
    for (const audience of ['external', 'notification'] as const) {
      const view = approvalView(a, audience);
      expect(view.trimmed).toBe(true);
      expect(view.change).toContain('需到桌面确认');
      expect(everything(view)).not.toMatch(/credentials|\.aws|D:\\|willem/);
    }
    // 批准后的结果里带路径也一样裁掉
    const done = approval({ status: 'approved', decidedVia: 'desktop', outcome: 'succeeded', outcomeText: `读了 ${SECRET}` });
    expect(approvalView(done, 'desktop').status).toBe(`你已批准，执行成功：读了 ${SECRET}`);
    expect(everything(approvalView(done, 'external'))).not.toContain('credentials');
    expect(approvalView(done, 'external').status).toBe('你已批准，执行成功（详情需到桌面查看）');
    expect(approvalView({ ...done, outcome: 'failed', outcomeText: '权限不足' }, 'external').outcome).toBe('执行失败（原因需到桌面查看）');
    // 改文件、命令碰到敏感路径：分别说，不写成「读取」
    expect(approvalView(approval({ kind: 'file_change', access: null }), 'external').change).toBe('修改敏感路径里的文件（凭据、密钥之类）：需到桌面确认');
    expect(approvalView(approval({ kind: 'command', access: null }), 'notification').change).toBe('运行一条碰到敏感路径（凭据、密钥之类）的命令：需到桌面确认');
    // 按授权判成读敏感路径的（sensitive 标记之外）同样裁剪
    expect(approvalView(approval({ sensitive: 0, grantOp: 'read_sensitive' }), 'external').trimmed).toBe(true);
  });

  it('普通审批：外部卡片照常带内容；系统通知只留改动和状态；改版前的审批背景用 purpose、改动用摘要', () => {
    const plain = approval({ sensitive: 0, access: null, summary: '运行：pnpm install', detail: 'pnpm install', reason: null, ...requestContent({ kind: 'command', summary: '运行：pnpm install', goal: '跑测试', who: '测试助手', risk: 'medium' }) });
    expect(approvalView(plain, 'external')).toMatchObject({ change: '测试助手要运行命令：运行：pnpm install', background: '为了：跑测试。', raw: 'pnpm install\n目录：D:\\PalDock', trimmed: false });
    expect(approvalView(plain, 'notification')).toMatchObject({ change: '测试助手要运行命令：运行：pnpm install', background: null, raw: null, impact: null });
    const legacy = approval({ sensitive: 0, background: null, change: null, impact: null, askWhy: null, purpose: '为了：旧任务', summary: '运行：ls' });
    expect(approvalView(legacy, 'desktop')).toMatchObject({ background: '为了：旧任务', change: '运行：ls', impact: null });
  });

  it('决定和结果分两层：先「已批准，等待执行」，收到结果才写成功 / 失败（原因）/ 执行器没有回报；拒绝、过期不写结果', () => {
    const base = { routedTo: null, outcomeText: null } as const;
    expect(approvalStatusText({ ...base, status: 'pending', decidedVia: null, outcome: null })).toBe('等你决定');
    expect(approvalStatusText({ ...base, status: 'pending', decidedVia: null, routedTo: 'coordinator', outcome: null })).toBe('协调助手在判断');
    expect(approvalStatusText({ ...base, status: 'approved', decidedVia: 'feishu', outcome: 'pending' })).toBe('你（飞书）已批准，等待执行');
    expect(approvalStatusText({ ...base, status: 'approved', decidedVia: 'coordinator', outcome: 'failed', outcomeText: '远端拒绝' })).toBe('协调助手已批准，执行失败：远端拒绝');
    expect(approvalStatusText({ ...base, status: 'approved', decidedVia: 'desktop', outcome: 'unreported' })).toBe('你已批准，执行器没有回报结果');
    expect(approvalStatusText({ ...base, status: 'approved', decidedVia: 'desktop', outcome: null })).toBe('你已批准');
    expect(approvalStatusText({ ...base, status: 'expired', decidedVia: 'policy', outcome: null })).toBe('已过期（自动拒绝）');
  });

  it('Git 卡片同样两层：确认后「已批准，正在推送」；远端拒绝时「已批准，推送失败：原因」', () => {
    const op = (over: Partial<GitOpRecord>) => ({ kind: 'push' as const, status: 'proposed' as const, result: null, confirmedAt: null, ...over });
    expect(gitOpStatusText(op({}))).toBe('等你确认');
    expect(gitOpStatusText(op({ confirmedAt: '2026-12-02T10:00:00.000Z' }))).toBe('已批准，正在推送');
    expect(gitOpStatusText(op({ status: 'failed', result: '! [remote rejected] main -> main (pre-receive hook declined)' }))).toBe('已批准，推送失败：! [remote rejected] main -> main (pre-receive hook declined)');
    expect(gitOpStatusText(op({ status: 'done', result: '已推到 origin/main' }))).toBe('已推送：已推到 origin/main');
  });
});
