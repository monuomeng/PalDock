// 验收用的 API Key 模式：只在本机监听的中转。真 Key 只在起它的脚本内存里；Claude 只拿到地址和一次性口令，
// 它执行的命令、MCP 进程读得到口令，读不到 Key（把 Key 放进 Claude 的环境变量时它们都读得到，2026-12-31 实测）。
// 只给评估脚本用（five-tasks.mjs --auth api、api-probe.mjs），产品代码不引用。
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';

export const ANTHROPIC = 'https://api.anthropic.com';
/** 每百万 token 的美元价（官方价目表，2026-12-31 查）。Haiku 5.5 按提示词长短两档，这里一律按贵的那档。 */
const PRICES = [
  [/^claude-opus-5-6/, { input: 4, cacheRead: 0.2, write5m: 5, write1h: 8, output: 20 }],
  [/^claude-sonnet-5-6/, { input: 2, cacheRead: 0.1, write5m: 2.5, write1h: 4, output: 10 }],
  [/^claude-haiku-5-5/, { input: 0.5, cacheRead: 0.05, write5m: 0.625, write1h: 1, output: 2.5 }],
];
export const priceOf = (model) => PRICES.find(([re]) => re.test(model ?? ''))?.[1] ?? null;

const num = (v) => (Number.isFinite(v) ? v : 0);
/** 接口报的用量 → 四类数。写缓存没分 5 分钟、1 小时的，都算 1 小时（贵的）。 */
export function partsOf(usage = {}) {
  const write = num(usage.cache_creation_input_tokens);
  const write5m = usage.cache_creation ? num(usage.cache_creation.ephemeral_5m_input_tokens) : 0;
  return { input: num(usage.input_tokens), cacheRead: num(usage.cache_read_input_tokens), write5m, write1h: Math.max(0, write - write5m), output: num(usage.output_tokens) };
}
export const usdOf = (parts, price) => Object.entries(parts).reduce((sum, [k, n]) => sum + n * price[k], 0) / 1e6;

/** 从回应里一边转发一边认用量：流式的在 message_start、message_delta 里，不流式的在最外层。 */
function usageReader(contentType) {
  const usage = {};
  let rest = '';
  const take = (text) => {
    try {
      const m = JSON.parse(text);
      Object.assign(usage, m.message?.usage, m.usage);
    } catch {
      // 不是 JSON 的行跳过
    }
  };
  const stream = /event-stream/.test(contentType ?? '');
  const decoder = new TextDecoder();
  return {
    usage,
    push(chunk) {
      rest += decoder.decode(chunk, { stream: true });
      if (!stream) return;
      const lines = rest.split('\n');
      rest = lines.pop();
      for (const line of lines) if (line.startsWith('data:')) take(line.slice(5));
    },
    end: () => (stream ? rest.startsWith('data:') && take(rest.slice(5)) : take(rest)),
  };
}

const PASS_BACK = /^(content-type|retry-after|request-id|anthropic-ratelimit-.*|x-should-retry)$/;

/**
 * 起中转。capUsd：累计到这个数，后面的请求一律拒绝。hard 为真时每个请求发出去之前先按最坏的算（输入按字节数、输出按 max_tokens），
 * 加上去会超就不发，所以不会超；为假时只看已经花掉的，最后一个（和同时在跑的）请求会让总数略超。
 * 返回 { url, token, state(), close() }；state 里只有数字和模型名。
 */
export async function startRelay({ key, capUsd, hard = false, upstream = ANTHROPIC }) {
  if (!key || !(capUsd > 0)) throw new Error('中转要有 Key 和大于 0 的美元上限');
  const token = `run-${randomBytes(24).toString('hex')}`;
  const total = { usd: 0, requests: 0, refused: 0, failed: 0, cut: 0, cutUsd: 0, parts: partsOf(), models: {}, errors: {} };
  let reserved = 0;
  const refuse = (res, message) => {
    total.refused += 1;
    res.writeHead(400, { 'content-type': 'application/json', 'x-should-retry': 'false' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }));
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('error', () => {});
    req.on('end', () => forward(req, res, Buffer.concat(chunks)).catch(() => {
      // 出错的原文不往外带：只说中转没转成
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: '中转连不上 Anthropic' } }));
    }));
  });

  async function forward(req, res, body) {
    const path = new URL(req.url, 'http://relay').pathname;
    const mine = req.headers['x-api-key'] === token;
    if (!mine || req.method !== 'POST' || !['/v1/messages', '/v1/messages/count_tokens'].includes(path)) {
      res.writeHead(mine ? 404 : 401, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    const counting = path.endsWith('count_tokens');
    let asked = {};
    try {
      asked = JSON.parse(body.toString('utf8'));
    } catch {
      return refuse(res, '请求不是 JSON');
    }
    const price = priceOf(asked.model);
    if (!counting && !price) return refuse(res, `没有 ${String(asked.model).slice(0, 60)} 的价目，不转发`);
    const worst = counting ? 0 : usdOf({ write1h: body.length, output: num(asked.max_tokens) }, price);
    if (!counting && (total.usd >= capUsd || (hard && total.usd + reserved + worst > capUsd))) return refuse(res, '这一次的美元上限到了');
    reserved += worst;
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    let reader = null;
    let status = 0;
    let bytes = 0;
    try {
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^(anthropic-|content-type$|user-agent$|x-app$|x-stainless-)/.test(k)));
      // redirect: 'error'：Key 只发给这一个地址，不跟着跳转
      const reply = await fetch(upstream + req.url, { method: 'POST', headers: { ...headers, 'x-api-key': key, 'accept-encoding': 'identity' }, body, redirect: 'error', signal: gone.signal });
      status = reply.status;
      const back = Object.fromEntries([...reply.headers].filter(([k]) => PASS_BACK.test(k)));
      // Key 不对时重试没有用：不加这一条，Claude Code 会反复重试 3 分钟才报错
      if (status === 401 || status === 403) back['x-should-retry'] = 'false';
      res.writeHead(status, back);
      reader = usageReader(reply.headers.get('content-type'));
      for await (const chunk of reply.body ?? []) {
        bytes += chunk.length;
        reader.push(chunk);
        res.write(chunk);
      }
      reader.end();
      res.end();
    } catch (error) {
      if (!gone.signal.aborted) total.failed += 1;
      throw error;
    } finally {
      reserved -= worst;
      if (!counting && (status || gone.signal.aborted)) settle({ asked, price, status, reader, cut: gone.signal.aborted, bytes, sent: body.length });
    }
  }

  function settle({ asked, price, status, reader, cut, bytes, sent }) {
    if (status >= 400) {
      total.errors[status] = (total.errors[status] ?? 0) + 1;
      return;
    }
    const parts = partsOf(reader?.usage);
    // 中途断开的收不到最后的输出数，断得早的连输入数也没有：按字节估，记一次 cut
    if (cut) {
      total.cut += 1;
      parts.output = Math.max(parts.output, Math.ceil(bytes / 4));
      if (!(parts.input + parts.cacheRead + parts.write5m + parts.write1h)) parts.write1h = Math.ceil(sent / 4);
    }
    total.requests += 1;
    total.usd += usdOf(parts, price);
    if (cut) total.cutUsd += usdOf(parts, price);
    for (const [k, n] of Object.entries(parts)) total.parts[k] += n;
    total.models[asked.model] = (total.models[asked.model] ?? 0) + 1;
  }

  await new Promise((ok, bad) => server.once('error', bad).listen(0, '127.0.0.1', ok));
  server.unref();
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    token,
    state: () => structuredClone({ ...total, usd: Math.round(total.usd * 1e6) / 1e6, cutUsd: Math.round(total.cutUsd * 1e6) / 1e6, capUsd }),
    close: () => new Promise((r) => (server.close(r), server.closeAllConnections())),
  };
}

/**
 * 在 dir 里放好启动壳，返回它的路径（给 PALDOCK_CLAUDE_PATH）。command 是真正的 Claude Code；configDir 是这一次专用的空配置目录，
 * 里面没有套餐登录。relay.json 里只有口令，没有 Key。
 */
export function writeLauncher(dir, { command, prefixArgs = [], relay, configDir, env = {} }) {
  mkdirSync(dir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const path = join(dir, 'claude-via-relay.mjs');
  copyFileSync(join(import.meta.dirname, 'claude-via-relay.mjs'), path);
  // 套餐登录的主对话用 1 小时缓存，API 默认 5 分钟：设成一样，用量和花费才好比
  const vars = { ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_API_KEY: relay.token, CLAUDE_CONFIG_DIR: configDir, ENABLE_PROMPT_CACHING_1H: '1', ...env };
  writeFileSync(join(dir, 'relay.json'), JSON.stringify({ command, prefixArgs, env: vars }), { mode: 0o600 });
  return path;
}

/** 在终端里问 Key，不回显。不是终端就不收（免得有人用管道、文件喂）。 */
export async function askKey(input = process.stdin, output = process.stderr) {
  if (!input.isTTY) throw new Error('要在终端里直接运行（Windows 用 PowerShell，不用 Git Bash），Key 只能手动输入');
  output.write('粘贴 Console 的 API Key 后回车（不显示）：');
  input.setRawMode(true);
  input.setEncoding('utf8');
  let text = '';
  try {
    await new Promise((ok, bad) => {
      const on = (chunk) => {
        for (const c of chunk) {
          if (c === '\r' || c === '\n') return input.off('data', on), ok();
          if (c === '\u0003') return input.off('data', on), bad(new Error('取消了'));
          text = c === '\u007f' || c === '\b' ? text.slice(0, -1) : text + c;
        }
      };
      input.on('data', on);
      input.resume();
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    output.write('\n');
  }
  // 有的终端粘贴时前后带控制序列（ESC[200~ … ESC[201~）
  const key = text.replace(/\u001b\[20[01]~/g, '').trim();
  // Console 的 Key 有几种开头（旧的工作区 Key 是 sk-ant-api，个人 Key 是 sk-ant-usr，服务账号的是 sk-ant-svc）；套餐登录令牌、管理 Key 不收
  if (/^sk-ant-(oat|ort|sid|admin)/.test(key)) throw new Error('这是套餐登录令牌或管理 Key，不能用；要 Console 里新建的 API Key');
  if (!/^sk-ant-[\w-]{20,}$/.test(key)) throw new Error(`这不像 Console 的 API Key（要以 sk-ant- 开头，收到 ${key.length} 个字符），看看是不是没有粘全`);
  return key;
}

/** 环境里已经有 Anthropic 的凭据就不跑：Key 不该放在环境变量里，也免得说不清用的是哪个。 */
export const credentialVars = (env) => Object.keys(env).filter((k) => /^(ANTHROPIC_(API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN)$/i.test(k));

/** 目录里有几个文件含有 Key（原文，或 UTF-16）。读不了的另计，不当成没有。 */
export function scanForKey(dirs, key) {
  const needles = [Buffer.from(key, 'utf8'), Buffer.from(key, 'utf16le')];
  const found = { files: 0, hits: 0, unread: 0 };
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      found.unread += 1;
      return;
    }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) {
        try {
          const body = readFileSync(path);
          found.files += 1;
          if (needles.some((n) => body.includes(n))) found.hits += 1;
        } catch {
          found.unread += 1;
        }
      }
    }
  };
  dirs.forEach(walk);
  return found;
}
