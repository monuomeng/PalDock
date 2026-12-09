#!/usr/bin/env node
// 设备核对（scripts/ux/device-checks.mjs）用的转接：PalDock 的适配器把它当成执行器起，它再原样起真正的执行器
// （DEVCHECK_TEE_TARGET，JSON：command、prefixArgs、env），stdin / stdout / stderr 原样转过去，
// 每一行 JSON 消息按 device-checks-plan.mjs 的 shapeOf 只留类型、编号、计数这些（不记正文），写到 DEVCHECK_TEE_LOG。
// 执行器退出时用同一个退出码退出；stdin 关了就关执行器的 stdin。
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { shapeOf } from './device-checks-plan.mjs';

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
createInterface({ input: process.stdin }).on('line', (line) => {
  note('in', line);
  child.stdin.write(`${line}\n`);
});
process.stdin.on('end', () => child.stdin.end());
createInterface({ input: child.stdout }).on('line', (line) => {
  note('out', line);
  process.stdout.write(`${line}\n`);
});
child.stdin.on('error', () => {});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
