import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 纯 JS 脚本，没有类型声明
import { bridgeCounts, casesProblems, childEnv, cleanPath, containsText, embedUrl, envOf, envProblems, firstHalf, literalQueries, median, pinsProblems, score, versionsOf } from '../../scripts/m0/m0-plan.mjs';

const json = (name: string) => JSON.parse(readFileSync(new URL(`../../scripts/m0/${name}`, import.meta.url), 'utf8'));

describe('M0 钉版本', () => {
  it('wheel 写死 1.0.7，两个解释器写死到补丁号（3.12.10、3.15.3，监督 12-18 对过 python.org）', () => {
    const pins = json('pins.json');
    expect(pins.octopMemory.version).toBe('1.0.7');
    expect(pins.octopMemory.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pins.octopMemory.url).toMatch(/^https:\/\/files\.pythonhosted\.org\//);
    expect(pins.pythons.map((p: { version: string }) => p.version)).toEqual(['3.12.10', '3.15.3']);
    expect(pinsProblems(pins)).toEqual([]);
  });

  it('校验模式要的东西缺一样就报', () => {
    const full = { octopMemory: { sha256: 'a'.repeat(64) }, pythons: [{ version: '3.12.10', sha256: 'b'.repeat(64) }, { version: '3.14.2', sha256: 'c'.repeat(64) }] };
    expect(pinsProblems(full)).toEqual([]);
    expect(pinsProblems({ ...full, pythons: [{ version: '3.12', sha256: 'b'.repeat(64) }] })).toEqual(['第 1 个解释器的版本', '解释器要两个']);
  });

  it('python.org 目录页按补丁号从新到旧，只取这一条线', () => {
    const html = '<a href="3.13.1/">x</a><a href="3.13.10/">x</a><a href="3.13.2/">x</a><a href="3.130.0/">x</a><a href="3.1.3/">x</a><a href="3.13.2/">x</a>';
    expect(versionsOf(html, '3.13')).toEqual(['3.13.10', '3.13.2', '3.13.1']);
    expect(embedUrl('3.12.10')).toBe('https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip');
  });
});

describe('M0 测试集', () => {
  it('五类每类至少 10 条、编号都对得上', () => {
    const cases = json('cases.json');
    expect(casesProblems(cases)).toEqual([]);
    expect(cases.cases.length).toBeGreaterThanOrEqual(50);
  });

  it('自查能发现缺类和错编号', () => {
    const memories = [{ id: 'a1', space: 'A', text: '甲' }];
    const problems = casesProblems({ memories, cases: [{ id: 'q', category: 1, expect: ['zz'] }] });
    expect(problems).toContain('没有项目 B 的记忆');
    expect(problems).toContain('第 2 类不到 10 条');
    expect(problems).toContain('q 引用了不存在的 zz');
  });
});

describe('M0 评分', () => {
  const memories = [
    { id: 'm1', text: '汇报写短一点' },
    { id: 'm2', text: '汇报写长一点' },
    { id: 'm3', text: '天气每十分钟拉一次' },
  ];

  it('前 3 条里有期望的算召回，出现禁止的算误召回，只看前 3 条', () => {
    const cases = [
      { id: 'q1', category: 1, expect: ['m1'], forbid: ['m2'] },
      { id: 'q2', category: 1, expect: ['m3'], forbid: [] },
    ];
    const r = score(cases, memories, { q1: ['汇报写短一点'], q2: ['x', 'y', 'z', '天气每十分钟拉一次'] });
    expect(r.recall).toBe(0.5);
    expect(r.falseRecalls).toBe(0);
    expect(r.usableAsIs).toBe(false);
  });

  it('期望为空的查询只数误召回；召回够、零误召回才算直接能用', () => {
    const cases = [
      { id: 'q1', category: 3, expect: ['m1'], forbid: ['m2'] },
      { id: 'q2', category: 5, expect: [], forbid: ['m3'] },
    ];
    expect(score(cases, memories, { q1: ['汇报写短一点'], q2: [] })).toMatchObject({ recall: 1, falseRecalls: 0, usableAsIs: true });
    const bad = score(cases, memories, { q1: ['汇报写短一点', '汇报写长一点'], q2: ['天气每十分钟拉一次'] });
    expect(bad.falseRecalls).toBe(2);
    expect(bad.byCategory[5]).toMatchObject({ expectEmpty: 1, emptyOk: 0 });
    expect(bad.usableAsIs).toBe(false);
  });
});

describe('M0 小工具', () => {
  it('按 UTF-8 字节找删掉的原文', () => {
    const bytes = Buffer.concat([Buffer.from([0, 1]), Buffer.from('记账本的导出按钮', 'utf8'), Buffer.from([2])]);
    expect(containsText(bytes, '导出按钮')).toBe(true);
    expect(containsText(bytes, '导入按钮')).toBe(false);
  });

  it('子进程的环境变量是白名单：只有 Windows 要的几样、清过的 PATH 和给定的目录', () => {
    const source = { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', Path: 'C:\\Python312;C:\\Windows\\system32', PYTHONPATH: 'x', GITHUB_TOKEN: 'y', RUNNER_TEMP: 'z', NUMBER_OF_PROCESSORS: '4' };
    expect(childEnv(source, { TEMP: 'T', TMP: 'T' })).toEqual({ SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', COMSPEC: 'C:\\Windows\\system32\\cmd.exe', NUMBER_OF_PROCESSORS: '4', PATH: 'C:\\Windows\\system32', TEMP: 'T', TMP: 'T' });
  });

  it('PATH 里去掉系统 Python、py 启动器和应用商店别名', () => {
    const path = [
      'C:\\hostedtoolcache\\windows\\Python\\3.12.7\\x64',
      'C:\\Program Files\\nodejs',
      'C:\\Users\\runneradmin\\AppData\\Local\\Microsoft\\WindowsApps',
      'C:\\Miniconda',
      'C:\\Windows\\system32',
    ].join(';');
    expect(cleanPath(path)).toBe('C:\\Program Files\\nodejs;C:\\Windows\\system32');
  });
});

describe('M0 诊断（监督 12-18 M1–M3）', () => {
  const rt = 'D:\\a\\m0-out\\rt-3.12.10';
  const good = { outside: [], executable: `${rt}\\python.exe`, prefix: rt, basePrefix: `${rt}\\`, isolated: 1, userSite: false };

  it('环境判据：sys.path、三个前缀、isolated、用户 site 一样不满足就报', () => {
    expect(envProblems(good, rt)).toEqual([]);
    expect(envProblems({ ...good, executable: 'C:\\Windows\\py.exe' }, rt)).toEqual(['executable 不在分发目录里']);
    expect(envProblems({ ...good, basePrefix: `${rt}-old` }, rt)).toEqual(['basePrefix 不在分发目录里']);
    expect(envProblems({ ...good, outside: ['C:\\x'], isolated: 0, userSite: true }, rt)).toEqual(['分发目录以外的 sys.path 1 条', 'sys.flags.isolated 不是 1', '用户 site-packages 没关']);
  });

  it('环境判据：用户 site 只有明说 true 才算开着（嵌入版里是 None）', () => {
    expect(envProblems({ ...good, userSite: null }, rt)).toEqual([]);
    expect(envProblems({ ...good, userSite: undefined }, rt)).toEqual([]);
    expect(envProblems({ ...good, userSite: true }, rt)).toEqual(['用户 site-packages 没关']);
  });

  it('环境判据：assemble.json 里的相对 dir 先按工作目录解析成绝对路径再比', () => {
    const got = { path: [`${rt}\\python312.zip`, rt, `${rt}\\site-packages`], executable: `${rt}\\python.exe`, prefix: rt, basePrefix: rt, isolated: 1, userSite: null };
    expect(envOf(got, 'm0-out/rt-3.12.10', 'D:\\a', win32.resolve).problems).toEqual([]);
    // 不解析的话（M0 第二次量的毛病）：每一条 sys.path、三个前缀都算在外面
    expect(envProblems({ ...got, outside: got.path }, 'm0-out/rt-3.12.10')).toContain('分发目录以外的 sys.path 3 条');
    expect(envOf(got, 'm0-out/rt-3.12.9', 'D:\\a', win32.resolve).problems).toContain('executable 不在分发目录里');
  });

  it('bridge 对照分三个数：两边都空不算一样', () => {
    expect(bridgeCounts([
      { shim: [], bridge: [] },
      { shim: ['甲'], bridge: ['…甲…'] },
      { shim: ['甲'], bridge: [] },
      { shim: [], bridge: ['乙'] },
    ])).toEqual({ bothEmpty: 1, sameNonEmpty: 1, differ: 2 });
  });

  it('字面查询三种各 5 条，不重复，期望的原文都在同一个空间里', () => {
    const data = json('cases.json');
    const lit = literalQueries(data);
    for (const kind of ['sentence', 'han4', 'english'] as const) {
      const list = lit[kind] as { space: string; query: string; expect: string[] }[];
      expect(list).toHaveLength(5);
      expect(new Set(list.map((q) => `${q.space} ${q.query}`)).size).toBe(5);
      for (const q of list) expect(q.expect.length).toBeGreaterThan(0);
    }
    expect(lit.han4.every((q: { query: string }) => /^\p{Script=Han}{4}$/u.test(q.query))).toBe(true);
    expect(new Set(lit.sentence.map((q: { space: string }) => q.space)).size).toBe(3);
  });

  it('前一半的字和中位数', () => {
    expect(firstHalf('记账本用 SQLite')).toBe('记账本用 S');
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2);
    expect(median([])).toBeNull();
  });
});
