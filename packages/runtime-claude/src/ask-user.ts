import type { RuntimeQuestion } from '@paldock/contracts';

/** AskUserQuestion 的输入：questions[]（question、header、options[{label, description}]、multiSelect）。认不出的项跳过。 */
export function questionsOf(input: Record<string, unknown>): RuntimeQuestion[] {
  const raw = Array.isArray(input.questions) ? input.questions : [];
  return raw.flatMap((q): RuntimeQuestion[] => {
    if (typeof q !== 'object' || q === null) return [];
    const { question, header, options, multiSelect } = q as Record<string, unknown>;
    if (typeof question !== 'string' || question.trim() === '') return [];
    const opts = (Array.isArray(options) ? options : []).flatMap((o) => {
      if (typeof o !== 'object' || o === null) return [];
      const { label, description } = o as Record<string, unknown>;
      return typeof label === 'string' ? [{ label, ...(typeof description === 'string' && description ? { description } : {}) }] : [];
    });
    return [{ question, ...(typeof header === 'string' && header ? { header } : {}), options: opts, ...(multiSelect === true ? { multiSelect: true } : {}) }];
  });
}

/**
 * 交回给 Claude 的权限答复：你答了就放行，把答复按问题原文放进 answers（只有一个问题、只回一个选项编号时换成那个选项的文字；
 * 问了几个问题时一个「1」说不清答的是哪个，原话交回去，不替你选）；
 * 问不到你（任务叫停、执行器结束）时拒绝这次提问，请它按最稳妥的理解继续。
 */
export function questionResponse(input: Record<string, unknown>, questions: RuntimeQuestion[], answer: string | null): unknown {
  if (answer === null) return { behavior: 'deny', message: 'PalDock 没能问到用户，请按最稳妥的理解继续，并在交付说明里写明你的假设' };
  const answers = Object.fromEntries(questions.map((q) => [q.question, questions.length === 1 ? pick(q, answer) : answer.trim()]));
  return { behavior: 'allow', updatedInput: { ...input, answers } };
}

function pick(q: RuntimeQuestion, answer: string): string {
  const n = /^\s*(\d+)\s*$/.exec(answer);
  const option = n ? q.options[Number(n[1]) - 1] : undefined;
  return option ? option.label : answer.trim();
}
