import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkFile, pinProblems, pthContent, sha256, treeDigest } from '../../scripts/memory/runtime-plan.mjs';
import { filler, rankOf, rankSummary, retrievalKind } from '../../scripts/memory/retrieval-plan.mjs';
import { ids, PROTOCOL_CASES } from '../../scripts/memory/protocol-cases.mjs';
import { startShim } from '../../scripts/memory/shim-client.mjs';
import { MANIFEST, runtimeManifest, runtimeProblems, walkTree } from '../../scripts/memory/runtime-tree.mjs';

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

describe('运行时目录的清单和核对（打包接线）', () => {
  const shimPath = new URL('../../apps/desktop/memory/memshim.py', import.meta.url);
  const shim = readFileSync(shimPath);

  /** 一个假的「拼好的」运行时目录：几样必需文件 + 垫片 + 按 pins.json 写的 runtime.json。不是真 Python，不运行。 */
  function fakeRuntime(root: string) {
    mkdirSync(join(root, 'site-packages', 'octop_memory'), { recursive: true });
    writeFileSync(join(root, 'python.exe'), 'not really python');
    writeFileSync(join(root, 'python315.zip'), 'stdlib');
    writeFileSync(join(root, 'python315._pth'), 'python315.zip\r\n.\r\nsite-packages\r\n');
    writeFileSync(join(root, 'site-packages', 'octop_memory', '__init__.py'), '');
    copyFileSync(shimPath, join(root, 'memshim.py'));
    writeFileSync(join(root, MANIFEST), JSON.stringify(runtimeManifest(root, pins, 'python315._pth')));
  }

  function withDir(fn: (dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'paldock-rt-'));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('拼好的目录核对通过；清单不算 runtime.json 自己，路径和 pins.json 的版本、sha256 都记下', () => {
    withDir((dir) => {
      fakeRuntime(dir);
      expect(runtimeProblems(dir, pins, shim)).toEqual([]);
      const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
      expect(manifest).toMatchObject({ python: '3.15.3', octopMemory: '1.0.7', pythonSha256: pins.python.sha256, wheelSha256: pins.octopMemory.sha256, pth: 'python315._pth' });
      expect(manifest.tree.files).toBe(5);
      expect(walkTree(dir).length).toBe(6);
    });
  });

  it('没拼、清单坏了、改了一个字节、多一个文件、少一个文件、垫片是旧的、版本和钉子不一样：都报出来', () => {
    withDir((dir) => {
      expect(runtimeProblems(join(dir, 'none'), pins, shim)[0]).toMatch(/没有运行时目录/);
      fakeRuntime(dir);
      writeFileSync(join(dir, MANIFEST), '{');
      expect(runtimeProblems(dir, pins, shim)).toEqual([`${MANIFEST} 读不到或不是 JSON`]);
    });
    const cases: [string, (dir: string) => void, RegExp][] = [
      ['改一个字节', (d) => writeFileSync(join(d, 'python315.zip'), 'stdlic'), /目录指纹/],
      ['多一个文件', (d) => writeFileSync(join(d, 'site-packages', 'extra.pth'), 'x'), /目录指纹/],
      ['少一个文件', (d) => rmSync(join(d, 'python315.zip')), /目录指纹/],
      ['缺 python.exe', (d) => rmSync(join(d, 'python.exe')), /缺 python\.exe/],
      ['缺 octop_memory', (d) => rmSync(join(d, 'site-packages', 'octop_memory'), { recursive: true }), /缺 site-packages.octop_memory/],
      ['垫片是旧的', (d) => writeFileSync(join(d, 'memshim.py'), 'old shim'), /memshim\.py 和仓库里的不一样/],
      [
        '版本和钉子不一样',
        (d) => {
          const m = JSON.parse(readFileSync(join(d, MANIFEST), 'utf8'));
          writeFileSync(join(d, MANIFEST), JSON.stringify({ ...m, octopMemory: '1.0.6' }));
        },
        /octopMemory 和 pins.json 不一样/,
      ],
    ];
    for (const [name, change, problem] of cases) {
      withDir((dir) => {
        fakeRuntime(dir);
        change(dir);
        expect(runtimeProblems(dir, pins, shim).join('；'), name).toMatch(problem);
      });
    }
  });

  it('electron-builder：只在 win 带 memory-runtime（不进 asar），mac 和公共配置不带；afterPack 接上核对', () => {
    const build = JSON.parse(read('apps/desktop/package.json')).build;
    expect(build.win.extraResources).toEqual([{ from: '../../.cache/memory-runtime/memory-runtime', to: 'memory-runtime', filter: ['**/*'] }]);
    expect(build.extraResources).toBeUndefined();
    expect(build.mac.extraResources).toBeUndefined();
    expect(JSON.stringify(build.files)).not.toContain('memory-runtime');
    expect(build.afterPack).toBe('./build/after-pack.cjs');
  });

  it('afterPack：Windows 包里的运行时对不上就让打包失败，对上了放行；macOS 包不核', async () => {
    const afterPack = createRequire(import.meta.url)('../../apps/desktop/build/after-pack.cjs').default as (c: { electronPlatformName: string; appOutDir: string }) => Promise<void>;
    const dir = mkdtempSync(join(tmpdir(), 'paldock-pack-'));
    try {
      await expect(afterPack({ electronPlatformName: 'darwin', appOutDir: dir })).resolves.toBeUndefined();
      await expect(afterPack({ electronPlatformName: 'win32', appOutDir: dir })).rejects.toThrow(/安装包里的项目记忆运行时不对：没有运行时目录/);
      fakeRuntime(join(dir, 'resources', 'memory-runtime'));
      await expect(afterPack({ electronPlatformName: 'win32', appOutDir: dir })).resolves.toBeUndefined();
      writeFileSync(join(dir, 'resources', 'memory-runtime', 'memshim.py'), 'old shim');
      await expect(afterPack({ electronPlatformName: 'win32', appOutDir: dir })).rejects.toThrow(/memshim\.py 和仓库里的不一样/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[win-pack]：先取文件核对、再拼目录、再打包；拼目录前不跳过核对', () => {
    const wf = read('.github/workflows/win-package.yml');
    const fetchAt = wf.indexOf('node scripts/memory/fetch-runtime.mjs --out .cache/memory-runtime');
    const assembleAt = wf.indexOf('node scripts/memory/assemble-runtime.mjs --out .cache/memory-runtime');
    expect(fetchAt).toBeGreaterThan(0);
    expect(fetchAt).toBeLessThan(assembleAt);
    expect(assembleAt).toBeLessThan(wf.indexOf('electron-builder --win dir'));
    expect(wf).not.toMatch(/fetch-runtime\.mjs[^\n]*--from/);
    expect(wf).not.toMatch(/secrets\./);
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

