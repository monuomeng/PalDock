import { describe, expect, it } from 'vitest';
import { QuitGate, type QuitGateDeps } from './quit-gate.js';

function setup(over: Partial<QuitGateDeps> = {}) {
  const did: string[] = [];
  let answer!: (go: boolean) => void;
  let signal: AbortSignal | undefined;
  const gate = new QuitGate({
    skipAsk: () => false,
    ask: (s) => {
      did.push('ask');
      signal = s;
      return new Promise((resolve) => (answer = resolve));
    },
    stay: () => void did.push('stay'),
    stop: () => void did.push('stop'),
    log: (m) => void did.push(m),
    ...over,
  });
  const reply = async (go: boolean) => {
    answer(go);
    await new Promise((r) => setTimeout(r, 0));
  };
  return { gate, did, reply, aborted: () => signal?.aborted };
}

describe('退出这道门', () => {
  it('先问：答了退才收尾；选了等就留着，下次再退再问；问着、收着尾的时候再来的不重复', async () => {
    const { gate, did, reply } = setup();
    gate.request();
    gate.request();
    await reply(false);
    expect(did).toEqual(['ask', 'stay']);
    gate.request();
    await reply(true);
    gate.request();
    expect(did).toEqual(['ask', 'stay', 'ask', 'stop']);
  });

  it('框开着的时候系统来关机：不等他答，直接收尾、收掉框；之后才答的（退、等都一样）不算，不重新开窗口', async () => {
    for (const late of [true, false]) {
      const { gate, did, reply, aborted } = setup();
      gate.request();
      gate.systemShutdown();
      expect(did).toEqual(['ask', 'stop']);
      expect(aborted()).toBe(true);
      gate.systemShutdown();
      gate.request();
      await reply(late);
      expect(did).toEqual(['ask', 'stop']);
    }
  });

  it('没在问的时候系统来关机：只等它接着来的退出请求，那时不问', () => {
    let shuttingDown = false;
    const { gate, did } = setup({ skipAsk: () => shuttingDown });
    gate.systemShutdown();
    expect(did).toEqual([]);
    shuttingDown = true;
    gate.request();
    expect(did).toEqual(['stop']);
  });

  it('框弹不出来：照退', async () => {
    const { gate, did } = setup({ ask: () => Promise.reject(new Error('没有窗口')) });
    gate.request();
    await new Promise((r) => setTimeout(r, 0));
    expect(did).toEqual(['quit dialog failed: 没有窗口', 'stop']);
  });
});
