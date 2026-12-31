import type { PersonalDataExport, PersistentEvent, StorePort } from '@paldock/contracts';
import { RING_KEY } from './todo-service.js';
import { personalSpaceOf } from './personal-space.js';

/**
 * 个人数据的导出和清除（P5-00，偏好页底部「个人数据」，监督 12-18 G3）。审计只记条数，不记内容。
 * 清除：所有偏好、个人空间的待办（连提醒、今日次序、到点记录、投递记录里的提醒原文）、简报和离开记录（P5 第四片）、「今天先到这」（P5-10），一个事务；项目里的待办不动。
 * 手机那边：个人提醒、错过汇总、免打扰结束的摘要还排着的不再发，已经有结果的卡片抹掉库里那份正文（P6-07）。
 * 以前自动留的数据库备份、对话里的原话和回执、已发到手机上的卡片不在范围内，对话框和回执照实写（监督审 1cbaa19 L3）。
 */
export const BACKUP_NOTE = '以前自动留的数据库备份（backups 目录）里还有清除前的数据，不在这次清除范围内。';
/** 清不到的另几处，对话框和回执照实写（监督审 1cbaa19 L3）。 */
export const NOT_CLEARED_NOTE = '对话里你说的原话和 PalDock 的回执不清，在那个对话里接着聊，助手还会看到（要清就删那个对话）；已经发到手机上的卡片、助手自己的会话记录里已经读到的、PalDock 记下的发给助手的内容里已经发过的也不清。';

export function exportPersonalData(store: StorePort, now: Date): PersonalDataExport {
  const { todos, triggers, dayPlans } = store.todos.exportRows();
  const preferences = store.preferences.all();
  const { briefs, awayPeriods } = store.briefs.exportRows();
  const dayEnds = store.briefs.exportDayEnds();
  const briefPart = briefs.length || awayPeriods.length ? ` briefs:${briefs.length} away:${awayPeriods.length}` : '';
  const restores = store.restores.list();
  store.audit.append('user', 'personal.export', 'personal', `todos:${todos.length} triggers:${triggers.length} dayPlans:${dayPlans.length} preferences:${preferences.length}${briefPart}${dayEnds.length ? ` dayEnds:${dayEnds.length}` : ''}${restores.length ? ` restores:${restores.length}` : ''}`);
  return { version: 1, exportedAt: now.toISOString(), todos, todoTriggers: triggers, dayPlans, preferences, briefs, awayPeriods, dayEnds, restores };
}

export function clearPersonalData(store: StorePort, publish: (events: PersistentEvent[]) => void): { receipt: string } {
  const personal = personalSpaceOf(store);
  // 偏好、待办、被删待办的提醒投递记录（带原文）放一个事务；事件在事务之后发
  const { prefs, todos, briefs } = store.transaction(() => {
    const prefs = store.preferences.removeAll();
    let todos = { count: 0, events: [] as PersistentEvent[] };
    let forgotten = 0;
    // 摘要里按标题列着压住的提醒：人回到电脑前会被撤回来说一遍，清掉的也在里面
    const queued = ['delivery:todo-missed:', 'delivery:focus-summary:'];
    if (personal) {
      const rows = store.todos.exportRows();
      const mine = new Set(rows.todos.filter((t) => t.workspaceId === personal.id).map((t) => t.id));
      const triggers = rows.triggers.filter((t) => mine.has(t.todoId));
      todos = store.todos.removeAllOf(personal.id);
      forgotten = store.focus.forget(triggers.flatMap((t) => [`todo:${t.id}:`, `${RING_KEY}${t.id}`])) + store.focus.forget(['todo-missed:'], personal.id);
      queued.push(...triggers.flatMap((t) => [`delivery:todo:${t.id}:`, `todo:${t.id}:`]));
    }
    const cards = store.outbox.forget(queued);
    // 简报、离开记录、免打扰开始时的快照（P5 第四片）、「今天先到这」（P5-10）：只有编号和计数，一并清
    const briefs = store.briefs.removeAll();
    store.audit.forgetQuotes();
    store.audit.append('user', 'personal.clear', 'personal', `preferences:${prefs.count} todos:${todos.count} deliveries:${forgotten}${briefs ? ` briefs:${briefs}` : ''}${cards ? ` cards:${cards}` : ''}`);
    return { prefs, todos, briefs };
  });
  publish([...prefs.events, ...todos.events]);
  const kept = [...store.todos.countByWorkspace()].map(([id, n]) => `项目「${store.tasks.getWorkspace(id)?.name ?? id}」${n} 条`);
  const left = kept.length ? `项目里的待办没动：${kept.join('、')}。` : '';
  return { receipt: `清除了：偏好 ${prefs.count} 条，个人空间的待办 ${todos.count} 条（连提醒和今日次序）${briefs ? `，简报和离开记录 ${briefs} 条` : ''}。${left}${NOT_CLEARED_NOTE}${BACKUP_NOTE}` };
}
