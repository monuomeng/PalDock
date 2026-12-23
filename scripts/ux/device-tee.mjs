#!/usr/bin/env node
// 设备核对（scripts/ux/device-checks.mjs）用的转接：PalDock 的适配器把它当成执行器起，它再原样起真正的执行器
// （DEVCHECK_TEE_TARGET，JSON：command、prefixArgs、env），stdin / stdout / stderr 原样转过去，
// 每一行 JSON 消息按 device-checks-plan.mjs 的 shapeOf 只留类型、编号、计数这些（不记正文），写到 DEVCHECK_TEE_LOG。
// 执行器退出时用同一个退出码退出；stdin 关了就关执行器的 stdin。
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { shapeOf } from './device-checks-plan.mjs';

/**
 * 按行收一条条 JSON：只按 \n 切，行尾多出的 \r 由 JSON.parse 当空白；和真进程（PalDock 的 readFrames、MCP 桥）切法一样。
 * 不用 readline：Node 24 的 readline 把没转义的 U+2028 / U+2029 也当换行，JSON.stringify 不转义这两个字符。
 * 流结束时没收尾的半行也交出去（和 readline 一样）。
 */
function onLines(stream, handle) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      handle(line);
    }
  });
  stream.on('end', () => {
    const rest = buffer;
    buffer = '';
    if (rest) handle(rest);
  });
}

const target = JSON.parse(process.env.DEVCHECK_TEE_TARGET ?? '{}');
const log = process.env.DEVCHECK_TEE_LOG;
const runtime = process.env.DEVCHECK_TEE_RUNTIME ?? 'claude';
if (!target.command || !log) {
  process.stderr.write('device-tee：缺 DEVCHECK_TEE_TARGET 或 DEVCHECK_TEE_LOG\n');
  process.exit(2);
}
const startedAt = Date.now();
const env = { ...process.env, ...target.env };
for (const key of ['DEVCHECK_TEE_TARGET', 'DEVCHECK_TEE_LOG', 'DEVCHECK_TEE_RUNTIME']) delete env[key];
const child = spawn(target.command, [...(target.prefixArgs ?? []), ...process.argv.slice(2)], { env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });

const note = (dir, line) => {
  const shape = shapeOf(line, dir, runtime);
  if (shape) appendFileSync(log, `${JSON.stringify({ ms: Date.now() - startedAt, ...shape })}\n`);
};
onLines(process.stdin, (line) => {
  note('in', line);
  child.stdin.write(`${line}\n`);
});
process.stdin.on('end', () => child.stdin.end());
onLines(child.stdout, (line) => {
  note('out', line);
  process.stdout.write(`${line}\n`);
});
child.stdin.on('error', () => {});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
