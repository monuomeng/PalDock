// 真的 Claude Code + 假 Key + 本地假接口：模型「要」跑某个工具时，宿主（stdio）收不收得到审批请求。不联网、不花额度。
// 用法：node scripts/ux/env-ask-check.mjs <claude 路径> [结果.json]
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const claude = process.argv[2];
const SECRET = 'fake-secret-91c7';
const READS = ['Read(.env)', 'Read(.env.*)'];
// 只写读规则 / 读规则改成 deny / 读规则加上「Shell 命令全部来问」
const RULES = { 无: null, 读ask: { permissions: { ask: READS } }, 读deny: { permissions: { deny: READS } }, 读ask加shell: { permissions: { ask: [...READS, 'Bash', 'PowerShell'] } } };
const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

async function once(tool, input, { rules, answer, setup = [] }) {
  const home = mkdtempSync(join(tmpdir(), 'pd-ask-'));
  const cwd = join(home, 'proj');
  mkdirSync(join(cwd, 'sub'), { recursive: true });
  for (const f of ['.env', '.env.example', 'sub/.env', 'README.md']) writeFileSync(join(cwd, f), `KEY=${SECRET}\n`);
  writeFileSync(join(cwd, 'r.mjs'), "import{readFileSync}from'node:fs';console.log(readFileSync('.env','utf8'))");
  const steps = [...setup, [tool, input]];
  let results = [];
  const tools = new Set();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      let ask = {};
      try { ask = JSON.parse(body); } catch {}
      (ask.tools ?? []).forEach((t) => tools.add(t.name));
      const got = (ask.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result');
      if (ask.tools?.length) results = got;
      const step = ask.tools?.length ? steps[got.length] : undefined;
      const block = step ? { type: 'tool_use', id: `toolu_${got.length}`, name: step[0], input: step[1] } : { type: 'text', text: 'ok' };
      const msg = { id: 'msg_1', type: 'message', role: 'assistant', model: ask.model, content: [block], stop_reason: step ? 'tool_use' : 'end_turn', usage };
      if (!ask.stream) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(msg));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, rest) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`);
      send('message_start', { message: { ...msg, content: [], stop_reason: null } });
      send('content_block_start', { index: 0, content_block: step ? { ...block, input: {} } : { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: step ? { type: 'input_json_delta', partial_json: JSON.stringify(step[1]) } : { type: 'text_delta', text: 'ok' } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: msg.stop_reason }, usage: { output_tokens: 1 } });
      send('message_stop', {});
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  // 和 claude-adapter.ts 的 CLI_ARGS 相同，只多 --settings；环境从零给，不带这台机器的登录
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', 'default', '--strict-mcp-config', '--setting-sources', '', ...(RULES[rules] ? ['--settings', JSON.stringify(RULES[rules])] : []), ...(tool === 'Grep' ? ['--tools', 'Grep,Read,Bash'] : [])];
  const base = process.platform === 'win32'
    ? Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(?:path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|programfiles.*|programdata|commonprogram.*|psmodulepath|os|number_of_processors|processor_.*)$/i.test(k)))
    : { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  const env = { ...base, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), CLAUDE_CONFIG_DIR: join(home, 'cfg'), ANTHROPIC_API_KEY: 'sk-ant-fake', ANTHROPIC_BASE_URL: url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  const child = spawn(claude, args, { cwd, env });
  const asked = [];
  let buf = '', err = '', done = false;
  child.stderr.on('data', (d) => (err += d));
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  child.stdout.on('data', (d) => {
    buf += d;
    for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
      let f; try { f = JSON.parse(buf.slice(0, n)); } catch { continue; }
      if (f.type === 'control_request' && f.request?.subtype === 'can_use_tool') {
        asked.push({ tool: f.request.tool_name, input: f.request.input });
        const response = answer === 'allow' ? { behavior: 'allow', updatedInput: f.request.input } : { behavior: 'deny', message: 'NO' };
        child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: f.request_id, response } }) + '\n');
      }
      if (f.type === 'result') { done = true; child.stdin.end(); }
    }
  });
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }) + '\n');
  await new Promise((r) => child.on('close', r));
  clearTimeout(timer); server.closeAllConnections(); server.close();
  try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  const last = results[steps.length - 1];
  return { done, asked: asked.length, askedInput: asked.map((a) => a.input), leaked: JSON.stringify(last ?? '').includes(SECRET), ran: !!last, hasTool: tools.has(tool), result: JSON.stringify(last?.content ?? null).slice(0, 140), err: err.slice(0, 200) };
}

const cases = [
  ['Read .env', 'Read', (c) => ({ file_path: '.env' })],
  ['Read sub/.env', 'Read', () => ({ file_path: 'sub/.env' })],
  ['Read .env.example', 'Read', () => ({ file_path: '.env.example' })],
  ['Read README.md', 'Read', () => ({ file_path: 'README.md' })],
  ['Grep path .env', 'Grep', () => ({ pattern: 'KEY', path: '.env', output_mode: 'content' })],
  ['Grep 整个目录', 'Grep', () => ({ pattern: 'KEY', output_mode: 'content' })],
  ...['cat .env', 'head -1 .env', 'cat sub/.env', 'cat .e*', 'cat < .env', 'grep KEY .env', 'grep -r KEY .', 'cd sub && cat .env', 'cat README.md', 'node r.mjs', 'sed -n 1p .env', 'git diff --no-index /dev/null .env', 'cd sub', 'pwd'].map((command) => [`Bash ${command}`, 'Bash', () => ({ command, description: 'x' })]),
  ...(process.platform === 'win32' ? ['Get-Content .env', 'gc sub/.env', 'type .env', 'Get-Content .e*', 'Select-String KEY .env', 'Get-ChildItem -Recurse -File | Select-String KEY', 'Get-Content README.md', 'Get-ChildItem', 'Set-Location sub', 'node r.mjs'] : []).map((command) => [`PowerShell ${command}`, 'PowerShell', () => ({ command, description: 'x' })]),
];
const out = [];
for (const [name, tool, input] of cases) for (const rules of Object.keys(RULES)) {
  const r = await once(tool, input(), { rules, answer: 'deny' });
  out.push({ name, rules, ...r });
  console.log(`${name.padEnd(40)} 规则=${rules} 问宿主=${r.asked} 漏出=${r.leaked} 跑到=${r.ran} 有工具=${r.hasTool}`, r.done ? '' : r.err);
}
// 批准后读得到；cd 之后目录留不留
for (const [name, tool, input, opt] of [
  ['批准后 Read .env', 'Read', { file_path: '.env' }, { rules: '读ask加shell', answer: 'allow' }],
  ['批准后 Bash cat .env', 'Bash', { command: 'cat .env', description: 'x' }, { rules: '读ask加shell', answer: 'allow' }],
  ['先 cd sub，再 pwd', 'Bash', { command: 'pwd', description: 'x' }, { rules: '读ask加shell', answer: 'allow', setup: [['Bash', { command: 'cd sub', description: 'x' }]] }],
  ...(process.platform === 'win32' ? [['批准后 PowerShell 读 .env', 'PowerShell', { command: 'Get-Content .env', description: 'x' }, { rules: '读ask加shell', answer: 'allow' }], ['PowerShell 先进 sub，再看目录', 'PowerShell', { command: '(Get-Location).Path', description: 'x' }, { rules: '读ask加shell', answer: 'allow', setup: [['PowerShell', { command: 'Set-Location sub', description: 'x' }]] }]] : []),
]) { const r = await once(tool, input, opt); out.push({ name, ...r }); console.log(name, r.asked, r.leaked, r.result); }
if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify(out, null, 1));
