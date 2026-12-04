/**
 * 宿主代存文件（save_output，research-task-analysis.md 2.3.1）：协调助手只读，结论和查询交给宿主存。
 * 只新建不覆盖；不写目录存进任务的输出目录；项目外要你批，批了才写、写完在对话里说「已存」；敏感位置直接拒绝。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowForTask, McpGateway, OutputService, outputDirOf, setCoordinatorEval } from '@paldock/application';
import type { MainSessionRecord, PersistentEvent } from '@paldock/contracts';
import { openStore, type Store } from '@paldock/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
let dataRoot: string;
let repo: string;
let outside: string;
let store: Store;
let main: MainSessionRecord;
let gateway: McpGateway;
let outputs: OutputService;
let runId: string;

beforeEach(async () => {
  // save_output 还在评估（research-task-analysis.md 2.5），跟开关走；关着时的样子见最后一条
  setCoordinatorEval(true);
  root = mkdtempSync(join(tmpdir(), 'pd-save-output-'));
  dataRoot = join(root, 'data');
  repo = join(root, 'repo');
  outside = join(root, '点名的目录');
  mkdirSync(dataRoot);
  mkdirSync(repo);
  store = await openStore(dataRoot);
  const workspaceId = store.tasks.ensureWorkspace('repo', repo).id;
  main = store.coordinator.createMainSession(workspaceId, '会话 1').record;
  const publish = (events: PersistentEvent[]) => outputs.onEvents(events);
  outputs = new OutputService({ store, publish, log: () => {}, dataRoot });
  gateway = new McpGateway({ store, publish, outputs: () => outputs });
  runId = store.runs.createRun({ subtaskId: main.subtaskId, sessionId: main.sessionId, runtime: 'claude' }).record.id;
});

afterEach(() => {
  setCoordinatorEval(false);
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const save = (args: { name: string; content: string; dir?: string }) => gateway.call(gateway.authenticate(gateway.issue(runId, 'coordinator', 60_000))!, 'save_output', args) as { outputId: string; status: string; path?: string; next: string };
const hostSaid = () => store.messages.ofRun(runId).filter((m) => m.source === 'paldock').map((m) => m.body);
const approvalOf = (outputId: string) => store.runs.getApproval(store.outputs.get(outputId)!.approvalId!)!;
const decide = (outputId: string, status: 'approved' | 'denied') => decideAs(outputId, status);
const decideAs = (outputId: string, status: 'approved' | 'denied' | 'expired') => {
  const approval = approvalOf(outputId);
  outputs.onEvents(store.runs.decideApproval(approval.id, approval.version, status, 'desktop').events);
};

describe('save_output 宿主代存', () => {
  it('不写目录：存进任务的输出目录，对话里 PalDock 写「已存」；同名再存加后缀，不覆盖', () => {
    const first = save({ name: '订单统计.sql', content: 'SELECT 1;\n' });
    const dir = outputDirOf(dataRoot, main.taskId);
    expect(first).toMatchObject({ status: 'saved', path: join(dir, '订单统计.sql') });
    const second = save({ name: '订单统计.sql', content: 'SELECT 2;\n' });
    expect(second.path).toBe(join(dir, '订单统计-2.sql'));
    expect(readFileSync(first.path!, 'utf8')).toBe('SELECT 1;\n');
    expect(readFileSync(second.path!, 'utf8')).toBe('SELECT 2;\n');
    expect(hostSaid()).toEqual([`已存：${first.path}（10 字节）`, `已存：${second.path}（10 字节）`]);
    expect(store.outputs.ofTask(main.taskId).map((o) => o.status)).toEqual(['saved', 'saved']);
  });

  it('文件名带目录、不是文本类、超过 2 MB、点名的是敏感位置：都拒绝，什么也不写', () => {
    expect(() => save({ name: '../逃出去.md', content: 'x' })).toThrow(/不能带目录/);
    expect(() => save({ name: 'tool.exe', content: 'x' })).toThrow(/只能存文本类文件/);
    expect(() => save({ name: '大.txt', content: 'x'.repeat(2 * 1024 * 1024 + 1) })).toThrow(/超过 2 MB/);
    expect(() => save({ name: '库.md', content: 'x', dir: dataRoot })).toThrow(/不能存到这个位置/);
    expect(() => save({ name: 'x.md', content: 'x', dir: join(repo, '.git') })).toThrow(/不能存到这个位置/);
    expect(store.outputs.ofTask(main.taskId)).toEqual([]);
  });

  it('写进项目（项目不是只读）：直接存，相对路径按项目根目录算', () => {
    const saved = save({ name: '结论.md', content: '# 结论\n', dir: 'docs/out' });
    expect(saved).toMatchObject({ status: 'saved', path: join(repo, 'docs', 'out', '结论.md') });
    expect(store.outputs.get(saved.outputId)!.approvalId).toBeNull();
  });

  it('项目外：先问你（Run 结束也不撤销），批之前不写；批了才写、审批记成功、暂存的内容删掉', () => {
    const asked = save({ name: '结论.md', content: '# 结论\n', dir: outside });
    expect(asked.status).toBe('asking');
    expect(existsSync(outside)).toBe(false);
    expect(approvalOf(asked.outputId)).toMatchObject({ status: 'pending', grantOp: 'write_outside', kind: 'file_change' });
    store.runs.cancelPendingApprovals(runId);
    expect(approvalOf(asked.outputId).status).toBe('pending');

    decide(asked.outputId, 'approved');
    const record = store.outputs.get(asked.outputId)!;
    expect(record).toMatchObject({ status: 'saved', path: join(outside, '结论.md') });
    expect(readFileSync(record.path!, 'utf8')).toBe('# 结论\n');
    expect(approvalOf(asked.outputId).outcome).toBe('succeeded');
    expect(hostSaid()).toEqual([`已存：${record.path}（9 字节）`]);
    expect(existsSync(join(outputDirOf(dataRoot, main.taskId), '.pending', asked.outputId))).toBe(false);
  });

  it('项目外被拒：不写，暂存的内容删掉，对话里写没存成和原因', () => {
    const asked = save({ name: '结论.md', content: '# 结论\n', dir: outside });
    decide(asked.outputId, 'denied');
    expect(store.outputs.get(asked.outputId)).toMatchObject({ status: 'denied', reason: '你没有同意', path: null });
    expect(existsSync(join(outside, '结论.md'))).toBe(false);
    expect(existsSync(join(outputDirOf(dataRoot, main.taskId), '.pending', asked.outputId))).toBe(false);
    expect(hostSaid()).toEqual(['没有存「结论.md」：你没有同意。']);
  });

  it('批的时候选了「这个对话里同一目录不再问」：之后存到同一目录直接存，换个目录照样问', () => {
    const asked = save({ name: 'a.md', content: 'a', dir: outside });
    const approval = approvalOf(asked.outputId);
    expect(allowForTask(store, approval, 'you')).toBe(true);
    decide(asked.outputId, 'approved');
    expect(save({ name: 'b.md', content: 'b', dir: outside }).status).toBe('saved');
    expect(save({ name: 'c.md', content: 'c', dir: join(root, '别的目录') }).status).toBe('asking');
  });

  it('审批的收尾：过期记没存成；任务叫停时还在等的撤销；不会被关掉的只有还没到期的', () => {
    const expiring = save({ name: '过期.md', content: 'x', dir: outside });
    decideAs(expiring.outputId, 'expired');
    expect(store.outputs.get(expiring.outputId)).toMatchObject({ status: 'denied', reason: '审批过期了' });

    const stopped = save({ name: '叫停.md', content: 'x', dir: outside });
    outputs.onEvents([{ type: 'task.stop_requested', aggregateId: main.taskId } as unknown as PersistentEvent]);
    expect(approvalOf(stopped.outputId).status).toBe('cancelled');
    expect(store.outputs.get(stopped.outputId)).toMatchObject({ status: 'denied', reason: '审批被撤销了' });
    expect(hostSaid()).toEqual(['没有存「过期.md」：审批过期了。', '没有存「叫停.md」：审批被撤销了。']);
    expect(existsSync(outside)).toBe(false);
  });

  it('启动时收尾：批了还没写 PalDock 就退出的照批准写出去；存到一半退出、没挂上审批的记没存成；还在等批的不动', () => {
    const approved = save({ name: '批了.md', content: 'ok', dir: outside });
    const approval = approvalOf(approved.outputId);
    store.runs.decideApproval(approval.id, approval.version, 'approved', 'desktop'); // 事件没送到 OutputService
    const waiting = save({ name: '还在等.md', content: 'x', dir: outside });
    const half = store.outputs.create({ workspaceId: main.workspaceId, taskId: main.taskId, runId, name: '一半.md', dir: outputDirOf(dataRoot, main.taskId), bytes: 1, sha256: 'x' }).record;

    outputs.recover();
    expect(store.outputs.get(approved.outputId)).toMatchObject({ status: 'saved', path: join(outside, '批了.md') });
    expect(store.outputs.get(half.id)).toMatchObject({ status: 'failed', reason: 'PalDock 在存的时候退出了，请让协调助手重新存一次' });
    expect(store.outputs.get(waiting.outputId)!.status).toBe('asking');
    expect(approvalOf(waiting.outputId).status).toBe('pending');
  });

  it('开关关着（默认）：协调助手的工具里没有 save_output，调用按没有这个工具拒绝，什么也不写', () => {
    setCoordinatorEval(false);
    const caller = gateway.authenticate(gateway.issue(runId, 'coordinator', 60_000))!;
    expect(gateway.list(caller).map((t) => t.name)).not.toContain('save_output');
    expect(() => gateway.call(caller, 'save_output', { name: 'a.md', content: 'a' })).toThrow('没有工具 save_output');
    expect(store.db.all<{ action: string; result: string }>('SELECT action, result FROM audit_log ORDER BY id').at(-1)).toEqual({ action: 'mcp.save_output', result: 'denied:unknown_tool' });
    expect(store.outputs.ofTask(main.taskId)).toEqual([]);
  });
});
