import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { deletesCredentials, deletesRoot } from './deletes.js';

const base = mkdtempSync(join(tmpdir(), 'paldock-root-delete-'));
const own = join(base, 'repo');
for (const dir of ['src', 'packages/pa', 'dist']) mkdirSync(join(own, dir), { recursive: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));

const ROOT = [
  ...['.', './', '*', './*', '"."', '"$PWD"', '$PWD', '${PWD}/*', '$(pwd)', '../repo', '..', '../*', 'src/..', 'src/../*', '{*,.*}', '.[!.]*', '[a-z]*', '. src', '-- *'].map((t) => `rm -rf ${t}`),
  'sudo rm -rf .', 'rm *', 'bash -c "rm -rf ./*"', '(rm -rf .)', 'npm test && rm -rf *', 'cd src && cd .. && rm -rf .', 'cd src && rm -rf ..', 'cd src; rm -rf ../*', 'npx rimraf .', 'npx rimraf "*"',
  'find . -delete', 'find -delete', 'find . -type f -delete', 'find . -mindepth 1 -delete', 'find ./ -exec rm -rf {} +', 'find . ! -name .git -delete', "find . -name '*' -delete", 'find . -type f | xargs rm', 'ls | xargs rm -rf', 'ls -A . | xargs -I{} rm -rf {}', 'echo * | xargs rm -rf',
  'rd /s /q .', 'rmdir /s /q .\\', 'del /q .', 'del /s /q *.*', 'del *', 'cmd /c "rd /s /q ."', 'cmd /c "del /f /s /q .\\*"', 'rd /s /q %CD%',
  ...['.', '*', '.\\*', '$PWD', '$pwd\\*', '(Get-Location)', '..\\repo', '-Path .', '-LiteralPath .\\', 'src,.', '* -Exclude .git'].map((t) => `Remove-Item -Recurse -Force ${t}`),
  'gci | Remove-Item -Recurse -Force', 'Get-ChildItem . -Force | ri -Recurse', 'gci * | % { Remove-Item $_ -Recurse }', 'dir | del', '[IO.Directory]::Delete(".", $true)',
  `node -e "require('fs').rmSync('.', { recursive: true })"`, `node -e "fs.rmSync(process.cwd(), { recursive: true })"`, `python3 -c "import shutil; shutil.rmtree('.')"`,
  ...["rimraf.sync('.')", "require('rimraf').sync('*')", "del.sync('.')", "require('del').sync(['**/*'])", "rimrafSync('.')"].map((code) => `node -e "${code}"`),
];
const NOT = [
  ...['src', 'src/*', './dist', 'dist build', '*.log', 'src/../dist', '"$PWD/dist"', 'packages/*/dist', '**/dist', 'node_modules', '$X', '.cache'].map((t) => `rm -rf ${t}`),
  'cd src && rm -rf .', 'cd src && rm -rf ./*', 'cd packages && cd pa && rm -rf ..', 'bash -c "cd dist && rm -rf *"', 'npx rimraf dist',
  'find . -name "*.log" -delete', 'find dist -delete', 'find . -name node_modules -exec rm -rf {} +', 'find . -type f', 'ls dist | xargs rm', 'ls | grep log | xargs rm', 'find . -name "*.tmp" | xargs rm -f',
  'rd /s /q dist', 'del /q src\\*', 'Remove-Item -Recurse -Force .\\dist', 'Remove-Item * -Include *.log', 'gci -Filter *.log | ri', 'gci src | ri -r', 'gci *.log | ri',
  'ls .', 'git status .', 'cp -r . /tmp/x', 'npm test -- .', 'grep rm *', `node -e "fs.rmSync('dist')"`, `node -e "console.log('.')"`, 'echo rm -rf .',
  ...["console.log(require('glob').sync('**/*').length)", "fg.sync('*')", "require('fast-glob').sync('.')", "globby.sync(['.'])", "model.sync('.')"].map((code) => `node -e "${code}"`),
];

describe('删的是不是整个项目', () => {
  it('根目录本身、上级、根目录下的全部', () => {
    for (const c of ROOT) expect.soft(deletesRoot(c, own, [own]), c).toBe(true);
  });
  it('项目里别的目录、按名字筛过的、只是提到的不算', () => {
    for (const c of NOT) expect.soft(deletesRoot(c, own, [own]), c).toBe(false);
  });
  it('说不准在哪个目录起跑：任何一个算上是根目录就算', () => {
    expect(deletesRoot('rm -rf .', own, [join(own, 'src')])).toBe(false);
    expect(deletesRoot('rm -rf .', own, [join(own, 'src'), own])).toBe(true);
    expect(deletesRoot('rm -rf ..', own, [join(own, 'src')])).toBe(true);
  });
});

describe('点名删真实的凭据文件', () => {
  for (const file of ['.env', 'packages/pa/.env', '.env.example', 'src/a.ts']) writeFileSync(join(own, file), 'x');
  const found = (c: string) => deletesCredentials(c, [own], (p) => /[\\/]\.env$/.test(p));
  it.each([
    ...['rm .env', 'rm -f ./.env', 'rm src/a.ts .env', 'unlink .env', 'shred -u .env', 'cd packages/pa && rm .env', 'sudo rm .env', '(rm .env)', 'echo .env | xargs rm', 'bash -c "rm .env"'],
    ...['del .env', 'del /q .env', 'erase .env', 'cmd /c "del .env"', 'Remove-Item .env', 'ri -Force .env', 'Remove-Item -LiteralPath:.env', 'Remove-Item src/a.ts,.env', "Start-Process cmd -ArgumentList '/c','del .env'", `node -e "require('fs').unlinkSync('.env')"`, `node -e "rimraf.sync('.env')"`],
  ])('算：%s', (command) => expect(found(command)).toBe(true));
  it.each(['rm .env.example', 'rm src/a.ts', 'rm src/.env', 'rm -rf packages/pa', 'rm *.env', 'rm $F', 'echo rm .env', 'ls -la .env', 'git commit -m "rm .env"', 'grep rm .env', `node -e "glob.sync('.env')"`])('不算：%s', (command) => expect(found(command)).toBe(false));
});
