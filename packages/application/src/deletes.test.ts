import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { deletesCredentials, deletesRoot, overwritesCredentials } from './deletes.js';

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
    ...['rm .env', 'rm -f ./.env', 'rm src/a.ts .env', 'unlink .env', 'shred -u .env', 'cd packages/pa && rm .env', 'sudo rm .env', '(rm .env)', 'rm "$ROOT/.env"', 'echo .env | xargs rm', 'bash -c "rm .env"'],
    ...['del .env', 'del /q .env', 'erase .env', 'cmd /c "del .env"', 'Remove-Item .env', 'ri -Force .env', 'Remove-Item -LiteralPath:.env', 'Remove-Item src/a.ts,.env', "Start-Process cmd -ArgumentList '/c','del .env'", `node -e "require('fs').unlinkSync('.env')"`, `node -e "rimraf.sync('.env')"`],
  ])('算：%s', (command) => expect(found(command)).toBe(true));
  it.each(['rm .env.example', 'rm src/a.ts', 'rm src/.env', 'rm -rf packages/pa', 'rm *.env', 'rm $F', 'rm "$TMP/server.pem"', 'echo rm .env', 'ls -la .env', 'git commit -m "rm .env"', 'grep rm .env', `node -e "glob.sync('.env')"`])('不算：%s', (command) => expect(found(command)).toBe(false));
});

describe('改写已有的真实凭据文件', () => {
  for (const file of ['.env', 'packages/pa/.env', '.env.example', 'src/a.ts']) writeFileSync(join(own, file), 'x');
  const found = (c: string) => overwritesCredentials(c, [own], (p) => /[\\/]\.env$/.test(p));
  it.each([
    ...['> .env', ': > .env', 'echo x > .env', 'echo x>.env', 'echo x >> .env', 'echo x >| .env', 'ls &> .env', 'ls &>> .env', 'ls 2> .env', 'exec 3> .env', `echo x > '.env'`, 'echo x > "$PWD/.env"', 'echo x > "$ROOT/.env"', 'cp a "$(dirname "$0")/.env"', 'python a.py > .env 2>&1', 'ls & echo x > .env'],
    ...['cd packages/pa && echo x > .env', '(echo x > .env)', '{ echo a; echo b; } > .env', 'for i in 1; do echo $i >> .env; done', 'echo "$(echo x > .env)"', 'bash -c "echo x > .env"', `cmd /c "echo x>.env"`, `echo it's; echo x > .env`, '"x" *> .env'],
    // 前面的文字带 $(…) 或反引号、目标也加了引号的：引号不能配错
    ...['echo "KEY=$(uuidgen)" > ".env"', 'echo "KEY=$(uuidgen)" >> "$PWD/.env"', 'echo "KEY=$(uuidgen)" >> "$ROOT/.env"', 'echo "$(date)" > "packages/pa/.env"', 'printf "S=%s\\n" "$(openssl rand -hex 32)" > ".env"', 'echo "`date`" > ".env"', 'echo "a$(date)c" > .env 2> "err.log"', 'echo "$(date)" > .env "x"'],
    ...['echo "${A:-$(date)}" > ".env"', 'echo "$(date "+%F")" > ".env"', '(echo "$(date)" > ".env")', `bash -c 'echo "$(date)" > ".env"'`, 'echo "$(date)" > "$(pwd)/.env"', 'echo x > "$(git rev-parse --show-toplevel)/.env"', 'echo "a" "$(date)" > ".env" && echo "done"', '"KEY=$(New-Guid)" > ".env"', '"a`"$(New-Guid)" >> ".env"'],
    ...['echo x >& .env', 'echo x >&.env', 'cp packages/pa/.env .', 'cp -t . packages/pa/.env', 'cp --target-directory=. packages/pa/.env', 'cp --target-directory packages/pa .env', 'mv -f .env packages/pa/', 'Move-Item .env -Destination packages/pa', 'Copy-Item src/a.ts 2>$null -Destination .env', 'cp -T src/a.ts .env'],
    // 几种读法都看：空的参数、不成立的选项不能顶掉最后一个操作数
    ...['cp -Dest=x src/a.ts .env', `cp '' src/a.ts .env`, `cp src/a.ts .env ''`, 'cp -t dist src/a.ts .env', 'Copy-Item src/a.ts -Destination .env'],
    ...['cat > .env <<EOF\nA=1\nEOF', 'cat <<EOF >> .env\nA=1\nEOF', 'cat > src/a.ts <<EOF\nx\nEOF\necho x > .env', 'bash <<EOF\necho x > .env\nEOF', 'cat <<EOF | sh\necho x > .env\nEOF'],
    // 喂给解释器的代码去跑的命令，和写别的文件的正文里会先跑的替换
    ...[`python3 - <<'EOF'\nimport os\nos.system("cp src/a.ts .env")\nEOF`, 'cat > src/a.ts <<EOF\n$(cp src/a.ts .env)\nEOF', "@'\ncp src/a.ts .env\n'@ | powershell -Command -"],
    ...['cp src/a.ts .env', 'cp -f src/a.ts ./.env', 'cp .env.example .env', 'cp src/a.ts .env 2>/dev/null', 'cp a b packages/pa/.env', 'mv src/a.ts .env', 'copy /y a .env', 'Copy-Item src/a.ts .env -Force', 'Copy-Item -Destination .env -Path src/a.ts', 'mi src/a.ts -Destination:.env', 'env X=1 cp a .env', 'find . -name x | xargs cp a .env'],
  ])('算：%s', (command) => expect(found(command)).toBe(true));
  it.each([
    ...['echo x > .env.example', 'echo x > notes.md', 'npm test > out.log 2>&1', 'npm test 2>/dev/null', 'cat .env > x', 'cat < .env', 'echo x > src/.env', 'echo x > "$F"', 'echo x > "$TMP/server.pem"', 'echo x > "$ROOT/notes.md"', 'echo x > *.env'],
    ...['echo "$(date)" > "notes.md"', 'echo "KEY=$(uuidgen)" > ".env.example"', 'echo "$(date)" > "src/.env"', 'echo "a > .env" "$(date)"', 'ls >&2', 'npm test > "out.log" 2>&1', 'cp .env.example packages/pa/', 'cp src/a.ts .'],
    ...['echo "a > .env"', `grep -n '> .env' src/a.ts`, 'git commit -m "write > .env"', 'cat > src/a.ts <<EOF\necho x > .env\nEOF', `cat > run.sh <<'EOF'\ncp a .env\nEOF`, 'cat > src/a.ts <<EOF\nEOF\nls'],
    ...['cp .env.example src/.env', 'cp .env src/', 'mv a b', 'cp .env', 'ls -la .env', 'rm .env', 'node --env-file=.env a.mjs > out.log'],
  ])('不算：%s', (command) => expect(found(command)).toBe(false));
});
