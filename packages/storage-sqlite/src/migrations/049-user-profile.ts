/**
 * 管理端改版 AU-20（设置里的「系统提示词」页）。约定同 001。
 * 使用者档案：用户自己写的称呼、作息、做事和汇报习惯，拼在每个助手说明的末尾。全局只有一份（单行表，id 固定 1）；
 * 没有这一行或正文为空 = 没有档案，助手拿到的说明和以前逐字相同。「恢复为空」删掉这一行。
 */
export const userProfileSchema = /* sql */ `
CREATE TABLE user_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
