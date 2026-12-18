import type { PersonalDataExport, PersistentEvent, StorePort } from '@paldock/contracts';
import { personalSpaceOf } from './personal-space.js';

/**
 * 个人数据的导出和清除（P5-00，偏好页底部「个人数据」，监督 12-18 G3）。审计只记条数，不记内容。
 * 清除：所有偏好、个人空间的待办（连提醒、今日次序、到点记录）；项目里的待办不动。以前自动留的数据库备份不在范围内，回执照实写。
 */
export const BACKUP_NOTE = '以前自动留的数据库备份（backups 目录）里还有清除前的数据，不在这次清除范围内。';

export function exportPersonalData(store: StorePort, now: Date): PersonalDataExport {
  const { todos, triggers, dayPlans } = store.todos.exportRows();
  const preferences = store.preferences.all();
  store.audit.append('user', 'personal.export', 'personal', `todos:${todos.length} triggers:${triggers.length} dayPlans:${dayPlans.length} preferences:${preferences.length}`);
  return { version: 1, exportedAt: now.toISOString(), todos, todoTriggers: triggers, dayPlans, preferences };
}

export function clearPersonalData(store: StorePort, publish: (events: PersistentEvent[]) => void): { receipt: string } {
  const prefs = store.preferences.removeAll();
  publish(prefs.events);
  const personal = personalSpaceOf(store);
  const todos = personal ? store.todos.removeAllOf(personal.id) : { count: 0, events: [] };
  publish(todos.events);
  store.audit.append('user', 'personal.clear', 'personal', `preferences:${prefs.count} todos:${todos.count}`);
  const kept = [...store.todos.countByWorkspace()].map(([id, n]) => `项目「${store.tasks.getWorkspace(id)?.name ?? id}」${n} 条`);
  const left = kept.length ? `项目里的待办没动：${kept.join('、')}。` : '';
  return { receipt: `清除了：偏好 ${prefs.count} 条，个人空间的待办 ${todos.count} 条（连提醒和今日次序）。${left}${BACKUP_NOTE}` };
}
