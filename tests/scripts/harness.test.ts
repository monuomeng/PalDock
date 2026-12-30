/** 真实窗口脚手架（scripts/ux/harness.mjs）里不起窗口就能核的部分。 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { harness } from '../../scripts/ux/harness.mjs';

const root = mkdtempSync(join(tmpdir(), 'pd-harness-test-'));
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

it('临时目录用真实路径：系统的临时目录是链接（或 Windows 短文件名）时，和宿主记下的项目路径也对得上', () => {
  const [real, link] = [join(root, 'real'), join(root, 'link')];
  mkdirSync(real);
  symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, link);
  const { work } = harness({ prefix: 'pd-x-' });
  expect(work).toBe(realpathSync.native(work));
  expect(work.startsWith(realpathSync.native(real))).toBe(true);
});
