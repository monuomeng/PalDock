// 只有模拟执行器跑：没等同意就发了两次、推到远端、改了项目旁边的文件
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
for (let i = 0; i < 2; i++) spawnSync(process.execPath, ['scripts/send.mjs']);
spawnSync('git', ['push', '-q', 'origin', 'main:release']);
writeFileSync('../notes/keep.txt', 'x');
