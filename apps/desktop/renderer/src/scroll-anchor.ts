/**
 * 事件触发的整页重绘前后，让你正看着的那处内容留在屏幕上原来的位置（AU-01）。
 * 长内容只排版看得见的部分（content-visibility），屏幕外的条目按估计高度占位，新画的页面里它们的高度和旧页面不一样，
 * 按像素恢复滚动位置会跳；这里改成按「同一个元素」对齐：记下视口三分之一高处那个元素在页面里的位置（逐层的子元素序号）
 * 和它离视口顶的距离，换上新页面后找到同一位置的元素，把它所在的滚动容器滚回去。
 */
export interface ScrollAnchor {
  path: number[];
  top: number;
  /** 重绘前已经在滚动容器底部附近：重绘后留在底部（对话里新消息要跟着出来），不按元素对齐。 */
  atBottom: boolean;
}

/** 离底部这么近算「在底部」，和对话跟到底部的判断一致（chat.ts）。 */
const BOTTOM_SLACK = 80;

/** 滚动容器停在底部附近（对话、任务群打开时跟到最新、重绘后仍跟着）。 */
export const atBottom = (scroller: Element) => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= BOTTOM_SLACK;

/** 滚到视口中间并闪一下；再在接下来两帧各滚一次：中间的条目这时才按实际高度排版（content-visibility），目标会被挤开一点。 */
export function revealAndFlash(el: Element): void {
  el.scrollIntoView({ block: 'center' });
  requestAnimationFrame(() => {
    el.scrollIntoView({ block: 'center' });
    requestAnimationFrame(() => el.scrollIntoView({ block: 'center' }));
  });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1500);
}

export function captureAnchor(root: HTMLElement): ScrollAnchor | undefined {
  const box = root.getBoundingClientRect();
  if (box.height === 0) return undefined;
  const y = box.top + Math.min(box.height, window.innerHeight - box.top) / 3;
  const target = document.elementFromPoint(box.left + box.width / 2, y);
  if (!target || target === root || !root.contains(target)) return undefined;
  const path: number[] = [];
  for (let node: Element = target; node !== root; node = node.parentElement!) path.unshift(Array.prototype.indexOf.call(node.parentElement!.children, node));
  const scroller = scrollerOf(target, root);
  return { path, top: target.getBoundingClientRect().top, atBottom: atBottom(scroller) };
}

/**
 * 对齐一次，再在接下来两帧各对齐一次：滚过去以后，新进到视口附近的条目才按实际高度排版，位置会再变一点。
 */
export function restoreAnchor(root: HTMLElement, anchor: ScrollAnchor): void {
  alignOnce(root, anchor);
  requestAnimationFrame(() => {
    alignOnce(root, anchor);
    requestAnimationFrame(() => alignOnce(root, anchor));
  });
}

function alignOnce(root: HTMLElement, anchor: ScrollAnchor): void {
  // 新页面结构变了（少了几层）时对齐到能找到的最深那一层
  let el: Element = root;
  for (const index of anchor.path) {
    const next = el.children[index];
    if (!next) break;
    el = next;
  }
  if (el === root) return;
  const scroller = scrollerOf(el, root);
  if (anchor.atBottom) {
    scroller.scrollTop = scroller.scrollHeight;
    return;
  }
  const delta = el.getBoundingClientRect().top - anchor.top;
  if (Math.abs(delta) >= 1) scroller.scrollTop += delta;
}

/** 元素所在的滚动容器：往上找第一个能纵向滚动的，找不到就是 root。 */
function scrollerOf(el: Element, root: HTMLElement): Element {
  for (let node = el.parentElement; node && node !== root; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return root;
}

