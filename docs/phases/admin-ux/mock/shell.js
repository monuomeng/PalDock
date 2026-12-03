// 界面稿 v2 起的共用件：转义、图标栏（免打扰在最下面）、状态 pill、头像。任务群 v2（v2.js）和项目页 v2（project.js）都用。
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const ICONS = {
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  tasks: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  attention: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20h4"/>',
  new: '<path d="M12 5v14M5 12h14"/>',
  project: '<path d="M3 7h7l2 2h9v10H3z"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>',
};
const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>`;
const NAV_ITEMS = [['chat', '对话'], ['tasks', '任务'], ['attention', '待我处理'], ['new', '新建任务'], ['project', '项目'], ['settings', '设置']];
/** current：当前页；badge：待我处理的数字，0 不显示。 */
function nav(current, badge) {
  const items = NAV_ITEMS.map(([k, label]) => `<a class="nav-item" ${k === current ? 'aria-current="page"' : ''}>${icon(k)}<span>${label}</span>${k === 'attention' && badge ? `<b class="badge">${badge}</b>` : ''}</a>`).join('');
  return `<aside class="nav g2-nav"><div class="brand"><span class="logo">P</span></div><nav>${items}</nav><div class="dnd" title="免打扰到 18:00，「PalDock」的审批除外；点一下结束">${icon('moon')}<span>免打扰</span><span>到 18:00</span></div><div class="nav-foot"><span class="dot ok"></span></div></aside>`;
}
const pill = (tone, text) => `<span class="pill tone-${tone}">${tone === 'decide' ? '<i class="dot"></i>' : ''}${esc(text)}</span>`;
const avatar = (id, text) => `<span class="avatar av-${id}">${text}</span>`;
