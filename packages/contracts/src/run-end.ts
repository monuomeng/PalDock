import { RUNTIME_ERROR_KINDS, type RuntimeErrorKind } from './runtime-errors.js';

/**
 * 一次运行为什么结束（P6-14，迁移 073）。给排查和诊断包用，不含任何原话；给人看的句子是 failureReason。
 * 加新的直接加在这里，库里不限取值；旧的不改名、不挪用。
 */
const OWN_CODES = [
  /** 做完了（验收另算）。 */
  'done',
  /** 叫停、取消。 */
  'stopped',
  /** 打断它、让它按新说法重做。 */
  'corrected',
  /** PalDock 到点停掉的（开工会没交问题）。 */
  'timed_out',
  /** 任务到了额度、时间或轮数的上限，PalDock 停下来的（run_limits）。 */
  'limit_reached',
  /** 中断以后他选了放弃。 */
  'given_up',
  /** 项目的分支变了，PalDock 停下来的。 */
  'branch_changed',
  /** 执行器自己报的中断。 */
  'interrupted',
  /** 和执行器断了，核对不到结果。 */
  'disconnected',
  /** PalDock 正常退出时还没做完。 */
  'app_quit',
  /** 上次没有正常退出，重新打开时发现它断在半路。 */
  'service_restarted',
  /** 数据换成了另一份。 */
  'data_restored',
  /** 开工前 PalDock 自己的检查没过（执行器不能用、没有提交之类），执行器没起。 */
  'not_ready',
  /** PalDock 处理时出错。 */
  'internal',
] as const;

/** 执行器报错：起不来、接不上原会话、做到一半，各按类别分。 */
const FAILED_AT = ['start', 'resume', 'run'] as const;
export type RunEndCode = (typeof OWN_CODES)[number] | `${(typeof FAILED_AT)[number]}_${RuntimeErrorKind}`;

/** 全部取值：诊断包只认这里有的（P6-06）。 */
export const RUN_END_CODES: readonly RunEndCode[] = [...OWN_CODES, ...FAILED_AT.flatMap((at) => RUNTIME_ERROR_KINDS.map((kind) => `${at}_${kind}` as const))];
