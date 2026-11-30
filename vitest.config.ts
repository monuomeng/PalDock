import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** 每个 packages|apps/<name>/src/index.ts 自动映射为 @paldock/<name>，新增包不用再登记。 */
const packageAliases = Object.fromEntries(
  ['packages', 'apps'].flatMap((group) =>
    readdirSync(root(`./${group}/`))
      .filter((name) => existsSync(root(`./${group}/${name}/src/index.ts`)))
      .map((name) => [`@paldock/${name}`, root(`./${group}/${name}/src/index.ts`)]),
  ),
);

/** 真实执行器测试（*.live.test.ts）会消耗额度，只在显式开启时运行。 */
const live = ['PALDOCK_LIVE_CODEX', 'PALDOCK_LIVE_P3', 'PALDOCK_LIVE_EXT', 'PALDOCK_LIVE_P4'].some((flag) => process.env[flag] === '1');

const exclude = ['**/node_modules/**', '**/dist/**', ...(live ? [] : ['**/*.live.test.ts'])];
/**
 * 资源占用大的用例单独一组，等其他用例跑完再跑，免得和 git 密集的用例（p3-git-ops）抢资源超时：
 * 起真实进程树、反复列进程的（P4-21 补强），以及在临时仓库里建一串工作树反复跑 git 的（P4-17 清理）。
 */
const processTests = ['tests/integration/p4-stop-tree.test.ts', 'tests/integration/p4-cleanup-*.test.ts'];

export default defineConfig({
  resolve: {
    alias: [
      ...Object.entries(packageAliases).map(([find, replacement]) => ({ find, replacement })),
      // 桌面页面引用的共享模块在构建时才复制过去（scripts/copy-shared.mjs），测试里直接指到 domain 的源码
      { find: /^\.\/shared-redact\.js$/, replacement: root('./packages/domain/src/redact.ts') },
    ],
  },
  test: {
    environment: 'node',
    testTimeout: 20_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'main',
          include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'apps/desktop/renderer/src/**/*.test.ts', 'tests/**/*.test.ts'],
          exclude: [...exclude, ...processTests],
        },
      },
      { extends: true, test: { name: 'processes', include: processTests, exclude, sequence: { groupOrder: 1 } } },
    ],
  },
});
