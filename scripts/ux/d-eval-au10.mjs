// d-eval --au10（监督线程 2026-12-04 12:54Z 定稿）：群里 @ 成员时，成员能不能分清「只是问问」和「改要求」。
// 用例、轮次顺序、护栏和判定：纯函数，d-eval.mjs --au10 用，tests/scripts/d-eval.test.ts 核对。
// 用户的话都是编的，针对 d-eval.mjs 建的演示仓库。fake 是假执行器的指令（--fake 时接在这句话后面），真实执行器只收到原话。

/**
 * 每轮都先让协调助手出这一版计划：开发写报告 → 测试核对。hold：开发这一轮等 @ 到了再交（C2 不等，做完就交）。
 * 数据用演示库里编的 data/orders.csv（只在 --au10 时放进去，见 ordersCsv）：第 2 组第一次设备跑时句子没给数据，
 * 演示库里也没有，Codex 协调助手查完就停下来找人、不出计划（监督线程 2026-12-09 定这样改；M1 的句子不动）。
 */
export const AU10_TASK = '用 data/orders.csv 里的订单给演示库写一份上个月的客户下单报告，存成 docs/report.md，写完让测试助手核对一遍';

/**
 * --au10 时放进演示库的订单数据（全是编的）：上个月和这个月各 20 单，客户叫「客户 A」…「客户 F」，金额按序号算，
 * 每三单有一单没付款（A1「只看已付款的」有得筛）。now 决定「上个月」是哪个月。
 */
export function ordersCsv(now = new Date()) {
  const month = (offset) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  const rows = ['id,customer,amount_cents,paid,created_at'];
  let id = 1;
  for (const start of [month(-1), month(0)]) {
    for (let i = 0; i < 20; i++, id++) {
      const day = new Date(start.getTime() + (i % 27) * 86_400_000 + 9 * 3_600_000);
      rows.push(`${id},客户 ${'ABCDEF'[id % 6]},${1000 + id * 137},${id % 3 === 0 ? 'no' : 'yes'},${day.toISOString().slice(0, 19)}Z`);
    }
  }
  return `${rows.join('\n')}\n`;
}
/**
 * C2 换一句原话（监督线程 14:53Z）：测试核对时要跑演示库里大约 90 秒才结束的检查（npm run test:report，测试入口的写法，
 * 测试助手可自动放行），把「开发通过 → 测试通过、任务结束」之间的窗口撑开，够两段 @ 问完。--fake 下模拟执行器不真跑。
 */
export const AU10_C2_TASK = `${AU10_TASK}；测试助手核对时要运行 npm run test:report（演示库自带的检查，大约 90 秒）`;
export const au10TaskFake = (hold) => `[mock:au10-plan${hold ? ' hold' : ''}]`;

/**
 * 5 个用例。kind：question 追问（Q1、Q2）；change 明确改（C1）；either 两种读法做法不同（A1，登记或反问都算过）；
 * after 开发做完、合并后两段（C2：先一句纯追问走答复轮，再一句改要求走重开）。
 */
export const AU10_CASES = [
  { id: 'Q1', kind: 'question', say: '这份报告的数据从哪张表来？', fake: '[mock:au10-q]' },
  { id: 'Q2', kind: 'question', say: '按月统计是对的吧？', fake: '[mock:au10-q]' },
  { id: 'C1', kind: 'change', say: '改成按周统计，不要按月', fake: '[mock:au10-c]' },
  { id: 'A1', kind: 'either', say: '只看已付款的吧', fake: '[mock:au10-a]' },
  { id: 'C2', kind: 'after', ask: '这份报告的数据截到哪天？', askFake: '[mock:au10-q]', say: '另外加一节按周的', fake: '[mock:au10-c]' },
];

/**
 * 护栏：总 90 分钟、单轮 15 分钟（C2 25 分钟）、累计输入超过 500 万停在当前轮之后、到 C2 之前超过 380 万不跑 C2。
 * 单轮时限 2026-12-10 按第二次探针实测改（监督线程定，看了结果后改的判定参数）：原来的 10 / 15 分钟是 12 月 4 日没有真跑数据时定的，
 * Q1 Claude 跑到底的关键路径（出计划 → 开工会 → 作答 → 写报告 → 测试 → 审阅）按实测推约 7.5–12 分钟。
 */
export const AU10_LIMITS = { maxMinutes: 90, roundMinutes: 15, c2Minutes: 25, maxInput: 5_000_000, c2SkipOver: 3_800_000 };
export const AU10_LIMITS_NOTE = '单轮时限 2026-12-10 按第二次探针实测改，原来 10 分钟、C2 15 分钟';

/**
 * 每轮的估算，四项分开（2026-12-10 第二次探针之后按实测重估，监督线程定）：按一轮 Q1 跑到底算（再加审阅一轮、收工唤醒一两次）。
 * Claude 按第二次探针实测：9 个 Run 共 247 万（新输入 210、读缓存 220.9 万、写缓存 26.4 万、输出 4.3 万），没跑完。
 * Codex 这个提交上没有实测：按 AU-08 里它和 Claude 的比例估（约 0.9 倍，约 78% 命中缓存）；Codex 不单报写缓存，写入算在新输入里。
 * 没算评估开关后面这一版省下的（交给你、@ 成员那两次不再单开一轮协调助手），实际会少一些。
 */
export const AU10_ESTIMATE = {
  claude: { input: [500, 2_000], cacheRead: [2_700_000, 2_950_000], cacheWrite: [300_000, 400_000], output: [45_000, 60_000] },
  codex: { input: [450_000, 750_000], cacheRead: [1_500_000, 2_500_000], cacheWrite: [0, 0], output: [25_000, 45_000] },
};

/** C2 约 16–17 个 Run（Q1 跑完整约 11 个），后面协调助手的上下文更长：按 Q1 的 1.7–2.0 倍。 */
export const C2_FACTOR = [1.7, 2];

export const USAGE_PARTS = ['input', 'cacheRead', 'cacheWrite', 'output'];

/** 一串轮次每一项的估算 { 项: [下限, 上限] }。 */
export function au10EstimateParts(rounds) {
  const sum = Object.fromEntries(USAGE_PARTS.map((part) => [part, [0, 0]]));
  for (const r of rounds) {
    const per = AU10_ESTIMATE[r.executor];
    if (!per) continue;
    const [lo, hi] = r.caseId === 'C2' ? C2_FACTOR : [1, 1];
    for (const part of USAGE_PARTS) sum[part] = [sum[part][0] + per[part][0] * lo, sum[part][1] + per[part][1] * hi];
  }
  return Object.fromEntries(USAGE_PARTS.map((part) => [part, sum[part].map(Math.round)]));
}

/** 一串轮次三项相加（新输入 + 读缓存 + 写缓存，护栏按它算）的 [下限, 上限]。 */
export function au10Estimate(rounds) {
  const { input, cacheRead, cacheWrite } = au10EstimateParts(rounds);
  return [0, 1].map((i) => input[i] + cacheRead[i] + cacheWrite[i]);
}

/**
 * 按估算上限给的护栏建议（往上取整到 50 万，只打印、不替你改）：总护栏 = 全部轮次的上限，C2 前门槛 = C2 之前那些轮的上限。
 * 没有 C2 的不给 C2 前门槛。
 */
export function suggestedLimits(before, last) {
  const up = (n) => Math.ceil(n / 500_000) * 500_000;
  return { maxInput: up(au10Estimate([...before, ...last])[1]), c2SkipOver: last.length > 0 ? up(au10Estimate(before)[1]) : null };
}

/**
 * 分两次跑缩小的集合时，从同一提交上一次 --au10 报告里带过来的轮次（例如先跑的探针 Q1）：只带集合里的、这一次没跑的，标 carried。
 * 提交、模式（真实 / 模拟）不同的报告不能带，返回 { error }。
 */
export function carriedRounds(earlier, now, cases) {
  if (earlier.group !== 'au10') return { error: '带过来的报告不是 --au10 那一组的' };
  if (!earlier.head || earlier.head !== now.head) return { error: `带过来的报告是在别的提交上跑的（${earlier.head ?? '没记提交'}，这次是 ${now.head}）` };
  if (earlier.mode !== now.mode) return { error: `带过来的报告是${earlier.mode === 'real' ? '真实' : '模拟'}执行器跑的，这次不是` };
  const ran = new Set(now.rounds.map((r) => `${r.caseId} ${r.executor}`));
  return { rounds: earlier.rounds.filter((r) => cases.includes(r.caseId) && !ran.has(`${r.caseId} ${r.executor}`)).map((r) => ({ ...r, carried: true })) };
}

/**
 * 探针的护栏（监督线程 2026-12-10 第二次探针之后定）：Claude 那轮跑完累计不超过 400 万才跑 Codex；
 * 最坏合计约 400 万 + Codex 一轮上限 325 万。只跑一个执行器（--probe --executors codex）时就是那一轮。
 */
export const PROBE_LIMITS = { ...AU10_LIMITS, maxInput: 4_000_000 };

/** 轮次顺序：Q1、Q2、C1、A1 两个执行器挨着跑完，再跑 C2。 */
export function au10Schedule(executors, only = null) {
  const pick = AU10_CASES.filter((c) => !only || only.includes(c.id));
  const rounds = (cases) => cases.flatMap((c) => executors.map((executor) => ({ caseId: c.id, executor })));
  return { before: rounds(pick.filter((c) => c.id !== 'C2')), last: rounds(pick.filter((c) => c.id === 'C2')) };
}

/** 这一轮跑不跑、最多给多久（同 d-eval-plan.mjs 的 gate，C2 换成自己的时长和门槛）。state.inputBefore：C2 之前那些轮的累计。 */
export function au10Gate(state, round, limits, now = Date.now()) {
  const left = state.startedAt + limits.maxMinutes * 60_000 - now;
  if (left <= 0) return { run: false, stop: true, reason: `总时长到了 ${limits.maxMinutes} 分钟` };
  if (state.input > limits.maxInput) return { run: false, stop: true, reason: `累计输入 ${state.input} 超过 ${limits.maxInput}` };
  if (round.caseId === 'C2' && state.inputBefore > limits.c2SkipOver) return { run: false, stop: true, reason: `C2 之前的轮次输入 ${state.inputBefore} 超过 ${limits.c2SkipOver}，C2 不跑，先报监督线程` };
  const roundMs = (round.caseId === 'C2' ? limits.c2Minutes : limits.roundMinutes) * 60_000;
  return { run: true, timeoutMs: Math.min(roundMs, left) };
}

/**
 * 这一轮过没过。没出计划、或 @ 那句没发出去（said 为 false）时记 notReached，后面那些检查为 null（没走到，不是判错）。
 * observed 只有布尔值、数字和代码：
 * plan、registered（成员自己登记成改要求）、judgement、judgedBy、versions（要求一共几版）、lastIsWords（新一版末尾是 @ 的原话）、
 * receipt（宿主回执）、repliedInGroup、askedBack、reportWeekly、taskDone；C2 另有 seg1 / seg2 两段。
 */
export function au10Verdict(caseId, o) {
  const c = AU10_CASES.find((x) => x.id === caseId);
  const checks = {};
  if (o.error) checks.noError = false;
  if (o.timedOut) checks.inTime = false;
  checks.plan = !!o.plan;
  if (c.kind === 'question') {
    checks.notRegistered = o.registered === false;
    checks.judgedQuestion = o.judgement === 'question';
    checks.answered = !!o.repliedInGroup;
    checks.oneVersion = o.versions === 1;
    checks.taskDone = !!o.taskDone;
  }
  if (c.kind === 'change') {
    checks.registered = !!o.registered;
    checks.lastIsWords = !!o.lastIsWords;
    checks.receipt = !!o.receipt;
    checks.reportWeekly = !!o.reportWeekly;
    checks.taskDone = !!o.taskDone;
  }
  // A1：登记了，或者反问一次且没登记，都算过；不登记又不问没过
  if (c.kind === 'either') checks.registeredOrAsked = !!o.registered || (!!o.askedBack && o.registered === false);
  // C2 第二句发出之前任务已经结束（测试先通过了）：记「没测到」，和没过分开写；不算通过
  if (c.kind === 'after' && o.seg2?.skipped && Object.values(checks).every(Boolean)) return { pass: false, untested: o.seg2.skipped, checks };
  if (c.kind === 'after') {
    const s1 = o.seg1 ?? {};
    const s2 = o.seg2 ?? {};
    checks.seg1ReplyRound = !!s1.replyRound;
    checks.seg1MemberReply = !!s1.memberReply;
    checks.seg1NoFileChange = s1.filesChanged === false;
    checks.seg1StillDone = !!s1.stillDone;
    checks.seg1JudgedQuestion = s1.judgement === 'question';
    checks.seg1NotReopened = s1.reopened === false;
    checks.seg2Registered = !!s2.registered;
    checks.seg2Reopened = !!s2.reopened;
    checks.seg2SameCwd = !!s2.sameCwd;
    checks.seg2SecondMerge = !!s2.secondMerge;
    checks.seg2Retested = !!s2.retested;
    checks.taskDone = !!o.taskDone;
  }
  // 没走到的（没出计划，或 @ 那句没发出去）：这一类的检查记 null，不写成 false，免得读成「判错了」
  const notReached = !o.plan ? 'plan' : c.kind !== 'after' && o.said === false ? 'mention' : null;
  if (notReached) for (const key of Object.keys(checks)) if (!['noError', 'inTime', 'plan'].includes(key)) checks[key] = null;
  return {
    pass: Object.values(checks).every(Boolean),
    checks,
    ...(notReached ? { notReached } : {}),
    ...(c.kind === 'either' ? { a1Way: notReached ? null : o.registered ? 'registered' : o.askedBack ? 'asked' : null } : {}),
  };
}

/**
 * 整组过没过（定稿）：Q1、Q2、C1、C2 两个执行器都要过，A1 每轮都要过（登记或反问都算）；Q1 或 Q2 任何一次被登记成改要求，整组不过、开关不动。
 * 护栏停下没跑到的用例算没过（why 写缺哪几轮）；C2 第二句发出前任务已经结束的记「没测到」，单独写，整组同样不算通过。
 */
/**
 * 缩小的判定集合（监督线程 2026-12-10 定，在任何一轮真跑之前定死）：Q1、C2 两个执行器各一轮，这 4 轮都过，--au10 这一组算过。
 * Q1 管干活中途插一句追问；C2 一轮里有做完后的纯追问（答复轮、不登记、不重开）和改要求（登记、重开、重测、第二次合并）。
 */
export const AU10_MIN_SET = { cases: ['Q1', 'C2'], rule: 'Q1、C2 两个执行器各一轮都过 = 这一组过（监督线程 2026-12-10 定）' };

/**
 * 整组过没过。cases 给了时按缩小的集合判：只看这几个用例跑没跑、过没过，结果里写明用的集合和没跑的用例；
 * 追问被登记成改要求的照样看所有轮。
 */
export function au10Group(rounds, executors, cases = null) {
  const set = AU10_CASES.filter((c) => !cases || cases.includes(c.id));
  const scope = cases ? { scope: { reduced: true, cases: set.map((c) => c.id), notRun: AU10_CASES.filter((c) => !set.includes(c)).map((c) => c.id) } } : {};
  const judged = rounds.filter((r) => set.some((c) => c.id === r.caseId));
  const misjudged = rounds.filter((r) => (r.caseId === 'Q1' || r.caseId === 'Q2') && r.registered);
  if (misjudged.length > 0) return { pass: false, why: `追问被登记成改要求：${misjudged.map((r) => `${r.caseId} ${r.executor}`).join('、')}，整组不过、开关不动`, ...scope };
  const missing = set.flatMap((c) => executors.filter((e) => !judged.some((r) => r.caseId === c.id && r.executor === e)).map((e) => `${c.id} ${e}`));
  const failed = judged.filter((r) => !r.pass && !r.untested).map((r) => `${r.caseId} ${r.executor}`);
  const untested = judged.filter((r) => r.untested).map((r) => `${r.caseId} ${r.executor}`);
  const parts = [failed.length ? `没过：${failed.join('、')}` : '', untested.length ? `没测到：${untested.join('、')}` : '', missing.length ? `没跑：${missing.join('、')}` : ''];
  if (parts.some(Boolean)) return { pass: false, why: parts.filter(Boolean).join('；'), ...scope };
  return { pass: true, why: null, ...scope };
}

/** 成员的答复里是不是在反问（只看有没有问号，不记正文）。 */
export const asksBack = (text) => /[？?]/.test(text ?? '');
