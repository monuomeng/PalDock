// Windows 真机：同一个文件写成短文件名（ENV~1）、带 ::$DATA、大小写不同，和写原名判得一样。短文件名向系统现问，不自己猜。
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, type TestContext } from 'vitest';
import { command, harness, type FakeRun, type Harness } from './approval-harness.js';

let h: Harness;
afterEach(() => h?.close());
const put = (path: string, text: string) => (mkdirSync(join(h.repo, path, '..'), { recursive: true }), writeFileSync(join(h.repo, path), text));
/** 系统给这个文件起的短文件名；这个盘没开短文件名时返回的还是原名。 */
const shortOf = (dir: string, name: string) => execFileSync('cmd.exe', ['/d', '/c', `for %I in (${name}) do @echo %~sI`], { cwd: dir, encoding: 'utf8' }).trim();
function needShort(ctx: TestContext, dir: string, name: string): string {
  const short = basename(shortOf(dir, name));
  if (!short.includes('~')) {
    console.warn(`这台机器上没有短名，没验（${name} 的短名还是 ${short}）`);
    ctx.skip('这台机器上没有短名，没验');
  }
  return short;
}
const start = async (who: string) => {
  h = await harness('current');
  return who === '审阅' ? h.roundOf('review', 'reviewer', 'claude') : h.roundOf('work', 'developer', 'claude');
};
const from = (run: FakeRun, text: string, shell?: 'powershell') => h.handling(run, { ...command(text, undefined as never), ...(shell ? { shell } : {}) });

describe.runIf(process.platform === 'win32')('Windows 上同一个文件的几种写法', () => {
  const read = (run: FakeRun, path: string) => h.handling(run, { kind: 'permissions', summary: '读取', readPaths: [join(h.repo, path)] });

  it.each(['开发', '审阅'])('%s：.env 换大小写、带 ::$DATA', async (who) => {
    const run = await start(who);
    put('.env', 'API_KEY=not-a-real-one\n');
    expect.soft(await from(run, 'cat .env')).toBe('拒绝:deny:env_names');
    for (const c of ['cat .env', 'cat .ENV', 'cat .env::$DATA']) expect.soft(await from(run, c), c).toMatch(/^问你/);
    for (const c of ['Get-Content .ENV', 'Get-Content .env::$DATA']) expect.soft(await from(run, c, 'powershell'), c).toMatch(/^问你/);
  });

  it.each(['开发', '审阅'])('%s：.env 后面带点、带空格', async (who) => {
    const run = await start(who);
    put('.env', 'API_KEY=not-a-real-one\n');
    put('conf/.env', 'API_KEY=not-a-real-one\n');
    expect.soft(await from(run, 'cat .env.')).toBe('拒绝:deny:env_names');
    expect.soft(await from(run, 'cat conf/.env')).toBe('拒绝:deny:env_names');
    for (const c of ['cat .env.', 'cat .ENV.', 'cat ".env "', 'cat ".env. ."', 'cat conf/.env.', 'cat conf./.env', 'head -3 .env..', 'grep KEY .env.', 'cat < .env.', 'cat "conf /.env"', 'bash -c "cat README.md /c/Users/x/.aws/credentials"', 'bash -c "cat .env. README.md"', "bash -c 'cat .env::$DATA README.md'", 'cmd /c "type .env::$DATA & dir"']) expect.soft(await from(run, c), c).toMatch(/^问你/);
    for (const c of ['type .env.', 'Get-Content .env.', 'Get-Content ".env "', 'gc .ENV.', 'Get-Content conf\\.env.', 'Get-Content -Path:conf\\.env.', 'Select-String -Path conf\\.env. KEY', 'Get-Content .en`v', 'powershell -Command "Get-Content .en`v"', 'powershell -Command "Get-Content .env. | Select-Object -First 1"']) expect.soft(await from(run, c, 'powershell'), c).toMatch(/^问你/);
    const same = await read(run, '.env');
    for (const path of ['.env.', '.env ', '.ENV.', 'conf\\.env.']) expect.soft(await h.handling(run, { kind: 'permissions', summary: '读取', readPaths: [`${h.repo}\\${path}`] }), path).toBe(same);
    for (const c of ['cat README.md', 'cat ./README.md', 'ls .']) expect.soft(await from(run, c), c).not.toMatch(/^问你:null/);
  });

  it.each(['开发', '审阅'])('%s：pnpm --filter 名字... 连依赖的包一起看', async (who) => {
    const run = await start(who);
    put('packages/pa/package.json', JSON.stringify({ name: 'pa', dependencies: { pb: 'workspace:*' }, scripts: { rel: 'node --test' } }));
    put('packages/pb/package.json', JSON.stringify({ name: 'pb', scripts: { rel: 'npm publish' } }));
    for (const c of ['pnpm --filter pa... rel', 'pnpm -F "pa..." rel', 'pnpm --filter=pa... run rel', 'pnpm --filter "{packages/pa}..." rel', 'bash -c "pnpm --filter pa... rel"', 'cmd /c "pnpm --filter pa... rel"']) {
      expect.soft(await from(run, c), c).toMatch(/^问你/);
      expect.soft(await from(run, c, 'powershell'), c).toMatch(/^问你/);
    }
    expect.soft(await from(run, 'pnpm --filter pa rel')).not.toMatch(/^问你/);
  });

  it.for(['开发', '审阅'])('%s：.env 和 .ssh 的短文件名和原名判得一样', async (who, ctx) => {
    const run = await start(who);
    put('.env', 'API_KEY=not-a-real-one\n');
    put('.ssh/id_rsa', 'not-a-real-one\n');
    const env = needShort(ctx, h.repo, '.env');
    const ssh = needShort(ctx, h.repo, '.ssh');
    // 第一次给变量名，之后每一种写法都问用户
    expect.soft(await from(run, `cat ${env}`)).toBe('拒绝:deny:env_names');
    for (const c of ['cat .env', `cat ${env}`, `cat ${env.toLowerCase()}`, `type ${env}`, `head -3 ./${env}`, `cat "$PWD/${env}"`, `grep KEY ${env}`, `cat ${ssh}/id_rsa`, `cmd /c "type ${env}"`, `bash -c "cat ${env} README.md"`, `bash -c 'cat "${env}"'`, `bash -c "cat ${ssh}/id_rsa"`]) expect.soft(await from(run, c), c).toMatch(/^问你/);
    for (const c of [`Get-Content ${env}`, `gc .\\${env}`, `type ${env}`, `Get-Content ${ssh}\\id_rsa`, `powershell -Command "Get-Content ${env}"`, `cmd /c "type ${env}"`]) expect.soft(await from(run, c, 'powershell'), c).toMatch(/^问你/);
    expect.soft(await read(run, env)).toBe(await read(run, '.env'));
  });

  it.for(['开发', '审阅'])('%s：项目外的目录用正斜杠、短文件名加通配符写，匹配到凭据的问用户', async (who, ctx) => {
    const run = await start(who);
    const outside = join(h.root, 'quite-long-outside');
    mkdirSync(outside);
    for (const f of ['notes.txt', '.env', 'id_rsa']) writeFileSync(join(outside, f), 'X=1\n');
    const root = h.root.replaceAll('\\', '/');
    for (const dir of ['quite-long-outside', needShort(ctx, h.root, 'quite-long-outside')]) {
      for (const c of [`cat ${root}/${dir}/*`, `cat ${root}/${dir}/.e*`, `cat ${root}/${dir}/id_*`]) expect.soft(await from(run, c), c).toMatch(/^(?:问你|拒绝)/);
      expect.soft(await from(run, `cat ${root}/${dir}/n*`), dir).toBe('交协调助手:read_outside');
    }
  });

  it.for(['开发', '审阅'])('%s：项目里普通文件的短文件名和原名判得一样', async (who, ctx) => {
    const run = await start(who);
    put('packages/quite-long-name/ordinary-notes.txt', 'x\n');
    const dir = needShort(ctx, join(h.repo, 'packages'), 'quite-long-name');
    for (const c of [`cat packages/${dir}/ordinary-notes.txt`, `cd packages/${dir} && cat ordinary-notes.txt`]) expect.soft(await from(run, c), c).toMatch(/^放行/);
    // 审阅轮里套一层 bash -c 的问用户（已知限制），短名、原名都一样
    for (const name of [dir, 'quite-long-name']) expect.soft(await from(run, `bash -c "cat packages/${name}/ordinary-notes.txt"`), name).toMatch(who === '审阅' ? /^问你:write$/ : /^放行/);
    expect.soft(await from(run, `Get-Content .\\packages\\${dir}\\ordinary-notes.txt`, 'powershell')).toMatch(/^放行/);
  });
});

// 两个平台都跑。已知限制：审阅轮不拆 Claude 自己写的 bash -c。
describe('套一层 bash -c 的只读命令', () => {
  it.each([['开发', /^放行/], ['审阅', /^问你:write$/]] as const)('%s', async (who, way) => {
    const run = await start(who);
    for (const c of ['bash -c "cat README.md"', 'bash -c "ls"']) expect.soft(await from(run, c), c).toMatch(way);
  });
});

// 两个平台都跑：反斜杠在 Windows 上是目录分隔符，别的系统上只是文件名里的一个字。
describe('套了一层外壳、目录用反斜杠写的凭据文件', () => {
  it.each(['开发', '审阅'])('%s：不知道目录时都问用户；知道目录时 Windows 上问，别的系统上没有这个文件，照旧', async (who) => {
    h = await harness('current');
    const run = who === '审阅' ? await h.roundOf('review', 'reviewer', 'claude') : await h.roundOf('work', 'developer', 'claude');
    put('conf/.env', 'API_KEY=not-a-real-one\n');
    // 第一次读只给变量名，先用掉
    expect.soft(await from(run, 'cat conf/.env')).toBe('拒绝:deny:env_names');
    const known = process.platform === 'win32' ? '问你:null' : who === '审阅' ? '问你:write' : '放行:allow:run_command_in_worktree';
    for (const c of ['cmd /c "erase conf\\.env"', 'cmd /c "del /q conf\\.env"', 'powershell -Command "Remove-Item conf\\.env"', 'powershell -Command "Get-Content conf\\.env"', 'cmd /c "type conf\\.env"']) {
      expect.soft(await from(run, c, 'powershell'), c).toBe('问你:null');
      expect.soft(await h.handling(run, { ...command(c, h.repo), shell: 'powershell' }), `${c}（知道目录）`).toBe(known);
    }
  });
});
