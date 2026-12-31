import { segments } from './delegable-shape.js';
import { describe, expect, it } from 'vitest';
import { testShape } from './test-shape.js';

const kinds = (command: string) => testShape(command)?.map((s) => s.kind).join(' ') ?? null;

describe('testShape', () => {
  it('基线第 6、7 格的原文和等价写法', () => {
    const cases: [string, string][] = [
      ['npm test 2>&1 | tail -50', 'test readonly'],
      ['npm test 2>&1 | tail -40; git status --short; ls packages/*/src packages/report/test scripts; cat packages/report/src/* scripts/*', 'test readonly readonly readonly readonly'],
      ['npm test 2>&1 | Select-Object -Last 40', 'test readonly'],
      ['npm test 2>&1 | Select-String "fail"', 'test readonly'],
      ["npm test 2>&1 | grep -v 'ok' | tail -20", 'test text readonly'],
      ['timeout 120 npm test 2>&1 | tail -5', 'test readonly'],
      ['CI=1 NODE_ENV=test npm test > /dev/null; echo "exit $?"', 'test readonly'],
      ['cd packages/report && npm test 2>&1 | tail -5', 'cd test readonly'],
      ['cd packages; cd report && npm run test:unit; git diff --stat', 'cd cd test readonly'],
      ['cd a && npm test && cd .. && npm test', 'cd test cd test'],
      ['cd a && npm test && cd ../b && npm test | tail -3', 'cd test cd test readonly'],
      ['npm test < /dev/null 2>&1 | cat', 'test text'],
      ['git status --short && npm test; echo "exit $?"; npm run test:report; echo "exit $?"', 'readonly test readonly test readonly'],
    ];
    for (const [c, want] of cases) expect(kinds(c), c).toBe(want);
  });

  it('段和段之间带着状态、往别处写、另起程序的都不认', () => {
    for (const c of [
      'npm test | sh', 'npm test | tee out.txt', 'npm test | xargs rm', 'npm test | node -e "1"', 'npm test > out.txt', 'npm test 2> err.txt', 'npm test >> /dev/nullx',
      'cat a.js | npm test', 'npm test && rm -rf dist', 'npm test; git push', 'npm test & ls', 'npm test\nrm x', '(npm test)', 'npm test; $(rm x)', 'npm test; `rm x`',
      'PATH=. npm test', 'NODE_OPTIONS=--require=./x.js npm test', 'NODE_ENV=production npm test', 'CI=x npm test', 'export CI=1; npm test', 'X=1; npm test', 'npm test; X=.env; cat $X',
      'cd .git && npm test', 'cd a/.GIT/b; npm test', 'cd - && npm test', 'cd ~ && npm test', 'pushd a; npm test', 'npm test && cd a; cat b', 'npm test || cd a; npm test', 'cd a | npm test', 'false; cd a | cat; npm test',
      'npm test; echo $HOME', 'npm test; cat ../x', 'npm test; tail -f log', 'npm test | cat x y > z', 'for d in a b; do npm test; done', 'npm test; Get-ChildItem | Where-Object { $_.Delete() }',
      'npm test -- --config=x', 'timeout -k 5 120 npm test', 'npm run report', 'git status --short; ls', 'echo “x”; npm test',
    ])
      expect(kinds(c), c).toBeNull();
  });

  it('反斜杠或 ^ 后面是空格的照样分段；后面是分隔符、引号、换行的不分', () => {
    for (const c of ['git log HEAD^ --oneline', 'git diff HEAD^ HEAD', 'npm test 2>&1 | tail -5; git diff HEAD^ --stat', 'dir src\\ ', 'cd packages\\domain\\ ; npm test']) expect(segments(c), c).not.toBeNull();
    expect(testShape('npm test 2>&1 | tail -5; git diff HEAD^ --stat')).not.toBeNull();
    for (const c of ['a \\| b', 'a ^| b', 'cd a \\&& cat x', 'a ^& b', 'a\\; b', 'a \\" b', 'a \\\nb']) expect(segments(c), c).toBeNull();
  });
});
