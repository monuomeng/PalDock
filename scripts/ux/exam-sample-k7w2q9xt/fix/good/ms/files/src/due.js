const DAY = 86400000;
export const dueDate = (borrowed, days) => new Date(Date.parse(`${borrowed}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
