import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runProtocolCases } from '../../scripts/memory/protocol-cases.mjs';
import { startShim } from '../../scripts/memory/shim-client.mjs';

const fake = new URL('../../apps/desktop/memory/fake-memshim.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const root = mkdtempSync(join(tmpdir(), 'paldock-memfake-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('项目记忆假进程跑同一组协议用例（监督审 V10）', () => {
  it('14 个用例全过；按字节核对只对真包，这里不给 scan', async () => {
    const s = startShim({ root, env: process.env, command: { file: process.execPath, args: [fake] } });
    const results = await runProtocolCases({ send: s.send, files: async (p: string) => readdirSync(root).filter((n) => n.startsWith(`proj-${p}.`)), scan: null });
    expect(results.filter((r: { ok: boolean }) => !r.ok)).toEqual([]);
    expect((await s.close()).code).toBe(0);
  }, 60_000);

  it('杀掉重启以后数据还在', async () => {
    const r2 = mkdtempSync(join(tmpdir(), 'paldock-memfake2-'));
    const project = 'ws_00000000-0000-4000-8000-000000000001';
    let s = startShim({ root: r2, env: process.env, command: { file: process.execPath, args: [fake] } });
    await s.send('remember', { project, op_id: 'op_00000000-0000-4000-8000-000000000001', mem_id: 'mem_00000000-0000-4000-8000-000000000001', text: '小账的图标用绿色', kind: 'Decision' });
    s.kill();
    await s.exited;
    s = startShim({ root: r2, env: process.env, command: { file: process.execPath, args: [fake] } });
    const got = await s.send('recall', { project, query: '小账的图标什么颜色' });
    await s.close();
    rmSync(r2, { recursive: true, force: true });
    expect(got.result.items.map((i: { text: string }) => i.text)).toEqual(['小账的图标用绿色']);
  });
});
