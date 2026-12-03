#!/usr/bin/env node
/**
 * AU-08 中途插话实测的总入口：先后跑 Codex 和 Claude 两个探测（两个 runtime 包 dist 下 probe.js 的插话模式），
 * 两边共用一个总时长上限，各自有次数上限；结果写到 e2e-results/au08/（不进仓库）。会花真实额度，要 Willem 同意后再跑。
 *
 *   node scripts/ux/au08-steer.mjs [--repeat 3] [--max-minutes 75] [--codex-effort low] [--codex-model M] [--claude-model haiku]
 *                                  [--only codex|claude] [--no-mapping] [--no-replay]
 *
 * --no-replay：这版 Claude Code 没有 --replay-user-messages 时用，不跑 L1、L2 的回放对照（少 2 × repeat 次）。
 * Claude Code 按产品的查找顺序找（PALDOCK_CLAUDE_PATH → PATH → ~/.local/bin、~/.claude/local → Claude 桌面版自带的那份）。
 *
 * 次数：Codex C1–C5 × repeat + 映射核对 2；Claude L1–L4 × repeat + L1、L2 回放对照 2 × repeat + 映射核对 2。
 * repeat 3 时 Codex 15 + 2、Claude 18 + 2，合计 37（插话 33 次，映射核对多出 4 次）。
 * 超了次数、总时长或单次超时（180 秒）就停，照实写进结果；失败的那次不自动重试。
 * Claude 每次跑完删掉这次产生的会话记录（--delete-sessions，只删会话 ID 对得上的）；Codex 用 ephemeral thread，不进历史。
 * 模拟执行器：设 PALDOCK_CODEX_PATH / PALDOCK_CLAUDE_PATH 指向两个 runtime 包 mock 目录下的模拟执行器。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : fallback;
};
const repeat = opt('--repeat', '3');
const deadlineAt = Date.now() + Number(opt('--max-minutes', '75')) * 60_000;
const only = opt('--only');
const mapping = argv.includes('--no-mapping') ? [] : ['--check-mapping'];
const out = join(root, 'e2e-results', 'au08');
mkdirSync(out, { recursive: true });

const common = ['--repeat', repeat, '--deadline-at', String(deadlineAt), ...mapping];
const runs = [
  { name: 'codex', script: 'packages/runtime-codex/dist/probe.js', args: ['--steer-all', '--effort', opt('--codex-effort', 'low'), ...(opt('--codex-model') ? ['--model', opt('--codex-model')] : [])] },
  { name: 'claude', script: 'packages/runtime-claude/dist/probe.js', args: ['--steer-all', ...(argv.includes('--no-replay') ? [] : ['--steer-replay']), '--delete-sessions', '--model', opt('--claude-model', 'haiku')] },
].filter((r) => !only || r.name === only);

const summary = { startedAt: new Date().toISOString(), repeat: Number(repeat), deadlineAt: new Date(deadlineAt).toISOString() };
for (const run of runs) {
  const startedAt = Date.now();
  // 每个探测自己也守着同一个截止时间；这里再多给 5 分钟收尾，防止卡死
  const child = spawnSync(process.execPath, [join(root, run.script), ...run.args, ...common], {
    cwd: root,
    encoding: 'utf8',
    timeout: Math.max(60_000, deadlineAt - Date.now() + 5 * 60_000),
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  const file = join(out, `${run.name}.json`);
  writeFileSync(file, child.stdout || '{}');
  let budget = null;
  try {
    budget = JSON.parse(child.stdout).au08?.budget ?? null;
  } catch {}
  summary[run.name] = { file, exitCode: child.status, killed: child.signal !== null, minutes: Math.round((Date.now() - startedAt) / 6000) / 10, budget };
}
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
