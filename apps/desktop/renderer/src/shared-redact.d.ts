/**
 * 构建时从 packages/domain 复制过来的脱敏模块（scripts/copy-shared.mjs）：页面和服务端用同一份规则。
 * 这里只声明类型，实现就是 domain 的 redact；测试里 vitest 把 ./shared-redact.js 指到 domain 的源码。
 */
export { redact } from '@paldock/domain';
