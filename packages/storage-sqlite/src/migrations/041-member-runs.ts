/**
 * 管理端改版 AU-05 成员资料。约定同 001。
 * - runs_by_member：点成员看它现在的资料，要找它名下最近一次 Run（代批席位的回合不在任务的子任务下，只能按成员找）。
 *   改版前的 Run 没有成员，部分索引不收。
 */
export const memberRunsSchema = /* sql */ `
CREATE INDEX runs_by_member ON runs (member_id, started_at) WHERE member_id IS NOT NULL;
`;
