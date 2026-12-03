// 待我处理界面稿 v2（按 Willem 2026-12-03）：左边加和项目页一样的项目目录，每个项目带「等你几件 / 卡住几件」，最上面是「全部项目」；右边内容照 C 原稿。
// 地址参数 state=long|empty、theme=light|dark。共用件在 shell.js，目录样式在 project.css。
const P = new URLSearchParams(location.search);
const empty = P.get('state') === 'empty';
document.documentElement.dataset.theme = P.get('theme') ?? 'light';
const M = window.MOCK;

// 每张卡属于哪个项目；「卡住」= 未达成、卡住的步骤
const ITEMS = M.attention.map((a, i) => ({ ...a, project: ['PalDock', 'PalDock', 'yunxiao-regression-测试集（2026 Q4 大模型回归）'][i] }));
const STUCK = new Set(['未达成', '卡住']);
const PROJECTS = [
  { name: 'PalDock', path: 'D:\\PalDock' },
  { name: 'yunxiao-regression-测试集（2026 Q4 大模型回归）', path: 'D:\\work\\clients\\某客户\\yunxiao-regression-2026q4\\packages\\runner' },
  { name: '个人空间', path: '不是代码项目：桌宠聊天和待办落在这里', personal: true },
  { name: 'invoice-ocr', path: 'D:\\work\\invoice-ocr' },
];
const items = empty ? [] : ITEMS;
const countOf = (list) => ({ wait: list.length, stuck: list.filter((a) => STUCK.has(a.kind)).length });
const counts = (p) => countOf(items.filter((a) => a.project === p.name));
// 有事的项目排前面
const sorted = [...PROJECTS].sort((a, b) => counts(b).wait - counts(a).wait);

function badges({ wait, stuck }) {
  if (!wait) return '<span class="muted small">没有要你处理的</span>';
  return `<span class="att-counts"><span class="cnt">等你 ${wait}</span>${stuck ? `<span class="cnt stuck">卡住 ${stuck}</span>` : ''}</span>`;
}

function directory() {
  const all = `<a class="dir-row sel"><span class="dir-name">全部项目</span>${badges(countOf(items))}</a>`;
  const rows = sorted
    .map((p) => `<a class="dir-row ${counts(p).wait ? '' : 'quiet'}"><span class="dir-name">${p.personal ? '<span class="dir-mark">个人</span>' : ''}${esc(p.name)}</span><span class="${p.personal ? 'dir-desc' : 'dir-path mono'}">${esc(p.path)}</span>${badges(counts(p))}</a>`)
    .join('');
  return `<section class="dir"><div class="dir-head"><h2>项目目录</h2><span class="muted small">${PROJECTS.length}</span><span class="spacer"></span><button class="btn small-btn">＋ 添加项目</button></div><div class="dir-scroll">${all}<div class="dir-sep"></div>${rows}</div></section>`;
}

// 右边：照 C 原稿的待我处理卡片，「全部项目」时每张卡带项目名
function cards() {
  if (!items.length) return `<div class="empty-box"><p><b>没有要你处理的事</b></p><p class="muted">审批、未达成和卡住的步骤、开工预检会出现在这里；免打扰期间也会先攒在这里。左边的项目目录会标出哪个项目有事。</p></div>`;
  const list = items
    .map(
      (a) => `<section class="att card"><div class="att-head">${pill('decide', a.kind)}<b>${esc(a.title)}</b></div><p class="muted small"><span class="proj-tag">${esc(a.project)}</span> · ${esc(a.from)}</p>
      <div class="att-sec"><span class="sec-label">背景</span><p>${esc(a.background)}</p>${a.list ? `<ul>${a.list.map((l) => `<li><code>${esc(l.split('：')[0])}</code>：${esc(l.split('：')[1])}</li>`).join('')}</ul>` : ''}</div>
      ${a.change ? `<div class="att-sec"><span class="sec-label">改动</span><p>${esc(a.change)}</p><details class="fold"><summary>命令原文</summary><pre class="code">${esc(a.cmd)}</pre></details></div>` : ''}
      ${a.impact ? `<div class="att-sec"><span class="sec-label">影响</span><p>${esc(a.impact)}</p></div>` : ''}
      ${a.why ? `<p class="why">${esc(a.why)}</p>` : ''}
      <div class="actions">${a.buttons.map((b, i) => `<button class="btn ${i === 0 ? 'primary' : ''}">${b}</button>`).join('')}</div></section>`,
    )
    .join('');
  return `<div class="chips"><button class="chip on">全部 3</button><button class="chip">审批 1</button><button class="chip">未达成、卡住 1</button><button class="chip">开工预检 1</button></div>${list}`;
}

document.title = '待我处理 v2';
document.body.innerHTML = `<div class="pj">${nav('attention', items.length)}${directory()}<section class="proj-main"><header class="att-top"><h1>待我处理</h1><span class="muted">全部项目</span></header><div class="page-narrow">${cards()}</div></section></div>`;
