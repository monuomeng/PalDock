/**
 * 实测脚本（AU-08 插话实测等会花真实额度的探测）共用：命令行参数和总预算。
 * 预算管三件事：总次数上限、单次超时、总时长上限。超了就不再开新的一次，照实记下停在哪；失败的那次不自动重试。
 */

/** AU-08 判断「采用」用的标记词：追加的消息要求回答最后单独一行写它，脚本只检查回复里有没有。 */
export const STEER_MARKER = 'ZEBRA-17';
export const STEER_TEXT = `补充一个要求：回答的最后单独一行写 ${STEER_MARKER}。`;
/** AU-08 判断「打乱」用的命令：只读、不写文件，15 秒后输出 done。 */
export const WAIT_COMMAND = `node -e "setTimeout(()=>console.log('done'),15000)"`;
/**
 * AU-06 映射核对：批准后一条会成功、一条以退出码 3 失败的命令。都先写下 ok.txt（看得出命令真的跑了）。
 * 脚本先落到临时目录，再让执行器跑 `node 文件名`：命令里没有引号，PowerShell、cmd、git-bash 下都是同一个意思
 * （AU-08 第一次实测用的 `node -e "…"` 在 Windows 上退出码是 1 不是 3，说明命令没按原样跑）。
 */
export const MAPPING_COMMANDS = {
  succeeds: { file: 'pd-map-ok.cjs', source: "require('fs').writeFileSync('ok.txt', '1');\n", command: 'node pd-map-ok.cjs', exitCode: 0 },
  fails: { file: 'pd-map-fail.cjs', source: "require('fs').writeFileSync('ok.txt', '1');\nprocess.exit(3);\n", command: 'node pd-map-fail.cjs', exitCode: 3 },
} as const;
export type MappingCommand = (typeof MAPPING_COMMANDS)[keyof typeof MAPPING_COMMANDS];

/** 映射核对的提示词：命令放在反引号里（模拟执行器带 [mock:run] 时按它真的跑一遍）。 */
export const mappingPrompt = (command: string, extra = '') => `在当前目录运行这条命令：\`${command}\`。必须原样实际运行，不要改写命令。${extra}运行完用一句话说结果。`;
export const LONG_TEXT_PROMPT = '用中文写一段 300 字左右的说明，介绍什么是单元测试。不要运行任何命令，不要读写文件。';

/** `--name value` 形式的参数；flags 是所有 `--xxx`。 */
export function probeArgs(argv: string[]) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const str = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at >= 0 && at + 1 < argv.length && !argv[at + 1]!.startsWith('--') ? argv[at + 1] : undefined;
  };
  const num = (name: string, fallback: number): number => {
    const value = Number(str(name));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return { flags, str, num };
}

export interface ProbeLimits {
  maxRuns: number;
  /** 总时长的截止时间（毫秒时间戳）：两边探测分两个进程跑时由外层统一给，共用同一个截止时间。 */
  deadlineAt: number;
  perRunMs: number;
}

/** 预算按命令行取：`--max-runs`、`--deadline-at`（毫秒时间戳）或 `--max-minutes`（缺省 75）、`--run-timeout-s`（缺省 180）。 */
export function probeLimits(args: ReturnType<typeof probeArgs>, defaultMaxRuns: number, now = Date.now()): ProbeLimits {
  return {
    maxRuns: args.num('--max-runs', defaultMaxRuns),
    deadlineAt: args.num('--deadline-at', now + args.num('--max-minutes', 75) * 60_000),
    perRunMs: args.num('--run-timeout-s', 180) * 1000,
  };
}

/** 一次的结果：跑完的记录加耗时；超时或出错只记布尔值和错误码（不记报错原文，原文可能带路径或回复内容）。 */
export type ProbeOutcome<T> = (T & { ms: number }) | { ms: number; timedOut: true } | { ms: number; failed: true; errorCode: number | null };

export class ProbeBudget {
  runs = 0;
  /** 因预算停下的原因；没停为 null。 */
  stopReason: 'max_runs' | 'deadline' | null = null;

  constructor(private readonly limits: ProbeLimits, private readonly now: () => number = Date.now) {}

  /**
   * 预算内就跑一次；超预算返回 undefined（之后都不再跑）。
   * task 收到的 signal 在超时时触发，task 要在这时结束它起的进程。
   */
  async run<T extends object>(task: (signal: AbortSignal) => Promise<T>): Promise<ProbeOutcome<T> | undefined> {
    if (this.stopReason) return undefined;
    const left = this.limits.deadlineAt - this.now();
    if (this.runs >= this.limits.maxRuns) this.stopReason = 'max_runs';
    else if (left <= 0) this.stopReason = 'deadline';
    if (this.stopReason) return undefined;
    this.runs += 1;
    const startedAt = this.now();
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => (abort.abort(), resolve('timeout')), Math.min(this.limits.perRunMs, left));
    });
    const work = task(abort.signal);
    work.catch(() => {}); // 超时后 task 自己收尾时的报错不再关心
    try {
      const result = await Promise.race([work, timeout]);
      const ms = this.now() - startedAt;
      return result === 'timeout' ? { ms, timedOut: true } : { ...result, ms };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return { ms: this.now() - startedAt, failed: true, errorCode: typeof code === 'number' ? code : null };
    } finally {
      clearTimeout(timer);
    }
  }

  summary() {
    return { runs: this.runs, maxRuns: this.limits.maxRuns, stoppedByBudget: this.stopReason !== null, stoppedByDeadline: this.stopReason === 'deadline' };
  }
}
