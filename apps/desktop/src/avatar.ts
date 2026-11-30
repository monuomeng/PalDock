import { randomBytes } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { extname, join } from 'node:path';
import { z } from 'zod';
import { AVATAR_ID } from './pet.js';

/**
 * 桌宠形象包（P4-05）：一个文件夹，里面一份 manifest.json 和各姿态的图。
 *   { "name": "小橘", "author": "…", "license": "CC-BY-4.0", "poses": { "idle": "idle.png", "busy": "busy.gif", … },
 *     "actions": { "cheer": "cheer.gif", "lifted": "lifted.png", … } }
 * 至少要有 idle，缺的姿态用 idle 顶上；actions（P4-22）可选，缺的动作用当时姿态的图。导入时整包复制到 userData/avatars/<编号>/，之后和原文件夹无关。
 * 图经 paldock://app/avatars/ 读取（只允许图片类型），页面里按 <img> 显示，SVG 里的脚本不会执行。
 */
const POSES = ['idle', 'busy', 'thinking', 'waiting', 'dnd', 'error'] as const;
/** 一次性动作（P4-22），都可选；缺的用当前姿态的图。和渲染进程 api.ts 的 PetActionName 一致。 */
export const AVATAR_ACTIONS = ['cheer', 'worried', 'raise', 'poke', 'happy', 'lifted', 'dizzy', 'doze', 'sleep', 'walk', 'halt'] as const;
export type AvatarAction = (typeof AVATAR_ACTIONS)[number];
export const AVATAR_TYPES = ['.png', '.gif', '.webp', '.svg'] as const;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const ImageFile = z
  .string()
  .regex(/^[\w.-]+$/, '图片文件名只能是包内的文件名（不能带路径）')
  .refine((f) => (AVATAR_TYPES as readonly string[]).includes(extname(f).toLowerCase()), `图片只能是 ${AVATAR_TYPES.join(' / ')}`);

const AvatarManifest = z.object({
  name: z.string().trim().min(1).max(40),
  author: z.string().max(80).optional(),
  license: z.string().max(80).optional(),
  poses: z.object({
    idle: ImageFile,
    busy: ImageFile.optional(),
    thinking: ImageFile.optional(),
    waiting: ImageFile.optional(),
    dnd: ImageFile.optional(),
    error: ImageFile.optional(),
  }),
  actions: z.partialRecord(z.enum(AVATAR_ACTIONS), ImageFile).optional(),
});
type AvatarManifest = z.infer<typeof AvatarManifest>;

export interface AvatarInfo {
  // 渲染进程 api.ts 里有同形的类型（渲染进程不能导入主进程代码）
  id: string;
  name: string;
  author: string | null;
  license: string | null;
  /** 每种姿态的图（相对 paldock://app/ 的地址）。 */
  poses: Record<(typeof POSES)[number], string>;
  /** 形象包给了图的动作。 */
  actions: Partial<Record<AvatarAction, string>>;
}

/** 读并检查一个形象包；不合格时抛出能直接给人看的原因。 */
export function readAvatarPack(dir: string): AvatarManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  } catch {
    throw new Error('文件夹里没有可读的 manifest.json');
  }
  const parsed = AvatarManifest.safeParse(raw);
  if (!parsed.success) throw new Error(`manifest.json 不对：${parsed.error.issues[0]?.message ?? '格式错误'}`);
  for (const file of packFiles(parsed.data)) {
    let stat: Stats;
    try {
      stat = lstatSync(join(dir, file));
    } catch {
      throw new Error(`找不到 ${file}`);
    }
    // 链接可能指向包外的任意文件（例如私钥），导入时会被复制进来
    if (!stat.isFile()) throw new Error(`${file} 不是普通文件（不收链接）`);
    if (stat.size > MAX_IMAGE_BYTES) throw new Error(`${file} 超过 5 MB`);
  }
  return parsed.data;
}

/** 导入：检查后整包复制（只复制 manifest 和用到的图），返回新编号。 */
export function importAvatar(source: string, root: string): AvatarInfo {
  const manifest = readAvatarPack(source);
  const id = randomBytes(6).toString('hex');
  const target = join(root, id);
  mkdirSync(target, { recursive: true });
  try {
    for (const file of packFiles(manifest)) copyFileSync(join(source, file), join(target, file));
    writeFileSync(join(target, 'manifest.json'), JSON.stringify(manifest, null, 2));
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
  return infoOf(id, manifest);
}

export function listAvatars(root: string): AvatarInfo[] {
  let ids: string[];
  try {
    ids = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  return ids.map((id) => loadAvatar(root, id)).filter((a) => a !== null);
}

export function removeAvatar(root: string, id: string): void {
  if (!AVATAR_ID.test(id)) throw new Error('没有这个形象');
  rmSync(join(root, id), { recursive: true, force: true });
}

/** 包里用到的图（去重）。 */
const packFiles = (m: AvatarManifest) => new Set([...Object.values(m.poses), ...Object.values(m.actions ?? {})].filter((f): f is string => !!f));

/** 读一个已导入的形象；不在或坏了为 null。 */
export function loadAvatar(root: string, id: string): AvatarInfo | null {
  if (!AVATAR_ID.test(id)) return null;
  try {
    return infoOf(id, readAvatarPack(join(root, id)));
  } catch {
    return null;
  }
}

function infoOf(id: string, m: AvatarManifest): AvatarInfo {
  const url = (file: string | undefined) => `avatars/${id}/${encodeURIComponent(file ?? m.poses.idle)}`;
  return {
    id,
    name: m.name,
    author: m.author ?? null,
    license: m.license ?? null,
    poses: Object.fromEntries(POSES.map((p) => [p, url(m.poses[p])])) as AvatarInfo['poses'],
    actions: Object.fromEntries(Object.entries(m.actions ?? {}).map(([a, f]) => [a, url(f)])),
  };
}
