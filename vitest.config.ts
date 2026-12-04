import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { writeVersion } from './scripts/gen-version.mjs';

// 用例直接引源码：先按 apps/desktop/package.json 生成本地服务的版本号（和 pnpm build 同一步）
writeVersion();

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
/**
 * p3-git-ops 每条用例都在真实仓库里连着跑几十次 git（Windows 上起进程贵）。2026-12-01 用 JSON 报告查过：
 * 它在 main 组开头和二十来个同样大量起进程的集成测试一起跑，22 核被占满，最慢的一条（任务 A、B 改同一个文件的不同块）
 * 单独跑 3.8 秒、全量时 18.8～20 秒以上，整个文件慢了约 5 倍；和真实进程组、清理组不重叠（那两组在 main 之后才开始）。
 * 不调大超时：单独一组排在最后，没有别的文件和它抢。
 */
const gitSerialTests = ['tests/integration/p3-git-ops.test.ts'];
/**
 * 只在 CI 上把单条用例和钩子的默认超时放大到 2 倍（2026-12-04 监督线程定）：c11216c、b8f70de 两次在 Windows 上超时，
 * 对过同一批提交的整套时长，是 GitHub 的机器那晚慢了（setup-node 都从 7 秒变成 22 秒），本地容器的全量时长没变。
 * 本地不变；用例里自己写了超时的不受影响，也不改任何用例。
 */
const ciScale = process.env.CI ? 2 : 1;

export default defineConfig({
  resolve: {
    alias: [
      ...Object.entries(packageAliases).map(([find, replacement]) => ({ find, replacement })),
      // 桌面页面引用的共享模块在构建时才复制过去（scripts/copy-shared.mjs），测试里直接指到 domain 的源码
      { find: /^\.\/shared-redact\.js$/, replacement: root('./packages/domain/src/redact.ts') },
      { find: /^(?:\.|\.\.)\/shared-waiting-text\.js$/, replacement: root('./packages/domain/src/waiting-text.ts') },
      { find: /^(?:\.|\.\.)\/shared-reason-text\.js$/, replacement: root('./packages/domain/src/reason-text.ts') },
      { find: /^(?:\.|\.\.)\/shared-role-adds\.js$/, replacement: root('./packages/domain/src/role-adds.ts') },
    ],
  },
  test: {
    environment: 'node',
    // 事件入库时过不了契约就抛错（packages/storage-sqlite/src/event-log.ts）：测试里当场失败，产品里只记日志不广播
    env: { PALDOCK_STRICT_EVENTS: '1' },
    testTimeout: 20_000 * ciScale,
    hookTimeout: 10_000 * ciScale,
    projects: [
      {
        extends: true,
        test: {
          name: 'main',
          include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'apps/desktop/renderer/src/**/*.test.ts', 'tests/**/*.test.ts'],
          exclude: [...exclude, ...processTests, ...gitSerialTests],
        },
      },
      { extends: true, test: { name: 'processes', include: processTests, exclude, sequence: { groupOrder: 1 } } },
      { extends: true, test: { name: 'git-serial', include: gitSerialTests, exclude, sequence: { groupOrder: 2 } } },
    ],
  },
});
