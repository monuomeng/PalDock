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
/** 起真实进程树、反复列进程的用例（P4-21 补强）：单独一组，等其他用例跑完再跑，免得和 git 密集的用例抢资源超时。 */
const processTests = ['tests/integration/p4-stop-tree.test.ts'];

export default defineConfig({
  resolve: { alias: packageAliases },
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
