import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ServiceDiagnostics } from '@paldock/contracts';
import { LOG_RETENTION_DAYS } from '@paldock/platform';

/**
 * 设置首页「高级 → 诊断」（AU-07）：日志和备份放在哪、备份有几份（升级前自动备份的库文件和手动备份的文件夹都算一份）。
 * 备份做到一半被结束留下的 .partial（含旁边的 -journal）、重建搜索索引前抄的那份（索引是坏的）不算。只读文件夹，不存库。
 */
export function diagnostics(dataRoot: string): ServiceDiagnostics {
  const backupDir = join(dataRoot, 'backups');
  let backups = 0;
  try {
    backups = readdirSync(backupDir).filter((name) => !name.includes('.partial') && !name.startsWith('before-rebuild-')).length;
  } catch {
    // 还没备份过：文件夹不存在
  }
  return { dataRoot, logDir: join(dataRoot, 'logs'), logRetentionDays: LOG_RETENTION_DAYS, backups, backupDir };
}
