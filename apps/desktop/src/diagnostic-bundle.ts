import { closeSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { DiagnosticFacts } from '@paldock/contracts';
import { redact } from '@paldock/domain';

/** 诊断包里的一份（P6-06）。text 就是要存的内容：预览看到的和存下来的是同一个字符串。 */
export interface DiagnosticEntry {
  name: string;
  /** 给人看的一句：这份里是什么。 */
  about: string;
  text: string;
  /** 日志：可能带命令、网址，默认不勾。 */
  log: boolean;
}

/** 一份日志最多带最后这么多字节。 */
const LOG_BYTES = 2 * 1024 * 1024;
/** 「启动和退出」最多留最近这么多条。 */
const STARTS = 500;
const LOG_NAME = /^(service|desktop)-\d{4}-\d\d-\d\d\.log$/;

/**
 * 日志里整行都是我们自己写的、只有代号和数字的那几种，原样进「启动和退出」。一行对不上任何一种就不带：
 * 错误的原话可能有路径、网址、他的字。\w 只认英文字母和数字，这几处的值都来自代码里的代号。
 */
const PLAIN_LINES: readonly RegExp[] = [
  /^starting \(pid \d+\)$/,
  /^migration v\d+→v\d+, interrupted runs: \d+$/,
  /^stopped cleanly after \d+ ms$/,
  /^shutdown requested by desktop$/,
  /^session ending, closing database$/,
  /^parent disconnected, shutting down$/,
  /^last exit was not clean: lock file left behind$/,
  /^last restore was cut off halfway: put the previous data back$/,
  /^data was replaced by another copy: old work voided$/,
  /^restore guard track took \d+ ms$/,
  /^command [a-z]\w{1,20}\.[a-z]\w{1,30} failed: (?:[A-Z]\w{0,30})?Error$/,
  /^ipc connected \(service ready, \d+ interrupted runs\)$/,
  /^ipc reconnected \(attempt \d+\)$/,
  /^ipc disconnected, reconnecting$/,
  /^local service exited unexpectedly: code -?\d+, (?:restart|stop)$/,
  /^service stopped: [a-z_]{4,24}$/,
  /^recovery: [a-z_]{4,16}$/,
  /^main window page gone: [a-z-]{4,24} \(-?\d+\)$/,
  /^session end: database (?:closed|not closed in time) after \d+ ms$/,
  /^quit: [a-z_-]{3,24}, stopping local service$/,
  /^quit: local service stopped after \d+ ms$/,
];
/** 后面跟着错误原话的几种：只留开头这几个字、错误的类名和代号，加上我们自己程序里的位置。 */
const ERROR_LINES = /^(start failed \([a-z_]{4,24}\)|caused by|uncaughtException|unhandledRejection|database damaged|close failed): (?:((?:[A-Z]\w{0,30})?Error)\b)?/;
const ERROR_CODE = /\b(?:ENOENT|EACCES|EPERM|EBUSY|ENOSPC|EMFILE|EEXIST|ENOTEMPTY|EPIPE|EIO|EROFS|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ERR_SQLITE_ERROR)\b/;
const FRAME = /^\s+at .*?((?:file:\/\/)?[^\s()]*?):(\d+):(\d+)\)?$/;

interface LogLine {
  at: string;
  message: string;
  /** 跟在后面、没有时间开头的几行（堆栈）。 */
  more: string[];
}

function* linesOf(text: string): Generator<LogLine> {
  let line: LogLine | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const start = /^(\d{4}-\d\d-\d\dT[\d:.]{8,12}Z) (.*)$/.exec(raw);
    if (!start) {
      line?.more.push(raw);
      continue;
    }
    if (line) yield line;
    line = { at: start[1]!, message: start[2]!, more: [] };
  }
  if (line) yield line;
}

const slashes = (path: string) => path.replace(/\\/g, '/');

/** 堆栈里属于我们自己程序的位置：只写程序目录里的相对路径。别处的文件不写。 */
function framesOf(more: readonly string[], programDir: string): string[] {
  const root = `${slashes(programDir).replace(/\/$/, '')}/`;
  return more.flatMap((line) => {
    const [, file, row, column] = FRAME.exec(line) ?? [];
    if (!file) return [];
    let path = slashes(file);
    try {
      path = decodeURI(path);
    } catch {
      return [];
    }
    const from = path.indexOf(root);
    const inside = from < 0 ? '' : path.slice(from + root.length);
    return /^(?:[\w@.-]+\/)*[\w.-]+\.c?js$/.test(inside) ? [`${inside}:${row}:${column}`] : [];
  });
}

/** 从日志里挑出启动、退出、恢复和出错的记录：什么时候、代号、错误类名，没有原话。其余的行只数有多少。 */
export function startsAndExits(logs: readonly { name: string; text: string }[], programDir: string): { 记录: { 时间: string; 来自: string; 什么: string; 位置?: string[] }[]; 没带的行数: number } {
  let left = 0;
  const records = logs.flatMap(({ name, text }) => {
    const from = name.startsWith('desktop') ? '桌面' : '本地服务';
    return [...linesOf(text)].flatMap(({ at, message, more }) => {
      if (PLAIN_LINES.some((pattern) => pattern.test(message))) return [{ 时间: at, 来自: from, 什么: message }];
      const error = ERROR_LINES.exec(message);
      if (!error) {
        left++;
        return [];
      }
      const code = ERROR_CODE.exec(message)?.[0];
      const frames = framesOf(more, programDir);
      return [{ 时间: at, 来自: from, 什么: [error[1], error[2], code].filter(Boolean).join(' '), ...(frames.length ? { 位置: frames } : {}) }];
    });
  });
  return { 记录: records.sort((a, b) => a.时间.localeCompare(b.时间)).slice(-STARTS), 没带的行数: left };
}

/** 换成代号的地方；先写的先换，长的要在前面（项目在个人文件夹里面）。 */
export interface Place {
  path: string;
  name: string;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 带账号密码的网址（密码里可能有 /）、git@主机:仓库：整段抹掉。 */
const WITH_ACCOUNT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"]*@[^\s"]*|[\w.-]+@[\w.-]+:[^\s"'<>]+/gi;
const URL_TAIL = /\b((?!file:)[a-z][a-z0-9+.-]*:\/\/)([^\s/"'<>()]+)[^\s"'<>]*/gi;
/** 完整路径从哪开始：file://、盘符、两条反斜杠、~/、/；<项目 1>\src 和 src/a.ts 这样的不算。 */
const PATH_START = String.raw`(?:file:\/\/|(?<![A-Za-z0-9])[A-Za-z]:[\\/]|(?<![\w>\\])(?:\\\\|~[\\/])|(?<![\p{L}\p{N}_>/.\\~…-])\/(?=[^\s/]))`;
/** 单引号括着的到那个引号；别的到双引号、反引号、尖括号、行尾。名字里会有空格和逗号，宁可多抹；冒号后面不是斜杠的留着（行号、错误原因）。 */
const QUOTED_PATH = new RegExp(`'${PATH_START}[^\\r\\n]*?'(?![\\p{L}\\p{N}])`, 'giu');
const BARE_PATH = new RegExp(`${PATH_START}(?:[^\\r\\n"\`<>|:]|:(?=[\\\\/]))*`, 'giu');

/**
 * 日志原文带出去之前：密钥按已有的规则盖掉，认得的位置换成代号，别的完整路径换成「路径」，网址只留到主机名。
 * 只是尽力：相对路径、命令、别的程序的名字、他写的字还可能在里面，所以默认不带、勾之前要他自己看。
 */
export function scrubLog(text: string, places: readonly Place[]): string {
  const known = [...places].filter(({ path }) => path.length > 3).sort((a, b) => b.path.length - a.path.length);
  // 网址先抹：电脑名换成代号以后就认不出是网址了
  const plain = redact(text)
    .replace(WITH_ACCOUNT, '<地址>')
    .replace(URL_TAIL, '$1$2/…');
  const swapped = known.reduce((out, { path, name }) => {
    // 正反斜杠、JSON 里写两遍的反斜杠都算；Windows 的路径不分大小写
    const pattern = path.split(/[\\/]+/).map(escaped).join('(?:\\\\{1,2}|/)');
    return out.replace(new RegExp(`${pattern}(?![\\w-])`, 'gi'), `<${name}>`);
  }, plain);
  return swapped.replace(QUOTED_PATH, "'<路径>'").replace(BARE_PATH, '<路径>');
}

/** 日志目录里每天的那几份，旧的在前；读不了的跳过。 */
export function readLogs(logDir: string): { name: string; text: string }[] {
  let names: string[];
  try {
    names = readdirSync(logDir).filter((name) => LOG_NAME.test(name));
  } catch {
    return [];
  }
  return names.sort().flatMap((name) => {
    try {
      return [{ name, text: tail(join(logDir, name)) }];
    } catch {
      return [];
    }
  });
}

/** 太大的只要最后一段，从整行开始。 */
function tail(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, LOG_BYTES));
    const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, size - buffer.length)).toString('utf8');
    return size > LOG_BYTES ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** 包里有哪几份。facts 问不到（服务没起来、断开了）就少那四份，程序那份里写明。 */
export function diagnosticEntries(input: { program: Record<string, unknown>; facts: DiagnosticFacts | undefined; logs: readonly { name: string; text: string }[]; programDir: string; places: readonly Place[] }): DiagnosticEntry[] {
  const { facts } = input;
  const plain = (name: string, about: string, value: unknown): DiagnosticEntry => ({ name, about, text: json(value), log: false });
  return [
    plain('program.json', '程序和系统的版本、本地服务现在的状态', { ...input.program, 问到了本地服务: facts !== undefined }),
    plain('starts.json', '每次启动、退出、恢复和出错的时间和代号，没有原话', startsAndExits(input.logs, input.programDir)),
    ...(facts
      ? [
          plain('data.json', '数据库版本、每张表有多少行、各项占多少', facts.data),
          plain('settings.json', '设置里的开关；项目只写编号', facts.settings),
          plain('executors.json', '执行器的版本和是否登录', facts.executors),
          plain('runs.json', '最近 200 次运行：结果、原因代号、用时', facts.runs),
        ]
      : []),
    ...input.logs.map(({ name, text }) => ({ name: `logs/${name}`, about: '日志原文：完整的路径和网址尽量抹掉了，但可能还有相对路径、文件名、命令、别的程序的名字和你写的字', text: scrubLog(text, input.places), log: true })),
  ];
}
