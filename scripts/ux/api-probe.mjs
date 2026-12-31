#!/usr/bin/env node
// 用 Console 的 API Key 说一句话：看 Key 能不能用、Console 扣的是不是赠送额度。会花真实的钱，Willem 确认后才跑。
//   node scripts/ux/api-probe.mjs --real [--model claude-opus-5-6] [--max-usd 1]
// 上限是硬的：每个请求发出去之前按最坏的算，会超就不发。Key 在终端里手动输入，不显示、不落盘。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askKey, credentialVars, scanForKey, startRelay } from './api-relay.mjs';
import { askOnce } from './api-session.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const fail = (text) => (console.error(text), process.exit(4));
if (!argv.includes('--real')) fail('会花真实的钱：确认过再加 --real');
const capUsd = Number(opt('--max-usd', '1'));
if (!(capUsd > 0 && capUsd <= 1)) fail('--max-usd 只能大于 0、不超过 1');
const vars = credentialVars(process.env);
if (vars.length) fail(`环境变量里有 ${vars.join('、')}：先删掉再跑，Key 只在提示时手动输入`);

const key = await askKey().catch((error) => fail(error.message));
const work = mkdtempSync(join(tmpdir(), 'pd-api-'));
const relay = await startRelay({ key, capUsd, hard: true });
const startedAt = Date.now();
const out = { ok: false };
try {
  const r = await askOnce({ work, relay, prompt: '只回复两个字：收到', model: opt('--model', 'claude-opus-5-6'), env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4000' } });
  Object.assign(out, { ok: r.end.type === 'completed', version: r.version, source: r.source, ...(r.end.type === 'completed' ? {} : { why: String(r.end.message ?? r.end.type).slice(0, 400) }) });
} catch (error) {
  out.why = error.message.slice(0, 200);
} finally {
  await relay.close();
  Object.assign(out, { seconds: Math.round((Date.now() - startedAt) / 1000), ...relay.state(), keyScan: scanForKey([work], key) });
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
console.log(JSON.stringify(out, null, 1));
if (/anthropic-workspace-id/.test(out.why ?? '')) console.log('这个 Key 的范围是整个组织：在 Console 新建一个，Scope 选那个有花费上限的工作区。没有花钱。');
console.log(out.ok ? '通了。美元是按价目表算的；去 Console 的 Billing 页看余额少了多少、扣的是不是赠送额度。' : '没通，没有改用套餐。');
process.exitCode = out.ok && out.keyScan.hits === 0 ? 0 : 1;
