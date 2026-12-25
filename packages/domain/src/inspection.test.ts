import { describe, expect, it } from 'vitest';
import {
  externalText,
  healthOf,
  issueHits,
  latestCounted,
  lineStep,
  parseGithubRemote,
  parseUnmerged,
  repoLink,
  repoTrouble,
  requestsPerRound,
  stageText,
  unauthInterval,
  type Evidence,
  type IssueSnap,
  type IssueWatch,
  type RunSnap,
} from './inspection.js';

describe('仓库地址只认 github.com 的三种写法（X2）', () => {
  it('三种写法都认，.git 和结尾斜杠可有可无；用户信息那一段丢掉', () => {
    const shop = { owner: 'acme', repo: 'shop' };
    for (const url of [
      'https://github.com/acme/shop',
      'https://github.com/acme/shop.git',
      'https://github.com/acme/shop/',
      'git@github.com:acme/shop.git',
      'ssh://git@github.com/acme/shop.git',
      'https://x-access-token:ghp_abcdefabcdefabcdefabcdef@github.com/acme/shop.git\n',
    ])
      expect(parseGithubRemote(url), url).toEqual(shop);
    expect(parseGithubRemote('https://github.com/a_b/c.d-e')).toEqual({ owner: 'a_b', repo: 'c.d-e' });
  });

  it('别的主机、看着像的字符、怪名字、多出来的段一律认不出', () => {
    for (const url of [
      'https://gitlab.com/acme/shop',
      'https://github.example.com/acme/shop',
      'https://github.com.evil.io/acme/shop',
      'https://evil.io/github.com/acme/shop',
      'https://gіthub.com/acme/shop', // 西里尔字母 і
      'https://GitHub.com/acme/shop',
      'http://github.com/acme/shop',
      'https://github.com:443/acme/shop',
      'ssh://git@github.com:22/acme/shop',
      'git@github.com:acme/shop/extra',
      'https://github.com/acme/shop/tree/main',
      'https://github.com/acme/../shop',
      'https://github.com/acme/..',
      'https://github.com/ac me/shop',
      'https://github.com/acme/sh%6Fp',
      'git@github.com:acme/shop\u200b',
      'file:///github.com/acme/shop',
      '',
    ])
      expect(parseGithubRemote(url), url).toBeNull();
  });
});

describe('外部文字和链接（X13）', () => {
  it('去控制、零宽、方向字符，压成一行，截到 120 个字', () => {
    expect(externalText('导出\u200b乱码\u202e反了\n第二行\t')).toBe('导出乱码反了 第二行');
    expect([...externalText('字'.repeat(200))]).toHaveLength(120);
    expect([...externalText('😀'.repeat(130))]).toHaveLength(120);
  });

  it('只有这个仓库的 https://github.com/ 开头才是链接', () => {
    const ref = { owner: 'acme', repo: 'shop' };
    expect(repoLink('https://github.com/acme/shop/issues/57', ref)).toBe('https://github.com/acme/shop/issues/57');
    expect(repoLink('https://github.com/acme/shopping/issues/1', ref)).toBeNull();
    expect(repoLink('https://github.com/acme/shop', ref)).toBeNull();
    expect(repoLink('http://github.com/acme/shop/issues/1', ref)).toBeNull();
    expect(repoLink('https://github.com/acme/shop/issues/1\u202e', ref)).toBeNull();
    expect(repoLink('https://github.com/acme/shop/ x', ref)).toBeNull();
    // 浏览器会改写的写法：带到这个仓库以外（监督审 Y10）
    expect(repoLink('https://github.com/acme/shop/../../evil/x', ref)).toBeNull();
    expect(repoLink('https://github.com/acme/shop/%2e%2e/%2e%2e/evil/x', ref)).toBeNull();
    expect(repoLink('https://github.com/acme/shop\\..\\..\\evil', ref)).toBeNull();
    expect(repoLink('https://github.com.evil.io/acme/shop/1', ref)).toBeNull();
    expect(repoLink('https://user@github.com/acme/shop/1', ref)).toBeNull();
    // 大小写不同的同一个仓库照样是链接
    expect(repoLink('https://github.com/Acme/Shop/issues/2', ref)).toBe('https://github.com/Acme/Shop/issues/2');
  });
});

describe('次数预算（X5、X6）', () => {
  it('间隔 = max(15, 60 × 请求数之和 ÷ 40)；纸面那几档', () => {
    const per = requestsPerRound(1);
    expect(per).toBe(2);
    expect([1, 5, 6, 10, 20].map((n) => unauthInterval(n * per))).toEqual([15, 15, 18, 30, 60]);
    expect(unauthInterval(0)).toBe(15);
    expect(unauthInterval(7)).toBe(15);
    expect(unauthInterval(11)).toBe(17);
  });
});

const issue = (number: number, over: Partial<IssueSnap> = {}): IssueSnap => ({
  number,
  isPr: false,
  title: `t${number}`,
  state: 'open',
  labels: [],
  assignees: [],
  createdAt: '2026-12-22T10:00:00Z',
  updatedAt: '2026-12-22T10:00:00Z',
  url: `https://github.com/acme/shop/issues/${number}`,
  ...over,
});
const watch: IssueWatch = { issues: true, prs: true, assigned: true, login: 'Me', urgentLabels: ['P0'] };
const BASE = '2026-12-22T09:00:00Z';

describe('新 issue、新 PR、指派给我（X8、X12）', () => {
  it('第一次读到的全部当底子，不出命中', () => {
    const r = issueHits([issue(1), issue(2, { assignees: ['me'] })], new Map(), watch, BASE, true);
    expect(r.hits).toEqual([]);
    expect(r.seen).toEqual([
      { number: 1, assignedToMe: false, open: true },
      { number: 2, assignedToMe: true, open: true },
    ]);
  });

  it('新建的出命中；PR 分开；指派给他的记在新那条上；标签对上算要叫我（不分大小写）', () => {
    const items = [issue(3), issue(4, { isPr: true, assignees: ['ME'], labels: ['p0'] })];
    const { hits } = issueHits(items, new Map(), watch, BASE, false);
    expect(hits.map((h) => [h.kind, h.item.number, h.assignedToMe, h.urgent])).toEqual([
      ['new_issue', 3, false, false],
      ['new_pr', 4, true, true],
    ]);
  });

  it('打开以前建的旧条目后来被更新才出现：不算新，也不出指派（宁可漏一次）', () => {
    const old = issue(9, { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-12-22T11:00:00Z', assignees: ['me'] });
    const r = issueHits([old], new Map(), watch, BASE, false);
    expect(r.hits).toEqual([]);
    expect(r.seen).toEqual([{ number: 9, assignedToMe: true, open: true }]);
  });

  it('见过的条目后来指派给他：出一条指派；一直指派着不重复；没填用户名就没有这一类', () => {
    const seen = new Map([[5, { number: 5, assignedToMe: false }], [6, { number: 6, assignedToMe: true }]]);
    const items = [issue(5, { assignees: ['me'] }), issue(6, { assignees: ['me'] })];
    expect(issueHits(items, seen, watch, BASE, false).hits.map((h) => [h.kind, h.item.number])).toEqual([['assigned', 5]]);
    expect(issueHits(items, seen, { ...watch, login: null }, BASE, false).hits).toEqual([]);
  });

  it('关着的条目不出命中，照记下（监督审 Y11）', () => {
    const r = issueHits([issue(10, { state: 'closed' }), issue(11, { state: 'closed', assignees: ['me'] })], new Map([[11, { number: 11, assignedToMe: false }]]), watch, BASE, false);
    expect(r.hits).toEqual([]);
    expect(r.seen).toEqual([{ number: 10, assignedToMe: false, open: false }, { number: 11, assignedToMe: true, open: false }]);
  });

  it('时刻按解析比：同一秒带毫秒、带时区写法都不会比错（监督审 Y4）', () => {
    const { hits } = issueHits([issue(12, { createdAt: '2026-12-22T09:00:00.500Z' }), issue(13, { createdAt: '2026-12-22T17:00:01+08:00' })], new Map(), watch, '2026-12-22T09:00:00Z', false);
    expect(hits.map((h) => h.item.number)).toEqual([12, 13]);
  });

  it('只看指派：新 issue 不出，新 issue 指派给他出一条指派', () => {
    const only = { ...watch, issues: false, prs: false };
    const { hits } = issueHits([issue(7), issue(8, { assignees: ['me'] })], new Map(), only, BASE, false);
    expect(hits.map((h) => [h.kind, h.item.number])).toEqual([['assigned', 8]]);
  });
});

const run = (id: number, conclusion: string | null, over: Partial<RunSnap> = {}): RunSnap => ({
  id,
  workflowId: 1,
  workflowName: 'CI',
  branch: 'main',
  status: 'completed',
  conclusion,
  createdAt: `2026-12-22T1${id}:00:00Z`,
  updatedAt: `2026-12-22T1${id}:00:00Z`,
  headSha: 'abc',
  url: `https://github.com/acme/shop/actions/runs/${id}`,
  ...over,
});

describe('检查结果的状态机（X11）', () => {
  it('重跑同一次运行：结论变了算变化；回头取到更早的运行不动这条线；底子以后的变化照说（监督审 Y1）', () => {
    let s = lineStep(undefined, run(1, 'success'), true);
    s = lineStep(s.next, run(2, 'failure'), false);
    expect(s.say).toBe('failed');
    // 重跑 2 期间只有 1 算数：不动
    expect(lineStep(s.next, run(1, 'success'), false)).toEqual({ next: s.next, say: null });
    // 重跑 2 又失败：同编号同状态，不说
    expect(lineStep(s.next, run(2, 'failure'), false).say).toBeNull();
    // 再重跑 2 通过：同编号状态变了，说恢复
    s = lineStep(s.next, run(2, 'success'), false);
    expect(s).toMatchObject({ say: 'recovered', next: { state: 'green', lastRunId: 2 } });
  });

  it('底子那一次一律不说：关了再开时线已经在，变红也只记下（监督审 Y2）', () => {
    const green = lineStep(undefined, run(1, 'success'), true).next;
    expect(lineStep(green, run(2, 'failure'), true)).toMatchObject({ say: null, next: { state: 'red', lastRunId: 2 } });
  });

  it('每个工作流只看已结束、算数的最新一次：cancelled、skipped、没跑完的跳过', () => {
    const runs = [run(1, 'failure'), run(2, 'cancelled'), run(3, 'skipped'), run(4, null, { status: 'in_progress' }), run(5, 'success', { workflowId: 2 })];
    expect(latestCounted(runs).map((r) => r.id)).toEqual([1, 5]);
  });

  it('底子只记；绿变红说一次；红着不再说；点了知道了还红也不说；红变绿说恢复（点过知道了也说）', () => {
    let s = lineStep(undefined, run(1, 'success'), true);
    expect(s.say).toBeNull();
    s = lineStep(s.next, run(2, 'failure'), false);
    expect(s.say).toBe('failed');
    expect(lineStep(s.next, run(2, 'failure'), false).say).toBeNull();
    s = lineStep(s.next, run(3, 'timed_out'), false);
    expect(s.say).toBeNull();
    s = lineStep({ ...s.next, acknowledged: true }, run(4, 'startup_failure'), false);
    expect(s).toMatchObject({ say: null, next: { state: 'red', acknowledged: true } });
    s = lineStep(s.next, run(5, 'success'), false);
    expect(s).toMatchObject({ say: 'recovered', next: { state: 'green', acknowledged: false } });
    expect(lineStep(s.next, run(6, 'success'), false).say).toBeNull();
  });

  it('底子就是红的不说；打开以后才出现的工作流第一次就红说一次', () => {
    expect(lineStep(undefined, run(1, 'failure'), true).say).toBeNull();
    expect(lineStep(undefined, run(1, 'failure'), false).say).toBe('failed');
    expect(lineStep(undefined, run(1, 'success'), false).say).toBeNull();
  });
});

const ev = (at: string, line: string, signal: Evidence['signal'], kind: Evidence['kind'] = 'check'): Evidence => ({ kind, at, ref: `${line}@${at}`, line, signal, text: line });
const NOW = new Date('2026-12-22T15:20:00Z');

describe('健康和依据（定死的规则）', () => {
  it('没有证据是未知；14 天没有新证据是待更新', () => {
    expect(healthOf([], NOW)).toEqual({ health: 'unknown', basis: null, recovered: false });
    const old = ev('2026-11-01T00:00:00Z', 'commit', 'neutral', 'commit');
    expect(healthOf([old], NOW)).toMatchObject({ health: 'stale', basis: old });
    // P5 收尾第 5 项：两周（14 天）为界，13 天还是正常
    expect(healthOf([ev('2026-12-09T15:20:00Z', 'commit', 'neutral', 'commit')], NOW)).toMatchObject({ health: 'ok' });
    expect(healthOf([ev('2026-12-08T15:19:00Z', 'commit', 'neutral', 'commit')], NOW)).toMatchObject({ health: 'stale' });
  });

  it('同一条线只算最新那条：红着是有风险（依据是那次失败），恢复后正常', () => {
    const red = ev('2026-12-22T13:55:00Z', 'check:main:1', 'bad');
    const commit = ev('2026-12-22T14:00:00Z', 'commit', 'neutral', 'commit');
    expect(healthOf([commit, red], NOW)).toMatchObject({ health: 'risk', basis: red });
    const green = ev('2026-12-22T15:10:00Z', 'check:main:1', 'good');
    expect(healthOf([red, commit, green], NOW)).toMatchObject({ health: 'ok', basis: green, recovered: true });
  });

  it('「恢复了」那行依据留 24 小时，或到下一条更新的证据为止', () => {
    const red = ev('2026-12-20T10:00:00Z', 'check:main:1', 'bad');
    const commit = ev('2026-12-20T11:00:00Z', 'commit', 'neutral', 'commit');
    const green = ev('2026-12-21T12:00:00Z', 'check:main:1', 'good');
    expect(healthOf([red, commit, green], NOW)).toMatchObject({ health: 'ok', basis: commit, recovered: false });
    const later = ev('2026-12-22T15:15:00Z', 'commit', 'neutral', 'commit');
    const fresh = ev('2026-12-22T15:00:00Z', 'check:main:1', 'good');
    expect(healthOf([red, fresh, later], NOW)).toMatchObject({ basis: later, recovered: false });
  });

  it('阻塞先于有风险；两条线都坏取最新的那条坏', () => {
    const a = ev('2026-12-22T10:00:00Z', 'check:main:1', 'bad');
    const b = ev('2026-12-22T11:00:00Z', 'test:npm test', 'bad', 'test');
    expect(healthOf([b, a], NOW)).toMatchObject({ health: 'risk', basis: b });
    const stuck = ev('2026-12-22T09:00:00Z', 'task:t1', 'blocked', 'task');
    expect(healthOf([a, b, stuck], NOW)).toMatchObject({ health: 'blocked', basis: stuck });
  });

  it('已上线没有发布证据写待确认上线', () => {
    expect(stageText('released', false)).toBe('待确认上线');
    expect(stageText('released', true)).toBe('已上线');
    expect(stageText('iterating', false)).toBe('迭代');
  });
});

describe('本地仓库：合并冲突、做到一半的合并（P5 收尾第 1 项）', () => {
  it('ls-files -u -z：同一个文件三个阶段只算一个，中文、空格、换行都原样', () => {
    const entry = (stage: number, path: string) => `100644 ${'a'.repeat(40)} ${stage}\t${path}\0`;
    const out = [1, 2, 3].map((n) => entry(n, '文档/说明 甲.md')).join('') + entry(2, 'src/a b.ts') + entry(3, 'src/a b.ts') + entry(1, '换\n行.txt');
    expect(parseUnmerged(out)).toEqual(['文档/说明 甲.md', 'src/a b.ts', '换\n行.txt']);
    expect(parseUnmerged('')).toEqual([]);
  });

  it('有冲突的文件：写几个、头三个路径；只有做到一半的操作：写哪一种；干净的没有', () => {
    expect(repoTrouble({ conflicts: ['a.ts'], inProgress: 'merge' })).toEqual({ text: '有 1 个文件的合并冲突没解决：a.ts', doneText: '合并冲突解决了' });
    expect(repoTrouble({ conflicts: ['a.ts', 'b.ts', '文档/c d.md', 'e.ts'], inProgress: 'rebase' })!.text).toBe('有 4 个文件的合并冲突没解决：a.ts、b.ts、文档/c d.md 等');
    expect(repoTrouble({ conflicts: [], inProgress: 'merge' })).toEqual({ text: '合并做到一半，还没提交', doneText: '做到一半的合并处理完了' });
    expect(repoTrouble({ conflicts: [], inProgress: 'rebase' })!.text).toBe('变基做到一半，还没做完');
    expect(repoTrouble({ conflicts: [], inProgress: 'cherry-pick' })!.text).toBe('拣选提交做到一半，还没做完');
    expect(repoTrouble({ conflicts: [], inProgress: 'revert' })!.text).toBe('撤销提交做到一半，还没做完');
    expect(repoTrouble({ conflicts: [], inProgress: null })).toBeNull();
  });

  it('健康：仓库这一条阻塞先于有风险；解决后是「恢复了」；读不了是未知，不是正常', () => {
    const red = ev('2026-12-22T13:00:00Z', 'check:main:1', 'bad');
    const commit = ev('2026-12-22T14:00:00Z', 'commit', 'neutral', 'commit');
    const stuck = ev('2026-12-22T09:00:00Z', 'repo', 'blocked', 'repo');
    expect(healthOf([red, commit, stuck], NOW)).toMatchObject({ health: 'blocked', basis: stuck });
    const solved = ev('2026-12-22T15:00:00Z', 'repo', 'good', 'repo');
    expect(healthOf([commit, stuck, solved], NOW)).toMatchObject({ health: 'ok', basis: solved, recovered: true });
    const unreadable = ev('2026-12-22T15:20:00Z', 'repo', 'unknown', 'repo');
    expect(healthOf([commit, unreadable], NOW)).toMatchObject({ health: 'unknown', basis: unreadable });
    expect(healthOf([commit, red, unreadable], NOW)).toMatchObject({ health: 'risk', basis: red });
  });
});
