import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataSurvey } from '@paldock/local-service/dist/remove-data.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offerDataRemoval, sizeText, type Question, type UninstallSteps } from './uninstall-data.js';

let dir: string;
let root: string;
let userData: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pd-uninstall-'));
  root = join(dir, 'data');
  userData = join(dir, 'PalDock');
  for (const path of [root, userData]) mkdirSync(path);
  writeFileSync(join(userData, 'bootstrap.json'), '{}');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const survey = (): DataSurvey => ({
  items: [
    { kind: 'worktree', path: join(root, 'worktrees', 'a'), bytes: 5 * 1024 ** 2 },
    { kind: 'manual_backup', path: join(root, 'backups', 'm1'), bytes: 1024 ** 3 },
    { kind: 'manual_backup', path: join(root, 'backups', 'm2'), bytes: 0 },
    { kind: 'backup', path: join(root, 'backups', 'u'), bytes: 0 },
    { kind: 'database', path: join(root, 'paldock.db'), bytes: 1 },
  ],
  personal: join(root, 'personal'),
  cleanupBackups: null,
  worktrees: Array.from({ length: 7 }, (_, i) => join(root, 'worktrees', `w${i}`)),
  others: [],
});

/** answers：每一问点第几个按钮；是错误就当弹不出来。 */
function steps(answers: (number | Error)[], over: Partial<UninstallSteps> = {}) {
  const asked: Question[] = [];
  const made = {
    ask: (question: Question) => {
      asked.push(question);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer ?? 0;
    },
    survey: async () => survey(),
    credentialNames: () => ['paldock/feishu'],
    remove: vi.fn(async () => ({ done: true as const, left: [], databaseGone: true })),
    forget: vi.fn(async () => {}),
    ...over,
  };
  return { asked, made };
}

describe('卸载时问数据', () => {
  it('两问的默认、按 Esc 或关掉窗口都是留着', async () => {
    const { asked, made } = steps([1, 1]);
    await offerDataRemoval(root, userData, made);
    expect(asked).toHaveLength(2);
    for (const question of asked) {
      expect(question).toMatchObject({ defaultId: 0, cancelId: 0 });
      expect(question.buttons).toHaveLength(2);
      expect(question.buttons[0]).toMatch(/留着|不删/);
    }
  });

  it.each([
    ['第一问留着', [0]],
    ['第二问不删', [1, 0]],
    ['第一问弹不出来', [new Error('no desktop')]],
    ['第二问弹不出来', [1, new Error('no desktop')]],
    ['回了个认不出的数', [-1]],
    ['第二问回了个认不出的数', [1, 2]],
  ])('%s：什么都不动', async (_name, answers) => {
    const { made } = steps(answers);
    expect(await offerDataRemoval(root, userData, made)).toBe('kept');
    expect(made.remove).not.toHaveBeenCalled();
    expect(made.forget).not.toHaveBeenCalled();
    expect(existsSync(join(userData, 'bootstrap.json'))).toBe(true);
  });

  it('看不了数据目录、问凭据名字出错：都算留着', async () => {
    const failing = [{ survey: () => Promise.reject(new Error('EACCES')) }, { credentialNames: () => { throw new Error('x'); } }];
    for (const over of failing) {
      const { made } = steps([1, 1], over);
      expect(await offerDataRemoval(root, userData, made)).toBe('kept');
      expect(made.remove).not.toHaveBeenCalled();
    }
  });

  it('没有能删的就不问', async () => {
    const { asked, made } = steps([], { survey: async () => ({ ...survey(), items: [] }) });
    await offerDataRemoval(root, userData, made);
    expect(asked).toEqual([]);
  });

  it('写明在哪、多大；手动备份单独一行带份数；个人空间和有改动的工作目录写在「不删的」里', async () => {
    const { asked, made } = steps([1, 0]);
    await offerDataRemoval(root, userData, made);
    expect(asked[0]!.detail).toContain(root);
    expect(asked[0]!.detail).toContain('1.0 GB');
    expect(asked[1]!.detail).toContain(root);
    const [gone, kept] = asked[1]!.detail.split('不删的：');
    expect(gone).toContain('• 手动备份 2 份\n');
    expect(gone).not.toContain('个人空间');
    expect(kept).toContain(join(root, 'personal'));
    expect(kept).toContain('工作目录 7 个');
    expect(kept).toContain('还有 2 个');
  });

  it('两问都说删：照看过的那份删，再清凭据和桌面设置', async () => {
    const { asked, made } = steps([1, 1]);
    expect(await offerDataRemoval(root, userData, made)).toBe('removed');
    expect(made.remove).toHaveBeenCalledWith(root, survey());
    expect(made.forget).toHaveBeenCalledWith('paldock/feishu');
    expect(existsSync(userData)).toBe(false);
    expect(asked).toHaveLength(2);
  });

  it('数据目录在桌面设置的文件夹里：只删设置那几个文件', async () => {
    const inside = join(userData, 'data');
    mkdirSync(inside);
    await offerDataRemoval(inside, userData, steps([1, 1]).made);
    expect(existsSync(inside)).toBe(true);
    expect(existsSync(join(userData, 'bootstrap.json'))).toBe(false);
  });

  it('正被用着、数据库没删掉：说清楚，设置和凭据留着', async () => {
    for (const result of [{ done: false as const }, { done: true as const, left: [join(root, 'paldock.db')], databaseGone: false }]) {
      const { asked, made } = steps([1, 1], { remove: async () => result });
      await offerDataRemoval(root, userData, made);
      expect(asked).toHaveLength(3);
      if (result.done) expect(asked[2]!.detail).toContain(join(root, 'paldock.db'));
      expect(made.forget).not.toHaveBeenCalled();
      expect(existsSync(join(userData, 'bootstrap.json'))).toBe(true);
    }
  });

  it('大小', () => {
    expect([10, 3 * 1024 ** 2, 1.5 * 1024 ** 3].map(sizeText)).toEqual(['不到 1 MB', '3 MB', '1.5 GB']);
  });
});
