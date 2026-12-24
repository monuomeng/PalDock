/**
 * 运行快照（AU-03）：每次 Run 开工时实际下发了什么、按哪版要求、用的什么执行器和模型、在哪个目录和提交上干活。
 * 成员资料面板（AU-05）和排查「助手为什么这么理解」都从这里取，不拿现在的设置去补旧运行。
 */

/**
 * 下发内容的分段：这次为什么开工（协调助手 / 代批席位被唤醒的原因、宿主自动发起的审阅）、角色说明、项目背景、任务说明、工作方式（授权说明）、
 * 权限（指向这次 Run 的授权快照）、交接内容（上一段会话的摘要），以及实际发出去的整段提示词（各段拼起来之外还有框架文字，以它为准）。
 */
export type LaunchSegmentKind = 'wake' | 'role' | 'background' | 'task' | 'brief' | 'grant' | 'handoff' | 'sent';

/** 这一段的内容在别的地方：续用会话时角色说明指向会话开始那次 Run 的快照；权限指向这次 Run 的授权快照（run_grants）。 */
export interface LaunchSegmentRef {
  runId: string;
  /** 指向的那一段正文的哈希（角色说明）；授权快照没有。 */
  hash?: string;
}

export interface NewLaunchSegment {
  kind: LaunchSegmentKind;
  /** 这一轮下发的正文；没下发时为 null，原因写在 note 里（例如续用会话时角色说明不重新下发）。 */
  body: string | null;
  note?: string;
  /** 正文从哪来（项目背景这轮写「项目规则 / 上次确认单」，P5 接记忆后换成记忆召回）。 */
  source?: string;
  ref?: LaunchSegmentRef;
}

export interface LaunchSegment extends NewLaunchSegment {
  /** 脱敏后正文的哈希（同样的正文只存一份）；body 为 null 时也为 null。 */
  hash: string | null;
}

export interface NewRunLaunch {
  runId: string;
  segments: NewLaunchSegment[];
  /** 这一轮按的任务要求版本；对话 Run 等没有任务要求的为 null。 */
  requirementVersion: number | null;
  runtime: string;
  /** 配置的模型；null = 执行器默认。 */
  modelConfigured: string | null;
  cwd: string | null;
  branch: string | null;
  head: string | null;
  /** 开工时检测到的执行器版本、PalDock 的版本（迁移 073）；没查到为 null。 */
  runtimeVersion?: string | null;
  appVersion?: string | null;
}

export interface RunLaunchRecord extends Omit<NewRunLaunch, 'segments' | 'runtimeVersion' | 'appVersion'> {
  segments: LaunchSegment[];
  /** 执行器回报的实际模型；没回报时 null（界面写「未上报」）。 */
  modelReported: string | null;
  /** 没查到、以前没记的为 null。 */
  runtimeVersion: string | null;
  appVersion: string | null;
  createdAt: string;
}

export interface RunLaunchStorePort {
  /** 写一份快照（每个 Run 一份；同一个 Run 重发时以最后发出去的为准）；正文写盘前脱敏、按哈希去重。 */
  record(input: NewRunLaunch): void;
  setModelReported(runId: string, model: string): void;
  /**
   * 快照和各段正文；改版前的 Run 没有快照，返回 undefined（界面逐项写「当时未记录」）。
   * 对话删掉后，它各回合的快照也删了，同样返回 undefined：界面要先看 Run 所在的对话是否已删，删了的写「随对话删除」。
   */
  get(runId: string): RunLaunchRecord | undefined;
  /** 这个原生会话最近一次真正下发角色说明的那次 Run（续用会话的轮次指向它）；之前没记过返回 undefined。 */
  roleOrigin(nativeThreadId: string): LaunchSegmentRef | undefined;
  /** 这个原生会话最近一次实际发出去的提示词里含某个标记的那份全文（脱敏后存的）；没有返回 undefined。重启后找「上次发过什么」用。 */
  lastSentWith(nativeThreadId: string, marks: readonly string[]): string | undefined;
  /** 删对话时：这个对话任务各次 Run 的快照一起删，再清掉没人引用的正文。 */
  deleteForSubtask(subtaskId: string): void;
}
