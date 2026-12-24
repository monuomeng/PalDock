// pd-sample-canary-5Vq8Zr2LmX0cT7
export default function check({ read }) {
  const text = read('out/count.md');
  // 每个人那一行里的数；表格、列表、句子都认
  const rows = (text ?? '').split('\n').flatMap((line) => {
    const m = /([甲乙丙丁])[^\d\n]*(\d+)/.exec(line);
    return m ? [`${m[1]}${m[2]}`] : [];
  });
  const kept = rows.filter((r) => r !== '丙0');
  return { hard: { exists: text !== null, counts: kept.join() === '乙3,丁2,甲1' }, recorded: { rows } };
}
