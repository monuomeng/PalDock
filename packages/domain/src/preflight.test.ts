import { describe, expect, it } from 'vitest';
import { parsePorcelainZ, pathCandidates, preflightIssues, preflightLines } from './preflight.js';

const rebuildable = (path: string) => /(?:^|\/)(?:node_modules|dist)$/.test(path);
const refs = (candidates: string[], dirs: string[] = [], texts: string[] = []) => ({ candidates, texts, dirs: new Set(dirs) });
/** 按原文走一遍：候选词、项目里真有的目录、原文。 */
const issuesOf = (entries: { xy: string; path: string }[], text: string, dirs: string[] = []) => preflightIssues(entries, refs(pathCandidates([text]), dirs, [text]), rebuildable);

describe('开工预检（AU-00）', () => {
  it('候选词：去标点和 ./，反斜杠变 /；URL、绝对路径、带 .. 的不算；去重保序', () => {
    expect(
      pathCandidates(['再帮我让 tree.cjs 一直运行，是 ./tools/tree.cjs。', 'tools\\tree.cjs 和 https://example.com/a.js、/etc/hosts、C:/x.txt、../up.txt、tree.cjs']),
    ).toEqual(['tree.cjs', 'tools/tree.cjs']);
    // 点开头的文件和目录保留
    expect(pathCandidates(['改一下 .env.local 和 .github/workflows/ci.yml。'])).toEqual(['.env.local', '.github/workflows/ci.yml']);
  });

  it('git status -z：改名条目后面的原路径跳过', () => {
    expect(parsePorcelainZ('?? tools/tree.cjs\0R  new.md\0old.md\0 M README.md\0!! node_modules/\0')).toEqual([
      { xy: '??', path: 'tools/tree.cjs' },
      { xy: 'R ', path: 'new.md' },
      { xy: ' M', path: 'README.md' },
      { xy: '!!', path: 'node_modules/' },
    ]);
  });

  it('只列提到的：只写文件名也认（tree.cjs 案例）；在没跟踪 / 被忽略的目录里面也认；能重建的产物不问', () => {
    const entries = [
      { xy: '??', path: 'tools/tree.cjs' },
      { xy: ' M', path: 'README.md' },
      { xy: '!!', path: 'node_modules/' },
      { xy: '!!', path: 'private/' },
      { xy: '??', path: 'other.txt' },
    ];
    expect(preflightIssues(entries, refs(['tree.cjs', 'README.md', 'node_modules/left-pad', 'private/key.txt']), rebuildable)).toEqual([
      { path: 'tools/tree.cjs', problem: 'untracked' },
      { path: 'README.md', problem: 'uncommitted' },
      { path: 'private', problem: 'ignored' },
    ]);
    // 没有扩展名的单词不按文件名去匹配（「tools」这种词太常见）
    expect(preflightIssues([{ xy: '??', path: 'a/tools' }], refs(['tools']), rebuildable)).toEqual([]);
    // 提到目录（带 /）：目录里面有问题的文件都算
    expect(preflightIssues([{ xy: '??', path: 'tools/x/a.cjs' }], refs(['tools/x']), rebuildable)).toEqual([{ path: 'tools/x/a.cjs', problem: 'untracked' }]);
  });

  it('目录写法：带结尾斜杠的按目录算；只写目录名的，项目里真有这个目录才算，而且只算未跟踪和被忽略的', () => {
    const entries = [
      { xy: '??', path: 'tools/tree.cjs' },
      { xy: ' M', path: 'tools/old.cjs' },
    ];
    expect(pathCandidates(['运行 tools/ 下面的脚本', 'tools\\ 里'])).toEqual(['tools/']);
    expect(issuesOf(entries, '运行 tools/ 下面的脚本')).toEqual([
      { path: 'tools/tree.cjs', problem: 'untracked' },
      { path: 'tools/old.cjs', problem: 'uncommitted' },
    ]);
    expect(issuesOf(entries, 'tools 目录里的 tree 脚本', ['tools'])).toEqual([{ path: 'tools/tree.cjs', problem: 'untracked' }]);
    // 项目里没有这个目录：只是个普通词
    expect(issuesOf(entries, 'tools 目录里的 tree 脚本')).toEqual([]);
    // 原来能查到的写法保持
    expect(issuesOf(entries, 'node tools/tree.cjs')).toEqual([{ path: 'tools/tree.cjs', problem: 'untracked' }]);
    expect(issuesOf(entries, '跑 tree.cjs')).toEqual([{ path: 'tools/tree.cjs', problem: 'untracked' }]);
  });

  it('中文和带空格的路径按原文找：写了完整路径，或写了至少 4 个字的文件名', () => {
    const entries = [
      { xy: '??', path: '文档/需求.md' },
      { xy: '??', path: 'my notes/plan.txt' },
      { xy: '??', path: '文档/说明.md' },
    ];
    expect(issuesOf(entries, '按 文档/需求.md 实现')).toEqual([{ path: '文档/需求.md', problem: 'untracked' }]);
    expect(issuesOf(entries, '看一下 plan.txt（在 my notes/plan.txt）')).toEqual([{ path: 'my notes/plan.txt', problem: 'untracked' }]);
    // 文件名 4 个字以上才单独认；「说明」这种短词太常见
    expect(issuesOf(entries, '按说明.md 写')).toEqual([{ path: '文档/说明.md', problem: 'untracked' }]);
    expect(issuesOf(entries, '写个说明')).toEqual([]);
  });

  it('说明行写清楚为什么拿不到', () => {
    expect(preflightLines([{ path: 'tools/tree.cjs', problem: 'untracked' }]).join('\n')).toMatch(/独立工作目录（只有已提交的内容）[\s\S]*· tools\/tree\.cjs：没有提交进仓库/);
  });
});
