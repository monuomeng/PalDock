import { describe, expect, it } from 'vitest';
import { delegableForm } from './delegable-form.js';
import { readonlyDelegateBlock } from './command-policy.js';

const inside = (root: string, p: string) => p === root || p.startsWith(`${root}/`);
/** 两层都过才算能交代批。 */
const passes = (command: string): boolean => {
  const form = delegableForm(command);
  return !!form && readonlyDelegateBlock(form.text, { worktree: '/w', cwd: '/w', isInside: inside }, form.steps) === null;
};

describe('delegableForm', () => {
  it('等价的写法都认得', () => {
    for (const c of [
      'timeout 30 node -e "console.log(1)" 2>/dev/null', 'CI=1 node scripts/a.mjs', "node --input-type=module -e 'console.log(1)' < /dev/null", 'npm test; echo "exit $?"; node scripts/a.mjs | cat',
      '(cd scripts && node a.mjs 2>&1 | grep Error); git status --short', '(cd scripts && node a.mjs) | tail -5', 'npm run report && node scripts/a.mjs', "node -e '\nconsole.log(1)\n'",
    ]) expect(passes(c), c).toBe(true);
  });

  it('括号里的 cd 出来就不算', () => {
    expect(delegableForm('(cd a && node x.mjs); node y.mjs')!.steps.map((s) => s.kind)).toEqual(['open', 'cd', 'script', 'close', 'script']);
  });

  it('不认的照旧不认', () => {
    for (const c of [
      '(cd a && node x.mjs', 'node x.mjs)', '((node x.mjs))', 'node x.mjs | (cat)', '(rm a); node x.mjs', '(node x.mjs) > out.txt', 'node x.mjs > out.txt', 'node x.mjs &', 'node x.mjs\nrm a', 'node x.mjs; rm a.txt', 'timeout 5 rm a', 'CI=1 rm a',
      'NODE_OPTIONS=--require=./p.js node x.mjs', 'node --input-type=module --require ./p.js -e "1"', 'node --no-warnings -r ./p.js x.mjs', 'node -e "$(cat x)"', '(echo $(rm a)); node x.mjs', 'node x.mjs; $X', 'node x.mjs; make install',
      'npm publish; node x.mjs', 'npm install x; node x.mjs', 'npm run report -- --out ../x; node x.mjs', 'git push; node x.mjs', 'node ../x.mjs', 'node x.mjs; echo "$HOME"', 'node\u00a0x.mjs', 'node x.mjs \u202e', 'npm run a:$X; node x.mjs', 'node -e "process.env.A"', "node -e 'fetch(1)'",
      'npm test; tee a < b', 'cat <(rm a); node x.mjs', 'node x.mjs | xargs rm', 'find . -delete; node x.mjs', 'node x.mjs; git config a b', '(node x.mjs; cd ..); node y.mjs',
    ]) expect(passes(c), c).toBe(false);
  });
});
