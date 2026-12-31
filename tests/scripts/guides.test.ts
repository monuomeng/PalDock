/** 给用的人看的文档（P6-12）：链接都通；写着的按钮、标题界面上真有；写着「不叫模型」的话 PalDock 真认得。改了界面文字这里会红，照着改文档。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureFocus, capturePreference, captureTodo, parseDayEnd, parseTodoCommand, parseUnwatch, parseWatchSentence } from '@paldock/domain';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const mdIn = (dir: string) => readdirSync(join(ROOT, dir)).filter((n) => n.endsWith('.md')).map((n) => `${dir}/${n}`);
const GUIDES = ['docs/guide/getting-started.md', 'docs/guide/troubleshooting.md'];
/** 验收单也照着界面一步步点，一样核对。 */
const SHEET = 'docs/phases/p6-stability-release/acceptance-day.md';
const CHECKED = [...GUIDES, SHEET];
const PAGES = [SHEET, 'README.md', 'CHANGELOG.md', 'docs/README.md', 'docs/roadmap.md', ...mdIn('docs/guide'), ...mdIn('docs/ops'), 'docs/test-kits/macos/README.md'];

/** GitHub 给标题起的锚点：小写，去掉标点，空格换成短横。 */
const anchorOf = (heading: string) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const anchors = (file: string) => new Set([...read(file).matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchorOf(m[1]!)));

describe('链接', () => {
  it.each(PAGES)('%s', (page) => {
    const broken = [...read(page).matchAll(/\]\((?!https?:)([^)\s]+)\)/g)].flatMap(([, link]) => {
      const [path, anchor] = link!.split('#');
      const file = path ? relative(ROOT, join(ROOT, dirname(page), decodeURI(path))) : page;
      if (!existsSync(join(ROOT, file))) return [link];
      return anchor && extname(file) === '.md' && !anchors(file).has(decodeURIComponent(anchor)) ? [link] : [];
    });
    expect(broken).toEqual([]);
  });
});

/** 界面、安装程序和发到手机上的字都从这些地方来。 */
function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(join(ROOT, path)).isDirectory()) return sources(path);
    return /\.(ts|cts|html|nsh)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

it('指南和验收单里用「」写着的按钮和标题，界面上都有', () => {
  // 去掉注释再找：只在注释里提过的不算
  const ui = [...sources('apps/desktop'), ...sources('packages')].map((f) => read(f).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')).join('\n');
  const missing = CHECKED.flatMap((page) =>
    [...read(page).matchAll(/「([^「」]+)」/g)]
      .map((m) => m[1]!)
      .filter((text) => !SAID.has(text) && !ELSEWHERE.has(text) && !text.split(' → ').every((part) => ui.includes(part)))
      .map((text) => `${page}：${text}`),
  );
  expect([...new Set(missing)]).toEqual([]);
});

it('写着「设置 → 哪里」的，和设置页真的层级一样', () => {
  const page = read('apps/desktop/renderer/src/views/settings.ts');
  const labels = (name: string) => [...page.split(`const ${name} = [`)[1]!.split('] as const')[0]!.matchAll(/, '([^']+)'\]/g)].map((m) => m[1]!);
  const [advanced, normal] = [labels('ADVANCED_ANCHORS'), labels('NORMAL_ANCHORS')];
  expect(advanced).toContain('关于');
  expect(normal).toContain('执行器');
  // 系统自己的「设置」不算
  const system = ['系统', '应用', '隐私与安全性'];
  // 后面可能直接接着写别的字（「设置 → 偏好里……」）
  const starts = (text: string, among: string[]) => among.some((label) => text.startsWith(label));
  const wrong = [...CHECKED, ...mdIn('docs/ops'), 'docs/guide/known-limits.md', 'README.md'].flatMap((file) =>
    [...read(file).matchAll(/设置 → ?「?([^\s「」*，。：、；（|]+)(?:」|\*\*)?(?: → ?「?([^\s「」*，。：、；（|]+))?/g)]
      .filter(([, first, second]) => !system.includes(first!) && !(starts(first!, ['高级']) ? !second || starts(second, advanced) : starts(first!, ['偏好', ...normal])))
      .map((m) => `${file}：${m[0]}`),
  );
  expect(wrong).toEqual([]);
});

/** 系统、GitHub、飞书、Telegram 上的字，或者只是打比方、带占位的。 */
const ELSEWHERE = new Set([
  // Windows、macOS
  'Windows 已保护你的电脑', '更多信息', '仍要运行', '设置 → 系统 → 通知', '设置 → 系统 → 电源', '勿扰', '编辑账户的环境变量', '凭据管理器', 'Windows 凭据', '仅为我安装',
  '临时签名', '移到废纸篓', '系统设置 → 隐私与安全性', '安全性', '仍要打开', '按住 Control 点应用 → 打开', '已损坏，无法打开',
  // 飞书开放平台、BotFather
  '凭证与基础信息', '权限管理', '获取群组中所有消息', '长连接', '接收消息 v2.0', '卡片回传交互', '版本管理与发布', '可被拉进群',
  // 打比方的、带占位的、交给助手的
  '写一个 hello.txt，内容是一句问候。', '记住，商城后台决定用 SQLite', '8 点', '不叫模型', '飞书用户 …末 6 位', '还在处理 · 最近在：…', '保存勾上的 N 份…',
  '能启动、本地服务起得来、能正常退出',
  // 验收单自己的栏名
  '该看到',
  // 验收单：待办的标题、交给助手的、比对脚本说的
  '退出条件', '喝水', '量体重', '断网时发的', '备份以后加的', '检查报告', '看一下 .env 里写了什么', '你记得我有哪些偏好和待办？', '全部一致', '已备份到 …', '原定 … 23:30',
  '上次退出时停下了 N 件事', '上次退出时停下了…',
]);

/** 周一：「周四提前一天」还没过。 */
const NOW = new Date(2026, 11, 21, 10, 0);
const todo = (s: string) => {
  const c = captureTodo(s, NOW);
  return c !== null && c !== 'ambiguous';
};
const command = (s: string) => {
  const c = parseTodoCommand(s, NOW);
  return c !== null && c !== 'ambiguous';
};
const focus = (s: string) => captureFocus(s, NOW) !== null;
const pref = (s: string) => capturePreference(s, NOW, 'personal') !== null;
const watch = (s: string) => {
  const c = parseWatchSentence(s);
  return c !== null && c !== 'other';
};

/** 指南里教他说的话，各由谁认。 */
const SAID = new Map<string, (text: string) => boolean>([
  ['记一下周五交报告', todo],
  ['提醒我明天下午三点开会', todo],
  ['每天晚上九点提醒我吃药', todo],
  ['提醒我十分钟后喝水', todo],
  ['每天早上七点提醒我量体重', todo],
  ['记一下备份以后加的', todo],
  ['提醒我二十分钟后测试断网', todo],
  ['提醒我四十分钟后测试手机', todo],
  ['记一下断网时发的', todo],
  ['提醒我两分钟后取检查报告', todo],
  ['提醒我今晚十一点半测试睡眠', todo],
  ['周四复诊提前一天提醒我', todo],
  ['提醒我十分钟后看一眼', todo],
  ['明天上午十点提醒我开周会', todo],
  ['开周会改到后天', command],
  ['交报告做完了', command],
  ['交报告明早再提醒', command],
  ['把交报告推到下周一', command],
  ['交报告先暂缓', command],
  ['今天先做什么', command],
  ['今天先到这', parseDayEnd],
  ['接下来两小时别打扰我', focus],
  ['到下午三点完全静音', focus],
  ['现在可以打扰我', focus],
  ['两小时别打扰我，〈项目名〉除外', focus],
  ['以后上午别打扰', pref],
  ['记住，汇报写短一点', pref],
  ['今天别催我', pref],
  ['替我盯着〈项目名〉，测试再失败就叫我', watch],
  ['不用盯〈项目名〉了', (s) => parseUnwatch(s) !== null],
  ['别盯〈项目名〉了', (s) => parseUnwatch(s) !== null],
]);

it.each([...SAID])('教他说的「%s」：指南或验收单里写着，PalDock 也认得', (text, knows) => {
  expect(CHECKED.some((page) => read(page).includes(`「${text}」`))).toBe(true);
  expect(knows(text)).toBe(true);
});
