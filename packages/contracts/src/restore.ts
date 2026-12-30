import { z } from 'zod';
import type { ChannelProvider } from './channels.js';
import type { PersistentEvent } from './events.js';
import type { MemoryTombstone } from './memory.js';

/** 从备份恢复以后作废了什么（P6-02）：只存编号和条数，标题在看的时候现查（清掉个人数据以后就查不到了）。 */
export const RestoreSummary = z.object({
  /** 从界面选了哪一份恢复的：那份备份是什么时候的；自己换的文件为 null。 */
  from: z.iso.datetime().nullable(),
  /** 这份数据里最后一条记录的时刻；空库为 null。 */
  lastRecordAt: z.iso.datetime().nullable(),
  /** 过了点、没有补发的提醒。 */
  todoIds: z.array(z.string().min(1)).max(50),
  reminders: z.number().int().nonnegative(),
  /** 没发出去的渠道卡片。 */
  cards: z.number().int().nonnegative(),
  /** 他说过、没接着处理的话（桌面和渠道的都算）。 */
  messages: z.number().int().nonnegative(),
  /** 停下来等他选的计划步骤。 */
  steps: z.number().int().nonnegative(),
  /** 取消了倒计时的计划。 */
  plans: z.number().int().nonnegative(),
  /** 批准了、没有启动的常驻进程和长任务。 */
  processIds: z.array(z.string().min(1)).max(50),
  processes: z.number().int().nonnegative(),
  /** 备份时在等他批的审批、Git 卡片：都作废，要的话让助手重新提。 */
  approvals: z.number().int().nonnegative(),
  gitOps: z.number().int().nonnegative(),
  /** 手机上没过期的按钮。 */
  buttons: z.number().int().nonnegative(),
  /** 撤掉的「本任务内同范围」授权。 */
  exceptions: z.number().int().nonnegative(),
  /** 重新打底的巡检。 */
  inspections: z.number().int().nonnegative(),
  /** 先停用、等他在电脑上确认的手机账号，和作废了的对外接口令牌；以前的记录没有这两项。 */
  accounts: z.number().int().nonnegative().optional(),
  clients: z.number().int().nonnegative().optional(),
  /** 库里记着、盘上找不到的文件（检查输出、存下的文件）；以前的记录没有这一项。 */
  missingFiles: z.number().int().nonnegative().optional(),
  /** 选的那份备份和它自己的清单对不上：做完以后有人动过。 */
  altered: z.boolean().optional(),
  /** 这份数据里表和表之间有几处对不上（指着已经没有的记录）；没有就不写。 */
  brokenLinks: z.number().int().positive().optional(),
  /** 第一次在这台电脑上打开，他说这是旧备份。 */
  oldCopy: z.boolean().optional(),
  /**
   * 数据库和记忆文件不是同一时刻的，要对一遍：forgotten 是换下来的那份里忘掉了、当场去掉的几条；
   * unsure 是不知道后来忘掉过哪些（那份库读不出来，或者他自己换的文件）；
   * strangers 是有记忆文件、这份数据里却没有的项目有几个。每个项目对完各记一条 data.memory_checked。
   */
  memory: z.object({ forgotten: z.number().int().nonnegative(), unsure: z.boolean(), strangers: z.number().int().nonnegative().optional() }).optional(),
});
export type RestoreSummary = z.infer<typeof RestoreSummary>;

/** 一个项目的记忆对完了：从记忆文件里补回几条，去掉几条文件里已经没有的，有几条读不出来没补（以前的记录没有这一项）。 */
export const MemoryChecked = z.object({ workspaceId: z.string().min(1), added: z.number().int().nonnegative(), removed: z.number().int().nonnegative(), unreadable: z.number().int().nonnegative().optional() });
export type MemoryChecked = z.infer<typeof MemoryChecked>;

/** 恢复以后对记忆要看的。 */
export interface MemoryAfterRestore {
  /** 有记忆文件的项目。 */
  projects: string[];
  /** 换下来的那份里忘掉了、还没清干净的。 */
  forgotten: MemoryTombstone[];
  /** 换下来的那份读不出来、坏的，或者没有：不知道后来忘掉过哪些。 */
  unsure: boolean;
}

/** 恢复到某一刻会丢掉多少（确认框里写）。 */
export interface RestoreLoss {
  /** 现在在跑、在排队的任务。 */
  running: number;
  messages: number;
  tasks: number;
  todos: number;
}

export interface RestoreRecord {
  /** 事件号，也是「知道了」用的编号。 */
  seq: number;
  /** 恢复的时刻：这之前有的事不再往外发。 */
  at: string;
  acknowledgedAt: string | null;
  summary: RestoreSummary;
}

/** 「待我处理」最上面那张卡。 */
export interface RestoreNotice {
  seq: number;
  at: string;
  /** 点过「知道了」、只剩账号没确认时为空。 */
  lines: string[];
  accounts: WaitingAccount[];
}

/** 数据换过以后停用着、等他说「还是我的」的手机账号。 */
export interface WaitingAccount {
  id: string;
  version: number;
  provider: ChannelProvider;
  displayName: string;
  /** 停用期间来过消息，回过那一句了。 */
  told: boolean;
}

/** 拦下的话在渠道按钮里的目标：前缀加平台事件 ID。 */
export const HELD_TARGET = 'held:';

/** 恢复数据以前发的话，平台又投来一次：没有照做，等他点。手机的卡片和「待我处理」里是同一件。 */
export interface HeldMessage {
  token: string;
  provider: ChannelProvider;
  text: string;
  /** 他什么时候发的；说不准的给收到的时刻。 */
  at: string;
}

/** 库里一次作废掉的几种队列（各多少条）。 */
export interface VoidedQueues {
  cards: number;
  buttons: number;
  exceptions: number;
  /** 上次恢复以后拦下、还没点的话。 */
  held: number;
  inbound: number;
  plans: number;
  inspections: number;
  accounts: number;
  clients: number;
  wakes: { sessionId: string; byUser: boolean }[];
}

/** 换进来以后还在的那份记录，是哪一次恢复留下的。 */
export interface RestoreMark {
  /** 换的时候给的编号；记录被占着、读不懂的为 null。 */
  id: string | null;
  /** 记录文件本身：什么时候写的、文件号、多大。读不出编号时只能靠它。 */
  file: string;
}

export interface RestoreStorePort {
  /** 等着自动往下走的几张队列一次作废（发件、收件、唤醒、回执、压着的通知、计划倒计时、巡检的底子、手机上的按钮、任务里的授权例外、对外接口的令牌），绑定的手机账号停用、等他确认。在作废的那个事务里调用。 */
  voidQueues(reason: string): VoidedQueues;
  /** 从 since 起新添了多少，和现在在跑几个任务。 */
  lossSince(since: string): RestoreLoss;
  /** 库里最后一条记录的时刻；空库为 null。 */
  lastRecordAt(): string | null;
  /**
   * 这次换进来的已经作废过旧的。读得出编号的只认编号；库里记着的是同一个记录文件、那时没读出编号的，也是这一次。
   * 读不出编号的认记录文件，认不出就算没作废过。
   */
  voided(mark: RestoreMark): boolean;
  /** 记下这次换进来的作废过了；在作废的那个事务里调用。以前没读出编号、这次读出来了的，也用它补上。 */
  noteVoided(mark: RestoreMark): void;
  /** 记录文件已经没了：不再按文件认，免得以后的恢复碰巧对上。按编号记的留着。 */
  forgetMarkFile(): void;
  /** 记下这次恢复。 */
  record(summary: RestoreSummary): RestoreRecord;
  /** 库里记着、数据目录的 artifacts 里却没有的文件有几个；存到别处的不看。 */
  missingFiles(dataRoot: string): number;
  /** 协调助手的事件游标推过现有的全部事件；lookback 是它每次往回多看的条数。 */
  skipEvents(lookback: number): void;
  /** 恢复过几次，新的在前。 */
  list(): RestoreRecord[];
  /** 最近一次恢复的时刻；没恢复过为 null。 */
  lastAt(): string | null;
  acknowledge(seq: number): PersistentEvent[];
  /** 这几个项目的记忆要对一遍；以前没对完的不再算。 */
  checkMemory(workspaceIds: readonly string[]): void;
  /** 还没对完记忆的项目。 */
  memoryToCheck(): string[];
  /** 一个项目对完了。 */
  memoryChecked(result: MemoryChecked): PersistentEvent;
  /** 这次恢复以后对完的几个项目。 */
  memoryResults(): MemoryChecked[];
  /** 停用着、等他确认的手机账号；解绑、重新绑定以后就不在里面了。 */
  waitingAccounts(): WaitingAccount[];
  /** 这个账号在等确认、还没回过那一句：记下回过了，返回 true。 */
  tellWaiting(accountId: string): boolean;
  /** 拦下的话变了，还有几句等他点。 */
  heldChanged(waiting: number): PersistentEvent;
}
