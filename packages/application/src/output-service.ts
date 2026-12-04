import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { CodedError, MAX_OUTPUT_BYTES, OUTPUT_EXTENSIONS, type McpToolArgs, type PersistentEvent, type SavedOutputRecord, type StorePort } from '@paldock/contracts';
import { P1_DEFAULTS, scopeFingerprint, taskMachine, textHead } from '@paldock/domain';
import { isInsideReal, relativeReal } from '@paldock/platform';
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
/** 审批详情里只放内容的开头（详情随「待我处理」、任务详情、对话一起回给界面，一帧上限 1 MiB）；全文用 textOf 分段取。 */
const PREVIEW_LINES = 200;
const PREVIEW_BYTES = 64 * 1024;
/** textOf 一段最多多少字：最坏每个字转义成 6 字节也在一帧以内。 */
const TEXT_CHUNK_CHARS = 100_000;
/** 审批详情里内容被截了时写的那句；桌面审批卡据此出「看全文」（apps/desktop/renderer/src/views/approval-card.ts）。 */
export const PREVIEW_NOTE = (bytes: number, lines: number) => `共 ${bytes} 字节，下面是前 ${lines} 行；全文点「看全文」。`;

export interface SaveResult {
  outputId: string;
  status: 'saved' | 'asking';
  path?: string;
  next: string;
}

/** 一个任务的输出目录：数据目录下 artifacts/outputs/<任务 ID>/；对话也是一种任务。 */
export const outputDirOf = (dataRoot: string, taskId: string): string => join(dataRoot, 'artifacts', 'outputs', taskId);

const sizeText = (bytes: number) => (bytes < 1024 ? `${bytes} 字节` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** 给助手看的说明文件：别的工具会自动读，协调助手不能借 PalDock 的手写（不分大小写）。 */
const INSTRUCTION_FILES = new Set(['agents.md', 'claude.md', 'gemini.md', 'skill.md', 'copilot-instructions.md']);

/** 以「.」开头的一段：.git、.claude、.codex、.vscode、.github、.husky、.mcp.json 之类，多半是工具配置，一律不写。 */
const dotted = (segments: readonly string[]): string | undefined => segments.find((part) => part.startsWith('.'));

/** 文件名只能是名字：不带目录、不以「.」开头、不是给助手看的说明文件、没有 Windows 不允许的字符，扩展名是文本类。 */
function checkName(name: string): void {
  if (name === '.' || name === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(name)) throw new CodedError('bad_request', `文件名不能带目录或特殊字符：${name}`);
  if (name.startsWith('.')) throw new CodedError('bad_request', `不能存以「.」开头的文件（多半是工具配置）：${name}`);
  if (INSTRUCTION_FILES.has(name.toLowerCase())) throw new CodedError('bad_request', `${name} 是给助手看的说明文件，不能由协调助手写`);
  const ext = extname(name).toLowerCase();
  if (!(OUTPUT_EXTENSIONS as readonly string[]).includes(ext)) throw new CodedError('bad_request', `只能存文本类文件（${OUTPUT_EXTENSIONS.join(' ')}），不能存「${ext || '没有扩展名'}」`);
}

/**
 * 宿主代存文件（save_output，research-task-analysis.md 2.3.1）。协调助手只读，内容交给宿主：
 * - 只新建不覆盖：同名已存在时加后缀（结论-2.md），用 wx 打开，抢不到就换下一个；
 * - 不写目录存进任务的输出目录，直接存；写进项目且项目不是「只读」的，除 .json 外直接存；
 * - 以「.」开头的目录或文件、给助手看的说明文件（AGENTS.md 之类）一律拒绝；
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
    const inProject = isInsideReal(workspace.rootPath, dir);
    // 点名的目录：敏感位置（凭据、PalDock 自己的数据）和任何一段以「.」开头的直接拒绝；默认的输出目录是 PalDock 自己建的。
    // 项目里按相对项目根目录的真实路径看（项目本身放在点开头的目录下也能存，经链接指进 .claude 之类的也拦得住）
    const segments = inProject ? (relativeReal(workspace.rootPath, dir) ?? '').split(/[\\/]/) : dir.split(/[\\/]/);
    if (args.dir && (isSensitiveFor(this.deps.dataRoot, dir) || dotted(segments))) throw new CodedError('bad_request', `不能存到这个位置：${dir}`);
    const sha256 = createHash('sha256').update(args.content).digest('hex');
    const created = store.outputs.create({ workspaceId: task.workspaceId, taskId: task.id, runId, name: args.name, dir, bytes, sha256 });
    this.deps.publish(created.events);
    const record = created.record;

    // 项目里的 .json 一律先问：配置类文件太多，列不全
    const ask = args.dir !== undefined && (!inProject || store.grants.project(task.workspaceId).access === 'readonly' || extname(args.name).toLowerCase() === '.json');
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
    this.ask(record, args.content, task.title, op, fingerprint);
    return { outputId: record.id, status: 'asking', next: '要用户批准才能存到这个目录；批了 PalDock 会存好并在对话里写「已存」，你这一轮可以先回复用户、不用等' };
  }

  /**
   * 审批卡上「看全文」：按审批取要写的内容，一段最多 TEXT_CHUNK_CHARS 字，next 是下一段的起点（取完为 null）。
   * 等批时读暂存的那一份，存好后读写出的文件；内容和记下的 sha256 对不上就不给（被改过）。
   */
  textOf(approvalId: string, offset: number): { text: string; next: number | null; total: number } {
    const record = this.deps.store.outputs.byApproval(approvalId);
    if (!record) throw new CodedError('not_found', '这条审批不是存文件的');
    const file = record.status === 'asking' ? this.pendingPath(record) : record.status === 'saved' ? record.path : null;
    const gone = () => new CodedError('not_found', '内容已经不在了（没存成，或暂存的被清理了）');
    if (!file) throw gone();
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      throw gone();
    }
    if (createHash('sha256').update(content).digest('hex') !== record.sha256) throw new CodedError('conflict', '内容和当时要存的那份不一致（被改过），不显示');
    const end = Math.min(content.length, offset + TEXT_CHUNK_CHARS);
    return { text: content.slice(offset, end), next: end < content.length ? end : null, total: content.length };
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

  private ask(record: SavedOutputRecord, content: string, goal: string, op: 'write' | 'write_outside', fingerprint: string): void {
    const { store } = this.deps;
    const where = op === 'write_outside' ? '这个目录在项目外' : store.grants.project(record.workspaceId).access === 'readonly' ? '这个项目设成了只读' : '项目里的 .json 多半是配置';
    const digest = `${sizeText(record.bytes)}，sha256 ${record.sha256.slice(0, 8)}`;
    const preview = textHead(content, PREVIEW_LINES, PREVIEW_BYTES);
    // 审批和记录上的审批 ID 一起落库：不会留下找不到记录、批了也没人处理的审批
    const { change, asked } = store.transaction(() => {
      const change = store.runs.requestApproval({
        runId: record.runId,
        kind: 'file_change',
        riskLevel: 'medium',
        summary: `存文件：${record.name}（${sizeText(record.bytes)}）`,
        // 详情里放内容（长的只放开头，全文在桌面上分段取）：卡上展开能看、能复制；批的就是暂存的那一份，写出前按 sha256 核对
        detail: `${join(record.dir, record.name)}（${digest}）\n只新建，同名已存在时加后缀，不覆盖。${preview.clipped ? `\n${PREVIEW_NOTE(record.bytes, preview.lines)}` : ''}\n\n${preview.text}`,
        cwd: record.dir,
        nativeRequestId: `${OUTPUT_REQUEST}${record.id}`,
        ttlMs: this.deps.approvalTtlMs ?? P1_DEFAULTS.approvalTtlMs,
        grantOp: op,
        fingerprint,
        purpose: `为了：${goal}。协调助手要 PalDock 把「${record.name}」存到 ${record.dir}`,
        content: {
          background: `为了：${goal}。`,
          // 渠道卡片上这一句只留前 200 字、详情只留前 600 字（文件名、路径、大小、sha256 前 8 位、开头几行）：「全文请在桌面上看」紧跟在路径后面
          change: `协调助手要 PalDock 新建文件 ${join(record.dir, record.name)}（${digest}），全文请在桌面上看。只新建，同名已存在时加后缀，不改、不删已有文件。`,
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
    // 批的是卡上那一份：暂存文件被改过就不写
    if (createHash('sha256').update(content).digest('hex') !== record.sha256) {
      rmSync(pending, { force: true });
      this.fail(record, '暂存的内容和你批的那份不一致（被改过），没有写出；请让协调助手重新存一次', approvalId);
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
