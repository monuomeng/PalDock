import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { importAvatar, listAvatars, readAvatarPack, removeAvatar } from './avatar.js';

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'paldock-avatar-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function pack(manifest: unknown, files: string[] = ['idle.png', 'busy.gif']): string {
  const dir = tmp();
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  for (const f of files) writeFileSync(join(dir, f), 'img');
  return dir;
}

describe('桌宠形象包（P4-05）', () => {
  it('导入时检查后复制到数据目录，缺的姿态用 idle 顶上；列出、删除', () => {
    const source = pack({ name: '小橘', license: 'CC0', poses: { idle: 'idle.png', busy: 'busy.gif' } }, ['idle.png', 'busy.gif', 'unused.exe']);
    const root = tmp();
    const info = importAvatar(source, root);
    expect(info).toMatchObject({ name: '小橘', license: 'CC0', poses: { idle: `avatars/${info.id}/idle.png`, busy: `avatars/${info.id}/busy.gif`, error: `avatars/${info.id}/idle.png` } });
    // 只复制 manifest 和用到的图
    expect(readdirSync(join(root, info.id)).sort()).toEqual(['busy.gif', 'idle.png', 'manifest.json']);
    expect(listAvatars(root).map((a) => a.id)).toEqual([info.id]);
    removeAvatar(root, info.id);
    expect(listAvatars(root)).toEqual([]);
    expect(() => removeAvatar(root, '../x')).toThrow(/没有这个形象/);
  });

  it('拒绝：没有 manifest、没有 idle、带路径、类型不对、文件缺失', () => {
    expect(() => readAvatarPack(tmp())).toThrow(/manifest\.json/);
    expect(() => readAvatarPack(pack({ name: 'x', poses: { busy: 'busy.gif' } }))).toThrow(/manifest\.json 不对/);
    expect(() => readAvatarPack(pack({ name: 'x', poses: { idle: '../idle.png' } }))).toThrow(/不能带路径/);
    expect(() => readAvatarPack(pack({ name: 'x', poses: { idle: 'idle.exe' } }, ['idle.exe']))).toThrow(/图片只能是/);
    expect(() => readAvatarPack(pack({ name: 'x', poses: { idle: 'missing.png' } }))).toThrow(/找不到 missing\.png/);
    const linked = pack({ name: 'x', poses: { idle: 'idle.png' } }, []);
    const secret = join(tmp(), 'secret');
    writeFileSync(secret, 'key');
    symlinkSync(secret, join(linked, 'idle.png'));
    expect(() => readAvatarPack(linked)).toThrow(/不是普通文件/);
  });

  it('动作配图（P4-22）：可选，一起复制；不认识的动作拒绝', () => {
    const source = pack({ name: '小橘', poses: { idle: 'idle.png' }, actions: { cheer: 'cheer.gif', sleep: 'sleep.png' } }, ['idle.png', 'cheer.gif', 'sleep.png']);
    const root = tmp();
    const info = importAvatar(source, root);
    expect(info.actions).toEqual({ cheer: `avatars/${info.id}/cheer.gif`, sleep: `avatars/${info.id}/sleep.png` });
    expect(readdirSync(join(root, info.id)).sort()).toEqual(['cheer.gif', 'idle.png', 'manifest.json', 'sleep.png']);
    expect(importAvatar(pack({ name: 'x', poses: { idle: 'idle.png' } }), tmp()).actions).toEqual({});
    expect(() => readAvatarPack(pack({ name: 'x', poses: { idle: 'idle.png' }, actions: { dance: 'idle.png' } }))).toThrow(/manifest\.json 不对/);
  });

  it('坏掉的已导入形象在列表里跳过', () => {
    const root = tmp();
    mkdirSync(join(root, 'aaaaaaaaaaaa'));
    expect(listAvatars(root)).toEqual([]);
  });
});
