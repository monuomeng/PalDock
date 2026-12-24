import { homedir } from 'node:os';
import { join } from 'node:path';
import { isSensitivePath } from '@paldock/domain';
import { isInsideReal, realOrNearest } from '@paldock/platform';
import { evalOn } from './coordinator-eval.js';

/** 个人空间的目录（AU-16）：数据目录下的普通文件夹，不是 git 仓库。 */
export const personalSpaceDir = (dataRoot: string): string => join(dataRoot, 'personal');

/**
 * 敏感路径（家目录下的凭据、PalDock 数据目录等），按原路径和真实路径（跟随链接）各判一次。
 * 还不存在的路径取最近存在的上级目录的真实路径再接上后面几段（同 isInsideReal），免得经链接指进敏感位置的新目录漏判。
 * PalDock 自己的数据目录整个算敏感（库、备份、令牌），但它下面的 worktrees 是 PalDock 建的任务工作树，
 * 只读盘点它们不算读敏感路径（2026-12-01 P4-08 F1）；里面的 .env、密钥、.git/config 之类仍按文件名 / 位置算敏感。
 * 个人空间的目录（数据目录下的 personal，AU-16）同样放出来；review_copy 开着时审阅副本的目录（copies）也放出来。上一级（库、日志、备份）照旧敏感。
 */
export function isSensitiveFor(dataRoot: string, path: string): boolean {
  const home = homedir();
  const real = realOrNearest(path);
  const released = [join(dataRoot, 'worktrees'), ...(evalOn('review_copy') ? [join(dataRoot, 'copies')] : []), personalSpaceDir(dataRoot)];
  // 数据目录也按原写法和真实路径各算一次（macOS 的 /var 是 /private/var 的链接，Windows 临时目录可能是 8.3 短名）
  const data = [...new Set([dataRoot, realOrNearest(dataRoot)])];
  const extra = (p: string) => (released.some((dir) => isInsideReal(dir, p)) ? [] : data);
  return isSensitivePath(path, home, extra(path)) || isSensitivePath(real, home, extra(real));
}

/**
 * 命令里读 git 凭据：仓库配置（远端地址可能带令牌）、.git/credentials、.git-credentials；
 * 以及所有 git config（读的也算，第三轮探测：git config --list、--get remote.origin.url 会打印远端地址和凭据配置），
 * 和打印远端地址的 git remote -v / get-url / show、git ls-remote --get-url（第四轮探测；只列名字的 git remote 不算）。
 * git 和 config 之间只认全局参数（-C 目录、-c x=y、--no-pager 这类），免得提交说明里的 config 字样被认成。
 */
export const SENSITIVE_GIT =
  /(?:^|[\s'"=\\/])\.git[\\/](?:config|credentials)\b|\.git-credentials\b|(?:^|[\s;|&'"(\\/])git(?:\.exe)?(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S)+|-{1,2}[\w-]+(?:=\S*)?))*\s+(?:config\b|remote\s+(?:-v\b|--verbose\b|get-url\b|show\b)|ls-remote\b[^;|&\n]*\s--get-url\b)/i;
