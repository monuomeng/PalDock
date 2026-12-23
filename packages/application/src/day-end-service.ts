import type { PersistentEvent, StorePort } from '@paldock/contracts';
import { DAY_END_LIMIT, dayEndDay, dayEndReceipt, dayEndStart, parseDayEnd, type DayEndItems } from '@paldock/domain';
import type { BriefService } from './brief-service.js';
import { personalSpaceOf } from './personal-space.js';
import { HOST_SOURCE } from './stop-service.js';

/**
 * 「今天先到这」（P5-10 第二包，零模型）：你本人在桌面（或桌宠）个人空间的对话里整句说那几句时，宿主收一下今天停在哪：
 * 已完成（今天做完的待办、今天完成的任务）、卡在哪（等你确认的、等别人的待办，待批的、卡住的步骤，今天没做成的任务）、
 * 下一步（在做的待办写着的下一步，明天排在前面的几条）。只存编号，卡片按出的时候现查。
 * 那一刻的快照当下一份当天简报的底；不记离开。同一天再说一遍替换上一份，回执说了。
 * 「一天」在本机 05:00 翻页：过了半夜说的还算前一天。存成了才记审计；没存成在同一个对话里补一句。
 */
export interface DayEndDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  briefs(): BriefService | undefined;
  /** 某一天的次序（TodoService.todayIds）。 */
  todayIds(now: Date): string[];
  now?: () => Date;
}

type Handled = { handled: false } | { handled: true; note: string };
const NOT_HANDLED: Handled = { handled: false };
/** 明天排在前面的取几条。 */
const TOMORROW_SHOWN = 3;

export class DayEndService {
  private readonly now: () => Date;

  constructor(private readonly deps: DayEndDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 你在对话里说的一句话（已存成消息）。by：desktop / feishu / telegram；只认桌面（桌宠也走桌面）。 */
  intercept(sessionId: string, text: string, source: string | null, by: string, taskId: string | null): Handled {
    if (source !== null || taskId !== null || by !== 'desktop' || !parseDayEnd(text)) return NOT_HANDLED;
    const briefs = this.deps.briefs();
    const personal = personalSpaceOf(this.store);
    const session = this.store.coordinator.getMainSession(sessionId);
    if (!briefs || !personal || session?.workspaceId !== personal.id || session.lane !== 'chat') return NOT_HANDLED;
    // 这个对话里有等你用话回答的：这句多半是在回答它，不截走（和偏好、免打扰一样）
    if (this.store.attention.waitingSessions().includes(sessionId)) return NOT_HANDLED;
    const now = this.now();
    const day = dayEndDay(now);
    const items = this.collect(day);
    const replaced = this.store.briefs.dayEndOn(day) !== undefined;
    this.reply(sessionId, dayEndReceipt(items, replaced));
    void briefs.recordDayEnd(sessionId, day, items, now, (error) => {
      if (!error) {
        this.store.audit.append('host', 'day_end.save', sessionId, `done:${items.done.length} stuck:${items.stuck.length} next:${items.next.length}${replaced ? ' replaced' : ''}`);
        return;
      }
      const reason = error.message.split('\n')[0]!.slice(0, 200);
      this.store.audit.append('host', 'day_end.save_failed', sessionId, reason);
      this.reply(sessionId, `刚才那份没存成：存的时候出错（${reason}）。可以再说一遍。`);
    });
    return { handled: true, note: '宿主收了今天停在哪' };
  }

  /** 这一天到此刻的三栏（只有编号）：做完的从这一天 05:00 算，明天先做取后一天的次序。 */
  private collect(day: string): DayEndItems {
    const since = dayEndStart(day).toISOString();
    const open = this.store.todos.allOpen();
    const projects = this.store.tasks.listWorkspaces().filter((w) => w.kind === 'project');
    const ended = projects.flatMap((w) => this.store.inspection.endedTasksSince(w.id, since, DAY_END_LIMIT));
    const attention = this.store.attention.list();
    const done = [
      ...this.store.todos.closedSince(since, DAY_END_LIMIT).filter((t) => t.status === 'done').map((t) => `todo:${t.id}`),
      ...ended.filter((t) => t.status === 'succeeded').map((t) => `task:${t.taskId}`),
    ];
    const stuck = [
      ...open.filter((t) => t.status === 'waiting_confirm').map((t) => `confirm:${t.id}`),
      ...open.filter((t) => t.status === 'waiting_others').map((t) => `others:${t.id}`),
      ...attention.filter((a) => a.kind === 'approval' && !a.stuck).map((a) => `approval:${a.itemId}@${a.taskId}`),
      ...new Set(attention.filter((a) => a.stuck && a.subtaskId).map((a) => `blocked:${a.subtaskId}@${a.taskId}`)),
      ...ended.filter((t) => t.status === 'failed').map((t) => `failed:${t.taskId}`),
    ];
    const steps = open.filter((t) => t.status === 'doing' && t.nextStep);
    const stepIds = new Set(steps.map((t) => t.id));
    const tomorrow = dayEndStart(day, 1);
    const next = [...steps.map((t) => `step:${t.id}`), ...this.deps.todayIds(tomorrow).filter((id) => !stepIds.has(id)).slice(0, TOMORROW_SHOWN).map((id) => `today:${id}`)];
    const cap = (items: string[]) => items.slice(0, DAY_END_LIMIT);
    return { done: cap(done), stuck: cap(stuck), next: cap(next) };
  }

  private reply(sessionId: string, text: string): void {
    this.deps.publish(this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE).events);
  }
}
