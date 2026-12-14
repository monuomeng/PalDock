import { describe, expect, it } from 'vitest';
import { readonlyDelegateBlock } from './command-policy.js';
import { delegableShape } from './delegable-shape.js';
import { awkProgramBlocked, jqFilterBlocked, maskLiterals, sedScriptAllowed } from './text-tools.js';

// 决定 84（Willem 2026-12-14 09:14Z「放宽写法并加一句提示」，评估开关后面）：只读角色核对数字的文本工具管道也能交协调助手判
const ctx = { worktree: '/w/own', cwd: '/w/own', isInside: (root: string, p: string) => p.replace(/\\/g, '/').toLowerCase().startsWith(root.toLowerCase()) };
/** 两层合起来：认得的形状、第二层（带上认出的字面量）也放过，才交。 */
const delegable = (command: string) => {
  const steps = delegableShape(command);
  return !!steps && readonlyDelegateBlock(command, ctx, steps) === null;
};

/** 探针 6 审阅助手那条命令的同类写法（第二段的程序是监督线程按报告里省略的部分补的；报告原文见 tests/integration/probe-commands.ts）。 */
const PROBE6 = (dir: string) =>
  `cd "${dir}" && cat data/orders.csv | awk -F, 'NR>1{print $5}' | cut -c1-7 | sort | uniq -c; awk -F, 'NR>1 && $5 ~ /^2026-11/ {s[$2]+=$4} END{for(k in s) print k, s[k]}' data/orders.csv; awk -F, 'NR>1{print $4}' data/orders.csv | sort | uniq -c`;

describe('决定 84：文本工具（第一层的形状 + 程序正文 + 第二层）', () => {
  it('探针 6 那条命令能交；各段认成 cd、只读、文本工具，文件操作数列出来给调用方核对', () => {
    const steps = delegableShape(PROBE6('/w/own'))!;
    expect(steps.map((s) => (s.kind === 'text' ? `${s.tool}:${s.files.join(',')}` : s.kind))).toEqual(['cd', 'readonly', 'awk:', 'cut:', 'sort:', 'uniq:', 'awk:data/orders.csv', 'awk:data/orders.csv', 'sort:', 'uniq:']);
    expect(delegable(PROBE6('/w/own'))).toBe(true);
    // 不带上认出的字面量时，第二层把 awk 的 ~ 和 /正则/ 当成家目录、绝对路径
    expect(readonlyDelegateBlock(PROBE6('/w/own'), ctx)).toBe('outside');
  });

  it('能交：每个工具几种常见写法，和 node -e、只读段、cd 混在一起', () => {
    for (const c of [
      `awk -F, '$4 > 100 {n++} END {print n}' data/orders.csv`,
      `awk -F',' -v m=2026-11 '$5 ~ m {n++} END {print n}' data/orders.csv`,
      `cat data/x.csv | awk '{print $1}' | sort | uniq -c | sort -nr | head -10`,
      `cut -d, -f2,4 data/orders.csv | sort -t, -k2,2n | head -5`,
      'cut -c1-7 data/orders.csv',
      'sort -nr data/a.txt',
      'sort -u -k1,1 data/a.txt | uniq -c',
      'uniq -c data/a.txt',
      'cat a.txt | uniq -d',
      `grep -c '^2026-11' data/orders.csv`,
      `grep -n -e 'foo' -e bar src/a.js`,
      'cat a.txt | grep -v x',
      `grep -A2 'x' a.txt`,
      `cat a.txt | tr -d '\\r'`,
      'cat a.txt | tr a-z A-Z',
      `sed -n '1,5p' data/orders.csv`,
      `sed -n '/^2026/p;$=' a.txt`,
      `sed 's/,/ /g' a.txt | head`,
      `sed -E 's|a+|b|2' a.txt`,
      `jq -r '.items[].id' data/x.json`,
      `jq --arg n x '.[] | select(.name == $n)' data/x.json`,
      'jq . data/x.json',
      `node -e 'console.log(1)' | sort`,
      `cd sub && awk '{n++} END {print n}' a.txt; node -e "console.log(2)"`,
    ])
      expect(delegable(c), c).toBe(true);
  });

  it('不交：危险的程序正文、不在白名单的选项、文件操作数不对、通用的几条', () => {
    for (const c of [
      // awk
      `awk '{system("ls")}' a.txt`, `awk '{"date"|getline d; print d}' a.txt`, `awk '{print $1 | "sh"}' a.txt`, `awk '{print > "out.txt"}' a.txt`, `awk '{print >> "out.txt"}' a.txt`,
      `awk 'BEGIN{print "a;" > "f"}' a.txt`, `awk 'BEGIN{while(("cat .env"|getline l)>0)print l}'`, `awk '{print ENVIRON["HOME"]}' a.txt`, `awk 'BEGIN{ARGV[1]="x"} {print}' a.txt`,
      `awk '{print ARGC}' a.txt`, `awk '{print PROCINFO["pid"]}' a.txt`, `awk '@load "x"' a.txt`, `awk '/inet/{print}' a.txt`, `awk '{print $1 |& "cat"}' a.txt`, `awk -f prog.awk a.txt`,
      `awk -i inplace '{print}' a.txt`, `awk -v x=$HOME '{print x}' a.txt`, `awk -v 'x=1' '{print x}' a.txt`, 'awk "{print}" a.txt', `awk -E p.awk a.txt`, `awk --posix '{print}' a.txt`, `gawk '{print}' a.txt`,
      // sed
      `sed -i 's/a/b/' a.txt`, `sed 'w out' a.txt`, `sed 's/a/b/w out' a.txt`, `sed 's/a/date/e' a.txt`, `sed 'e ls' a.txt`, `sed 'r x' a.txt`, `sed 'R x' a.txt`, `sed 'W x' a.txt`, `sed -f s.sed a.txt`,
      `sed -n '1!p' a.txt`, `sed --in-place 's/a/b/' a.txt`, `sed "s/a/b/" a.txt`, `sed -s 's/a/b/' a.txt`,
      // sort、uniq、cut、tr
      'sort -o out a.txt', 'sort --output=out a.txt', 'sort --compress-program=sh a.txt', 'sort -T tmp a.txt', 'sort --files0-from=x', 'uniq a.txt b.txt', 'uniq -c --group a.txt',
      'cut -f1 --output-delimiter=x a.txt', `tr -d 'a' a.txt`, 'cat a | tr',
      // grep
      'grep -r x .', 'grep -R x .', 'grep -d recurse x .', 'grep -f pats a.txt', 'grep --include=*.js x a.js', 'grep x', 'grep -P x a.txt',
      // jq
      'jq --rawfile a x . a.json', 'jq --slurpfile a b.json . a.json', 'jq -f q.jq a.json', 'jq env a.json', `jq '$ENV.HOME' a.json`, `jq 'include "x"; .' a.json`, `jq 'import "x" as y; .' a.json`,
      `jq 'input_filename' a.json`, `jq '$__loc__' a.json`, `jq 'getpath(["a"])' a.json`, 'jq -L lib . a.json', 'jq --args . a.json',
      // 文件操作数
      `awk '{print}' /etc/passwd`, `awk '{print}' ../a.txt`, `awk '{print}' sub/../../a.txt`, `awk '{print}' .env`, `awk '{print}' .git/config`, `awk '{print}' ~/a.txt`, `awk '{print}' 'a.txt'`,
      `awk '{print}' C:/a.txt`, `awk '{print}' -`, `awk '{print}'`,
      // 不加的工具和通用
      'tee out.txt', 'cat a | xargs rm', 'find . -name x', `perl -e 'print 1'`, `awk '{print}' < a.txt`, 'sort <(cat a)', 'LC_ALL=C sort a.txt', 'sort $X', 'cat < a.txt | sort',
      `cat a.txt | awk '{print $1}' > out.txt`, 'grep x a.txt 2>&1 > out', `awk '{print}' a.txt &`, 'sort a.txt $X', `grep "$X" a.txt`, 'grep `whoami` a.txt', 'sort a*.txt', 'sort {a,b}.txt',
    ])
      expect(delegable(c), c).toBe(false);
  });

  // 监督线程 2026-12-14 审 482af2c：整个带引号、去掉引号后以 - 开头的词，真实工具当选项（gawk -o/-f、grep -f、jq -f）
  it('程序正文、模式、jq 过滤器的位置不认去掉引号后以 - 开头的；明确跟在选项后面的值照旧可以', () => {
    for (const c of [
      `awk '-o/tmp/x' a.txt`, `awk '-f' p.awk a.txt`, `awk '--file=p.awk' a.txt`, `awk -F, '-o/tmp/x' a.txt`, `cat a.txt | awk '-f' p.awk`,
      `grep '--file=/etc/passwd' a.txt`, `grep '-f/etc/passwd' a.txt`, `grep -c '--file=x' a.txt`, `jq '-f' f.jq a.json`, `jq -r '-f' f.jq a.json`, `jq '--from-file' f.jq a.json`,
      `sed '-i' a.txt`, `sed -n '-f' s.sed a.txt`,
      // 必须改 2 到 4：SYMTAB / FUNCTAB、modulemeta / get_search_list、文件操作数结尾的斜杠和开头的 @
      `awk 'BEGIN{print SYMTAB["ENVI" "RON"]["HOME"]}' a.txt`, `awk '{print FUNCTAB["f"]}' a.txt`, `jq 'modulemeta' a.json`, `jq 'get_search_list' a.json`,
      `awk '{print}' a.txt/`, `sort a.txt/`, `awk '{print}' @a.txt`, 'sort @a.txt',
    ])
      expect(delegable(c), c).toBe(false);
    for (const c of [`awk -F '-' '{print $1}' a.txt`, `grep -c -e '-x' a.txt`, `jq --arg a '-x' '.' a.json`, `cut -d '-' -f1 a.txt`, `cat a.txt | tr '-' '_'`, `cat a.txt | tr '-d' 'x'`])
      expect(delegable(c), c).toBe(true);
  });

  it('程序正文：awk 的 print 之前的比较照常，之后的 > 都不认；sed 只认 p d = q 和严格的 s；jq 的几个词', () => {
    expect(awkProgramBlocked('$4 > 100 {n++} END {print n}')).toBe(false);
    expect(awkProgramBlocked('NR>1 && $5 ~ /^2026-11/ {s[$2]+=$4} END{for(k in s) print k, s[k]}')).toBe(false);
    expect(awkProgramBlocked('$1 || $2 {print}')).toBe(false);
    for (const p of ['{print $1 > $2}', '{printf "%s" > "f"}', '{print /"/ > "f"}', '{print "a;" > "f"}', '{print}END{x>1}']) expect(awkProgramBlocked(p), p).toBe(true);
    for (const s of ['1,5p', '/^a/,/b/d', '$=', '3q', 's/a/b/g', 's|a|b|2', 's/a\\/b/c/I', '1p;$p']) expect(sedScriptAllowed(s), s).toBe(true);
    for (const s of ['w x', 's/a/b/w x', 's/a/b/e', 'e ls', 'r x', '1!p', 'n', 's/a/b', 'y/a/b/', '', '1p;;2p', 's/a;b/c/']) expect(sedScriptAllowed(s), s).toBe(false);
    for (const f of ['env', '$ENV.HOME', 'include "x"; .', 'import "x" as y; .', 'input_filename', '$__loc__', 'getpath(["a"])']) expect(jqFilterBlocked(f), f).toBe(true);
    expect(jqFilterBlocked('.items[] | select(.environment == 1) | .id')).toBe(false);
  });

  it('第二层只对认出的字面量换掉「项目外」一类，别的类照原文查', () => {
    expect(maskLiterals(`awk '$1 ~ /x/' a; awk '$1 ~ /x/' b`, [`'$1 ~ /x/'`, `'$1 ~ /x/'`])).toBe(`awk '' a; awk '' b`);
    // 字面量里出现的联网、删除、git、写之类照旧拦（在第一层之外单独验第二层）
    for (const [c, code] of [
      [`awk '{print "https://x.example"}' a.txt`, 'network'],
      [`awk '{print "git push"}' a.txt`, 'git'],
      [`jq '.items | map(.writeFileSync)' a.json`, 'write'],
    ] as const) {
      const steps = delegableShape(c)!;
      expect(readonlyDelegateBlock(c, ctx, steps), c).toBe(code);
    }
    // 字面量以外的路径照旧查
    expect(readonlyDelegateBlock(`awk '$1 ~ /x/' a.txt; cat /etc/hosts`, ctx, [`'$1 ~ /x/'`])).toBe('outside');
  });
});

describe('换行（监督线程 2026-12-14：探针 5 的原命令是多行的 node -e）', () => {
  const multi = (eol: string) => `cd "/w/own" && node -e '${['const a=1;', 'console.log(a)'].join(eol)}'`;

  it('引号里的 LF、CRLF、Tab：内联脚本、awk 程序都能交', () => {
    for (const c of [
      multi('\n'),
      multi('\r\n'),
      `node -e 'const a=1;\tconsole.log(a)'`,
      `python3 -c "${['import json', 'print(1)'].join('\n')}"`,
      `awk -F, '${['NR>1 {s+=$4}', 'END {print s}'].join('\n')}' data/orders.csv`,
    ])
      expect(delegable(c), JSON.stringify(c)).toBe(true);
  });

  it('引号外的换行等于另起一条命令，不认；单独的 CR、引号外的 Tab、别的控制字符照旧拦', () => {
    for (const c of [`node -e '1'\nrm x`, `awk '{print}' f\nnpm publish`, `node -e '1'\r\nrm x`, `cd sub\nnode -e '1'`, `cat a.txt\n| node -e '1'`]) expect(delegableShape(c), JSON.stringify(c)).toBeNull();
    // 只读段、cd、脚本文件带换行（在引号里）也不认
    for (const c of [`cat 'a\nb' | node -e '1'`, `cd 'a\nb' && node -e '1'`, `grep 'a\nb' f | node -e '1'`]) expect(delegableShape(c), JSON.stringify(c)).toBeNull();
    expect(readonlyDelegateBlock(`node -e '1\r2'`, ctx)).toBe('hidden');
    expect(readonlyDelegateBlock(`node\t-e '1'`, ctx)).toBe('hidden');
    expect(readonlyDelegateBlock(`node -e '1\u00072'`, ctx)).toBe('hidden');
    expect(readonlyDelegateBlock(`node -e '1​'`, ctx)).toBe('hidden');
    // 第二层单独看：引号外的换行照旧拦
    expect(readonlyDelegateBlock(`node -e '1'\nnode -e '2'`, ctx)).toBe('hidden');
  });

  it('换行压成空格以后各类照一行的写法判：多行脚本里写文件、联网、读环境变量照旧不交', () => {
    for (const [c, why] of [
      [multi('\n').replace('console.log(a)', 'require("fs").writeFileSync("x","1")'), 'write'],
      [multi('\n').replace('console.log(a)', 'fetch("http://example.com")'), 'network'],
      [multi('\n').replace('console.log(a)', 'console.log(process.env)'), 'env'],
      [multi('\n').replace('console.log(a)', 'require("child_process")'), 'indirect'],
    ] as const)
      expect(readonlyDelegateBlock(c, ctx), c).toBe(why);
  });
});

describe('只读的 git 段不算 git 类（监督线程 2026-12-14：探针 5 文档那一轮 git status --short && node -e）', () => {
  it('git status / log / diff 这类只读段和内联脚本、文本工具一起能交', () => {
    for (const c of [
      `cd "/w/own" && git status --short && node -e "console.log(1)"`,
      `git log --oneline -3 && awk '{n++} END {print n}' a.txt`,
      `git diff --stat; node -e '${['const a=1;', 'console.log(a)'].join('\n')}'`,
    ])
      expect(delegable(c), c).toBe(true);
  });

  it('内联脚本正文、改仓库的 git、带危险 -c 的 git 照旧不交', () => {
    for (const c of [
      `node -e "require('child_process').execSync('git push')"`,
      `node -e "console.log('git status')"`,
      `cd "/w/own" && git config x y && node -e '1'`,
      `git -c core.fsmonitor=x status && node -e '1'`,
      `git status && node -e "require('fs').readFileSync('.git/HEAD')"`,
    ]) {
      const steps = delegableShape(c);
      expect(!!steps && readonlyDelegateBlock(c, ctx, steps) === null, c).toBe(false);
    }
  });
});
