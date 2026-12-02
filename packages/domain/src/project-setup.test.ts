import { describe, expect, it } from 'vitest';
import { FIRST_COMMIT_MESSAGE, MANY_FILES, projectNameProblem, secretsToCommit, setupSteps, suggestedIgnore } from './project-setup.js';

describe('添加项目的规则（AU-16）', () => {
  it('建议的忽略规则：按第一层有什么加依赖和构建产物；总有 .env、*.log；已有 .gitignore 时只补真有又没挡的密钥规则', () => {
    expect(suggestedIgnore(['package.json'], null)).toEqual(['node_modules/', 'dist/', '.env', '.env.*', '*.log', '.DS_Store', 'Thumbs.db']);
    expect(suggestedIgnore(['Cargo.toml', 'pom.xml'], null).filter((r) => r === 'target/')).toHaveLength(1);
    expect(suggestedIgnore(['main.py'], null)).toContain('__pycache__/');
    expect(suggestedIgnore(['.gitignore', '.env', '.env.local'], 'dist/\n')).toEqual(['.env', '.env.*']);
    expect(suggestedIgnore(['.gitignore', '.env'], '.env\r\n')).toEqual([]);
    expect(suggestedIgnore(['.gitignore', 'a.txt'], '')).toEqual([]);
  });

  it('要做的事：普通文件夹先初始化；新建或补 .gitignore 说法不同；文件多时提醒；没配提交人时说用 PalDock 署名；密钥文件点名', () => {
    const base = { ignore: [], hasGitignore: false, secrets: [], fileCount: 3, hasIdentity: true };
    expect(setupSteps({ ...base, state: 'folder' })).toEqual(['在这个文件夹里初始化 git（建一个 .git 子文件夹，别的文件不动）', `把现有的 3 个文件做第一次提交，说明写「${FIRST_COMMIT_MESSAGE}」`]);
    expect(setupSteps({ ...base, state: 'no_commit' }).some((s) => s.includes('初始化 git'))).toBe(false);
    expect(setupSteps({ ...base, state: 'folder', ignore: ['.env'] })[1]).toBe('新建 .gitignore，先不纳入：.env');
    expect(setupSteps({ ...base, state: 'folder', ignore: ['.env'], hasGitignore: true })[1]).toContain('在已有的 .gitignore 末尾补上');
    expect(setupSteps({ ...base, state: 'folder', fileCount: MANY_FILES }).join()).toContain('请确认这是项目文件夹');
    expect(setupSteps({ ...base, state: 'folder', fileCount: 0 }).join()).toContain('文件夹现在是空的');
    expect(setupSteps({ ...base, state: 'folder', hasIdentity: false }).at(-1)).toContain('用「PalDock」署名');
    expect(setupSteps({ ...base, state: 'folder', secrets: ['id_rsa', 'a.pem'] }).join()).toContain('会一起提交进去：id_rsa、a.pem');
  });

  it('密钥文件：按敏感文件名判断，被整名、/整名、*.后缀、前缀* 规则挡住的不算', () => {
    const top = ['id_ed25519', 'server.pem', 'tls.key', '.env.local', 'README.md'];
    expect(secretsToCommit(top, [])).toEqual(['id_ed25519', 'server.pem', 'tls.key', '.env.local']);
    expect(secretsToCommit(top, ['/id_ed25519', '*.pem', '.env.*', 'tls.key'])).toEqual([]);
    expect(secretsToCommit(top, ['keys/*.pem', '# *.key'])).toEqual(['id_ed25519', 'server.pem', 'tls.key', '.env.local']);
  });

  it('项目名字：去掉首尾空格后不能空、太长、带路径符号、只有点、以点或空格结尾、是 Windows 保留名、叫 .git 或以 - 开头', () => {
    expect(projectNameProblem(' 贪吃蛇 ')).toBeNull();
    expect(projectNameProblem('my-app.v2')).toBeNull();
    expect(projectNameProblem('   ')).toMatch(/起个名字/);
    expect(projectNameProblem('x'.repeat(81))).toMatch(/太长/);
    for (const n of ['a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a|b', 'a\u0001b']) expect(projectNameProblem(n)).toMatch(/不能有/);
    for (const n of ['..', 'app.']) expect(projectNameProblem(n)).toMatch(/只有点/);
    for (const n of ['CON', 'nul.txt', 'com1', 'LPT9']) expect(projectNameProblem(n)).toMatch(/保留的设备名/);
    for (const n of ['.git', '.GIT', '-rf']) expect(projectNameProblem(n)).toMatch(/不能以「-」开头/);
  });
});
