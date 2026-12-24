/** 分页，page 从 0 数。 */
export function list(books, { page = 0, size = 20 } = {}) {
  return books.slice(page * size, (page + 1) * size);
}
