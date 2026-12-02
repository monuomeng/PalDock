/**
 * 管理端改版 AU-03 补充。约定同 001。
 * - prompt_blob_refs：哪次 Run 的快照引用了哪份正文。删对话时按 Run 删快照，再按哈希查还有没有别人引用，两步都走索引（不展开所有快照的 JSON）。
 *   037 已有的快照在这里补登。
 * - runs_by_thread：续用原生会话的轮次找「会话开始那次」的快照。
 * - runs_by_subtask：删对话时找这个对话任务的各次 Run。
 */
export const launchRefsSchema = /* sql */ `
CREATE TABLE prompt_blob_refs (
  hash   TEXT NOT NULL REFERENCES prompt_blobs (hash),
  run_id TEXT NOT NULL REFERENCES run_launches (run_id),
  PRIMARY KEY (hash, run_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX prompt_blob_refs_by_run ON prompt_blob_refs (run_id);

INSERT OR IGNORE INTO prompt_blob_refs (hash, run_id)
  SELECT json_extract(j.value, '$.hash'), l.run_id FROM run_launches l, json_each(l.segments) j
   WHERE json_extract(j.value, '$.hash') IS NOT NULL;

CREATE INDEX runs_by_thread ON runs (native_thread_id) WHERE native_thread_id IS NOT NULL;
CREATE INDEX runs_by_subtask ON runs (subtask_id);
`;
