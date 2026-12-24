import { existsSync, lstatSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DataKind, DataRemoval, DataSurvey } from '@paldock/local-service/dist/remove-data.js';
import { isInsideReal } from '@paldock/platform';

/** 卸载程序删程序文件之前带着它起 PalDock.exe（build/installer.nsh）：问数据留着还是一起删。没有能跳过两问的参数。 */
export const UNINSTALL_DATA_ARG = '--uninstall-data';
/** 问的时候用的临时 userData（在系统临时目录里），真的那一份才删得掉；卸载程序最后把它删掉。 */
export const UNINSTALL_PROFILE = 'paldock-uninstall';

export interface Question {
  type: 'question' | 'warning' | 'info';
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: 0;
  cancelId: 0;
  noLink: true;
}
/** 只有明确点了第二个按钮才算「删」：关掉窗口、按回车、弹不出来都是 0。 */
const DELETE = 1;

const dialog = (type: Question['type'], message: string, detail: string, buttons: string[]): Question => ({ type, title: '卸载 PalDock', message, detail, buttons, defaultId: 0, cancelId: 0, noLink: true });

export function sizeText(bytes: number): string {
  if (bytes < 1024 ** 2) return '不到 1 MB';
  return bytes < 1024 ** 3 ? `${Math.round(bytes / 1024 ** 2)} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function keepOrDelete(dataRoot: string, survey: DataSurvey): Question {
  const bytes = survey.items.reduce((sum, item) => sum + item.bytes, 0);
  return dialog('question', '你的数据留着，还是一起删？', `对话、任务、待办、项目记忆和备份都在：\n${dataRoot}\n能删的一共 ${sizeText(bytes)}。\n\n留着的话，以后再装 PalDock 可以接着用。`, ['留着', '一起删…']);
}

const SHOWN = 5;
const lines = (paths: readonly string[]) => [...paths.slice(0, SHOWN).map((path) => `    ${path}`), ...(paths.length > SHOWN ? [`    还有 ${paths.length - SHOWN} 个`] : [])];

/** 第二问：删什么、不删什么都写全。 */
export function confirmDelete(dataRoot: string, survey: DataSurvey): Question {
  const count = (kind: DataKind) => survey.items.filter((item) => item.kind === kind).length;
  const some = (kind: DataKind, text: string) => (count(kind) ? [`• ${text}`] : []);
  const gone = [
    ...some('database', '对话、任务、待办、偏好'),
    ...some('memory', '项目记忆'),
    ...some('manual_backup', `手动备份 ${count('manual_backup')} 份`),
    ...some('backup', `自动备份和恢复时换下来的旧数据 ${count('backup')} 份`),
    ...some('old_database', `从头开始时移开的旧数据 ${count('old_database')} 份`),
    ...(count('logs') + count('artifacts') ? ['• 日志、执行器的输出'] : []),
    ...some('worktree', `没有改动的工作目录 ${count('worktree')} 个`),
    '• 桌面设置、导入的桌宠形象，存着的飞书、Telegram、GitHub 凭据',
  ];
  const kept = [
    ...(survey.personal ? ['• 个人空间：', ...lines([survey.personal])] : []),
    ...(survey.worktrees.length ? [`• 有没提交的改动，或者查不了的工作目录 ${survey.worktrees.length} 个：`, ...lines(survey.worktrees)] : []),
    ...(survey.cleanupBackups ? ['• 清理工作目录时留的备份：', ...lines([survey.cleanupBackups])] : []),
    ...(survey.others.length ? ['• 不认得的，或者连到别处的：', ...lines(survey.others)] : []),
    '• 你的项目仓库，和里面 paldock/ 开头的分支',
  ];
  return dialog('warning', '真的一起删？删了找不回来', `数据文件夹：\n    ${dataRoot}\n\n要删的：\n${gone.join('\n')}\n\n不删的：\n${kept.join('\n')}`, ['不删了', '删掉，找不回来']);
}

export function outcome(result: DataRemoval, others: readonly string[]): Question | undefined {
  if (!result.done) return dialog('warning', '数据没有删', '还有一个 PalDock 正用着这份数据。程序会照常卸载，数据都在原处。', ['知道了']);
  const left = [...result.left, ...others];
  if (!left.length) return undefined;
  return dialog('warning', `有 ${left.length} 样没删掉`, `可能正被别的程序开着，或者刚刚有改动。程序会照常卸载，这些要你自己看一下再删：\n${lines(left).join('\n')}`, ['知道了']);
}

export interface UninstallSteps {
  ask: (question: Question) => number;
  survey: (dataRoot: string) => Promise<DataSurvey>;
  credentialNames: (dataRoot: string) => string[];
  remove: (dataRoot: string, agreed: DataSurvey) => Promise<DataRemoval>;
  forget: (credential: string) => Promise<void>;
}

/** 问两次，都明确说删才删。问完之前出任何错都算留着。 */
export async function offerDataRemoval(dataRoot: string, userData: string, steps: UninstallSteps): Promise<'kept' | 'removed'> {
  let survey: DataSurvey;
  let credentials: string[];
  try {
    survey = await steps.survey(dataRoot);
    if (!survey.items.length) return 'kept';
    if (steps.ask(keepOrDelete(dataRoot, survey)) !== DELETE) return 'kept';
    if (steps.ask(confirmDelete(dataRoot, survey)) !== DELETE) return 'kept';
    credentials = steps.credentialNames(dataRoot);
  } catch {
    return 'kept';
  }
  const result = await steps.remove(dataRoot, survey);
  const others: string[] = [];
  // 数据库没删掉就还能接着用：设置和凭据也留着
  if (result.done && result.databaseGone) {
    for (const name of credentials) await steps.forget(name).catch(() => others.push(`系统凭据库里的 ${name}`));
    others.push(...(await removeSettings(userData, dataRoot)));
  }
  const said = outcome(result, others);
  if (said) steps.ask(said);
  return result.done ? 'removed' : 'kept';
}

/** 桌面这边的设置整个文件夹删掉；数据目录在它里面的话，只删 PalDock 自己的几个文件。 */
async function removeSettings(userData: string, dataRoot: string): Promise<string[]> {
  if (!lstatSync(userData, { throwIfNoEntry: false })?.isDirectory()) return [];
  const targets = isInsideReal(userData, dataRoot) && existsSync(dataRoot) ? ['bootstrap.json', 'desktop-settings.json', 'restore-guard.json', 'avatars'].map((name) => join(userData, name)) : [userData];
  const left: string[] = [];
  for (const path of targets) await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => left.push(path));
  return left;
}
