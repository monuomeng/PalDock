import { describe, expect, it } from 'vitest';
import { SENSITIVE_GIT } from './sensitive-path.js';

describe('SENSITIVE_GIT（第三轮探测：所有 git config 都按 git 凭据问）', () => {
  it('git config 读的写的都算，带全局参数也算', () => {
    for (const c of ['git config --list', 'git config -l', 'git config --get remote.origin.url', 'git -C "D:/p x" config -l', 'git --no-pager config -l', 'cd a && git config user.name x', 'git.exe config -l', 'cat .git/config', 'cat .git-credentials']) {
      expect(SENSITIVE_GIT.test(c), c).toBe(true);
    }
  });
  it('提交说明、搜索词里的 config 字样不算', () => {
    for (const c of ['git commit -m "fix config"', 'git log --grep config', 'git log --grep=config', 'cat config.json', 'git show HEAD:config.ts']) expect(SENSITIVE_GIT.test(c), c).toBe(false);
  });
});
