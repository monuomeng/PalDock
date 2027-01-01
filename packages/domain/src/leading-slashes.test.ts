import { describe, expect, it } from 'vitest';
import { singleSlashed } from './leading-slashes.js';
import { isGitBashSwitch } from './root-paths.js';

describe('路径开头多写的斜杠换成一个', () => {
  it.each([
    ['cat //etc/hosts', 'cat /etc/hosts'],
    ['cat ///etc/hosts', 'cat /etc/hosts'],
    ['ls // | head', 'ls / | head'],
    ['rm -rf //old "//old2/a b"', 'rm -rf /old "/old2/a b"'],
    [`cat ''//etc/x`, `cat ''/etc/x`],
    ['cat /"/etc/x"', 'cat "/etc/x"'],
    ['cat \\//etc/x', 'cat /etc/x'],
    ['cat /\\/etc/x', 'cat /etc/x'],
    [`cat $'//etc/x' $'it\\'s'`, `cat $'/etc/x' $'it\\'s'`],
    ['git -C//srv/x --git-dir=//srv/y "--work-tree=//srv/z" log', 'git -C /srv/x --git-dir=/srv/y "--work-tree=/srv/z" log'],
    ['X=//a/b cat {//etc/x,//etc/y} <//a/b >>//tmp/a', 'X=/a/b cat {/etc/x,/etc/y} </a/b >>/tmp/a'],
    ['cd //tmp && (rm -rf //a/b; ls "$(cat //c/d)" "`cat //c/d`")', 'cd /tmp && (rm -rf /a/b; ls "$(cat /c/d)" "`cat /c/d`")'],
    ['timeout 30 rm -rf //old', 'timeout 30 rm -rf /old'],
    ['for f in //old; do rm -rf $f; done', 'for f in /old; do rm -rf $f; done'],
    ['echo //home/u/*', 'echo /home/u/*'],
    // 搜索词有第二段的、在路径位置上的
    ['ls | xargs grep "//etc/passwd"', 'ls | xargs grep "/etc/passwd"'],
    ['rg TODO //etc; rg --files //home; grep -f p.txt //srv; grep -rn x "//srv"; grep -e x //opt; rg -rf //var', 'rg TODO /etc; rg --files /home; grep -f p.txt /srv; grep -rn x "/srv"; grep -e x /opt; rg -rf /var'],
    // 引号里、正文里又是一条命令的
    ['bash -c "cat \\"//etc/x\\" //etc/y"', 'bash -c "cat \\"/etc/x\\" /etc/y"'],
    [`watch 'cat //etc/x'`, `watch 'cat /etc/x'`],
    ['cmd //c "type //etc/x"', 'cmd //c "type /etc/x"'],
    ['echo "cat //etc/x" | sh', 'echo "cat /etc/x" | sh'],
    ['echo "cat //etc/x //y" | sh; npm test -- -t "//x/y z"', 'echo "cat /etc/x /y" | sh; npm test -- -t "//x/y z"'],
    ['bash <<EOF\ncat //etc/x\nEOF', 'bash <<EOF\ncat /etc/x\nEOF'],
    ['cat > a.ts <<EOF\n//a/b\nEOF\ncat //etc/x', 'cat > a.ts <<EOF\n//a/b\nEOF\ncat /etc/x'],
    // 引号不成对的
    [`echo it's; cat //etc/x`, `echo it's; cat /etc/x`],
    [`ls # it's //a/b\ncat //etc/x`, `ls # it's //a/b\ncat /etc/x`],
  ])('换：%s', (command, single) => expect(singleSlashed(command, 'posix')).toBe(single));

  it.each([
    ...['ls src//a.ts', 'curl http://localhost:3000//a/b', 'grep -rn "// TODO" src', 'echo "see //docs/x.md"', 'echo //foo/bar', 'git commit -m "//foo/bar"', 'git log -S"//foo/bar"', 'npm test -- -t "//x/y"'],
    ...['git ls-files | xargs grep -n "//"', 'git ls-files | xargs grep -c "//api"', 'rg -l "//TODO" src | xargs cat', 'ls | xargs grep -v "//x"', 'ls | xargs grep -A 2 -e "//x" --', 'ls | xargs rg -g "*.ts" -- "//x"', `ls | xargs sed -n '//p'`, 'git grep -n "//TODO" | xargs echo'],
    // 同一条命令里有会跑文字的程序，测试名、提交说明还是文字
    ...['sh a.sh && npm test -- -t "//x/y keeps slashes"', 'npx vitest --testNamePattern="//x/y z"; sh a.sh', 'sh a.sh && git commit -m "see //docs/x.md //y"', 'git log --grep="//x/y z" | xargs echo'],
    ...['cmd //c dir', 'cmd.exe //s //c "npm test"', 'taskkill //F //IM node.exe', 'netstat //ano', 'start //wait notepad', 'msbuild //t:Build'],
    ...[`node -e "console.log('//x/y')"`, 'node -e "\n//foo/bar\n"', `jq '.a // .b/.c' a.json`, 'python3 -c "print(7 // 2)"', "node <<'EOF'\n//foo/bar\nEOF"],
  ])('不动：%s', (command) => expect(singleSlashed(command, 'posix')).toBe(command));

  describe('短选项和绝对路径连着写的', () => {
    it.each([
      ['git -C/srv/repo status', 'git -C /srv/repo status'],
      ['git "-C/srv/repo" log; git -C\\/srv/r log', 'git "-C" "/srv/repo" log; git -C \\/srv/r log'],
      ['tar -cf//tmp/b.tar . && ssh -i/home/u/.ssh/id_rsa h', 'tar -cf /tmp/b.tar . && ssh -i /home/u/.ssh/id_rsa h'],
      ['gcc -I/usr/include -o/tmp/a/b x.c', 'gcc -I/usr/include -o /tmp/a/b x.c'],
      ['env -C/srv/x ls | xargs -a/srv/list.txt cat', 'env -C /srv/x ls | xargs -a /srv/list.txt cat'],
      ['FOO="-x" git -C/srv/repo status; LDFLAGS="-L/a/b -R/a/b" make -C/srv/x', 'FOO="-x" git -C /srv/repo status; LDFLAGS="-L/a/b -R/a/b" make -C /srv/x'],
      ['bash -c "git -C/srv/repo status" `git -C/srv/r log`', 'bash -c "git -C /srv/repo status" `git -C /srv/r log`'],
      ['-x; git -C/srv/repo status', '-x; git -C /srv/repo status'],
      ['bash -c "-x; git -C/srv/repo status"', 'bash -c "-x; git -C /srv/repo status"'],
      ['bash -c "$NOTHING git -C/srv/repo status"', 'bash -c "$NOTHING git -C /srv/repo status"'],
      ['bash -c "-x $(git -C/srv/repo status)"', 'bash -c "-x $(git -C /srv/repo status)"'],
      [`echo it's; git -C/srv/r status`, `echo it's; git -C /srv/r status`],
    ])('拆开：%s', (command, apart) => expect(singleSlashed(command, 'posix')).toBe(apart));
    it.each([
      ...['gcc -I/usr/include -L/usr/lib -o out a.c', 'g++ -isystem/usr/include -B/usr/bin -c a.cpp', 'aarch64-linux-gnu-gcc -B/usr/lib/x a.c', 'python3 setup.py build_ext -I/usr/include/x', 'LDFLAGS="-R/usr/lib -L/usr/lib" make', 'LDFLAGS="-L/usr/lib/x -R/usr/lib/x" make', "make CFLAGS='-O2 -F/Library/Frameworks/x'", 'export CFLAGS="-O2 -B/usr/lib/x" && make', 'LDFLAGS=-R/usr/lib make'],
      ...['LDFLAGS="$LDFLAGS -R/usr/lib/x" make', 'CFLAGS="${CFLAGS} -B/usr/lib/x" make', 'make CFLAGS="$CFLAGS -F/Library/Frameworks/x"', 'export LDFLAGS="-R/usr/lib/x $LDFLAGS"'],
      ...['git commit -m "use tar -C/srv/x here"', 'git log -S/api/v1/x', 'grep -rn -e/api/v1 src', 'npm test -- -t/api/v1', 'echo -C/srv/x', 'sed -e/a/b/d x', 'ls a-C/srv/x', 'git -C"/srv/my repo" log', 'ls # -C/srv/x', 'cat > a.md <<EOF\ntar -C/srv/x\nEOF', 'tar -C/tmp -xf a.tar'],
    ])('不拆：%s', (command) => expect(singleSlashed(command, 'posix')).toBe(command));
  });

  it('PowerShell 的、点名要留着的不动', () => {
    expect(singleSlashed('gc //nas/a/b', 'powershell')).toBe('gc //nas/a/b');
    expect(singleSlashed('cat //nas/a/b //etc/x', 'posix', (word) => word.startsWith('//nas'))).toBe('cat //nas/a/b /etc/x');
  });

  describe('Windows 的 Git Bash 里恰好两个斜杠、只有一段的', () => {
    const windows = (command: string) => singleSlashed(command, 'posix', isGitBashSwitch);
    it.each([
      ...['iscc //DAppVersion=1.0 a.iss', 'cl //W4 //std:c++17 src/a.cpp', 'cscript //nologo a.vbs', './Setup.exe //S', 'docker exec web ls //app', 'fsutil //?', 'explorer //select,a.txt', 'link "//OUT:a b.exe" a.obj', 'link //OUT:"a b.exe" a.obj'],
      ...['echo `a.exe //S`', 'x=$(a.exe //S)', 'cmd //c "a.exe //S"', "a.exe //S it's", `it's "//S" //W4`],
    ])('留着：%s', (command) => expect(windows(command)).toBe(command));
    it.each([
      ['rm -rf ///old', 'rm -rf /old'],
      ['rm -rf "///old" \\///old', 'rm -rf "/old" /old'],
      ['rm -rf //tmp //Users "//ProgramData" //windows //temp', 'rm -rf /tmp /Users "/ProgramData" /windows /temp'],
      ['rm -rf //data/old //old/ "//old"/sub //old"/sub"', 'rm -rf /data/old /old/ "/old"/sub /old"/sub"'],
      ['iscc //O//srv/share //Q', 'iscc /O//srv/share //Q'],
      ['rm -rf //old* //$X //%X% //a{b,c}', 'rm -rf /old* /$X /%X% /a{b,c}'],
      ['a.exe //S; rm -rf ///old', 'a.exe //S; rm -rf /old'],
      [`it's; a.exe //S; rm -rf ///old //data/old //tmp //old"/sub"`, `it's; a.exe //S; rm -rf /old /data/old /tmp /old"/sub"`],
    ])('照样换：%s', (command, single) => expect(windows(command)).toBe(single));
  });

  it('很长的命令也不慢', () => {
    const long = `cat > a.txt <<'EOF'\n${'x = "a/b" //c/d\n'.repeat(4_000)}EOF\n${'cat //etc/x "a b/c" -v; '.repeat(200)}`;
    const from = Date.now();
    expect(singleSlashed(long, 'posix')).toContain('cat /etc/x');
    expect(Date.now() - from).toBeLessThan(5_000);
  });
});
