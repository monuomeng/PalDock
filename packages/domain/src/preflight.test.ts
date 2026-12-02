import { describe, expect, it } from 'vitest';
import { parsePorcelainZ, pathCandidates, preflightIssues, preflightLines } from './preflight.js';

const rebuildable = (path: string) => /(?:^|\/)(?:node_modules|dist)$/.test(path);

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
    expect(preflightIssues(entries, ['tree.cjs', 'README.md', 'node_modules/left-pad', 'private/key.txt'], rebuildable)).toEqual([
      { path: 'tools/tree.cjs', problem: 'untracked' },
      { path: 'README.md', problem: 'uncommitted' },
      { path: 'private', problem: 'ignored' },
    ]);
    // 没有扩展名的单词不按文件名去匹配（「tools」这种词太常见）
    expect(preflightIssues([{ xy: '??', path: 'a/tools' }], ['tools'], rebuildable)).toEqual([]);
    // 提到目录（带 /）：目录里面有问题的文件都算
    expect(preflightIssues([{ xy: '??', path: 'tools/x/a.cjs' }], ['tools/x'], rebuildable)).toEqual([{ path: 'tools/x/a.cjs', problem: 'untracked' }]);
  });

  it('说明行写清楚为什么拿不到', () => {
    expect(preflightLines([{ path: 'tools/tree.cjs', problem: 'untracked' }]).join('\n')).toMatch(/独立工作树（只有已提交的内容）[\s\S]*· tools\/tree\.cjs：没有提交进仓库/);
  });
});
