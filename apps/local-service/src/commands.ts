import type { AgentService, ApprovalConversation, ChannelService, CoordinatorService, DeliveryService, ExternalMcpService, GitOpsService, HostedProcessService, IntegrationService, MentionService, OldRuns, OutputService, RequirementReviewService, WorktreeCleanupService, PlanService, RecoveryService, StopService, TaskService, TodoService, PreferenceService, MemoryService, BriefService } from '@paldock/application';
import type { CommandArgs, CommandName, CommandResultOf, PersistentEvent } from '@paldock/contracts';
import { brokenLinksIn, type Store } from '@paldock/storage-sqlite';
import type { z } from 'zod';
import { settingsPreview } from '@paldock/domain';
import { diagnostics } from './diagnostics.js';
import { diagnosticFacts } from './diagnostic-facts.js';
import { diskUse } from './disk-use.js';
import { acknowledgeRestore, restoreNotice, fitConversation, hostedView, mentionsForFrame, promptSettingsView, refreshPlan, requestRefresh, rolePromptView, saveRolePrompt } from '@paldock/application';

/** 处理函数的返回类型由 contracts 的 CommandResults 约束；写入产生的事件由用例层直接广播。 */
export type Handlers = {
  [N in CommandName]: (args: z.output<(typeof CommandArgs)[N]>) => CommandResultOf<N> | Promise<CommandResultOf<N>>;
};

export type ServiceInfo = CommandResultOf<'service.status'>;

/** 项目管家的命令另在 steward-commands.ts。 */
export type StewardCommand = Extract<CommandName, `steward.${string}` | `inspection.${string}`>;

/** 命令 → 用例的映射。每个处理函数只做参数到用例调用的转换，不含业务规则。 */
export function createHandlers(
  store: Store,
  tasks: TaskService,
  plans: PlanService,
  integration: IntegrationService,
  coordinator: CoordinatorService,
  recovery: RecoveryService,
  oldRuns: OldRuns,
  channels: ChannelService, agents: AgentService, gitOps: GitOpsService, approvals: ApprovalConversation, delivery: DeliveryService, external: ExternalMcpService, stopper: StopService, cleanup: WorktreeCleanupService, hosted: HostedProcessService, outputs: OutputService, mentions: MentionService, requirementReview: RequirementReviewService, todos: TodoService, preferences: PreferenceService, memory: MemoryService, briefs: BriefService, publish: (events: PersistentEvent[]) => void, info: ServiceInfo): Omit<Handlers, StewardCommand | 'service.working'> {
  return {
    'service.status': () => info,
    'service.diagnostics': () => diagnostics(info.dataRoot),
    'service.diskUse': () => diskUse(info.dataRoot),
    'oldFiles.list': () => store.oldFiles.list(),
    'oldFiles.remove': ({ files }) => store.oldFiles.remove(files),
    'service.diagnosticFacts': () => diagnosticFacts({ store, dataRoot: info.dataRoot, dbVersion: info.dbVersion, startedAt: info.startedAt, runtimes: async () => (await agents.settings()).runtimes, channels: () => channels.overview() }),
    'project.grants': () => store.tasks.listWorkspaces().filter((w) => w.kind === 'project').map((w) => store.grants.project(w.id)),
    'recovery.report': () => recovery.report(),
    'oldRun.list': () => oldRuns.list(),
    'oldRun.end': ({ runId }) => oldRuns.end(runId),
    'oldRun.clear': ({ runId }) => oldRuns.clear(runId),
    'restore.notice': () => restoreNotice(store),
    'restore.acknowledge': ({ seq }) => acknowledgeRestore(store, publish, seq),
    'restore.keepAccounts': ({ accountIds }) => channels.keepAccounts(accountIds),
    'restore.held': () => channels.held(),
    'restore.settleHeld': ({ token, forward }) => channels.settleHeld(token, forward),
    'task.create': ({ rootPath, goal, check, checkConfirmed, idempotencyKey, continuedFromTaskId }) =>
      tasks.createTask({ rootPath, goal, check, checkConfirmed, idempotencyKey, continuedFromTaskId }),
    'task.list': ({ limit, workspaceId }) => tasks.listTasks(limit, workspaceId),
    'task.get': ({ taskId }) => tasks.getTask(taskId),
    // 桌面按钮叫停（P4-21）：和对话里叫停同一个操作，收尾清单发到提出任务的对话
    'task.cancel': ({ taskId }) => void stopper.stopTask(taskId, 'desktop'),
    'approval.decide': ({ approvalId, expectedVersion, decision, scope }) => tasks.decideApproval(approvalId, expectedVersion, decision, 'desktop', scope ?? 'once'),
    'output.text': ({ approvalId, offset }) => outputs.textOf(approvalId, offset),
    'review.decide': ({ subtaskId, expectedVersion, decision, note }) => tasks.decideReview(subtaskId, expectedVersion, decision, note),
    'run.recover': ({ subtaskId, expectedVersion, action }) => tasks.recover(subtaskId, expectedVersion, action),
    'run.checkOutput': ({ runId }) => tasks.checkOutput(runId),
    'run.get': ({ runId }) => tasks.getRun(runId),
    'run.launch': ({ runId }) => store.launches.get(runId) ?? null,
    'task.members': ({ taskId }) => tasks.members(taskId),
    'task.renameMember': ({ memberId, name }) => tasks.renameMember(memberId, name),
    'task.say': ({ taskId, text, idempotencyKey }) => coordinator.sayAboutTask(taskId, text, idempotencyKey),
    'task.mention': ({ taskId, memberId, text, quotedMessageId, idempotencyKey, interrupt }) => mentions.mention({ taskId, memberId, text, quotedMessageId: quotedMessageId ?? null, idempotencyKey, interrupt: interrupt === true }),
    'task.mentions': ({ taskId }) => mentionsForFrame(store.mentions.ofTask(taskId)),
    'mention.resend': ({ mentionId, idempotencyKey }) => mentions.resend(mentionId, idempotencyKey),
    'mention.drop': ({ mentionId }) => mentions.drop(mentionId),
    'mention.judge': ({ mentionId, judgement }) => mentions.judge(mentionId, judgement),
    'process.list': (query) => {
      const rows = 'taskId' in query ? store.processes.ofTask(query.taskId) : store.processes.activeOfWorkspace(query.workspaceId);
      return rows.map((p) => hostedView(p, store.tasks.getTask(p.taskId)?.title ?? null));
    },
    'process.stop': async ({ processId }) => {
      const record = await hosted.stopByUser(processId);
      return hostedView(record, store.tasks.getTask(record.taskId)?.title ?? null);
    },
    'member.profile': ({ taskId, memberId, runId }) => tasks.memberProfile(taskId, memberId, runId),
    'todo.board': () => todos.board(),
    'todo.add': ({ text }) => todos.add(text),
    'todo.act': (args) => todos.act(args),
    // 交办走新建任务的同一个入口
    'todo.delegate': (args) => todos.delegate(args, (input) => tasks.createTask(input)),
    'todo.ofTask': ({ taskId }) => todos.ofTask(taskId),
    'todo.ofProject': ({ workspaceId }) => todos.ofProject(workspaceId),
    'memory.page': ({ workspaceId }) => memory.page(workspaceId),
    'memory.add': ({ workspaceId, text, kind }) => memory.pageAdd(workspaceId, text, kind),
    'memory.correct': ({ workspaceId, id, text }) => memory.pageCorrect(workspaceId, id, text),
    'memory.forget': ({ workspaceId, ids }) => memory.pageForget(workspaceId, ids),
    'memory.candidate': ({ id, action }) => memory.pageCandidate(id, action),
    'memory.clear': ({ workspaceId, confirmName }) => memory.pageClear(workspaceId, confirmName),
    'memory.retry': () => memory.retryEngine(),
    'pref.page': ({ filter }) => preferences.page(filter),
    'pref.act': ({ id, expectedVersion, action }) => preferences.act(id, expectedVersion, action),
    'pref.edit': ({ id, expectedVersion, text }) => preferences.editText(id, expectedVersion, text),
    'pref.rule': (input) => preferences.rule(input),
    'personal.export': () => preferences.exportPersonal(),
    'personal.clear': () => preferences.clearPersonal(),
    'assistant.settings': () => store.briefs.settings(),
    // 只存枚举值和数字（参数已按枚举校验）；主动程度只进宿主的调度，风格只进协调助手那一轮末尾的固定一段
    'assistant.saveSettings': (patch) => store.briefs.saveSettings(Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))),
    'briefs.ofSession': ({ sessionId }) => briefs.cards(sessionId),
    'usage.report': (query) => tasks.usageReport(query),
    'usage.rework': (range) => tasks.reworkReport(range),
    'chat.sessions': ({ workspaceId }) => coordinator.sessions(workspaceId),
    'chat.overview': ({ includeArchived }) => coordinator.overview(includeArchived ?? false),
    'chat.rename': ({ sessionId, title }) => coordinator.renameSession(sessionId, title),
    'chat.pin': ({ sessionId, pinned }) => coordinator.pinSession(sessionId, pinned),
    'chat.archive': ({ sessionId, archived }) => coordinator.archiveSession(sessionId, archived),
    'chat.delete': ({ sessionId }) => coordinator.deleteSession(sessionId),
    'focus.get': () => delivery.view(),
    'settings.preview': ({ workspaceId, remoteApprovalLevel, focus, ...grant }) =>
      settingsPreview({
        grant,
        remoteApprovalLevel,
        // 还没保存的免打扰选择按 focus.set 同一套算（不写库）；null 是「正常提醒」
        focus: focus === undefined ? store.focus.current() : focus ? { ...delivery.draft(focus), setAt: new Date().toISOString() } : undefined,
        nowMs: Date.now(),
        workspaceMode: workspaceId ? store.tasks.getWorkspace(workspaceId)?.workspaceMode : undefined,
        clock: (iso) => new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
      }),
    'focus.set': (input) => delivery.set(input),
    'focus.end': () => delivery.end(),
    'delivery.acknowledge': ({ matterKey }) => delivery.acknowledge(matterKey),
    'chat.newSession': ({ workspaceId, title }) => coordinator.newSession(workspaceId, title),
    'chat.get': ({ sessionId, taskId, limit }) => {
      const id = sessionId ?? coordinator.sessionOfConversation(taskId!);
      const detail = coordinator.detail(id, limit);
      const own = store.tasks.tasksFromConversation(detail.session.taskId, 50);
      const first = store.coordinator.firstUserMessage(id);
      // 一帧上限 1 MiB：长消息只带开头，别的部分放完后剩下的字节给最近的消息
      return fitConversation({ ...detail, origin: first ? { at: first.createdAt, channel: first.channel } : null, plans: tasks.sessionPlans(id), gitOps: store.git.opsOfSession(id, 20), cleanups: store.cleanups.ofSession(id, 10), tasks: own });
    },
    'chat.send': ({ sessionId, text, idempotencyKey }) => void coordinator.send(sessionId, text, idempotencyKey),
    'userAction.answer': ({ actionId, expectedVersion, text, declined, idempotencyKey }) => coordinator.answerAction(actionId, expectedVersion, text, declined, idempotencyKey),
    'chat.reply': ({ noticeId, text, idempotencyKey }) => {
      const r = coordinator.replyToQuestion(noticeId, text, null, `desktop:${idempotencyKey}`);
      return r.status === 'delivered' ? r : { status: r.status, noticeId: r.noticeId, text: r.text };
    },
    // 锁屏或闲置时窗口停在对话页也不算看过：通知照常升级到渠道（2026-12-02 实测 Q33 被停着的对话页标成已读，没发到手机）
    'notice.ack': ({ sessionId }) => {
      if (channels.attended()) coordinator.ack(sessionId);
    },
    'merge.redo': ({ subtaskId, expectedVersion }) => integration.redo(subtaskId, expectedVersion),
    'requirement.recheck': ({ subtaskId, expectedVersion }) => requirementReview.recheck(subtaskId, expectedVersion),
    'plan.confirm': ({ planId, expectedVersion, note }) => plans.confirm(planId, expectedVersion, note),
    'plan.editNode': ({ planId, expectedVersion, edit }) => plans.editNode(planId, expectedVersion, edit),
    'workspace.setAutoPolicy': ({ workspaceId, expectedVersion, policy }) => tasks.setAutoPolicy(workspaceId, expectedVersion, { skipReviewRoles: policy.skipReviewRoles, ...(policy.autoConfirmSimplePlans === undefined ? {} : { autoConfirmSimplePlans: policy.autoConfirmSimplePlans }) }),
    'auto.list': ({ workspaceId, limit }) => store.autoDecisions.list(workspaceId ?? null, limit),
    'plan.reject': ({ planId, expectedVersion, note }) => plans.reject(planId, expectedVersion, note),
    'plan.withdrawAuto': ({ planId, expectedVersion }) => plans.withdrawAutoConfirm(planId, expectedVersion),
    'plan.preflight': async ({ planId, expectedVersion, action, note }) => void (await plans.resolvePreflight(planId, expectedVersion, action, 'desktop', note)),
    'events.since': ({ afterSeq, limit }) => store.events.since(afterSeq, limit),
    'attention.list': () => tasks.attentionCards(),
    'attention.markRead': ({ itemKind, itemId }) => store.attention.markRead(itemKind, itemId),
    'messages.search': ({ query, limit }) => store.messages.search(query, limit),
    'maintenance.backup': () => store.backup(),
    'maintenance.lossSince': ({ since, backup }) => ({ ...store.restores.lossSince(since), brokenLinks: backup ? brokenLinksIn(info.dataRoot, backup) : 0 }),
    'workspace.list': () => store.tasks.listWorkspaces(),
    'workspace.stats': () => store.tasks.workspaceStats(),
    'prompts.get': () => promptSettingsView(store),
    'profile.set': ({ body }) => (store.userProfile.set(body), promptSettingsView(store)),
    'sessions.refreshPlan': () => refreshPlan(store),
    'sessions.refresh': () => requestRefresh(store),
    'rolePrompt.get': ({ workspaceId, role, draft }) => rolePromptView(store, workspaceId, role, draft),
    'rolePrompt.set': (input) => saveRolePrompt(store, input),
    'workspace.add': ({ rootPath }) => tasks.addWorkspace(rootPath),
    'workspace.inspect': ({ path }) => tasks.inspectFolder(path),
    'workspace.initialize': ({ path, ...confirmed }) => tasks.initializeProject(path, confirmed),
    'workspace.create': ({ parent, name }) => tasks.createProject(parent, name),
    'workspace.setMode': ({ workspaceId, expectedVersion, mode }) => tasks.setWorkspaceMode(workspaceId, expectedVersion, mode),
    'workspace.resume': ({ workspaceId, action }) => tasks.resumeWorkspace(workspaceId, action),
    'gitop.decide': async ({ opId, expectedVersion, decision, hunkIds }) => {
      await gitOps.decide(opId, expectedVersion, decision, hunkIds ?? []);
    },
    'cleanup.scan': ({ workspaceId }) => cleanup.scan(workspaceId),
    'cleanup.propose': ({ workspaceId, sessionId }) => cleanup.propose({ workspaceId, sessionId: sessionId ?? null, runId: null }),
    'cleanup.decide': ({ cleanupId, expectedVersion, decision, actions }) => cleanup.decide(cleanupId, expectedVersion, decision === 'cancel' ? 'cancel' : (actions ?? [])),
    'cleanup.list': ({ workspaceId }) => store.cleanups.ofWorkspace(workspaceId, 5),
    'question.decide': async ({ questionId, expectedVersion, action, ref }) => {
      await approvals.decideByButton(questionId, expectedVersion, action, ref, 'desktop');
    },
    'external.list': () => external.list(),
    'external.create': ({ name, workspaceIds, sessionId }) => external.create(name, workspaceIds, sessionId),
    'external.config': () => external.config(),
    'external.revoke': ({ id }) => external.revoke(id),
    'workspace.setRemoteApprovalLevel': ({ workspaceId, expectedVersion, level }) => tasks.setRemoteApprovalLevel(workspaceId, expectedVersion, level),
    'workspace.setPrepareCommand': ({ workspaceId, expectedVersion, command }) => tasks.setPrepareCommand(workspaceId, expectedVersion, command),
    'channel.overview': () => channels.overview(),
    'channel.configure': ({ provider, expectedVersion, enabled, proxyUrl, appId, secret, forgetCredential }) =>
      channels.configure({
        provider,
        expectedVersion,
        enabled,
        proxyUrl,
        forgetCredential,
        ...(secret ? { credential: { user: provider === 'feishu' ? appId! : 'bot', secret } } : {}),
      }),
    'channel.pairings': () => channels.listPairings(),
    'channel.decidePairing': ({ code, approve }) => channels.decidePairing(code, approve),
    'channel.accounts': () => channels.listAccounts(),
    'channel.setAccountStatus': ({ accountId, expectedVersion, status }) => channels.setAccountStatus(accountId, expectedVersion, status),
    'channel.groups': () => channels.listGroups(),
    'channel.setGroupAllowed': ({ conversationId, expectedVersion, allowed }) => channels.setGroupAllowed(conversationId, expectedVersion, allowed),
    'agent.settings': ({ refresh }) => agents.settings(refresh),
    'agent.testConnection': ({ executor }) => agents.testConnection(executor),
    'agent.setExecutor': ({ role, expectedVersion, executor, model }) => agents.setExecutor(role, expectedVersion, executor, model),
    'agent.models': ({ executor, refresh }) => agents.models(executor, refresh),
    'agent.overrides': ({ workspaceId }) => agents.overrides(workspaceId),
    'agent.setOverride': ({ workspaceId, role, executor, model }) => agents.setOverride(workspaceId, role, executor, model),
    'project.assistants': ({ workspaceId }) => agents.projectAssistants(workspaceId),
    'project.setMode': ({ workspaceId, expectedVersion, confirmDirect, ...patch }) => agents.setProjectMode(workspaceId, expectedVersion, definedOnly(patch), confirmDirect),
    'project.setRole': ({ workspaceId, role, expectedVersion, confirmDirect, ...patch }) => agents.setProjectRole(workspaceId, role, expectedVersion, definedOnly(patch), confirmDirect),
    'project.setGrant': ({ workspaceId, expectedVersion, confirmFull, ...patch }) => agents.setProjectGrant(workspaceId, expectedVersion, definedOnly(patch), confirmFull),
  };
}

/** 去掉没给的字段（可选参数在 exactOptionalPropertyTypes 下不能带 undefined）。 */
function definedOnly<T extends Record<string, unknown>>(patch: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}
