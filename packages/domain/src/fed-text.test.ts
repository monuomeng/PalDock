import { describe, expect, it } from 'vitest';
import { fedText } from './fed-text.js';
import { programsOf, remoteChangeOf } from './remote-change.js';

const JS = "require('child_process').execSync('npm publish')";
const PY = "import os\nos.system('npm publish')";
const of = (command: string) => fedText(command, programsOf);

const FED = [
  ...['<<EOF', "<<'EOF'", '<<"EOF"', '<<-EOF', '<<\\EOF', "<< 'EOF'"].flatMap((op) => [`node ${op}\n${JS}\nEOF`, `python3 - ${op}\n${PY}\nEOF`]),
  `python3 - <<-EOF\n\t${PY.replace('\n', '\n\t')}\n\tEOF`,
  `python3 - <<'EOF' | tail -5\n${PY}\nEOF`, `<<'EOF' python3 -\n${PY}\nEOF`, `timeout 60 python3 -u - <<'EOF' > out.txt\n${PY}\nEOF`, `python3 -X utf8 <<'EOF'\n${PY}\nEOF`, `npx tsx <<'EOF'\n${JS}\nEOF`,
  `uv run python - <<'EOF'\n${PY}\nEOF`, `.venv/bin/python - <<'EOF'\n${PY}\nEOF`, `deno run -A - <<'EOF'\nnew Deno.Command('npm', { args: ['publish'] }).spawn()\nEOF`, `(python3 - <<'EOF'\n${PY}\nEOF\n)`, `X=$(python3 - <<'EOF'\n${PY}\nEOF\n)`,
  `bash -c "python3 - <<'EOF'\n${PY}\nEOF"`, `bash <<'EOF'\npython3 - <<'PY'\n${PY}\nPY\nEOF`, `cat <<'A' > n.md; python3 - <<'B'\nx\nA\n${PY}\nB`, `python3 - <<'EOF'\n# it's fine\n${PY}\nEOF`, `python3 - <<'EOF'\n${PY}`, `python3 - <<'EOF'\r\n${PY}\r\nEOF`,
  `cat <<'EOF' | node\n${JS}\nEOF`, `cat <<'EOF' |\n${JS}\nEOF\nnode`, `CODE=$(cat <<'EOF'\n${JS}\nEOF\n); node -e "$CODE"`, `node -e "$(cat <<'EOF'\n${JS}\nEOF\n)"`,
  `node <<< "${JS}"`, `python3 <<<"import os; os.system('npm publish')"`, `echo "${JS}" | node`, `echo "${JS}" | node -`, `printf 'import os\\nos.system("npm publish")\\n' | python3`,
  `@'\n${JS}\n'@ | node -`, `@"\n${JS}\n"@ | node`, `$c = @'\n${JS}\n'@\n$c | node -`, `node -e @'\n${JS}\n'@`, `python -c @'\n${PY}\n'@`, `Write-Output "${JS}" | node`,
  `ruby <<'EOF'\nputs \`npm publish\`\nEOF`, `perl <<'EOF'\nsystem('npm publish');\nEOF`, `php <<'EOF'\n<?php system('npm publish');\nEOF`,
  // 定界词没加引号：里面的替换先跑
  "cat <<EOF > notes.md\n'$(npm publish)'\nEOF",
];
const NOT = [
  "cat <<'EOF' > notes.md\n发版要 npm publish\nEOF", "git commit -F - <<EOF\nfix: npm publish 的说明\nEOF", "python3 - <<EOF\nprint('npm publish')\nEOF", "cat > a.py <<'EOF'\nimport os\nos.system('npm publish')\nEOF",
  "python3 - <<'EOF'\ntext = open('a.md').read().replace('npm publish', 'pnpm publish')\nopen('a.md', 'w').write(text)\nEOF", "python3 - <<'EOF'\nopen('a.md', 'w').write('运行 `npm publish`')\nEOF",
  "node <<'EOF'\nrequire('fs').writeFileSync('a.md', 'npm publish')\nEOF", "node - <<'EOF'\nrequire('child_process').execSync('npm test')\nEOF", "python3 src/x.py <<< 'npm publish'", "echo 'npm publish' | grep npm", "echo 'npm publish' | python3 -c 'import sys; print(sys.stdin.read())'",
  "echo '{}' | python3 -m json.tool", "@'\nnpm publish 说明\n'@ | Set-Content notes.md", "patch -p1 <<'EOF'\n+npm publish\nEOF", "cat <<'EOF' > notes.md\n'$(npm publish)'\nEOF",
];

/** 能起别的程序、能现造代码的写法：代码里有一处，字符串就当命令看；一处都没有的只是文字。 */
const STARTERS: [program: string, line: string][] = [
  ...['from os import execvp', 'subprocess.run(x)', 'import subprocess', 'os.system(x)', 'os.popen(x)', 'os.fork()', 'import pty', 'os.startfile(x)', 'eval(x)', '__import__(x)', 'import importlib', 'getattr(os, x)', 'IMPORT SUBPROCESS'].map((l): [string, string] => ['python3', l]),
  ...['cp.execFile(x)', 'cp.spawn(x)', "require('child_process')", 'new Function(x)()', 'await import(x)', 'Bun.$', "import { $ } from 'zx'", '$`ls`', "require('execa')", "require('shelljs')", 'Deno.run(x)', 'new Deno.Command(x)'].map((l): [string, string] => ['node', l]),
  ...["require 'open3'", '%x(ls)', '`ls`'].map((l): [string, string] => ['ruby', l]), ...['qx(ls)', '`ls`'].map((l): [string, string] => ['perl', l]), ...['shell_exec($x);', 'proc_open($x);', 'passthru($x);', 'pcntl_exec($x);', '`ls`;'].map((l): [string, string] => ['php', l]),
];
const DOCS = "x = 'npm publish'";

describe('喂给解释器的正文', () => {
  it.each(FED)('正文里去发布的认得出：%j', (command) => expect(remoteChangeOf(command)?.kind).toBe('publish'));
  it.each(NOT)('只是文字、喂给别的程序的不算：%j', (command) => expect(remoteChangeOf(command)).toBeNull());

  it.each(STARTERS)('%s 的代码里有 %s：字符串当命令看，没有就不看', (program, line) => {
    expect(remoteChangeOf(`${program} <<'EOF'\n${line}\n${DOCS}\nEOF`)?.kind).toBe('publish');
    expect(remoteChangeOf(`${program} <<'EOF'\n${DOCS}\nEOF`)).toBeNull();
  });

  it('改文档、改 package.json 的不算，加一行 import subprocess 就算', () => {
    for (const edit of ["p.write_text(p.read_text().replace('npm publish', 'pnpm publish'))", "d['scripts']['release'] = 'npm publish --access public'\njson.dump(d, f)", "f.write('运行 `npm publish`')", 'list(map(function, [1]))\ny = "npm publish"']) {
      expect.soft(remoteChangeOf(`python3 - <<'EOF'\n${edit}\nEOF`), edit).toBeNull();
      expect.soft(remoteChangeOf(`python3 - <<'EOF'\nimport subprocess\n${edit}\nEOF`)?.kind, edit).toBe('publish');
    }
    expect(remoteChangeOf("node <<'EOF'\nfs.writeFileSync('a.md', `运行 'npm publish'`.trim(function () {}))\nEOF")).toBeNull();
  });

  it('取出来的是正文，跳过整行的注释；读脚本文件的、只看版本的没有', () => {
    expect(of("python3 - <<'EOF'\n# x\nprint(1)\nEOF\nls")).toEqual([{ kind: 'code', text: '\nprint(1)', runs: false }]);
    expect(of("iex @'\nls\n'@")).toEqual([{ kind: 'shell', text: 'ls' }]);
    for (const c of ["node a.js <<'EOF'\nx\nEOF", "node -r dotenv/config a.js <<'EOF'\nx\nEOF", "python3 -m json.tool <<'EOF'\n{}\nEOF", 'node --version', "node --test <<'EOF'\nx\nEOF"]) expect.soft(of(c), c).toEqual([]);
  });

  it('很长、又没有结尾的正文也很快', () => {
    const started = performance.now();
    remoteChangeOf(`python3 - <<'EOF'\n${"x = '1' << n | 3\n".repeat(2000)}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
