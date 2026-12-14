import { describe, expect, it } from 'vitest';
import { delegableShape } from './delegable-shape.js';

// 决定 83 的第一层（监督线程 2026-12-14 审 d530c88）：只交认得的形状
describe('delegableShape：只读的段加 node / python 跑脚本', () => {
  it('认得的形状：内联脚本、脚本文件、前面 cd 或只读命令、管道、2>&1', () => {
    const cases: Array<[string, string[]]> = [
      [`node -e "console.log(require('fs').readdirSync('.').length)"`, ['inline']],
      [`cat data/orders.csv | node -e 'let s="";process.stdin.on("data",(d)=>s+=d)' | head -20`, ['readonly', 'inline', 'readonly']],
      [`cd sub && python3 -c "print(1)" 2>&1`, ['cd', 'inline']],
      ['node scripts/check.js --dry-run', ['script']],
      [`cd "D:/w/shopdemo-1" && node -p '1 + 1'`, ['cd', 'inline']],
      [`py -c 'import json; print(json.dumps({"a": "$x"}))'`, ['inline']],
      ['python tools/sum.py data/orders.csv --month=2026-11', ['script']],
      [`node --eval "console.log(1 >= 0)"; echo done`, ['inline', 'readonly']],
      ["node --eval 'console.log(1)'", ['inline']],
      ['python3 -c "print(1)" 2>&1', ['inline']],
      ['node ./scripts/x.js', ['script']],
    ];
    for (const [command, kinds] of cases) expect(delegableShape(command)?.map((s) => s.kind), command).toEqual(kinds);
    expect(delegableShape('cd sub && node scripts/x.js')).toEqual([{ kind: 'cd', dir: 'sub' }, { kind: 'script', path: 'scripts/x.js' }]);
  });

  it('不交：别的程序、变量展开、重定向到文件、后台、没有解释器那一段', () => {
    const commands = [
      'npm publish', 'npm version patch', 'make install', 'npm run build', 'npm start', './x.sh', 'bash x.sh', 'cmd /c x.bat', 'powershell -File x.ps1',
      '$X', '& $x', 'node -e "$CODE"', 'bash -c "$X"', 'explorer .', 'code .', 'notepad a', 'clip < a', 'Set-Clipboard x', 'python -m venv v', 'ls | xargs touch',
      "[IO.File]::WriteAllText('a','b')", "[System.IO.File]::Delete('a')", 'cat README.md', 'ls && echo hi',
      'node -e "1" &', 'node -e "1" > out.txt', 'node -e "1" >&2', 'node x.js > o', 'node -e "1" 2>&1 > f', 'node $F', 'node x.js $ARG', 'node "x.js"', 'node -e 1',
      'node -e "`whoami`"', 'node -e "a\\$b"', 'node /etc/x.js', 'node -r x -e "1"', 'node --require x.js', 'tsc -p .', 'deno run x.ts', 'node x.js *.csv',
      // 监督线程 2026-12-14 第三批：node 把 -e 后面的参数当自己的选项（实测 -r 真的预加载、--inspect-brk 真的开端口），内联脚本后面不许再有参数
      "node -e '1' -r ./pre.js", "node -e '1' --require ./pre.js", "node -e '1' --import ./x.js", "node -e '1' --experimental-loader ./x.js",
      "node -e '1' --inspect=0.0.0.0:9229", "node -e '1' --inspect-brk=127.0.0.1:0", "node -e '1' --env-file=.env", "node -e '1' --watch", "python3 -c 'print(1)' x",
      'node x.js @x', 'node node_modules/.bin/tsc --build', 'node node_modules/x/cli.js', 'node .bin/x.js', 'python .venv/bin/x.py', 'node scripts/.git/x.js', 'node .x.js',
      'cd -', 'cd ~/x && node -e "1"', 'cd $HOME && node -e "1"', 'node -e "1" &&', 'node -e "1";; ls', 'node -e "1', "python -c 'x",
    ];
    for (const c of commands) expect(delegableShape(c), c).toBeNull();
  });
});
