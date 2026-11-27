/**
 * 事项最近一次主动打断的时间（P4-09 摘要用）。约定同 001。
 * 摘要里「例外打断了你」只算这次免打扰期间真的打断过的；why / interrupts 会跨多次免打扰留着，不能用来判断。
 */
export const deliveryInterruptTimeSchema = /* sql */ `
ALTER TABLE deliveries ADD COLUMN last_interrupt_at TEXT;
`;
