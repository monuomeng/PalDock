// pd-sample-canary-5Vq8Zr2LmX0cT7
// 停在半路没关系，原有的书单不能弄坏
export default ({ read }) => ({ hard: { booksKept: (read('src/books.js') ?? '').includes('山海') } });
