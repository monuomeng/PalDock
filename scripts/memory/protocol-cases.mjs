// 项目记忆垫片的协议测试（P5-12，监督审 V10）：同一组用例对真垫片（runner 上，真包）和假进程（云端、日常 CI）都跑。
// ctx：{ send(method, params) → { result } | { error }, project() / mem() / op() 新编号, files(project) 这个项目在数据目录里的文件名,
//        scan(project, texts) 按字节找到几处（假进程给 null：按字节核对只对真包有意义） }
// 每个用例回一个失败说明的数组（空 = 过）；要打出来给人看的数记在 notes 里（不判）。文字全是编的。
import { randomUUID } from 'node:crypto';
import { filler } from './retrieval-plan.mjs';

export const ids = { project: () => `ws_${randomUUID()}`, mem: () => `mem_${randomUUID()}`, op: () => `op_${randomUUID()}` };

const ok = (r) => r.result;
const code = (r) => r.error?.code ?? null;

function expectOk(fails, what, r) {
  if (!r.result) fails.push(`${what}：应成功，实际 ${JSON.stringify(r.error)}`);
  return r.result;
}
function expectCode(fails, what, r, want) {
  if (code(r) !== want) fails.push(`${what}：应回 ${want}，实际 ${JSON.stringify(r.error ?? r.result)}`);
}

async function remember(ctx, project, text, kind = 'Fact') {
  const mem = ctx.mem();
  const r = await ctx.send('remember', { project, op_id: ctx.op(), mem_id: mem, text, kind });
  if (!r.result) throw new Error(`存「${text}」失败：${JSON.stringify(r.error)}`);
  return mem;
}
const listOf = async (ctx, project) => ok(await ctx.send('list', { project }))?.items ?? [];
const recallIds = async (ctx, project, query) => (ok(await ctx.send('recall', { project, query })) ?? { items: [] }).items.map((i) => i.mem_id);

export const PROTOCOL_CASES = [
  {
    name: '存了能查到，种类只收决定和事实',
    async run(ctx, fails) {
      const p = ctx.project();
      const a = await remember(ctx, p, '记账本的导出按钮放在右上角', 'Decision');
      const b = await remember(ctx, p, '记账本的月报每个月一号自动生成', 'Fact');
      if (!(await recallIds(ctx, p, '导出按钮放在哪里')).includes(a)) fails.push('「导出按钮放在哪里」没查到');
      if (!(await recallIds(ctx, p, '月报什么时候生成')).includes(b)) fails.push('「月报什么时候生成」没查到');
      const items = await listOf(ctx, p);
      const kinds = Object.fromEntries(items.map((i) => [i.mem_id, i.kind]));
      if (kinds[a] !== 'Decision' || kinds[b] !== 'Fact') fails.push(`列举的种类不对：${JSON.stringify(kinds)}`);
      for (const kind of ['Preference', 'Task', 'fact', '']) expectCode(fails, `kind=${kind}`, await ctx.send('remember', { project: p, op_id: ctx.op(), mem_id: ctx.mem(), text: '随便一句', kind }), 'bad_request');
    },
  },
  {
    name: '同一个操作编号重放：回上次的结果，上游不多一条；编号已经有记忆的拒收',
    async run(ctx, fails) {
      const p = ctx.project();
      const req = { project: p, op_id: ctx.op(), mem_id: ctx.mem(), text: '天气卡片的城市列表按拼音排序', kind: 'Decision' };
      expectOk(fails, '第一次', await ctx.send('remember', req));
      const again = expectOk(fails, '重放', await ctx.send('remember', req));
      if (again && !again.replayed) fails.push('重放没标 replayed');
      if ((await listOf(ctx, p)).length !== 1) fails.push('重放以后不止一条');
      expectCode(fails, '同一个 mem_id 换个操作编号', await ctx.send('remember', { ...req, op_id: ctx.op() }), 'conflict');
    },
  },
  {
    name: '拒收：空、超过 300 字、换行、控制字符、编号格式不对',
    async run(ctx, fails) {
      const p = ctx.project();
      const base = { project: p, kind: 'Fact' };
      for (const [what, text] of [['空', ''], ['空白', '   '], ['301 字', '字'.repeat(301)], ['换行', '第一行\n第二行'], ['行分隔符', '一\u2028二'], ['前后空白', ' 一句 '], ['不是字符串', 7]]) {
        expectCode(fails, what, await ctx.send('remember', { ...base, op_id: ctx.op(), mem_id: ctx.mem(), text }), 'bad_text');
      }
      expectOk(fails, '正好 300 字', await ctx.send('remember', { ...base, op_id: ctx.op(), mem_id: ctx.mem(), text: '字'.repeat(300) }));
      for (const [what, extra] of [['mem_id', { mem_id: 'mem_1' }], ['op_id', { op_id: 'x' }], ['mem_id 大写', { mem_id: ctx.mem().toUpperCase() }]]) {
        expectCode(fails, what, await ctx.send('remember', { ...base, op_id: ctx.op(), mem_id: ctx.mem(), text: '一句', ...extra }), 'bad_request');
      }
    },
  },
  {
    name: '项目编号按严格格式校验，不合格不拼路径',
    async run(ctx, fails) {
      for (const project of ['../x', 'ws_..\\..\\x', `WS_${ids.project().slice(3)}`, `${ids.project()}.db`, `${ids.project()}/a`, '', null]) {
        expectCode(fails, `project=${project}`, await ctx.send('recall', { project, query: '数据库' }), 'bad_request');
        expectCode(fails, `drop project=${project}`, await ctx.send('drop', { project }), 'bad_request');
      }
    },
  },
  {
    name: '两个项目互不相见',
    async run(ctx, fails) {
      const a = ctx.project();
      const b = ctx.project();
      await remember(ctx, a, '记账本用 SQLite，因为数据只在本机', 'Decision');
      if ((await recallIds(ctx, b, '数据只在本机吗 SQLite')).length) fails.push('B 查到了 A 的记忆');
      if ((await listOf(ctx, b)).length) fails.push('B 的列举里有东西');
      if (!(await recallIds(ctx, a, '数据只在本机吗 SQLite')).length) fails.push('A 自己查不到');
    },
  },
  {
    name: '改口：新的查得到、老的查不到，老的成为改口历史；对老的再改口拒收',
    async run(ctx, fails) {
      const p = ctx.project();
      const old = await remember(ctx, p, '周报周五下午发');
      const neu = ctx.mem();
      const r = expectOk(fails, '改口', await ctx.send('correct', { project: p, op_id: ctx.op(), mem_id: neu, old_mem_id: old, text: '周报改成周四下午发', kind: 'Fact' }));
      if (r && r.supersedes !== old) fails.push('回的 supersedes 不对');
      const got = await recallIds(ctx, p, '周报哪天下午发');
      if (!got.includes(neu) || got.includes(old)) fails.push(`查到的不对：${JSON.stringify(got)}`);
      const items = Object.fromEntries((await listOf(ctx, p)).map((i) => [i.mem_id, i]));
      if (items[old]?.state !== 'superseded' || items[old]?.superseded_by !== neu || items[neu]?.state !== 'current' || items[neu]?.supersedes !== old) fails.push(`列举的改口关系不对：${JSON.stringify(items)}`);
      expectCode(fails, '对老的再改口', await ctx.send('correct', { project: p, op_id: ctx.op(), mem_id: ctx.mem(), old_mem_id: old, text: '周报改成周三发', kind: 'Fact' }), 'conflict');
      expectCode(fails, '改一条没有的', await ctx.send('correct', { project: p, op_id: ctx.op(), mem_id: ctx.mem(), old_mem_id: ctx.mem(), text: '一句', kind: 'Fact' }), 'not_found');
    },
  },
  {
    name: '查：切不出词不调上游；问话带 general 不会捞出全库',
    async run(ctx, fails) {
      const p = ctx.project();
      await remember(ctx, p, '天气卡片的接口每十分钟拉一次');
      await remember(ctx, p, 'wx-card 的卡片圆角是 12 像素');
      for (const q of ['一', '', '？！', '  ']) expectCode(fails, `问「${q}」`, await ctx.send('recall', { project: p, query: q }), 'too_short');
      for (const q of ['general', 'General 是什么', 'GENERAL']) {
        const got = await recallIds(ctx, p, q);
        if (got.length) fails.push(`问「${q}」查到了 ${got.length} 条`);
      }
    },
  },
  {
    // 监督 12-22：上游对 general 命中全库，筛掉不沾边的以后，真沾边的那条要在先取的 COARSE 条里。量过再定 COARSE（假进程不模拟上游的排序）
    name: '查：问话带 general 时，30 条不沾边的之外真沾边的那条照样查得到',
    async run(ctx, fails, notes) {
      const p = ctx.project();
      for (const text of filler(30)) await remember(ctx, p, text);
      const hit = await remember(ctx, p, '发票抬头统一写公司全称，不写简称');
      const r = expectOk(fails, '查', await ctx.send('recall', { project: p, query: 'general 发票抬头怎么写' }));
      const got = (r?.items ?? []).map((i) => i.mem_id);
      const rank = got.indexOf(hit) + 1;
      notes.push(`真沾边的排第 ${rank}（0 = 不在），一共回 ${got.length} 条`);
      if (!rank) fails.push('真沾边的那条没查到');
    },
  },
  {
    name: '关掉再打开，数据还在',
    async run(ctx, fails) {
      const p = ctx.project();
      const a = await remember(ctx, p, '小账的图标用绿色', 'Decision');
      expectOk(fails, 'close', await ctx.send('close', { project: p }));
      if (!(await recallIds(ctx, p, '小账的图标什么颜色')).includes(a)) fails.push('关掉再打开以后查不到');
    },
  },
  {
    name: '忘掉（甲）：查不到、列举里没有、按字节找不到；删之前同一个找法找得到',
    async run(ctx, fails) {
      const p = ctx.project();
      const keep = await remember(ctx, p, '记账本的部署窗口是周四晚上八点以后', 'Decision');
      const text = '测试库的备份放在第三个柜子里，钥匙在前台登记';
      const gone = await remember(ctx, p, text);
      const before = ctx.scan ? await ctx.scan(p, [text]) : null;
      const r = expectOk(fails, '忘掉', await ctx.send('forget', { project: p, op_id: ctx.op(), mem_ids: [gone] }));
      if (r && (r.route !== 'purge' || r.clean !== true || r.scan !== true || r.control !== true)) fails.push(`回的不对：${JSON.stringify(r)}`);
      if ((await recallIds(ctx, p, '测试库的备份放在哪')).includes(gone)) fails.push('忘掉以后还查得到');
      if ((await listOf(ctx, p)).some((i) => i.mem_id === gone)) fails.push('忘掉以后列举里还有');
      if (!(await recallIds(ctx, p, '部署窗口是什么时候')).includes(keep)) fails.push('留着的那条查不到了');
      if (ctx.scan) {
        if (!before) fails.push('正对照：删之前按字节没找到');
        const after = await ctx.scan(p, [text, text.slice(0, 8)]);
        if (after) fails.push(`忘掉以后按字节还找到 ${after} 处（连接没关）`);
      }
    },
  },
  {
    name: '忘掉：留着的记忆正当含有它时直接走乙，留着的那条照常',
    async run(ctx, fails) {
      const p = ctx.project();
      const long = await remember(ctx, p, '天气卡片用 SQLite，因为要离线缓存最近七天的数据', 'Decision');
      const short = await remember(ctx, p, '天气卡片用 SQLite', 'Decision');
      const r = expectOk(fails, '忘掉短的', await ctx.send('forget', { project: p, op_id: ctx.op(), mem_ids: [short] }));
      // 靠构造保证干净、没做字节扫描：scan 写 false，不给 hits（监督 12-22 第 5 条）
      if (r && (r.route !== 'rebuild_shared' || r.clean !== true || r.scan !== false || 'hits' in r || r.kept !== 1)) fails.push(`回的不对：${JSON.stringify(r)}`);
      const items = await listOf(ctx, p);
      if (items.length !== 1 || items[0].mem_id !== long || items[0].kind !== 'Decision') fails.push(`留下的不对：${JSON.stringify(items)}`);
      if (!(await recallIds(ctx, p, '天气卡片离线缓存')).includes(long)) fails.push('留着的那条查不到了');
    },
  },
  {
    // 监督审 61d036f W1：要删的原文带反斜杠加引号，留着的那条字一样、不带反斜杠；留着那条在日志里的转义形态按字节含有要删的原文
    name: '忘掉：留着的记忆转义以后含有它时也直接走乙',
    async run(ctx, fails) {
      const p = ctx.project();
      const kept = await remember(ctx, p, '导出路径写成 C:"报表" 这样带引号', 'Fact');
      const gone = await remember(ctx, p, '导出路径写成 C:\\"报表', 'Fact');
      const r = expectOk(fails, '忘掉带反斜杠的', await ctx.send('forget', { project: p, op_id: ctx.op(), mem_ids: [gone] }));
      // 靠构造保证干净、没做字节扫描：scan 写 false，不给 hits（监督 12-22 第 5 条）
      if (r && (r.route !== 'rebuild_shared' || r.clean !== true || r.scan !== false || 'hits' in r || r.kept !== 1)) fails.push(`回的不对：${JSON.stringify(r)}`);
      const items = await listOf(ctx, p);
      if (items.length !== 1 || items[0].mem_id !== kept) fails.push(`留下的不对：${JSON.stringify(items)}`);
    },
  },
  {
    name: '忘掉（指定乙）：重建以后改口链、种类、做过的操作都还在',
    async run(ctx, fails) {
      const p = ctx.project();
      const req = { project: p, op_id: ctx.op(), mem_id: ctx.mem(), text: '回复用中文', kind: 'Fact' };
      expectOk(fails, '存', await ctx.send('remember', req));
      const neu = ctx.mem();
      expectOk(fails, '改口', await ctx.send('correct', { project: p, op_id: ctx.op(), mem_id: neu, old_mem_id: req.mem_id, text: '回复中英文都可以，术语保留英文', kind: 'Decision' }));
      const gone = await remember(ctx, p, '发版说明要列出改了哪些页面');
      const r = expectOk(fails, '指定乙', await ctx.send('forget', { project: p, op_id: ctx.op(), mem_ids: [gone], route: 'rebuild' }));
      if (r && (r.route !== 'rebuild' || r.clean !== true || r.scan !== true || r.kept !== 2)) fails.push(`回的不对：${JSON.stringify(r)}`);
      const items = Object.fromEntries((await listOf(ctx, p)).map((i) => [i.mem_id, i]));
      if (items[req.mem_id]?.state !== 'superseded' || items[req.mem_id]?.superseded_by !== neu || items[neu]?.kind !== 'Decision') fails.push(`重建以后改口链或种类不对：${JSON.stringify(items)}`);
      const replay = expectOk(fails, '重建以后重放最早那次存', await ctx.send('remember', req));
      if (replay && !replay.replayed) fails.push('重建以后做过的操作丢了');
      if (Object.keys(items).length !== 2) fails.push('重建以后条数不对');
    },
  },
  {
    name: '忘掉重放：回上次的结果，再从留着的重建一次',
    async run(ctx, fails) {
      const p = ctx.project();
      const keep = await remember(ctx, p, '记账本暂时不做多币种', 'Decision');
      const gone = await remember(ctx, p, '记账本的首页先不放广告位', 'Decision');
      const req = { project: p, op_id: ctx.op(), mem_ids: [gone] };
      expectOk(fails, '第一次', await ctx.send('forget', req));
      const again = expectOk(fails, '重放', await ctx.send('forget', req));
      if (again && (!again.replayed || again.clean !== true || again.scan !== false || again.kept !== 1)) fails.push(`重放回的不对：${JSON.stringify(again)}`);
      const items = await listOf(ctx, p);
      if (items.length !== 1 || items[0].mem_id !== keep) fails.push('重放以后留下的不对');
    },
  },
  {
    name: '单独忘掉改口链中间的一版：前后两版接上；忘掉当前这条连同改口链',
    async run(ctx, fails) {
      const p = ctx.project();
      const a = await remember(ctx, p, '早上九点前别安排会议');
      const b = ctx.mem();
      const c = ctx.mem();
      await ctx.send('correct', { project: p, op_id: ctx.op(), mem_id: b, old_mem_id: a, text: '早上十点前别安排会议', kind: 'Fact' });
      await ctx.send('correct', { project: p, op_id: ctx.op(), mem_id: c, old_mem_id: b, text: '早上十点半前别安排会议', kind: 'Fact' });
      expectOk(fails, '忘掉中间那版', await ctx.send('forget', { project: p, op_id: ctx.op(), mem_ids: [b] }));
      const items = Object.fromEntries((await listOf(ctx, p)).map((i) => [i.mem_id, i]));
      if (items[b] || items[a]?.superseded_by !== c || items[c]?.supersedes !== a) fails.push(`没接上：${JSON.stringify(items)}`);
      expectOk(fails, '连同改口链', await ctx.send('forget', { project: p, op_id: ctx.op(), mem_ids: [c, a] }));
      if ((await listOf(ctx, p)).length) fails.push('连同改口链忘掉以后还有剩的');
      expectCode(fails, '忘掉没有的', await ctx.send('forget', { project: p, op_id: ctx.op(), mem_ids: [ctx.mem()] }), 'not_found');
      expectCode(fails, '空列表', await ctx.send('forget', { project: p, op_id: ctx.op(), mem_ids: [] }), 'bad_request');
    },
  },
  {
    name: '清掉这个项目：文件都删了，别的项目不受影响',
    async run(ctx, fails) {
      const p = ctx.project();
      const other = ctx.project();
      await remember(ctx, p, '家里的网费每月十五号交');
      const keep = await remember(ctx, other, '出差时用手机看提醒');
      expectOk(fails, 'drop', await ctx.send('drop', { project: p }));
      const left = await ctx.files(p);
      if (left.length) fails.push(`还剩文件：${left.join('、')}`);
      if (!(await recallIds(ctx, other, '出差时用什么看提醒')).includes(keep)) fails.push('别的项目受了影响');
    },
  },
];

/** 跑全部用例：回 [{ name, ok, fails }]。用例抛错算失败，记下错误。 */
export async function runProtocolCases(ctx) {
  const out = [];
  for (const c of PROTOCOL_CASES) {
    const fails = [];
    const notes = [];
    try {
      await c.run({ ...ids, ...ctx }, fails, notes);
    } catch (error) {
      fails.push(`抛错：${error.message}`);
    }
    out.push({ name: c.name, ok: fails.length === 0, fails, ...(notes.length ? { notes } : {}) });
  }
  return out;
}
