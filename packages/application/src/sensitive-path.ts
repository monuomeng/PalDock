import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isSensitivePath } from '@paldock/domain';
import { isInsideReal } from '@paldock/platform';

/**
 * 敏感路径（家目录下的凭据、PalDock 数据目录等），按原路径和真实路径（跟随链接）各判一次。
 * PalDock 自己的数据目录整个算敏感（库、备份、令牌），但它下面的 worktrees 是 PalDock 建的任务工作树，
 * 只读盘点它们不算读敏感路径（2026-12-01 P4-08 F1）；里面的 .env、密钥、.git/config 之类仍按文件名 / 位置算敏感。
 */
export function isSensitiveFor(dataRoot: string, path: string): boolean {
  const home = homedir();
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // 不存在就按原路径判断
  }
  const taskWorktrees = join(dataRoot, 'worktrees');
  const extra = (p: string) => (isInsideReal(taskWorktrees, p) ? [] : [dataRoot]);
  return isSensitivePath(path, home, extra(path)) || isSensitivePath(real, home, extra(real));
}

/** 命令里读 git 凭据：仓库配置（远端地址可能带令牌）、.git-credentials。 */
export const SENSITIVE_GIT = /(?:^|[\s'"=\\/])\.git[\\/]config\b|\.git-credentials\b/i;
