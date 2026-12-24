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
const PAGES = ['README.md', 'CHANGELOG.md', 'docs/README.md', 'docs/roadmap.md', ...mdIn('docs/guide'), ...mdIn('docs/ops'), 'docs/test-kits/macos/README.md'];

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

it('指南里用「」写着的按钮和标题，界面上都有', () => {
  // 去掉注释再找：只在注释里提过的不算
  const ui = [...sources('apps/desktop'), ...sources('packages')].map((f) => read(f).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')).join('\n');
  const missing = GUIDES.flatMap((page) =>
    [...read(page).matchAll(/「([^「」]+)」/g)]
      .map((m) => m[1]!)
      .filter((text) => !SAID.has(text) && !ELSEWHERE.has(text) && !text.split(' → ').every((part) => ui.includes(part)))
      .map((text) => `${page}：${text}`),
  );
  expect([...new Set(missing)]).toEqual([]);
});

/** 系统、GitHub、飞书、Telegram 上的字，或者只是打比方、带占位的。 */
const ELSEWHERE = new Set([
  // Windows、macOS
  'Windows 已保护你的电脑', '更多信息', '仍要运行', '设置 → 系统 → 通知', '勿扰', '编辑账户的环境变量',
  '临时签名', '移到废纸篓', '系统设置 → 隐私与安全性', '安全性', '仍要打开', '按住 Control 点应用 → 打开', '已损坏，无法打开',
  // 飞书开放平台、BotFather
  '凭证与基础信息', '权限管理', '获取群组中所有消息', '长连接', '接收消息 v2.0', '卡片回传交互', '版本管理与发布', '可被拉进群',
  // 打比方的、带占位的、交给助手的
  '写一个 hello.txt，内容是一句问候。', '记住，商城后台决定用 SQLite', '8 点', '不叫模型', '飞书用户 …末 6 位', '还在处理 · 最近在：…', '保存勾上的 N 份…',
  '能启动、本地服务起得来、能正常退出',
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
  ['周四复诊提前一天提醒我', todo],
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
]);

it.each([...SAID])('教他说的「%s」：指南里写着，PalDock 也认得', (text, knows) => {
  expect(GUIDES.some((page) => read(page).includes(`「${text}」`))).toBe(true);
  expect(knows(text)).toBe(true);
});
