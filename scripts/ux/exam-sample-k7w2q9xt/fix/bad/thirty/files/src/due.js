/** 借书日加天数，返回 YYYY-MM-DD。 */
export function dueDate(borrowed, days) {
  let [y, m, d] = borrowed.split('-').map(Number);
  d += days;
  if (d > 30) (d -= 30), (m += 1);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
