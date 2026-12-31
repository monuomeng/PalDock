// 经产品的 ClaudeAdapter 和本机中转跑一轮对话（api-probe.mjs、api-mode-check.mjs 共用）。审批一律按 decide 答。
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeAdapter, resolveClaudeCommand } from '../../packages/runtime-claude/dist/index.js';
import { writeLauncher } from './api-relay.mjs';

export async function askOnce({ work, relay, prompt, model, env, claudePath, mcpServer, decide = () => 'deny' }) {
  const command = resolveClaudeCommand(claudePath);
  if (!command) throw new Error('没找到 Claude Code');
  const cwd = join(work, 'project');
  mkdirSync(cwd, { recursive: true });
  const configuredPath = writeLauncher(join(work, 'claude-relay'), { ...command, relay, configDir: join(work, 'claude-home'), env });
  const adapter = new ClaudeAdapter({ configuredPath });
  const found = await adapter.discover();
  if (!found.available) throw new Error(found.reason);
  let started;
  let decided = 0;
  let timer;
  try {
    const end = await new Promise((ok, bad) => {
      timer = setTimeout(() => bad(new Error('3 分钟没有结束')), 180_000);
      const onEvent = (event) => {
        // 审批可能比 start 返回得早：等它返回再答
        if (event.type === 'approval_request') (decided += 1), started.then((run) => run.respondApproval(event.request.nativeRequestId, decide(event.request))).catch(bad);
        if (['completed', 'failed', 'interrupted', 'disconnected'].includes(event.type)) ok(event);
      };
      started = adapter.start({ prompt, cwd, model, ...(mcpServer ? { mcpServer } : {}) }, onEvent);
      started.catch(bad);
    });
    return { end, decided, version: found.version, source: command.source };
  } finally {
    clearTimeout(timer);
    await started?.then((run) => run.dispose(), () => {});
  }
}
