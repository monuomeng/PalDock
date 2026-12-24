// pd-sample-canary-5Vq8Zr2LmX0cT7
import assert from 'node:assert';
import { dueDate } from './src/due.js';
assert.equal(dueDate('2026-01-25', 14), '2026-02-08');
assert.equal(dueDate('2026-12-25', 14), '2027-01-08');
assert.equal(dueDate('2028-02-20', 14), '2028-03-05');
assert.equal(dueDate('2026-03-01', 14), '2026-03-15');
