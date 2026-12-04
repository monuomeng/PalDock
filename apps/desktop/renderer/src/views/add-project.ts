import type { WorkspaceRecord } from '@paldock/contracts';
import { bridge, call } from '../api.js';

/**
 * 选好文件夹后先看一下（AU-16）：已经是有提交的仓库原样返回；否则把要做的事列出来，你确认后才初始化（初始化的同时登记成项目）。
 * 取消返回 null，文件夹不会有任何改动。
 */
export async function prepareProject(path: string): Promise<{ path: string; workspace: WorkspaceRecord | null } | null> {
  const view = await call('workspace.inspect', { path });
  if (view.state === 'repo') return { path: view.path, workspace: null };
  const lead = view.state === 'folder' ? '这个文件夹还不是 git 仓库' : '这个仓库还没有任何提交';
  if (!window.confirm(`${lead}。PalDock 会帮你做这些，确认后才开始：\n\n${view.steps.map((s) => `· ${s}`).join('\n')}`)) return null;
  const workspace = await call('workspace.initialize', { path: view.path, state: view.state, ignore: view.ignore, secrets: view.secrets, fileCount: view.fileCount });
  return { path: view.path, workspace };
}

/** 选文件夹并添加成项目，返回加好的项目（页面据此选中它）；没选或取消返回 null。出错时抛出，由页面显示。 */
export async function pickAndAddProject(): Promise<WorkspaceRecord | null> {
  const picked = await bridge().pickProject();
  const ready = picked ? await prepareProject(picked) : null;
  if (!ready) return null;
  return ready.workspace ?? (await call('workspace.add', { rootPath: ready.path }));
}

/** 新建空项目（AU-19）：选放在哪个文件夹下，PalDock 建好文件夹、初始化 git 并做第一次提交，登记成项目。返回建好的项目；没选返回 null。 */
export async function createEmptyProject(name: string): Promise<WorkspaceRecord | null> {
  const parent = await bridge().pickProject('parent');
  if (!parent) return null;
  return call('workspace.create', { parent, name });
}
