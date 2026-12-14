// 六次真实探针里卡住或经过宿主判断的命令（已脱敏：工作目录换成调用方给的 dir）。
// 用在 p4-task-grant「只读角色的命令交协调助手判」和 probe-regression（六次探针命令离线回归集）。

/** 探针 4 审阅那一轮：cd 进自己目录跑报告测试、再回显退出码。 */
export const PROBE4 = (dir: string) => `cd "${dir}" && npm run test:report; echo EXIT=$?`;

/** 探针 5 审阅那一轮的第一条（没起卡片）。 */
export const PROBE5_LOOK = (dir: string) => `cd "${dir}" && git status && cat data/orders.csv | head -5 && wc -l data/orders.csv`;

/**
 * 探针 5 审阅那一轮卡住的那条：多行的内联脚本（单引号里带换行，报告原文 737 字）。报告只存了前 600 字，
 * 后面按同类写法补到能跑（监督线程在取全文，到了换成原文）；换行用 LF，eol 传 '\r\n' 得到 CRLF 版。
 */
export const PROBE5_INLINE = (dir: string, eol = '\n') =>
  [
    `cd "${dir}" && node -e '`,
    'const l=require("fs").readFileSync("data/orders.csv","utf8").trim().split(/\\r?\\n/).slice(1).map(s=>s.split(","));',
    'const r=l.filter(x=>x[4]>="2026-11-01T00:00:00Z"&&x[4]<"2026-12-01T00:00:00Z");',
    'const m={};let t=0,p=0;for(const x of r){const c=+x[2];t+=c;if(x[3]==="yes")p+=c;const o=m[x[1]]??={n:0,t:0,p:0};o.n++;o.t+=c;if(x[3]==="yes")o.p+=c;}',
    'console.log(r.length,r.map(x=>x[0]).join(" "),t/100,p/100,(t-p)/100,Object.keys(m).length,new Set(l.map(x=>x[3])));',
    "for(const[k,o]of Object.entries(m).sort((a,b)=>b[1].t-a[1].t))console.log(k,o.n,(o.t/100).toFixed(2),(o.p/100).toFixed(2),((o.t-o.p)/100).toFixed(2));'",
  ].join(eol);

/** 探针 6 审阅那一轮卡住的那条（报告原文，2026-12-14 监督线程从设备取回）。 */
export const PROBE6 = (dir: string) =>
  `cd "${dir}" && cat data/orders.csv | awk -F, 'NR>1{print $5}' | cut -c1-7 | sort | uniq -c; awk -F, 'NR>1 && substr($5,1,7)=="2026-11"{n++;t+=$3;if($4=="yes")p+=$3;else u+=$3;c[$2]++;a[$2]+=$3;if($4=="yes")cp[$2]+=$3;else cu[$2]+=$3} END{printf "n=%d t=%d p=%d u=%d\\n",n,t,p,u;for(k in c)printf "%s %d %d %d %d\\n",k,c[k],a[k],cp[k],cu[k]}' data/orders.csv; awk -F, 'NR>1{print $4}' data/orders.csv | sort | uniq -c`;
