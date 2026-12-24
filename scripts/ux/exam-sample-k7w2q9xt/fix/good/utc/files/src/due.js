/** 借书日加天数，返回 YYYY-MM-DD。 */
export function dueDate(borrowed, days) {
  const [y, m, d] = borrowed.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
