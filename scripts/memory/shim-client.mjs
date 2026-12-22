// 项目记忆垫片的一个最小客户端（runner 上的检查用；产品里由本地服务的看管代码起进程）：一行一个 JSON，按 id 对回答。
import { spawn } from 'node:child_process';
import { join } from 'node:path';

/**
 * 起一个垫片。rtDir：运行时目录（python.exe、memshim.py 都在里面）；root：数据目录；env：白名单环境变量。
 * script：默认 memshim.py，崩溃测试换成包了一层的脚本。timeoutMs：单个请求最多等多久。
 */
export function startShim({ rtDir, root, env, script = 'memshim.py', flags = ['-I', '-B', '-X', 'utf8'], timeoutMs = 120_000, command }) {
  // command：换一个说同样协议的程序（假进程：{ file: node, args: [fake-memshim.mjs] }）
  const [file, args] = command ? [command.file, command.args] : [join(rtDir, 'python.exe'), [...flags, join(rtDir, script)]];
  const child = spawn(file, [...args, '--root', root], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  // 中文字可能被切在两块数据之间：按 UTF-8 解码后再拼
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const waiting = new Map();
  let buf = '';
  let stderr = '';
  let id = 0;
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        stderr += `[stdout 不是 JSON] ${line.slice(0, 200)}\n`;
        continue;
      }
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  // 'close' 在 stdio 都读完以后才来：退出码和最后几行 stderr 一起拿到
  const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  child.on('exit', () => {
    for (const done of waiting.values()) done({ error: { code: 'exited', message: '进程已退出' } });
    waiting.clear();
  });
  child.stdin.on('error', () => {}); // 进程先退了再写：交给 exit 那边回「进程已退出」
  /** 发一个请求，回 { result } 或 { error: { code, message } }，另带 ms。 */
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const n = ++id;
      const t = Date.now();
      // 到点没回：杀掉进程（后面的请求马上回「进程已退出」，不再一个个干等），记下等的是哪个方法
      const timer = setTimeout(() => {
        waiting.delete(n);
        child.kill('SIGKILL');
        resolve({ error: { code: 'timeout', message: `${method} 超过 ${timeoutMs} 毫秒没回，已杀掉进程` }, ms: Date.now() - t });
      }, timeoutMs);
      waiting.set(n, (msg) => {
        clearTimeout(timer);
        resolve({ ...msg, ms: Date.now() - t });
      });
      if (child.exitCode !== null || child.signalCode !== null) return waiting.get(n)({ error: { code: 'exited', message: '进程已退出' } });
      child.stdin.write(`${JSON.stringify({ id: n, method, params })}\n`);
    });
  /** 正常关：关掉 stdin，垫片读到结束自己退；waitMs 内不退就杀。 */
  const close = async (waitMs = 10_000) => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), waitMs);
    const r = await exited;
    clearTimeout(timer);
    return r;
  };
  return { send, close, exited, pid: child.pid, stderr: () => stderr, kill: () => child.kill('SIGKILL') };
}
