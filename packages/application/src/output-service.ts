import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { CodedError, MAX_OUTPUT_BYTES, OUTPUT_EXTENSIONS, type McpToolArgs, type PersistentEvent, type SavedOutputRecord, type StorePort } from '@paldock/contracts';
import { P1_DEFAULTS, scopeFingerprint, taskMachine } from '@paldock/domain';
import { isInsideReal } from '@paldock/platform';
import { isSensitiveFor } from './sensitive-path.js';
import { HOST_SOURCE } from './stop-service.js';

export interface OutputServiceDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  log(message: string): void;
  dataRoot: string;
  approvalTtlMs?: number;
}

/** 审批的关联键：'host:' 开头的审批不挂执行器，Run 结束时不撤销（和托管进程同一个约定）。 */
const OUTPUT_REQUEST = 'host:output:';
/** 同名文件已存在时最多试到第几个后缀。 */
const MAX_SUFFIX = 99;

export interface SaveResult {
  outputId: string;
  status: 'saved' | 'asking';
  path?: string;
  next: string;
}

/** 一个任务的输出目录：数据目录下 artifacts/outputs/<任务 ID>/；对话也是一种任务。 */
export const outputDirOf = (dataRoot: string, taskId: string): string => join(dataRoot, 'artifacts', 'outputs', taskId);

const sizeText = (bytes: number) => (bytes < 1024 ? `${bytes} 字节` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** 文件名只能是名字：不带目录、不是 . / ..、没有 Windows 不允许的字符，扩展名是文本类。 */
function checkName(name: string): void {
  if (name === '.' || name === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(name)) throw new CodedError('bad_request', `文件名不能带目录或特殊字符：${name}`);
  const ext = extname(name).toLowerCase();
  if (!(OUTPUT_EXTENSIONS as readonly string[]).includes(ext)) throw new CodedError('bad_request', `只能存文本类文件（${OUTPUT_EXTENSIONS.join(' ')}），不能存「${ext || '没有扩展名'}」`);
}

/**
 * 宿主代存文件（save_output，research-task-analysis.md 2.3.1）。协调助手只读，内容交给宿主：
 * - 只新建不覆盖：同名已存在时加后缀（结论-2.md），用 wx 打开，抢不到就换下一个；
 * - 不写目录存进任务的输出目录，直接存；写进项目且项目不是「只读」的，直接存；
 * - 写到项目外、或「只读」项目里，先问你（本任务里批过同一目录的直接存）；敏感路径直接拒绝；
 * - 等批的内容暂放在输出目录的 .pending 里，批了才写到目标位置，没批就删掉；
 * - 存好、没存成都在发起的对话里由 PalDock 写一句（「已存：路径（大小）」），不靠协调助手自己说。
 */
export class OutputService {
  constructor(private readonly deps: OutputServiceDeps) {}

  save(runId: string, args: McpToolArgs<'save_output'>): SaveResult {
    const { store } = this.deps;
    const run = store.runs.getRun(runId);
    const subtask = run && store.tasks.getSubtask(run.subtaskId);
    const task = subtask && store.tasks.getTask(subtask.taskId);
    if (!run || !task) throw new CodedError('not_found', '找不到这次运行所在的任务');
    checkName(args.name);
    const bytes = Buffer.byteLength(args.content, 'utf8');
    if (bytes > MAX_OUTPUT_BYTES) throw new CodedError('bad_request', `内容有 ${sizeText(bytes)}，超过 2 MB；拆成几个文件存`);
    const workspace = store.tasks.getWorkspace(task.workspaceId)!;
    const dir = args.dir ? (isAbsolute(args.dir) ? resolve(args.dir) : resolve(workspace.rootPath, args.dir)) : outputDirOf(this.deps.dataRoot, task.id);
    // 点名的目录：敏感位置（凭据、PalDock 自己的数据）和 git 管理目录直接拒绝；默认的输出目录是 PalDock 自己建的
    if (args.dir && (isSensitiveFor(this.deps.dataRoot, dir) || dir.split(/[\\/]/).includes('.git'))) throw new CodedError('bad_request', `不能存到这个位置：${dir}`);
    const sha256 = createHash('sha256').update(args.content).digest('hex');
    const created = store.outputs.create({ workspaceId: task.workspaceId, taskId: task.id, runId, name: args.name, dir, bytes, sha256 });
    this.deps.publish(created.events);
    const record = created.record;

    const inProject = isInsideReal(workspace.rootPath, dir);
    const ask = args.dir !== undefined && (!inProject || store.grants.project(task.workspaceId).access === 'readonly');
    const op = inProject ? 'write' : 'write_outside';
    const fingerprint = scopeFingerprint({ target: 'save_output', dirs: [dir] });
    // 本任务里批过「同一目录不再问」的直接存
    const allowed = ask && store.grants.exceptions(task.id).some((e) => e.op === op && e.fingerprint === fingerprint);
    if (!ask || allowed) {
      if (allowed) store.audit.append(`run:${runId}`, 'approval.auto', dir.slice(0, 200), `allow:grant:${op}:exception`);
      const saved = this.write(record, args.content);
      if (saved.status !== 'saved') throw new CodedError('internal', `没存成：${saved.reason}`);
      return { outputId: saved.id, status: 'saved', path: saved.path!, next: `已存：${saved.path}（${sizeText(bytes)}）。PalDock 已在对话里写明，你的回复里不用再贴全文` };
    }
    // 等你批：内容先放在输出目录的 .pending 里
    const pending = this.pendingPath(record);
    mkdirSync(join(pending, '..'), { recursive: true });
    writeFileSync(pending, args.content, 'utf8');
    this.ask(record, task.title, op, fingerprint);
    return { outputId: record.id, status: 'asking', next: '要用户批准才能存到这个目录；批了 PalDock 会存好并在对话里写「已存」，你这一轮可以先回复用户、不用等' };
  }

  onEvents(events: readonly PersistentEvent[]): void {
    for (const event of events) {
      if (event.type === 'approval.decided') this.onDecided(event.aggregateId);
      // 任务叫停或结束：还在等批的一并撤销（撤销又回到 onDecided 记没存成），之后不能再被批了写出去
      else if (event.type === 'task.stop_requested' || (event.type === 'task.status_changed' && taskMachine.isTerminal(event.payload.to))) this.cancelAsking(event.aggregateId);
    }
  }

  /**
   * 启动时收尾停在 asking 的：审批已有结论的（批了还没写 PalDock 就退出了）照结论办；
   * 没有挂上审批的（直接存或暂存到一半退出）记没存成。还在等批的不动，过期由审批到期统一处理。
   */
  recover(): void {
    for (const record of this.deps.store.outputs.asking()) {
      const approval = record.approvalId ? this.deps.store.runs.getApproval(record.approvalId) : undefined;
      if (approval?.status === 'pending') continue;
      if (approval) this.onDecided(approval.id);
      else {
        rmSync(this.pendingPath(record), { force: true });
        this.fail(record, 'PalDock 在存的时候退出了，请让协调助手重新存一次');
      }
    }
  }

  private cancelAsking(taskId: string): void {
    const { store } = this.deps;
    for (const record of store.outputs.ofTask(taskId)) {
      const approval = record.status === 'asking' && record.approvalId ? store.runs.getApproval(record.approvalId) : undefined;
      if (approval?.status === 'pending') this.deps.publish(store.runs.decideApproval(approval.id, approval.version, 'cancelled', 'policy').events);
    }
  }

  private pendingPath(record: SavedOutputRecord): string {
    return join(outputDirOf(this.deps.dataRoot, record.taskId), '.pending', record.id);
  }

  private ask(record: SavedOutputRecord, goal: string, op: 'write' | 'write_outside', fingerprint: string): void {
    const { store } = this.deps;
    const where = op === 'write' ? '这个项目设成了只读' : '这个目录在项目外';
    // 审批和记录上的审批 ID 一起落库：不会留下找不到记录、批了也没人处理的审批
    const { change, asked } = store.transaction(() => {
      const change = store.runs.requestApproval({
        runId: record.runId,
        kind: 'file_change',
        riskLevel: 'medium',
        summary: `存文件：${record.name}（${sizeText(record.bytes)}）`,
        detail: `${join(record.dir, record.name)}\n只新建，同名已存在时加后缀，不覆盖。`,
        cwd: record.dir,
        nativeRequestId: `${OUTPUT_REQUEST}${record.id}`,
        ttlMs: this.deps.approvalTtlMs ?? P1_DEFAULTS.approvalTtlMs,
        grantOp: op,
        fingerprint,
        purpose: `为了：${goal}。协调助手要 PalDock 把「${record.name}」存到 ${record.dir}`,
        content: {
          background: `为了：${goal}。`,
          change: `协调助手要 PalDock 新建文件 ${join(record.dir, record.name)}（${sizeText(record.bytes)}）。只新建，同名已存在时加后缀，不改、不删已有文件。`,
          impact: '协调助手本身只读，文件由 PalDock 写；批了之后对话里会写明实际存到的路径。',
          askWhy: `${where}，写进去要你同意。`,
        },
      });
      return { change, asked: store.outputs.update(record.id, record.version, 'asking', { approvalId: change.record.id }) };
    });
    this.deps.publish([...change.events, ...asked.events]);
  }

  /** 审批有了结论：批了就存，被拒、过期、撤销都记没存成；暂存的内容用完就删。 */
  private onDecided(approvalId: string): void {
    const { store } = this.deps;
    const record = store.outputs.byApproval(approvalId);
    const approval = store.runs.getApproval(approvalId);
    if (!record || !approval || record.status !== 'asking') return;
    const pending = this.pendingPath(record);
    if (approval.status !== 'approved') {
      rmSync(pending, { force: true });
      const reason = approval.status === 'expired' ? '审批过期了' : approval.status === 'cancelled' ? '审批被撤销了' : '你没有同意';
      const denied = store.outputs.update(record.id, record.version, 'denied', { reason });
      this.deps.publish([...denied.events, ...this.say(record, `没有存「${record.name}」：${reason}。`)]);
      return;
    }
    let content: string;
    try {
      content = readFileSync(pending, 'utf8');
    } catch {
      this.fail(record, '暂存的内容找不到了（可能被清理），请让协调助手重新存一次', approvalId);
      return;
    }
    const saved = this.write(record, content);
    rmSync(pending, { force: true });
    const settled = saved.status === 'saved' ? store.runs.settleApproval(approvalId, 'succeeded', `已存：${saved.path}`) : store.runs.settleApproval(approvalId, 'failed', saved.reason ?? '没存成');
    this.deps.publish(settled?.events ?? []);
  }

  /** 新建文件（不覆盖），记状态，在对话里写一句。 */
  private write(record: SavedOutputRecord, content: string): SavedOutputRecord {
    const { store } = this.deps;
    try {
      mkdirSync(record.dir, { recursive: true });
      const path = this.createNew(record.dir, record.name, content);
      const saved = store.outputs.update(record.id, record.version, 'saved', { path });
      store.audit.append(`run:${record.runId}`, 'output.saved', path.slice(0, 200), `${record.bytes}:${record.sha256}`);
      this.deps.publish([...saved.events, ...this.say(record, `已存：${path}（${sizeText(record.bytes)}）`)]);
      return saved.record;
    } catch (error) {
      return this.fail(record, (error as Error).message);
    }
  }

  private fail(record: SavedOutputRecord, reason: string, approvalId?: string): SavedOutputRecord {
    const { store } = this.deps;
    const failed = store.outputs.update(record.id, record.version, 'failed', { reason });
    const settled = approvalId ? store.runs.settleApproval(approvalId, 'failed', reason) : undefined;
    this.deps.publish([...failed.events, ...(settled?.events ?? []), ...this.say(record, `没有存「${record.name}」：${reason}`)]);
    this.deps.log(`save_output ${record.id} failed: ${reason}`);
    return failed.record;
  }

  /** 按名字新建；同名已存在就换「名字-2.扩展名」，wx 保证不覆盖别人刚写的。 */
  private createNew(dir: string, name: string, content: string): string {
    const { name: stem, ext } = parse(name);
    for (let n = 1; n <= MAX_SUFFIX; n++) {
      const path = join(dir, n === 1 ? name : `${stem}-${n}${ext}`);
      try {
        writeFileSync(path, content, { encoding: 'utf8', flag: 'wx' });
        return path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    throw new Error(`${dir}${sep}${name} 和带后缀的 ${MAX_SUFFIX} 个名字都已存在`);
  }

  /** 发起的对话里 PalDock 写一句。 */
  private say(record: SavedOutputRecord, text: string): PersistentEvent[] {
    const sessionId = this.deps.store.runs.getRun(record.runId)?.sessionId;
    return sessionId ? this.deps.store.messages.append(sessionId, 'system', text, record.runId, null, HOST_SOURCE, 'paldock', record.taskId).events : [];
  }
}
