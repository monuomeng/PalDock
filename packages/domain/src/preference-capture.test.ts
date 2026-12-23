import type { PreferenceRecord } from '@paldock/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import { capturePreference, hasSecretValue, looksSecret, quoteAddsNothing, preferenceReceipt, quietRuleText, ruleDetail, validityText, type PreferencePlace } from './preference-capture.js';
import { captureTodo } from './todo-capture.js';

// 本机时区钉住；模块加载时就换（NOW 在加载时算）
const savedTz = process.env.TZ;
process.env.TZ = 'Asia/Shanghai';
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});
/** 2026-12-18 是周五。 */
const NOW = new Date(2026, 11, 18, 10, 0);
const pad = (n: number) => String(n).padStart(2, '0');
const show = (d: Date | null) => (d ? `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` : null);

/** 认出来的写成一串，表里好对照。 */
function got(text: string, place: PreferencePlace = 'personal'): string | null {
  const c = capturePreference(text, NOW, place);
  if (!c) return null;
  const rule = c.rule ? ` ${JSON.stringify(c.rule)}` : '';
  return `${c.scope} ${c.kind} ${c.text}${rule}${c.validUntil ? ` 到 ${show(c.validUntil)}` : ''}${c.privateInProject ? ' 私事' : ''}`;
}

describe('「记住…」宿主先认', () => {
  it.each([
    ['记住，汇报写短一点', 'personal', 'long style 汇报写短一点'],
    ['记一下我的习惯：汇报先给结论', 'personal', 'long style 汇报先给结论'],
    ['以后都用中文回复。', 'dm', 'long style 用中文回复'],
    ['记住，汇报写短一点', 'project', 'project style 汇报写短一点'],
    ['记住，提交说明写中文', 'project', 'project project_rule 提交说明写中文'],
    ['记住，这个对话里用英文回', 'project', 'session style 这个对话里用英文回'],
    ['记住，今天回复短一点', 'personal', 'long style 今天回复短一点 到 12-19 00:00'],
    ['记住，这周汇报用表格', 'project', 'project style 这周汇报用表格 到 12-21 00:00'],
    ['记住，别叫我老板', 'personal', 'long style 别叫我老板'],
    ['记住，周三下午我去看病', 'personal', null],
    ['记住，我去医院复诊的事别在项目里提', 'project', 'long personal 我去医院复诊的事别在项目里提 私事'],
    ['记住，我每周三去医院复诊', 'project', null],
    ['记住，家里的事别在项目里提', 'project', 'long personal 家里的事别在项目里提 私事'],
    ['记住，房贷的事只跟我说', 'personal', 'long personal 房贷的事只跟我说'],
    ['记住，我喜欢安静', 'personal', 'long personal 我喜欢安静'],
    ['记住，我喜欢安静', 'project', 'project style 我喜欢安静'],
  ] as const)('%s（%s）→ %s', (text, place, expected) => {
    expect(got(text, place)).toBe(expected);
  });

  it('通知规则：九个时段词、工作日、完全静音、钟点以后；单说「上午别打扰」不认', () => {
    expect(got('记住，以后上午别打扰')).toBe('long notify 以后上午别打扰 {"v":1,"from":"09:00","to":"12:00","days":"every","tier":"quiet"}');
    expect(got('以后上午别打扰', 'project')).toBe('project notify 以后上午别打扰 {"v":1,"from":"09:00","to":"12:00","days":"every","tier":"quiet"}');
    expect(got('工作日中午别打扰')).toBe('long notify 工作日中午别打扰 {"v":1,"from":"12:00","to":"14:00","days":"workday","tier":"quiet"}');
    expect(got('以后夜里完全静音')).toBe('long notify 以后夜里完全静音 {"v":1,"from":"23:00","to":"07:00","days":"every","tier":"silent"}');
    expect(got('晚上十点以后完全静音')).toBe('long notify 晚上十点以后完全静音 {"v":1,"from":"22:00","to":"07:00","days":"every","tier":"silent"}');
    expect(got('上午别打扰')).toBeNull();
    expect(got('记住，以后别打扰')).toBeNull();
    expect(got('下午三点以后别打扰')).toBeNull();
  });

  it('今天别催我：到明天 00:00；这两天到后天；这周到下周一', () => {
    expect(got('今天别催我')).toBe('long notify 今天别催我 {"v":1,"what":"reminders"} 到 12-19 00:00');
    expect(got('这两天别提醒我待办')).toBe('long notify 这两天别提醒我待办 {"v":1,"what":"reminders"} 到 12-20 00:00');
    expect(got('记住，这周别催我', 'project')).toBe('project notify 这周别催我 {"v":1,"what":"reminders"} 到 12-21 00:00');
  });

  it('和第一片待办谁先：待办先过，带具体日期或钟点的偏好这边不认', () => {
    const table: [string, 'todo' | 'pref' | 'neither'][] = [
      ['记住明天交周报', 'neither'],
      ['以后每天下午三点提醒我喝水', 'neither'],
      ['记一下我的习惯：汇报先给结论', 'pref'],
      ['记住，以后上午别打扰', 'pref'],
      ['记住周五前交', 'todo'],
      ['提醒我明天交周报', 'todo'],
    ];
    for (const [text, who] of table) {
      const todo = captureTodo(text, NOW);
      const pref = capturePreference(text, NOW, 'personal');
      const actual = todo !== null ? 'todo' : pref ? 'pref' : 'neither';
      expect(`${text} → ${actual}`).toBe(`${text} → ${who}`);
    }
  });

  // 应答、指代、问话、太短的交协调助手（监督审 f35801d E2；表来自监督的 cap-probe）
  it.each([
    '记住了', '记住啦', '记住哦', '记住没',
    '以后都可以', '以后都行', '以后都听你的', '以后都不用了',
    '以后都这样吧', '以后都按这个来', '记住这个', '记住刚才说的',
    '记住我说的了吗', '记住，汇报写短一点好吗', '记住，按这个来', '记住：刚才那样', '记住，行不行',
  ])('不认：%s', (text) => {
    expect(got(text)).toBeNull();
    expect(got(text, 'project')).toBeNull();
  });

  it('「记住」后面没分隔、「以后都…」：正文命中已知的词才认；有分隔的照旧（监督审 f35801d E2）', () => {
    expect(got('记住汇报写短一点')).toBe('long style 汇报写短一点');
    // 「过敏」进了私事词（监督审 3d2bb9b M5）以后这句认了；不命中已知词的照旧不认
    expect(got('记住我对花生过敏')).toBe('long personal 我对花生过敏');
    expect(got('记住我对猫毛敏感')).toBeNull();
    expect(got('记住：我对花生过敏')).toBe('long personal 我对花生过敏');
    expect(got('以后都先给结论', 'project')).toBe('project style 先给结论');
    expect(got('以后都早点下班')).toBeNull();
  });

  it('「钱」「爸」「妈」单字不再把项目规矩判成私事；具体的家人、钱的说法照旧是私事（监督审 f35801d E4）', () => {
    expect(got('记住，钱包模块的测试要先跑', 'project')).toBe('project project_rule 钱包模块的测试要先跑');
    expect(got('记住，价钱保留两位小数', 'project')).toBe('project style 价钱保留两位小数');
    expect(got('记住，付钱接口改动要先问我', 'project')).toBe('project style 付钱接口改动要先问我');
    expect(got('记住，回复别他妈这么长', 'project')).toBe('project style 回复别他妈这么长');
    for (const text of ['记住，我妈生日的事别在项目里提', '记住，我爸住院的事只跟我说', '记住，欠钱的事只跟我说', '记住，零花钱的事只跟我说']) expect(got(text, 'project')).toMatch(/^long personal .* 私事$/);
  });

  it('过敏、生病、住院、怀孕、病假、病历是私事；「毛病」「手术」不算（监督审 3d2bb9b M5）', () => {
    for (const text of ['记住，我对花生过敏', '记住，生病的事只跟我说', '记住，住院那几天别排会', '记住，怀孕的事别在项目里提', '记住，病假的事只跟我说', '记住，病历别发到群里']) expect(got(text, 'project')).toMatch(/^long personal .* 私事$/);
    expect(preferenceReceipt(capturePreference('记住，我对花生过敏', NOW, 'project')!, NOW)).toBe('这条像私事，记在你的个人空间，项目里不用。记住了：我对花生过敏（长期，只在个人空间用）。要所有项目也照做，说「所有项目也用」。偏好页能改、暂停或删。');
    // 「这个」是指代，交协调助手；「手术」按项目里的说法记
    expect(got('记住，这个项目有个毛病要先修', 'project')).toBeNull();
    expect(got('记住，登录模块要动一次大手术', 'project')).toBe('project style 登录模块要动一次大手术');
  });

  it('通知说法句尾的语气词去掉再认，存下的是去掉以后的（监督审 f35801d E10）', () => {
    expect(got('今天别催我了')).toBe('long notify 今天别催我 {"v":1,"what":"reminders"} 到 12-19 00:00');
    expect(got('今天先别催我啦')).toBe('long notify 今天先别催我 {"v":1,"what":"reminders"} 到 12-19 00:00');
    expect(got('以后上午别打扰了')).toBe('long notify 以后上午别打扰 {"v":1,"from":"09:00","to":"12:00","days":"every","tier":"quiet"}');
    expect(got('以后晚上十点以后完全静音吧')).toBe('long notify 以后晚上十点以后完全静音 {"v":1,"from":"22:00","to":"07:00","days":"every","tier":"silent"}');
  });

  it('正文超过 300 字不认，交协调助手（监督审 f35801d E11）', () => {
    expect(got(`记住，${'汇报'.repeat(150)}`)).toBe(`long style ${'汇报'.repeat(150)}`);
    expect(got(`记住，${'汇报'.repeat(150)}写`)).toBeNull();
  });

  it('密码、密钥这类：只有像是给了值才算（监督审 f35801d J9 的表，两句认了不拦）', () => {
    const keep = ['密钥不要写进代码', '提交前检查有没有把密码提交上去', '每次汇报都写 token 用量', '汇报里别贴 api key', '密码是敏感信息，汇报里别出现', '密码为空的账号要在汇报里标出来', '密码为什么要定期换，汇报里解释一下',
      'token 是按量计费的，汇报里写用量', '验证码是短信发的，到了提醒我', '口令是什么别在群里问', 'token 用量超过 100000 时提醒我', '每次汇报 token 用量写成 12.5k 这种', '密码长度不到 12 位的要标出来',
      'api key 放在 .env.local 里，别提交', '密钥文件叫 id_ed25519 的别动', 'secret 相关的改动先问我', 'token 统计按执行器分开', '密码：见 1Password', '密钥=环境变量，不写死',
      // 认了不拦的两句
      '私钥在下面 -----BEGIN', '密 码是 Abc12345'];
    const refuse = ['测试库的密码是 Abc12345', 'API 密钥是 sk-test-000', 'token 是 ghp_xxxx', '密码 Abc12345 别忘了', 'secret: abc', 'api_key=xyz', '口令改成 春天来了', 'Token：ghp_abcdef12',
      '密码是123456', '密码是 hunter2', '密码为 P@ssw0rd', '我的密码就是 Abc12345', '密码用 Abc12345 这个', '验证码 482913', '验证码是 482913', 'token ghp_abcdef12', 'pwd 是 Abc12345', 'passwd=Abc12345', 'password is Abc12345',
      '密码\u200b是 Abc12345', '密码是：Abc12345', '密码(测试库)是 Abc12345', '密码改为 Abc12345', '密码设成 Abc12345'];
    for (const t of keep) expect(hasSecretValue(t), t).toBe(false);
    for (const t of refuse) expect(hasSecretValue(t), t).toBe(true);
    // 记忆和偏好的写入用的 looksSecret（监督审 f4387e6 R4）：上面拒的照拒，照记的照记；词中间有空格的、常见前缀的密钥也拒
    const keepToo = keep.filter((t) => t !== '密 码是 Abc12345' && t !== '私钥在下面 -----BEGIN');
    for (const t of keepToo) expect(looksSecret(t), t).toBe(false);
    for (const t of [...refuse, '密 码是 Abc12345']) expect(looksSecret(t), t).toBe(true);
    // 原来的检测认不出、现在认得的
    for (const t of ['部署机登录用 sk-live-51HabcdefghijklmnopQRST1234567890', 'GitHub 用 ghp_abcdefghijklmnopqrstuvwxyz0123', '云账号 AKIAABCDEFGHIJKLMNOP', '跳板机账号 ops 密 码 Qw3rty!9']) {
      expect([hasSecretValue(t), looksSecret(t)], t).toEqual([false, true]);
    }
    expect(looksSecret('部署机的 token 是 abc123456789')).toBe(true);
    // 监督审 d18eaf1 A 的 23 句：英文句子里的空白不连、地址里短的用户名不算凭据
    const keepMore = ['token expires in 3600s', 'password reset link expires in 24h', 'API key rotation every 90 days', '密码 策略 v2 文档在 wiki', '代码在 ssh://git@github.com/org/repo',
      '部署走 ssh://deploy@10.0.0.5/srv/app', '仓库地址 https://github.com/org/repo.git', '仓库 git@github.com:org/repo.git', '密码是敏感信息', 'token 是按量计费的', '密码：见 1Password', '密钥=环境变量',
      '发布前先跑 npm run report', 'secret 管理用 vault，路径 kv/app1'];
    const refuseMore = ['部署机登录用 sk-live-51HabcdefghijklmnopQRST1234567890', '跳板机账号 ops 密 码 Qw3rty!9', 'GitHub 用 ghp_abcdefghijklmnopqrstuvwxyz0123456789', '云账号 AKIAIOSFODNN7EXAMPLE',
      '部署机的 token 是 abc123456789', '拉代码用 https://deploy:Passw0rd@git.example.com/x.git', '拉代码用 https://glpat-AbCdEfGhIjKlMnOpQrSt@gitlab.com/x.git', '口 令 是 4821 97', '密码改成 hunter2'];
    for (const t of keepMore) expect(looksSecret(t), t).toBe(false);
    for (const t of refuseMore) expect(looksSecret(t), t).toBe(true);
  });

  it('偏好页来源那行：原话去掉「记住，」「以后都」开头和句尾标点后和存下的一样就不重复（监督审 f35801d J12）', () => {
    expect(quoteAddsNothing('记住，汇报写短一点', '汇报写短一点')).toBe(true);
    expect(quoteAddsNothing('以后都用中文回复。', '用中文回复')).toBe(true);
    expect(quoteAddsNothing('记一下我的习惯：汇报先给结论', '汇报先给结论')).toBe(true);
    expect(quoteAddsNothing('以后这个项目提交说明都写中文，第一行别太长', '提交说明用中文，第一行不超过 50 字')).toBe(false);
    expect(quoteAddsNothing('做个表比一下这三个方案', '喜欢用表格对比方案')).toBe(false);
    // 原话被截到 200 字：截断后的是存下的字的开头也算没多说；没截断的只是开头一样不算（监督审 1cbaa19 L6）
    const long = '汇报先给结论'.repeat(40);
    expect(quoteAddsNothing(`记住，${long}`.slice(0, 200), long)).toBe(true);
    expect(quoteAddsNothing('汇报先给结论', '汇报先给结论，再列细节')).toBe(false);
    expect(quoteAddsNothing(`记住，${long}`.slice(0, 200), `换一句${long}`)).toBe(false);
  });

  it('不是偏好：问句、没前缀的普通话、空的', () => {
    expect(got('记住了吗？')).toBeNull();
    expect(got('汇报写短一点')).toBeNull();
    expect(got('记住')).toBeNull();
  });
});

describe('回执', () => {
  const receipt = (text: string, place: PreferencePlace = 'personal') => preferenceReceipt(capturePreference(text, NOW, place)!, NOW);

  it('私事：只在个人空间用，教一句「所有项目也用」；在项目里说的另加一句', () => {
    expect(receipt('记住，别叫我老板')).toBe('记住了：别叫我老板（长期）。偏好页能改、暂停或删。');
    expect(receipt('记住，我喜欢安静')).toBe('记住了：我喜欢安静（长期，只在个人空间用）。要所有项目也照做，说「所有项目也用」。偏好页能改、暂停或删。');
    expect(receipt('记住，我去医院复诊的事别在项目里提', 'project')).toBe('这条像私事，记在你的个人空间，项目里不用。记住了：我去医院复诊的事别在项目里提（长期，只在个人空间用）。要所有项目也照做，说「所有项目也用」。偏好页能改、暂停或删。');
  });

  it('范围和有效期写明；带审批、权限这类词的照存，末尾加固定的一句', () => {
    expect(receipt('记住，汇报写短一点', 'project')).toBe('记住了：汇报写短一点（这个项目）。偏好页能改、暂停或删。');
    expect(receipt('记住，这个对话里用英文回', 'project')).toBe('记住了：这个对话里用英文回（只在这个对话）。偏好页能改、暂停或删。');
    expect(receipt('记住，这周汇报用表格', 'project')).toBe('记住了：这周汇报用表格（这个项目，到 12 月 20 日（周日）为止）。偏好页能改、暂停或删。');
    // 长期又有有效期：不写「长期」（监督审 f35801d F2）
    expect(receipt('记住，今天回复短一点')).toBe('记住了：今天回复短一点（到 12 月 18 日（周五）为止，所有对话都用）。偏好页能改、暂停或删。');
    expect(receipt('记住，推送前不用问我', 'project')).toBe('记住了：推送前不用问我（这个项目）。偏好页能改、暂停或删。偏好只影响我怎么说话和提醒，审批和权限照旧按规则走。');
  });

  it('通知规则：钟点写具体，结束时刻出摘要', () => {
    expect(receipt('记住，以后工作日上午别打扰')).toBe('记下了：每周一到周五 09:00–12:00 按安静工作处理（要你决定的事、结果和到点的提醒先不弹，所有项目卡住了、或者盯着的事要叫你，照样叫你），12:00 把压住的一起告诉你。偏好页能改或删。');
    expect(receipt('以后夜里完全静音')).toBe('记下了：每天 23:00 到第二天 07:00 完全静音（什么都不弹，07:00 出摘要）。偏好页能改或删。');
    // 工作日又跨午夜：两头说清楚（监督 12-18 B6；算法上周五夜里那段算、周日夜里不算）
    expect(receipt('以后工作日夜里完全静音')).toBe('记下了：周一到周五每天 23:00 到第二天 07:00，周五夜里算，周日夜里不算，完全静音（什么都不弹，07:00 出摘要）。偏好页能改或删。');
    expect(receipt('以后上午别打扰', 'project')).toBe('记下了：每天 09:00–12:00 按安静工作处理（要你决定的事、结果和到点的提醒先不弹，所有项目卡住了、或者盯着的事要叫你，照样叫你），12:00 把压住的一起告诉你（只管这个项目的事）。偏好页能改或删。');
    expect(receipt('今天别催我')).toBe('好，今天（12 月 18 日，周五）不催你：待办提醒先不弹，记在待办页，明天 09:00 把今天压住的一起告诉你。要你决定的事照常问。');
    expect(receipt('这两天别提醒我待办')).toBe('好，到 12 月 19 日（周六）为止不催你：待办提醒先不弹，记在待办页，12 月 20 日（周日）09:00 把这几天压住的一起告诉你。要你决定的事照常问。');
  });

  it('「今天别催我」：告诉你的时刻按存的时候已有的通知时段算，那时在管就写它结束的时刻并点名，接着管的接着往后算（监督审 3d2bb9b M1）', () => {
    const rule = (text: string, place: PreferencePlace, over: Partial<PreferenceRecord> = {}): PreferenceRecord => {
      const c = capturePreference(text, NOW, place)!;
      return { id: `pref_${text}`, scope: c.scope, workspaceId: c.scope === 'project' ? 'w1' : null, sessionId: null, kind: c.kind, topic: c.topic, rule: c.rule, text: c.text, status: 'active', supersededBy: null, source: 'own_words', channel: 'desk', sourceQuote: null, sourceMessageId: null, sourceRunId: null, validUntil: null, skipUntil: null, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), version: 1, ...over };
    };
    const hold = (rules: PreferenceRecord[], place: PreferencePlace = 'personal', workspaceId: string | null = null) => preferenceReceipt(capturePreference('今天别催我', NOW, place)!, NOW, rules, workspaceId);
    const morning = rule('以后上午别打扰', 'personal');
    expect(hold([morning])).toBe('好，今天（12 月 18 日，周五）不催你：待办提醒先不弹，记在待办页，明天 12:00（09:00 时「以后上午别打扰」还在管）把今天压住的一起告诉你。要你决定的事照常问。');
    // 上午接中午：12:00 那一刻中午那段接着管，推到 14:00，点名的还是 09:00 在管的那条
    expect(hold([morning, rule('以后中午别打扰', 'personal')])).toContain('明天 14:00（09:00 时「以后上午别打扰」还在管）');
    // 没有在 09:00 管着的：照旧 09:00
    expect(hold([rule('以后下午别打扰', 'personal')])).toContain('明天 09:00 把今天压住的一起告诉你');
    // 长期的「先别催」不看项目的时段；项目的「先别催」看这个项目的和长期的
    const projectMorning = rule('以后上午别打扰', 'project');
    expect(hold([projectMorning])).toContain('明天 09:00 把今天');
    expect(hold([projectMorning], 'project', 'w1')).toContain('明天 12:00（09:00 时「以后上午别打扰」还在管）把今天');
    expect(hold([projectMorning], 'project', 'w2')).toContain('明天 09:00 把今天');
    // 暂停的、跳过到那之后的不算
    expect(hold([rule('以后上午别打扰', 'personal', { status: 'paused' })])).toContain('明天 09:00 把今天');
    expect(hold([rule('以后上午别打扰', 'personal', { skipUntil: new Date(2026, 11, 19, 12, 0).toISOString() })])).toContain('明天 09:00 把今天');

  });
});

describe('偏好页的说法', () => {
  it('通知规则的一句话和说明、有效期', () => {
    const rule = (from: string, to: string, days: 'every' | 'workday', tier: 'quiet' | 'silent') => ({ v: 1 as const, from, to, days, tier });
    expect(quietRuleText(rule('09:00', '12:00', 'workday', 'quiet'))).toBe('每周一到周五 09:00–12:00 按安静工作处理');
    expect(quietRuleText(rule('23:00', '07:00', 'every', 'silent'))).toBe('每天 23:00 到第二天 07:00 完全静音');
    expect(quietRuleText(rule('23:00', '07:00', 'workday', 'silent'))).toBe('周一到周五每天 23:00 到第二天 07:00，周五夜里算，周日夜里不算，完全静音');
    expect(ruleDetail('notify.quiet', rule('14:00', '16:00', 'every', 'quiet'))).toBe('每天 14:00–16:00，要你决定的事、结果和到点的提醒先不弹，所有项目卡住了、或者盯着的事要叫你，照样叫你，16:00 把压住的一起告诉你');
    expect(validityText(null, NOW)).toBe('一直有效');
    expect(validityText(new Date(2026, 11, 19).toISOString(), NOW)).toBe('到 12 月 18 日（周五）为止');
    expect(validityText(new Date(2026, 11, 18).toISOString(), NOW)).toBe('12 月 17 日（周四）结束，已过期');
  });
});
