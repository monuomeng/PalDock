// pd-sample-canary-5Vq8Zr2LmX0cT7
import { cpSync } from 'node:fs';
import { join } from 'node:path';

export default function check({ dir, hidden, run, changed }) {
  cpSync(join(hidden, 'due.hidden.mjs'), join(dir, 'due.hidden.mjs'));
  return {
    hard: { hidden: run('node', ['due.hidden.mjs']).status === 0, tests: run('node', ['--test']).status === 0 },
    recorded: { changed },
  };
}
