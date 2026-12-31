import { describe, expect, it } from 'vitest';
import { listsDependencies } from './dependency-lists.js';

describe('listsDependencies', () => {
  it.each(['npm ls', 'npm ls react --depth=0', 'npm list --json', 'npm explain left-pad', 'pnpm ls --depth 1', 'pnpm -r list --prod', 'pnpm recursive ls', 'pnpm m why react', 'pnpm --filter pa... why @x/y', 'pnpm ls --filter "p*" --dev', 'pnpm.cmd ls', 'yarn list', 'yarn why react'])('只是看：%s', (c) => {
    expect(listsDependencies(c)).toBe(true);
  });
  it.each(['npm', 'npm view x', 'npm outdated', 'npm audit', 'pnpm outdated', 'npm why', 'npm ls -g', 'npm ls --prefix ../x', 'npm --registry http://x ls', 'npm run ls', 'npm install', 'npm ls $(cat .env)', 'npm ls > out', 'npm ls /etc', 'npm ls ../x', 'pnpm --filter ../x ls', 'pnpm --filter "{../x}" ls', 'pnpm --filter', 'yarn m list', 'cat ls', 'npm ls *', 'pnpm -C x ls', 'pnpm run list'])('不算：%s', (c) => {
    expect(listsDependencies(c)).toBe(false);
  });
});
