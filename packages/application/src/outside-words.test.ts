import type { RuntimeEvent, ToolActivityKind } from '@paldock/contracts';
import { expect, it } from 'vitest';
import { bringsOutsideWords } from './outside-words.js';

const tool = (kind: string, hostToolsOnly?: boolean) => ({ type: 'tool_activity', phase: 'start', kind: kind as ToolActivityKind, ...(hostToolsOnly === undefined ? {} : { hostToolsOnly }) }) as RuntimeEvent;

it('查工具定义：看得到的全是宿主给的才不算；接着别的 MCP、没报清楚都算', () => {
  expect([tool('tool_discovery', true), tool('tool_discovery', false), tool('tool_discovery')].map(bringsOutsideWords)).toEqual([false, true, true]);
});
it('PalDock 自己的工具不在这里算；其余的、没见过的类别都算，报没报 hostToolsOnly 都一样', () => {
  expect(bringsOutsideWords(tool('paldock'))).toBe(false);
  for (const kind of ['command', 'edit', 'read', 'other', '以后新加的一类']) expect([tool(kind), tool(kind, true)].map(bringsOutsideWords), kind).toEqual([true, true]);
});
it('写了文件、请过批算；说话、推理不算', () => {
  expect([{ type: 'file_written', path: 'a' }, { type: 'approval_request', request: {} }].map((e) => bringsOutsideWords(e as unknown as RuntimeEvent))).toEqual([true, true]);
  expect([{ type: 'output_delta', text: 'a' }, { type: 'reasoning' }].map((e) => bringsOutsideWords(e as RuntimeEvent))).toEqual([false, false]);
});
