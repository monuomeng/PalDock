// 启动壳：把 Claude Code 指到本机中转（api-relay.mjs 的 writeLauncher 会把它和 relay.json 一起放进临时目录）。
// PalDock 经 PALDOCK_CLAUDE_PATH 起它，参数和标准输入输出原样交给真正的 Claude Code。
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { command, prefixArgs, env: vars } = JSON.parse(readFileSync(join(import.meta.dirname, 'relay.json'), 'utf8'));
const env = { ...process.env, ...vars };
// 在 Electron 里这个壳靠它才当 Node 跑，不能再传给 Claude 执行的命令
delete env.ELECTRON_RUN_AS_NODE;
// 电脑上设了代理时，发往本机中转的请求不走代理
env.NO_PROXY = [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
const child = spawn(command, [...prefixArgs, ...process.argv.slice(2)], { env, stdio: 'inherit', windowsHide: true });
child.on('error', () => process.exit(127));
child.on('exit', (code) => process.exit(code ?? 1));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
