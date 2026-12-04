/**
 * 把服务端和桌面页面共用、又没有任何 import 的纯函数模块，从 domain 的构建产物复制到页面目录（pnpm build 的最后一步）。
 * 页面是浏览器直接加载的 ES 模块，不经打包，引用不了 @paldock/domain；这样两边用的是同一份源码，不必各写一份。
 * 现在有脱敏规则（redact.js → shared-redact.js）、「等你决定」的说法（waiting-text.js → shared-waiting-text.js）、两层原因（reason-text.js → shared-reason-text.js）审批的两层状态（approval-content.js → shared-approval-content.js）、等待时的状态句（receipt-status.js → shared-receipt-status.js）、计划各步的顺序（plan-order.js → shared-plan-order.js）、计划卡片上「确认后会加上」（role-adds.js → shared-role-adds.js）和群里 @ 成员投到哪了（mention-status.js → shared-mention-status.js），页面侧类型见 renderer/src/shared-*.d.ts。
 */
import { copyFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');
const pairs = [
  ['packages/domain/dist/redact.js', 'apps/desktop/static/app/shared-redact.js'],
  ['packages/domain/dist/waiting-text.js', 'apps/desktop/static/app/shared-waiting-text.js'],
  ['packages/domain/dist/reason-text.js', 'apps/desktop/static/app/shared-reason-text.js'],
  ['packages/domain/dist/approval-content.js', 'apps/desktop/static/app/shared-approval-content.js'],
  ['packages/domain/dist/receipt-status.js', 'apps/desktop/static/app/shared-receipt-status.js'],
  ['packages/domain/dist/plan-order.js', 'apps/desktop/static/app/shared-plan-order.js'],
  ['packages/domain/dist/role-adds.js', 'apps/desktop/static/app/shared-role-adds.js'],
  ['packages/domain/dist/mention-status.js', 'apps/desktop/static/app/shared-mention-status.js'],
];
for (const [from, to] of pairs) {
  const source = resolve(root, from);
  // 页面拿到的必须是自包含的：有 import 就说明有人往共享模块里加了依赖
  if (/^\s*import\s/m.test(readFileSync(source, 'utf8'))) throw new Error(`${from} 不能有 import（页面不经打包，解析不了）`);
  copyFileSync(source, resolve(root, to));
}
