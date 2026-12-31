import type { FocusView, PersistentEvent, StorePort } from '@paldock/contracts';
import { captureFocus, focusEndReceipt, focusSetReceipt, momentText, passedText, withLate } from '@paldock/domain';
import type { DeliveryService } from './delivery.js';
import { HOST_SOURCE } from './stop-service.js';

/**
 * 说一句话改免打扰（P5 第四片包 3，零模型；句式和回执在 @paldock/domain 的 focus-capture.ts）。
 * 只认你本人在桌面或单聊、整条消息就是那几种说法的；外部 MCP 客户端的话、任务群和项目群里的话都不认。
 * 只调 DeliveryService.set / endIn：不碰审批、权限、授权。协调助手 set_focus 设好以后的回执也由这里写。
 */
export interface FocusIntentDeps {
  store: StorePort;
  publish(events: PersistentEvent[]): void;
  delivery(): DeliveryService | undefined;
  now?: () => Date;
}

type Handled = { handled: false } | { handled: true; note: string };
const NOT_HANDLED: Handled = { handled: false };

export class FocusIntent {
  private readonly now: () => Date;

  constructor(private readonly deps: FocusIntentDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private get store() {
    return this.deps.store;
  }

  /** 你在对话里说的一句话（已存成消息）。by：desktop / feishu / telegram。 */
  intercept(sessionId: string, text: string, source: string | null, by: string, taskId: string | null, said?: Date): Handled {
    if (source !== null || taskId !== null) return NOT_HANDLED;
    // 先跑纯规则（每句话都会走到这里），认出来要接了再查地方
    const now = this.now();
    const capture = captureFocus(text, said ?? now);
    const delivery = capture && this.deps.delivery();
    if (!capture || !delivery || !this.ownPlace(sessionId, by)) return NOT_HANDLED;
    // 这个对话里有等你用话回答的：这句多半是在回答它，不截走（和偏好一样）
    if (this.store.attention.waitingSessions().includes(sessionId)) return NOT_HANDLED;
    if (capture.kind === 'unclear') {
      this.reply(sessionId, withLate(capture.receipt, said, now));
      return { handled: true, note: '宿主没改免打扰：时间认不准，请用户换个说法' };
    }
    if (capture.kind === 'end') {
      if (!delivery.view().active) {
        this.reply(sessionId, withLate(focusEndReceipt(false, null, []), said, now));
        return { handled: true, note: '现在没有免打扰' };
      }
      // 亲口说的结束：此刻在管的通知规则「这次先关掉」，回执点名
      const ended = delivery.endIn(this.store.coordinator.getMainSession(sessionId)!.workspaceId);
      this.store.audit.append('host', 'focus.end', sessionId, 'ok');
      this.reply(sessionId, withLate(focusEndReceipt(true, ended.summary, ended.active ? ended.rules : [], ended.skipped), said, now));
      return { handled: true, note: '宿主结束了免打扰' };
    }
    const named = capture.exceptName === null ? undefined : this.project(capture.exceptName);
    if (named === null) return NOT_HANDLED;
    const exceptions = capture.mode === 'silent' ? [] : named ? [{ kind: 'workspace' as const, id: named }] : [{ kind: 'all' as const, id: '' }];
    // 过后才收到的：从他说的时候算到几点还是几点
    const minutes = Math.ceil((capture.until.getTime() - now.getTime()) / 60_000);
    if (said && minutes < 1) {
      this.reply(sessionId, passedText(text, said, momentText(capture.until, now), now));
      return { handled: true, note: '宿主没改免打扰：说的时间已经过了' };
    }
    const view = delivery.set({ minutes, mode: capture.mode, exceptions });
    this.store.audit.append('host', 'focus.set', sessionId, 'ok');
    this.receipt(sessionId, view, said);
    return { handled: true, note: '宿主设好了免打扰' };
  }

  /** 设好以后的回执（这里认出来的，和协调助手 set_focus 设的同一套字）。 */
  receipt(sessionId: string, view: FocusView, said?: Date): void {
    if (!view.active || !view.mode || !view.until) return;
    const now = this.now();
    this.reply(sessionId, withLate(focusSetReceipt({ mode: view.mode, until: view.until, exceptions: view.exceptions }, now), said, now));
  }

  /** 桌面上的对话，或单聊连着的主对话（群里不认）。 */
  private ownPlace(sessionId: string, by: string): boolean {
    const session = this.store.coordinator.getMainSession(sessionId);
    if (!session || session.lane !== 'chat') return false;
    return by === 'desktop' || this.store.channels.conversationOfMainSession(sessionId)?.kind === 'dm';
  }

  /** 项目名一字不差且唯一的那个项目；对不上返回 null（整句交协调助手，不做模糊匹配）。 */
  private project(name: string): string | null {
    const hits = this.store.tasks.listWorkspaces().filter((w) => w.kind === 'project' && w.name === name);
    return hits.length === 1 ? hits[0]!.id : null;
  }

  private reply(sessionId: string, text: string): void {
    const group = this.store.channels.conversationOfMainSession(sessionId)?.kind === 'group';
    const change = group ? this.store.messages.append(sessionId, 'system', text, null, null, null, HOST_SOURCE) : this.store.messages.append(sessionId, 'system', text, null, null, HOST_SOURCE);
    this.deps.publish(change.events);
  }
}
