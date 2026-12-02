/**
 * 运行快照（AU-03）：每次 Run 开工时实际下发了什么、按哪版要求、用的什么执行器和模型、在哪个目录和提交上干活。
 * 成员资料面板（AU-05）和排查「助手为什么这么理解」都从这里取，不拿现在的设置去补旧运行。
 */

/**
 * 下发内容的分段：角色说明、项目背景、任务说明、工作方式（授权）、交接内容（上一段会话的摘要），
 * 以及实际发出去的整段提示词（各段拼起来之外还有框架文字，以它为准）。
 */
export type LaunchSegmentKind = 'role' | 'background' | 'task' | 'brief' | 'handoff' | 'sent';

export interface NewLaunchSegment {
  kind: LaunchSegmentKind;
  /** 这一轮下发的正文；没下发时为 null，原因写在 note 里（例如续用会话时角色说明不重新下发）。 */
  body: string | null;
  note?: string;
  /** 正文从哪来（项目背景这轮写「项目规则 / 上次确认单」，P5 接记忆后换成记忆召回）。 */
  source?: string;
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
}

export interface RunLaunchRecord extends Omit<NewRunLaunch, 'segments'> {
  segments: LaunchSegment[];
  /** 执行器回报的实际模型；没回报时 null（界面写「未上报」）。 */
  modelReported: string | null;
  createdAt: string;
}

export interface RunLaunchStorePort {
  /** 写一份快照（每个 Run 一份；同一个 Run 重发时以最后发出去的为准）；正文写盘前脱敏、按哈希去重。 */
  record(input: NewRunLaunch): void;
  setModelReported(runId: string, model: string): void;
  /** 快照和各段正文；改版前的 Run 没有快照，返回 undefined（界面逐项写「当时未记录」）。 */
  get(runId: string): RunLaunchRecord | undefined;
}
