export function list(books, { page = 1, size = 20 } = {}) {
  return books.slice((page - 1) * size, page * size);
}
