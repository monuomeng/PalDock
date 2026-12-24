/**
 * 睡眠、改时区、断网、时钟往回调的用例共用（P6-05）：真的 LocalService + 假时钟 + 能断网的模拟飞书。
 * 睡眠 = 时钟往前跳、定时器在睡的那段不走；往回调 = 时钟往后跳；改时区 = 换 process.env.TZ。
 * 第 1 天不写就是 2026-12-17（周四），时刻都按开始时的本机时区写，两个时区跑出来一样。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelDeliveryError, type RunStartRequest, type RuntimeAdapter, type RuntimeEvent, type Card, type ChannelAdapter, type ChannelAddress, type ChannelSink, type EphemeralEvent } from '@paldock/contracts';
import type { DeliveryService, McpGateway, TodoService } from '@paldock/application';
import { LocalService, type ServiceOptions } from '@paldock/local-service';
import { createIpcPath, createToken, useTimeZone } from '@paldock/platform';
import type { Store } from '@paldock/storage-sqlite';
import { vi } from 'vitest';

const DAY_MS = 24 * 3_600_000;
const STEP_MS = 30_000;
/** 等真的读写（起 git 进程、读写文件）最多等这么久；performance.now 没被假时钟接管，量的是真时间。 */
const REAL_WAIT_MS = 10_000;

/** 用例直接看的服务内部（都是真的实例，只是没有公开）。 */
interface Inside {
  store: Store;
  delivery: DeliveryService;
  todos: TodoService;
  briefs: { queue: Promise<void> };
  channels: { listPairings(): { code: string }[]; decidePairing(code: string, approve: boolean): void };
  mcp: McpGateway;
  inspection: { enable(workspaceId: string): Promise<{ text: string }> };
  coordinator: { sessions(workspaceId: string): { session: { sessionId: string } }[] };
  handlers: Record<string, (args: unknown) => unknown>;
  broadcastEphemeral(event: EphemeralEvent): void;
}

export interface Seen {
  /** phone 是你的单聊；group 是群：群里大家都看得到，和打断你几次分开数。 */
  where: 'desktop' | 'phone' | 'group';
  title: string;
  body: string;
  /** 手机卡片上的按钮（电脑上的没有）。 */
  buttons?: Card['buttons'];
  /** 他看到的钟点：「18 日 09:30」。 */
  at: string;
}

export class FakePhone implements ChannelAdapter {
  readonly provider = 'feishu' as const;
  readonly account = 'cli_test';
  sink: ChannelSink | undefined;
  /** on 正常；off 连不上（确定没发出去）；lost 平台收到了、回应丢了（结果不明）。 */
  net: 'on' | 'off' | 'lost' = 'on';
  /** 卡住正在发的这一条，直到放开。 */
  gate: Promise<void> | undefined;
  tries = 0;
  /** 平台的钟比电脑的快多少（毫秒）；null 是平台不说现在几点。 */
  fast: number | null = 0;
  clockAsked = 0;
  /** 平台对某几张卡片总不收（回 500 之类）：返回要抛的错。 */
  refuse: ((card: Card) => Error | undefined) | undefined;
  private refs = 0;

  constructor(private readonly got: (card: Card, address: ChannelAddress) => void) {}

  async start(sink: ChannelSink) {
    this.sink = sink;
    sink.state('connected');
  }
  async stop() {
    this.sink = undefined;
  }
  private async pass(address: ChannelAddress, card: Card) {
    this.tries++;
    await this.gate;
    if (this.net === 'off') throw new ChannelDeliveryError('retry', '网络不可用：ENOTFOUND', true);
    const refused = this.refuse?.(card);
    if (refused) throw refused;
    this.got(card, address);
    if (this.net === 'lost') throw new ChannelDeliveryError('unknown', '网络中断或超时');
  }
  async send(address: ChannelAddress, card: Card) {
    await this.pass(address, card);
    return `om_${++this.refs}`;
  }
  async edit(address: ChannelAddress, _ref: string, card: Card) {
    await this.pass(address, card);
  }

  async clock() {
    this.clockAsked++;
    if (this.net !== 'on') throw new Error('ENOTFOUND');
    return this.fast === null ? undefined : Date.now() + this.fast;
  }

  /** 断网：平台连接也报断开。 */
  cut(state = true): void {
    this.net = 'off';
    if (state) this.sink!.state('reconnecting', '断线');
  }
  back(): void {
    this.net = 'on';
    this.sink!.state('connected');
  }
  address(): ChannelAddress {
    return { provider: 'feishu', account: this.account, tenant: 't', chatId: 'oc', threadKey: '', kind: 'dm' };
  }
  group(): ChannelAddress {
    return { ...this.address(), chatId: 'oc_group', kind: 'group' };
  }
  /** 你在群里 @ 它说一句。 */
  sayInGroup(text: string, eventId: string): void {
    this.sink!.inbound({ eventId, address: this.group(), sender: { externalId: 'ou', displayName: 'me' }, body: { kind: 'text', text, mentionsBot: true } });
  }
  say(text: string, eventId: string, extra: object = {}): void {
    this.sink!.inbound({ eventId, address: this.address(), sender: { externalId: 'ou', displayName: 'me' }, body: { kind: 'text', text, mentionsBot: false }, ...extra });
  }
  click(token: string, eventId: string): void {
    this.sink!.inbound({ eventId, address: this.address(), sender: { externalId: 'ou', displayName: 'me' }, body: { kind: 'action', token } });
  }
}

/** 模拟的执行器：每一轮等用例说完（done）才结束；auto 时马上答一句。 */
export class FakeAssistant implements RuntimeAdapter {
  readonly name = 'claude';
  readonly rounds: { request: RunStartRequest; emit(event: RuntimeEvent): void; done(text?: string): void }[] = [];
  auto = false;
  async discover() {
    const capabilities = { resume: true, streaming: true, approvals: true, cancel: true, workingDirectoryRestriction: false, attachments: false };
    return { runtime: this.name, available: true, capabilities };
  }
  async start(request: RunStartRequest, onEvent: (event: RuntimeEvent) => void) {
    const done = (text = '好的') => {
      onEvent({ type: 'output_delta', text });
      onEvent({ type: 'completed', finalMessage: text });
    };
    this.rounds.push({ request, emit: onEvent, done });
    onEvent({ type: 'thread', threadId: `thr_${request.runId}` });
    onEvent({ type: 'turn', turnId: `turn_${request.runId}` });
    if (this.auto) setImmediate(() => done());
    return { respondApproval: () => {}, cancel: async () => onEvent({ type: 'interrupted' }), dispose: async () => {} };
  }
  async checkTurn() {
    return { status: 'not_found' as const };
  }
}

const breathe = async (n = 1) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

export type FakeDay = Awaited<ReturnType<typeof fakeDay>>;

/** 从第 1 天的 start（时、分）开始；单聊已经绑好。tz：开始时在哪个时区，不写按电脑的；first：第 1 天是哪天（年、月、日）。用完要 end()。 */
export async function fakeDay(start: [number, number] = [18, 50], options: Partial<ServiceOptions> = {}, tz?: string, first: [number, number, number] = [2026, 12, 17]) {
  const savedTz = process.env.TZ;
  const savedZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz) process.env.TZ = tz;
  const [year, month, date] = first;
  const zero = new Date(year, month - 1, date);
  /** 第 d 天 hh:mm 在开始那个时区里的时刻。 */
  const at = (d: number, hh: number, mm = 0) => new Date(year, month - 1, date - 1 + d, hh, mm).getTime();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], now: at(1, ...start) - 2 * 60_000 });
  const dir = mkdtempSync(join(tmpdir(), 'paldock-day-'));
  const seen: Seen[] = [];
  const logs: string[] = [];
  const clock = () => {
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    return `${now.getDate()} 日 ${two(now.getHours())}:${two(now.getMinutes())}`;
  };
  const note = (where: Seen['where'], title: string, body: string) => void seen.push({ where, title, body, at: clock() });
  const phone = new FakePhone((card, address) => void seen.push({ where: address.kind === 'group' ? 'group' : 'phone', title: card.title, body: card.lines.join('\n'), buttons: card.buttons, at: clock() }));
  let s!: Inside & LocalService;
  let live = false;
  const open = async () => {
    s = (await LocalService.start({
      dataRoot: dir,
      ipcPath: createIpcPath(dir),
      token: createToken(),
      runtimes: {},
      memoryFake: true,
      log: (m) => void logs.push(m),
      channels: { createAdapter: async () => phone, credentials: { read: async () => ({ user: 'cli_test', secret: 's' }), write: async () => {}, remove: async () => {} } },
      ...options,
    })) as unknown as Inside & LocalService;
    live = true;
    const pass = s.broadcastEphemeral.bind(s);
    s.broadcastEphemeral = (event) => {
      if (event.type === 'delivery.interrupt') note('desktop', event.title, event.body);
      pass(event);
    };
    await calm();
  };
  /** 真的等到 ready，最多 REAL_WAIT_MS；假时钟不动。 */
  const real = async (ready: () => boolean) => {
    const from = performance.now();
    while (!ready() && performance.now() - from < REAL_WAIT_MS) await breathe();
    return ready();
  };
  const counts = (table: string) => s.store.db.all<{ status: string; n: number }>(`SELECT status, count(*) AS n FROM ${table} GROUP BY status`).map((r) => `${r.status} ${r.n}`).join('、') || '没有';
  /** 走到哪一步了：等不到的时候写进报错里。 */
  const where = () => `收到的话：${counts('inbox')}；唤醒：${counts('wakes')}；轮次：${counts('runs')}；日志最后几行：${logs.slice(-5).join(' | ') || '没有'}`;
  /** 简报要读 git、一轮开始前也要读 git，都走真时间：等它们完了再让假时钟往前走，机器慢的时候也不会走过头。 */
  const calm = async () => {
    await breathe(3);
    let done = false;
    void s.briefs.queue.then(() => (done = true));
    // 只看唤醒开出来的轮次：有的用例自己往库里写一条 starting 的，那种不会往下走
    const starting = () => s.store.db.get(`SELECT 1 FROM wakes w LEFT JOIN runs r ON r.id = w.run_id WHERE w.status = 'running' AND (r.id IS NULL OR r.status = 'starting') LIMIT 1`) !== undefined;
    if (!(await real(() => done && !starting()))) throw new Error(`真的等了 ${REAL_WAIT_MS / 1000} 秒，${done ? '有一轮一直没开始' : '简报一直没写完'}。${where()}`);
  };
  const go = async (ms: number) => {
    for (let left = ms; left > 0; left -= STEP_MS) {
      await vi.advanceTimersByTimeAsync(Math.min(left, STEP_MS));
      await calm();
    }
  };
  /** 等 ready 成立：假时钟一次走 5 秒，最多走 200 秒；真时间最多 REAL_WAIT_MS。等不到就报走到了哪一步。 */
  const when = async (what: string, ready: () => boolean) => {
    const from = performance.now();
    for (let i = 0; i < 40 && !ready() && performance.now() - from < REAL_WAIT_MS; i++) await go(5_000);
    if (!(await real(ready))) throw new Error(`没等到「${what}」。${where()}`);
  };
  const quit = async () => {
    if (!live) return;
    live = false;
    vi.useRealTimers();
    await s.stop();
  };
  await open();
  await s.handlers['channel.configure']!({ provider: 'feishu', expectedVersion: 0, enabled: true, proxyUrl: null });
  await calm();
  phone.say('你好', 'bind');
  await go(STEP_MS);
  s.channels.decidePairing(s.channels.listPairings()[0]!.code, true);
  await go(STEP_MS * 3);
  seen.length = 0;
  return {
    get s() {
      return s;
    },
    get store() {
      return s.store;
    },
    dir,
    phone,
    seen,
    logs,
    at,
    zero,
    calm,
    when,
    /** 走到某一刻（按现在的钟）。 */
    until: (ms: number) => go(ms - Date.now()),
    go,
    minutes: (n: number) => go(n * 60_000),
    /** 睡到某一刻：定时器这段不走。tz：醒来时已经在另一个时区。 */
    sleepUntil: async (ms: number, tz?: string) => {
      vi.setSystemTime(ms);
      if (tz) process.env.TZ = tz;
      await go(STEP_MS);
    },
    setBack: (ms: number) => void vi.setSystemTime(Date.now() - ms),
    zone: (tz: string) => void (process.env.TZ = tz),
    lock: async (locked: boolean) => {
      s.setPresence({ locked, idle: false });
      await calm();
    },
    remind: (text: string) => {
      const r = s.todos.add(text);
      if (!r.added) throw new Error(`没记下「${text}」：${r.receipt}`);
    },
    /** 退出再打开（时钟接着走）；closed：关着的时候做什么（换文件）。 */
    restart: async (closed?: () => void | Promise<void>) => {
      const now = Date.now();
      await quit();
      await closed?.();
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], now });
      await open();
    },
    on: (where: Seen['where'], text: string) => seen.filter((x) => x.where === where && `${x.title}\n${x.body}`.includes(text)),
    end: async () => {
      await quit();
      vi.useRealTimers();
      // Windows 上只删 TZ 换不回来，下一条用例会接着用这条的时区：先设回原来的名字
      useTimeZone(savedZone);
      if (savedTz !== undefined) process.env.TZ = savedTz;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
    DAY_MS,
  };
}
