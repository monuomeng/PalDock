import type { Change } from './storage.js';

/**
 * 宿主代存的文件（2026-12-04 Willem 选「协调助手自己查」后，研究结论和查询要存成文件时用 save_output）。
 * 协调助手本身只读：内容交给宿主，宿主只新建、不覆盖，按授权决定直接存还是先问你。
 * status：asking 等你批（写到项目外、或「只读」项目里）、saved 存好了、denied 被拒 / 过期 / 撤销、failed 写的时候出错。
 */
export const OUTPUT_STATUSES = ['asking', 'saved', 'denied', 'failed'] as const;
export type OutputStatus = (typeof OUTPUT_STATUSES)[number];

/** 能存的文本类扩展名；内容最多 2 MB。 */
export const OUTPUT_EXTENSIONS = ['.md', '.txt', '.sql', '.csv', '.tsv', '.json', '.log'] as const;
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface SavedOutputRecord {
  id: string;
  workspaceId: string;
  taskId: string;
  runId: string;
  /** 要的文件名（同名已存在时实际写的会加后缀，见 path）。 */
  name: string;
  /** 要存进的目录（已解析成绝对路径）。 */
  dir: string;
  /** 实际写出的完整路径；存好后才有。 */
  path: string | null;
  bytes: number;
  sha256: string;
  status: OutputStatus;
  /** 没存成的原因。 */
  reason: string | null;
  approvalId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface NewSavedOutput {
  workspaceId: string;
  taskId: string;
  runId: string;
  name: string;
  dir: string;
  bytes: number;
  sha256: string;
}

export interface SavedOutputStorePort {
  /** 记一条要存的文件，状态 asking（直接存的随后马上改成 saved）。 */
  create(input: NewSavedOutput): Change<SavedOutputRecord>;
  get(id: string): SavedOutputRecord | undefined;
  byApproval(approvalId: string): SavedOutputRecord | undefined;
  /** 按版本改状态；版本不对抛 conflict。 */
  update(id: string, expectedVersion: number, status: OutputStatus, patch?: { path?: string; reason?: string; approvalId?: string }): Change<SavedOutputRecord>;
  /** 这个任务存过的文件，按时间。 */
  ofTask(taskId: string): SavedOutputRecord[];
  /** 还停在 asking 的（启动时收尾用）。 */
  asking(): SavedOutputRecord[];
}
