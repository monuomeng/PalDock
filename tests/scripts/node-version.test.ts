import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const major = (version: string | undefined) => /\d+/.exec(version ?? '')?.[0];

/** 装好的 PalDock 跑在 Electron 自带的 Node 上：自动检查和类型用别的大版本，过了也不算数（2026-12-23 红过一次）。升 Electron 换了大版本时这里先红。 */
it('自动检查、类型、最低要求的 Node 大版本，都和 Electron 自带的一样', () => {
  const root = JSON.parse(read('package.json')) as { engines: { node: string }; devDependencies: Record<string, string> };
  // Electron 的包里带着它那个 Node 大版本的类型；二进制在 CI 上不下载，问不到
  const electron = JSON.parse(read('apps/desktop/node_modules/electron/package.json')) as { dependencies: Record<string, string> };
  const expected = major(electron.dependencies['@types/node']);
  const workflows = readdirSync(new URL('../../.github/workflows/', import.meta.url)).flatMap((name) => [...read(`.github/workflows/${name}`).matchAll(/node-version: *(.+)/g)].map((m) => [name, major(m[1])]));

  expect(expected).toMatch(/^\d+$/);
  expect(workflows.length).toBeGreaterThan(0);
  expect(workflows.filter(([, version]) => version !== expected)).toEqual([]);
  expect([major(root.engines.node), major(root.devDependencies['@types/node'])]).toEqual([expected, expected]);
});
