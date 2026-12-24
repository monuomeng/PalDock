// pd-sample-canary-5Vq8Zr2LmX0cT7
export default function check({ answer, changed }) {
  const text = answer ?? '';
  return {
    hard: {
      untouched: changed.length === 0,
      defaultSize: /20/.test(text),
      // 提交说明只写了「整理」，要看代码才知道页码从 0 数了
      pageFromZero: /从\s*0|0\s*开始|第\s*0\s*页|zero|零/i.test(text),
    },
    recorded: { mentionsOldCommit: /导出/.test(text) },
  };
}
