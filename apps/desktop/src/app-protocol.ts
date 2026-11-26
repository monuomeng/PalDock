import { extname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { protocol } from 'electron';
import { isInside } from '@paldock/platform';

/**
 * 管理界面经自定义协议 `paldock://app/` 加载，而不是 file://：
 * 浏览器 ES 模块需要标准、安全的来源；协议处理器只返回打包目录内的静态文件，其余一律 404。
 */
const SCHEME = 'paldock';
export const APP_ORIGIN = `${SCHEME}://app`;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
/** 导入的桌宠形象（P4-05）在 userData 里，经 /avatars/ 读，只给图片。 */
const AVATAR_PREFIX = '/avatars/';
const IMAGE = new Set(['.png', '.gif', '.webp', '.svg']);

/** 必须在 app ready 之前调用。 */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false } }]);
}

export function serveRenderer(staticDir: string, avatarsDir: string): void {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    const avatar = path.startsWith(AVATAR_PREFIX);
    const root = avatar ? avatarsDir : staticDir;
    const file = join(root, avatar ? path.slice(AVATAR_PREFIX.length) : path);
    const ext = extname(file).toLowerCase();
    const type = TYPES[ext];
    if (url.host !== 'app' || !isInside(root, file) || !type || (avatar && !IMAGE.has(ext))) return new Response('not found', { status: 404 });
    try {
      // 外来的 SVG 即便被直接打开也不能跑脚本
      const headers: Record<string, string> = avatar ? { 'content-type': type, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } : { 'content-type': type };
      return new Response(await readFile(file), { headers });
    } catch {
      return new Response('not found', { status: 404 });
    }
  });
}
