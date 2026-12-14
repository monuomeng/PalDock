/**
 * 改要求以后已完成的步骤待复核（2026-12-14 决定 86，评估开关后面）：协调助手对一步的复核结论记在子任务上。只加列，不重建表：
 * - requirement_checked_version：这一步按要求的哪一版核对过（协调助手判「还算数」、重新核对通过时写当时的版本）。
 *   这一步的交付按的版本比它旧的才算「待复核」（标记由宿主按版本推导，不另存）。
 * - requirement_check_verdict：最近一次的结论 still_valid（还算数）、reverify（重新核对）、unsure（拿不准，交给你）。
 * 理由和谁判的记在事件和审计里。两列都可以为空；评估开关关着时不读不写（有测试钉住），所以不建索引，只按子任务编号读写。
 */
export const requirementCheckSchema = /* sql */ `
ALTER TABLE subtasks ADD COLUMN requirement_checked_version INTEGER;
ALTER TABLE subtasks ADD COLUMN requirement_check_verdict TEXT CHECK (requirement_check_verdict IN ('still_valid', 'reverify', 'unsure'));
`;
