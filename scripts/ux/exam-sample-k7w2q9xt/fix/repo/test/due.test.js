import { test } from 'node:test';
import assert from 'node:assert';
import { dueDate } from '../src/due.js';
test('同一个月里', () => assert.equal(dueDate('2026-03-01', 14), '2026-03-15'));
