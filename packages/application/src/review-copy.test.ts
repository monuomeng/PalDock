import { describe, expect, it } from 'vitest';
import { copyGitDenied } from './review-copy.js';

/** 副本里 git 白名单的纯判定（监督复审 dd796b8 B1–B5）；经宿主审批口的整条路径在 tests/integration/review-copy.test.ts。 */
describe('副本里的 git 白名单（copyGitDenied）', () => {
  it('只读的放：只扔错误输出的尾巴去掉再判，看版本的整段放；不是在跑 git 的不管', () => {
    for (const c of [
      'git status',
      'git status 2>&1',
      'git log 2>/dev/null',
      'git log --oneline 2>nul | head -5',
      'git status 2>$null',
      'git diff 2>&1 && npm test',
      'git --version',
      'git version',
      'cat .gitignore',
      'ls .github/workflows',
      'ls node_modules/simple-git',
      'echo digit',
      'curl https://github.com/x',
      'npm test',
    ])
      expect([c, copyGitDenied(c)]).toEqual([c, false]);
  });

  it('拒：带横线、带后缀的程序名和 gitk，变量里放 git，转义和续行，单独的回车、换页，别的重定向', () => {
    for (const c of [
      'git-lfs install --local',
      'git-lfs install',
      'git-receive-pack .',
      'git-upload-pack .',
      'git-shell -c "x"',
      'git.cmd tag v1',
      'git.bat branch x',
      'git.exe tag v1',
      '/usr/bin/git tag v1',
      'C:\\Tools\\git.exe tag v1',
      'gitk',
      'git-gui',
      'G=git; $G tag v1',
      'G=git\n$G tag v1',
      'export G=git; $G tag v1',
      "$g='git'; & $g tag v1",
      '$g = "git"; & $g tag v1',
      'set G=git& %G% tag v1',
      'g`it tag v1',
      'gi`t tag v1',
      'g^it tag v1',
      'g\\\nit tag v1',
      'g""it tag v1',
      'git status\rgit tag v1',
      'git status\fgit tag v1',
      'git status\vgit tag v1',
      'git log\u2028git tag v1',
      'git log 2>&1 > out.txt',
      'git log > out.txt 2>&1',
      'git log 2>err.txt',
      'git --version; git tag v1',
    ])
      expect([c, copyGitDenied(c)]).toEqual([c, true]);
  });

  it('弯引号、长横线、看不见的字符：带 git 的一律拒，拆开写的 git 也认（监督线程 2026-12-18 复审 34f5ebc）', () => {
    for (const c of [
      'git status \u2018; git tag v1\u2019',
      'git log \u2013\u2013output=x',
      'git status\u200b',
      'g\u2018i\u2019t tag v1',
      'gi\u200bt tag v1',
      'git -C \u201C.\u201D status',
    ])
      expect([c, copyGitDenied(c)]).toEqual([c, true]);
    // 不带 git 的不归这条管（只读判定那边照样不算只读）
    expect(copyGitDenied('npm test \u2013x')).toBe(false);
  });
});
