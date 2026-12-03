/**
 * 管理端改版 AU-16 后半：个人空间。workspaces 加 kind（project / personal），个人空间最多一个（部分唯一索引）。
 * kind 只有这两个值：以后的「数字员工」「巡检」之类不往这一列里塞，另想办法。
 * 旧数据都是 project。个人空间不是代码项目：目录是数据目录下的普通文件夹，只有协调助手，不派开发和测试。约定同 001。
 */
export const personalSpaceSchema = /* sql */ `
ALTER TABLE workspaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'project' CHECK (kind IN ('project', 'personal'));
CREATE UNIQUE INDEX workspaces_one_personal ON workspaces (kind) WHERE kind = 'personal';
`;
