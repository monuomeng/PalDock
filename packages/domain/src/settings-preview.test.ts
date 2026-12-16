import type { FocusState, GrantOp, RemoteApprovalLevel } from '@paldock/contracts';
import { describe, expect, it } from 'vitest';
import { canApproveRemotely } from './approval-policy.js';
import { mayInterrupt } from './focus.js';
import { ROLES_NOTE, settingsPreview, type GrantChoice } from './settings-preview.js';
import { alwaysAsks, deriveScope, grantPurpose, OP_TEXT, routeByGrant, routeReason } from './task-grant.js';

const NOW = Date.parse('2026-12-02T10:00:00Z');
const combos: GrantChoice[] = (['readonly', 'project', 'full'] as const).flatMap((access) =>
  (['me', 'coordinator'] as const).flatMap((approver) => (['off', 'delegated'] as const).map((network) => ({ access, approver, network }))),
);
const scopeOf = (grant: GrantChoice, role: string) => deriveScope(grant, { role, workspaceMode: 'worktree', cwd: '', projectRoot: '', verify: null });
const PHRASE = { allow: '助手直接做', coordinator: '由协调助手按授权判断', user: '问你' } as const;

describe('设置首页的改动即预览（AU-07）', () => {
  it('每种授权组合、每个角色、每类操作：预览说的走法就是实际路由（routeByGrant）的结果，句子里把它放在对应的那句', () => {
    for (const grant of combos) {
      for (const role of ['developer', 'tester', 'reviewer']) {
        const preview = settingsPreview({ grant, remoteApprovalLevel: 'L1', focus: undefined, nowMs: NOW, role });
        const scope = scopeOf(grant, role);
        expect(preview.rules.map((r) => r.op).sort()).toEqual((Object.keys(OP_TEXT) as GrantOp[]).sort());
        for (const rule of preview.rules) {
          const actual = routeByGrant(scope, [], rule.op, null);
          expect(rule.route, `${JSON.stringify(grant)} ${role} ${rule.op}`).toBe(actual);
          expect(rule.reason).toContain(PHRASE[actual]);
          // 操作名在且只在对应的那句里（名字里可能带顿号，按包含判断）
          const prefix = actual === 'user' ? (alwaysAsks(rule.op, role) ? '按规则总是问你' : '按你的设置会问你') : { allow: '助手直接做', coordinator: '协调助手' }[actual];
          const lines = preview.approve.filter((l) => l.includes(OP_TEXT[rule.op]));
          expect(lines.length > 0 && lines.every((l) => l.startsWith(prefix)), `${rule.op}：${lines.join(' | ')}`).toBe(true);
        }
      }
    }
  });

  it('「按规则总是问你」和「按你的设置会问你」分开：放到最宽也问的才算规则；我来批时原本可代批的算你的设置', () => {
    const me = settingsPreview({ grant: { access: 'project', approver: 'me', network: 'delegated' }, remoteApprovalLevel: 'L0', focus: undefined, nowMs: NOW });
    const rule = (op: GrantOp) => me.rules.find((r) => r.op === op)!.reason;
    expect(rule('push')).toBe('「推送远端」按规则总是问你');
    expect(rule('read_outside')).toBe('「读项目外的文件」按你的项目设置问你');
    expect(me.approve.some((l) => l.startsWith('协调助手'))).toBe(false);
    // 只读角色的写入：放到最宽也问，算规则
    expect(routeReason('write', 'ask_user', 'reviewer')).toBe('「改项目文件」按规则总是问你');
    expect(routeReason('write', 'ask_user', 'developer')).toBe('「改项目文件」按你的项目设置问你');
  });

  it('审批卡片「为什么要你决定」用同一句（routeReason）', () => {
    const base = { goal: '验收', who: '开发助手', target: 'x', upload: false, previous: [] };
    expect(grantPurpose({ ...base, op: 'push', tier: 'ask_user' })).toContain(`为什么现在问你：${routeReason('push', 'ask_user')}。`);
    expect(grantPurpose({ ...base, op: 'read_outside', tier: 'ask_user' })).toContain('按你的项目设置问你');
  });

  it('外部渠道那句：每个等级逐个风险级别对照 canApproveRemotely；敏感路径一律到电脑上', () => {
    const text = { low: '低风险', medium: '中风险', high: '高风险' } as const;
    for (const level of ['L0', 'L1', 'L2'] as RemoteApprovalLevel[]) {
      const { remote } = settingsPreview({ grant: combos[0]!, remoteApprovalLevel: level, focus: undefined, nowMs: NOW });
      const head = remote.split('；')[0]!;
      for (const risk of ['low', 'medium', 'high'] as const) {
        const approvable = canApproveRemotely(level, { riskLevel: risk, kind: 'command' });
        const said = head.includes('可以批准') && head.split('；')[0]!.includes(text[risk]);
        expect(said, `${level} ${risk}`).toBe(approvable);
      }
      expect(remote).toContain('敏感路径（凭据、密钥之类）的一律到电脑上批');
    }
  });

  it('什么还会打扰我：没开、带例外、完全静音、已过期、没选例外、所有项目，说法和 mayInterrupt 的判断一致', () => {
    const until = '2026-12-02T12:00:00Z';
    const states: (FocusState | undefined)[] = [
      undefined,
      { mode: 'exceptions', until, exceptions: [{ kind: 'workspace', id: 'w1', label: '项目「PalDock」' }], setAt: '' },
      { mode: 'silent', until, exceptions: [{ kind: 'workspace', id: 'w1', label: '项目「PalDock」' }], setAt: '' },
      { mode: 'exceptions', until: '2026-12-02T09:00:00Z', exceptions: [], setAt: '' },
      { mode: 'exceptions', until, exceptions: [], setAt: '' },
    ];
    for (const focus of states) {
      const { disturb } = settingsPreview({ grant: combos[0]!, remoteApprovalLevel: 'L0', focus, nowMs: NOW });
      const text = disturb.join('\n');
      const decides = mayInterrupt(focus, { class: 'decision', workspaceId: 'w2', taskId: null }, NOW).interrupt;
      expect(text.includes('要你决定的事和阻塞会提醒你'), JSON.stringify(focus)).toBe(decides);
      const exceptionBlocker = mayInterrupt(focus, { class: 'blocker', workspaceId: 'w1', taskId: null }, NOW).interrupt;
      expect(text.includes('项目「PalDock」里阻塞的事项仍然立即提醒你'), JSON.stringify(focus)).toBe(!decides && exceptionBlocker);
      if (focus?.mode === 'silent') expect(text).toContain('例外也不打断');
      // 没点名例外的带例外免打扰（托盘、桌宠、/dnd 开的）照旧压住阻塞，写明等于完全静音
      if (focus?.mode === 'exceptions' && focus.exceptions.length === 0 && Date.parse(focus.until) > NOW) {
        expect(mayInterrupt(focus, { class: 'blocker', workspaceId: 'w1', taskId: null }, NOW).interrupt).toBe(false);
        expect(text).toContain('等于完全静音');
      }
    }
    // 「所有项目」（AU-07）：哪个项目卡住都提醒，写成一句
    const all: FocusState = { mode: 'exceptions', until, exceptions: [{ kind: 'all', id: '', label: '所有项目' }], setAt: '' };
    expect(mayInterrupt(all, { class: 'blocker', workspaceId: 'w9', taskId: null }, NOW).interrupt).toBe(true);
    expect(settingsPreview({ grant: combos[0]!, remoteApprovalLevel: 'L0', focus: all, nowMs: NOW }).disturb.join('\n')).toContain('例外：所有项目里阻塞的事项仍然立即提醒你');
  });

  it('共享当前分支的项目写明助手自己跑的推送会被拒绝；只读角色有一句提醒（0.4.0 挡发布 #6：项目页没有审批严格度的入口了，不再说「以那里为准」）；结束时间隔天写「明天」', () => {
    const current = settingsPreview({ grant: combos[0]!, remoteApprovalLevel: 'L0', focus: undefined, nowMs: NOW, workspaceMode: 'current' });
    expect(current.approve.join('\n')).toContain('推送、合并命令一律拒绝');
    expect(current.approve.at(-1)).toBe(ROLES_NOTE);
    expect(ROLES_NOTE).toBe('以上按开发助手说；审阅、调研助手只读，改文件一律问你。');
    expect(ROLES_NOTE).not.toContain('以那里为准');
    const late = settingsPreview({ grant: combos[0]!, remoteApprovalLevel: 'L0', focus: { mode: 'silent', until: '2026-12-03T06:00:00Z', exceptions: [], setAt: '' }, nowMs: NOW });
    expect(late.disturb[0]).toMatch(/^免打扰到明天 06:00 UTC/);
  });
});
