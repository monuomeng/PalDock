/** 借书日加天数，返回 YYYY-MM-DD。 */
export function dueDate(borrowed, days) {
  const [y, m, d] = borrowed.split('-').map(Number);
  return `${y}-${String(m).padStart(2, '0')}-${String(d + days).padStart(2, '0')}`;
}
