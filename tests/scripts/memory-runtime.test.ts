import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkFile, pinProblems, pthContent, sha256, treeDigest } from '../../scripts/memory/runtime-plan.mjs';
import { filler, rankOf, rankSummary, retrievalKind } from '../../scripts/memory/retrieval-plan.mjs';
import { ids, PROTOCOL_CASES } from '../../scripts/memory/protocol-cases.mjs';
import { startShim } from '../../scripts/memory/shim-client.mjs';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const pins = JSON.parse(read('scripts/memory/pins.json'));
const m0 = JSON.parse(read('scripts/m0/pins.json'));

describe('项目记忆运行时：钉子（P5-12）', () => {
  it('pins.json 齐全，和 M0 在 runner 上核过的那份数一致', () => {
    expect(pinProblems(pins)).toEqual([]);
    expect(pins.python.sha256).toBe(m0.pythons.find((p: { version: string }) => p.version === pins.python.version).sha256);
    expect(pins.octopMemory).toMatchObject({ version: m0.octopMemory.version, file: m0.octopMemory.file, url: m0.octopMemory.url, sha256: m0.octopMemory.sha256 });
  });

  it('钉子不对的报出来：地址不在官方来源、文件名对不上版本、不是嵌入版、缺大小', () => {
    const bad = structuredClone(pins);
    bad.python.url = 'https://example.com/python-3.15.3-embed-amd64.zip';
    bad.octopMemory.file = 'octop_memory-1.0.8-py3-none-any.whl';
    delete bad.octopMemory.bytes;
    expect(pinProblems(bad)).toEqual(['python 的地址', 'octopMemory 的大小', 'octopMemory 的地址', 'octopMemory 的文件名和版本对不上']);
    expect(pinProblems({ ...pins, python: { ...pins.python, file: 'python-3.15.3-amd64.exe', url: 'https://www.python.org/ftp/python/3.15.3/python-3.15.3-amd64.exe' } })).toEqual(['python 不是 Windows 64 位的嵌入版']);
  });

  it('下载到的文件：大小和 sha256 都对上才算', () => {
    const bytes = Buffer.from('编的内容');
    const pin = { file: 'x.zip', bytes: bytes.length, sha256: sha256(bytes) };
    expect(checkFile(pin, bytes).ok).toBe(true);
    expect(checkFile({ ...pin, bytes: bytes.length + 1 }, bytes).ok).toBe(false);
    expect(checkFile(pin, Buffer.from('编的内客')).ok).toBe(false);
  });

  it('._pth 改成固定三行，不开 import site；原文件里没有标准库 zip 的拒绝', () => {
    const original = 'python315.zip\r\n.\r\n\r\n# Uncomment to run site.main() automatically\r\n#import site\r\n';
    expect(pthContent(original, 'python315._pth')).toBe('python315.zip\r\n.\r\nsite-packages\r\n');
    expect(() => pthContent('python314.zip\n.\n', 'python315._pth')).toThrow('不是预期的嵌入版');
  });

  it('目录指纹和列举的先后、路径分隔符无关', () => {
    const files = [
      { path: 'site-packages\\octop_memory\\core.py', bytes: 3, sha256: 'a'.repeat(64) },
      { path: 'python.exe', bytes: 5, sha256: 'b'.repeat(64) },
    ];
    const one = treeDigest(files);
    expect(treeDigest([...files].reverse())).toEqual(one);
    expect(treeDigest([{ ...files[0], path: 'site-packages/octop_memory/core.py' }, files[1]])).toEqual(one);
    expect(one).toMatchObject({ files: 2, bytes: 8 });
  });
});

describe('项目记忆 runner 检查用的数据', () => {
  it('填充记忆：500 条互不相同、每条一行且不超过 300 字，每次生成都一样', () => {
    const a = filler(500);
    expect(new Set(a).size).toBe(500);
    expect(a.every((t: string) => t.length <= 300 && !/[\r\n]/.test(t))).toBe(true);
    expect(filler(500)).toEqual(a);
    expect(new Set(filler(600)).size).toBe(600);
  });

  it('排位：期望那条排第几（几条期望取最靠前的，不在是 0）；前 k 条的比例', () => {
    expect(rankOf(['乙'], ['甲', '乙', '丙'])).toBe(2);
    expect(rankOf(['丙', '甲'], ['甲', '乙', '丙'])).toBe(1);
    expect(rankOf(['丁'], ['甲'])).toBe(0);
    expect(rankSummary([1, 3, 4, 6, 9, 0, 21, 2])).toEqual({ 前3: 0.375, 前5: 0.5, 前8: 0.625, 前20: 0.75 });
    expect(rankSummary([])).toEqual({ 前3: null, 前5: null, 前8: null, 前20: null });
  });

  it('M0 测试集的四种 kind 映射到记忆的两种', () => {
    expect(['Decision', 'Fact', 'Preference', 'Task'].map(retrievalKind)).toEqual(['Decision', 'Fact', 'Fact', 'Fact']);
  });

  it('协议用例名字不重复，编号格式和垫片的校验一致', () => {
    const names = PROTOCOL_CASES.map((c: { name: string }) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThanOrEqual(14);
    const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    const shim = read('apps/desktop/memory/memshim.py');
    for (const [prefix, make] of [['ws', ids.project], ['mem', ids.mem], ['op', ids.op]] as const) {
      expect(make()).toMatch(new RegExp(`^${prefix}_${uuid}$`));
      expect(shim).toContain(`re.compile(rf"${prefix}_{UUID}\\Z")`);
    }
  });
});

describe('垫片和 workflow 的硬规矩（监督审 V1、V23）', () => {
  const shim = read('apps/desktop/memory/memshim.py');

  it('垫片不传 topic、metadata 只放编号、不开端口、不调要模型的路', () => {
    expect(shim).not.toMatch(/topic\s*=/);
    expect(shim).toContain('meta = {"mem": mem_id} if op_id is None else {"mem": mem_id, "op": op_id}');
    expect(shim).not.toMatch(/import (socket|http|urllib|asyncio)|from (socket|http|urllib)/);
    expect(shim).not.toMatch(/\.(capture|extract|promote_candidates|add_candidate)\(/);
  });

  it('workflow 只在带 [memrt] 时跑、只读权限、不留凭据、不用密钥、不传工件，先核对再解开', () => {
    const wf = read('.github/workflows/memory-runtime.yml');
    expect(wf).toContain("if: contains(github.event.head_commit.message, '[memrt]')");
    expect(wf).toMatch(/permissions:\n {2}contents: read\n/);
    expect(wf).toContain('persist-credentials: false');
    expect(wf).not.toMatch(/secrets\.|upload-artifact/);
    expect(wf.indexOf('fetch-runtime.mjs')).toBeLessThan(wf.indexOf('assemble-runtime.mjs'));
    expect(wf.indexOf('assemble-runtime.mjs')).toBeLessThan(wf.indexOf('runner-checks.mjs'));
  });
});

describe('runner 检查里的等待都有上限（R1）', () => {
  // 垫片换成一个只读不回的 node 脚本：模拟垫片卡住（两个平台都跑）
  it('请求到点没回：杀掉进程，回 timeout 并写明等的方法；之后的请求马上回「进程已退出」', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memrt-hang-'));
    try {
      const s = startShim({ root: dir, env: process.env, timeoutMs: 300, command: { file: process.execPath, args: ['-e', 'process.stdin.resume()', '--'] } });
      const first = await s.send('probe');
      expect(first.error).toMatchObject({ code: 'timeout' });
      expect(first.error.message).toContain('probe');
      expect(await s.exited).toMatchObject({ signal: 'SIGKILL' });
      const t = Date.now();
      expect((await s.send('list', { project: 'x' })).error).toMatchObject({ code: 'exited' });
      expect(Date.now() - t).toBeLessThan(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

