// 项目记忆 runner 检查（P5-12）用的纯函数：填充记忆、种类映射。单测在 tests/scripts/memory-runtime.test.ts。

const SUBJECTS = ['订单模块', '支付服务', '用户中心', '报表页', '消息队列', '缓存层', '搜索接口', '登录页', '后台任务', '日志服务', '导入工具', '权限系统', '通知中心', '文件上传', '配置中心', '价格计算', '库存服务', '优惠券', '地址簿', '客服工单'];
const WEEK = ['一', '二', '三', '四', '五'];
const TEMPLATES = [
  (s, n) => `${s}的超时是 ${n} 秒`,
  (s, n) => `${s}由第 ${n} 组负责`,
  (s, n) => `${s}每 ${n} 分钟同步一次`,
  (s, n) => `${s}的日志保留 ${n} 天`,
  (s) => `${s}上线前要跑一遍回归测试`,
  (s, n) => `${s}的接口前缀是 /api/v${n}`,
  (s, n) => `${s}的数据表加了第 ${n} 个索引`,
  (s) => `${s}暂时不做多语言`,
  (s, n) => `${s}的错误码从 ${n}00 开始`,
  (s, n) => `${s}的页面在周${WEEK[n % 5]}发布`,
  (s) => `${s}的配置改动要先发到测试环境`,
  (s, n) => `${s}最多同时处理 ${n * 10} 个请求`,
  (s) => `${s}的文档放在共享盘的规范目录`,
  (s, n) => `${s}的报警阈值是百分之 ${n}`,
  (s) => `${s}出问题先找值班同学`,
  (s, n) => `${s}的版本号从 ${n}.0 开始`,
  (s) => `${s}的数据库只读账号给报表用`,
  (s) => `${s}不再支持旧版浏览器`,
  (s, n) => `${s}的缓存过期时间是 ${n} 小时`,
  (s) => `${s}的单元测试覆盖率要过八成`,
  (s, n) => `${s}的接口限流每秒 ${n} 次`,
  (s) => `${s}的按钮文案统一用动词开头`,
  (s, n) => `${s}的备份每 ${n} 天做一次`,
  (s) => `${s}改动要两个人评审`,
  (s) => `${s}的时间一律存协调世界时`,
];

/** n 条互不相同的填充记忆（编的）：20 个模块 × 25 种说法，和 50 条问法共用「上线、测试、数据、接口」这些常见字对，量的是库变大以后会不会把该查到的挤出前 3 条。 */
export function filler(n) {
  const out = [];
  for (let i = 0; out.length < n; i += 1) {
    const s = SUBJECTS[i % SUBJECTS.length];
    const t = TEMPLATES[Math.floor(i / SUBJECTS.length) % TEMPLATES.length];
    out.push(t(s, (i % 9) + 2) + (i >= SUBJECTS.length * TEMPLATES.length ? `（第 ${Math.floor(i / 500) + 1} 批）` : ''));
  }
  return out;
}

/** M0 测试集里的四种 kind → 记忆只有的两种（监督审 V15）：决定照旧，其余都按事实存。 */
export const retrievalKind = (kind) => (kind === 'Decision' ? 'Decision' : 'Fact');

/** 期望那条排第几（从 1 数；期望有几条取最靠前的；0 = 不在结果里）。 */
export function rankOf(expectTexts, gotTexts) {
  const ranks = expectTexts.map((t) => gotTexts.indexOf(t) + 1).filter((r) => r > 0);
  return ranks.length ? Math.min(...ranks) : 0;
}

/** 前 k 条里查到的比例（三位小数），k 取 3、5、8、20：量产品每次带几条用，不判。 */
export function rankSummary(ranks, ks = [3, 5, 8, 20]) {
  return Object.fromEntries(ks.map((k) => [`前${k}`, ranks.length ? Math.round((ranks.filter((r) => r > 0 && r <= k).length / ranks.length) * 1000) / 1000 : null]));
}
