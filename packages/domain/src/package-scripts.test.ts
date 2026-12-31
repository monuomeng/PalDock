import { describe, expect, it } from 'vitest';
import { checksAsTests, runnerTasks, scriptBodies, scriptCallOf, scriptsVerdict } from './package-scripts.js';

describe('scriptCallOf', () => {
  it('认出跑的是哪个脚本', () => {
    const cases: [string, string][] = [
      ['npm test', 'test'], ['npm t', 'test'], ['npm run build', 'build'], ['npm run-script build -- --watch', 'build'], ['npm --silent run test:unit', 'test:unit'], ['npm.cmd start', 'start'],
      ['pnpm run build', 'build'], ['pnpm build', 'build'], ['yarn lint', 'lint'], ['CI=1 timeout 60 npm test', 'test'],
    ];
    for (const [c, name] of cases) expect(scriptCallOf(c), c).toMatchObject({ name });
  });

  it('pnpm recursive / multi / m 和 -r 一样；脚本真叫这个名字时写 run', () => {
    for (const c of ['pnpm recursive run a', 'pnpm multi a', 'pnpm m run a', 'pnpm --silent m a']) expect(scriptCallOf(c), c).toBe('unknown');
    for (const [c, name] of [['pnpm run m', 'm'], ['npm run m', 'm'], ['yarn m a', 'm']] as const) expect(scriptCallOf(c), c).toMatchObject({ name });
  });

  it('换了目录或认不全的是 unknown；不是跑脚本的是 null', () => {
    for (const c of ['npm --prefix ../x test', 'npm test --prefix x', 'npm run build -w a', 'npm run build --workspaces', 'npm -C x run build', 'pnpm --filter a build', 'pnpm -r test', 'yarn --cwd x build', 'pnpm build --dir=x', 'npm run', 'npm run $X'])
      expect(scriptCallOf(c), c).toBe('unknown');
    for (const c of ['npm install', 'npm ci', 'pnpm add x', 'yarn install', 'node --test', 'npx vitest', 'npm']) expect(scriptCallOf(c), c).toBeNull();
  });
});

describe('runnerTasks', () => {
  it('替你跑脚本的工具：跑哪些、在哪些包里', () => {
    const cases: [string, string[], boolean][] = [
      ['npx turbo run build test --filter=web', ['build', 'test'], false], ['turbo build', ['build'], false], ['pnpm exec lerna run rel', ['rel'], false], ['npx --yes nx run-many -t a,b', ['a', 'b'], false],
      ['nx run pa:rel:production', ['rel'], false], ['yarn turbo run pa#rel', ['rel'], false], ['run-s a "b:*"', ['a', 'b:*'], true], ['npx concurrently "npm:a" "npm run b"', ['a', 'b'], true],
    ];
    for (const [c, names, local] of cases) {
      const tasks = runnerTasks(c)!;
      expect(tasks.local, c).toBe(local);
      expect(tasks.names, c).toEqual(expect.arrayContaining(names));
    }
    expect(runnerTasks('concurrently "npm run a" \'x b\'')!.commands).toEqual(['npm run a', 'x b']);
    const asked: [string, string[]][] = [
      ['turbo run a b --filter pa', ['a', 'b']], ['turbo run --filter=pa pb#a', ['a']], ['turbo test', ['test']], ['turbo run test --parallel deploy', ['test', 'deploy']], ['lerna run test --parallel deploy', ['test', 'deploy']], ['nx run-many -t test --parallel 3', ['test']], ['turbo deploy', []], ['lerna run a --scope pa', ['a']], ['nx run pa:a:production', ['a']],
      ['nx affected -t a', ['a']], ['nx run-many -t a b --projects pa', ['a', 'b']], ['nx run-many --projects=pa --target=a,b', ['a', 'b']], ['nx run-many', []], ['turbo gen a', []], ['nx g a', []], ['run-s a', []],
    ];
    for (const [c, tasks] of asked) expect(runnerTasks(c)!.asked, c).toEqual(tasks);
    expect(checksAsTests('npx turbo run test deploy')).toBeNull();
    expect(checksAsTests('npx turbo run test deploy', (n) => n === 'deploy')).toBe('npm test');
    for (const c of ['npm test', 'node turbo.js', 'npx vitest run', 'cat turbo.json', 'turbocharge x']) expect(runnerTasks(c), c).toBeNull();
  });
});

describe('scriptBodies', () => {
  it('带上 pre / post，往里展开 npm run', () => {
    const scripts = { pretest: 'npm run build', test: 'node --test', build: 'tsc -b', posttest: 'cross-env CI=1 npm run lint', lint: 'eslint .' };
    expect(scriptBodies('test', scripts)?.map((b) => b.name)).toEqual(['pretest', 'build', 'test', 'posttest', 'lint']);
    expect(scriptBodies('all', { all: 'yarn vitest run' })?.map((b) => b.name)).toEqual(['all']);
  });

  it('缺名字、有环、太深、读法说不准的返回 null', () => {
    const bad: Record<string, string>[] = [
      {}, { test: 'npm run a', a: 'npm test' }, { test: 'npm run a' }, { test: 'npm run a', a: 'npm run b', b: 'npm run c', c: 'npm run d', d: 'x' },
      { test: 'npm --prefix x run a', a: 'x' }, { test: 'run-s a b', a: 'x', b: 'y' }, { test: 'npx npm-run-all a', a: 'x' }, { test: 'FOO=1 npm run a', a: 'x' }, { test: 'node --run a', a: 'x' },
      { test: 'echo %PATH%' }, { test: 'echo $X' }, { test: 'node x ^& del y' }, { test: "echo 'a && del x'" }, { test: 'node a & del x' }, { test: 'echo "a \\" & del x"' }, { test: 'node $(cat x)' }, { test: 'a\ndel x' },
    ];
    for (const scripts of bad) expect(scriptBodies('test', scripts), JSON.stringify(scripts)).toBeNull();
    expect(scriptBodies('toString', {})).toBeNull();
  });
});

describe('scriptsVerdict', () => {
  const ctx = { worktree: '/proj', isInside: (root: string, path: string) => path === root || path.startsWith(`${root}/`) };
  const verdict = (scripts: Record<string, string>) => scriptsVerdict(scriptBodies('test', scripts)!, ctx);

  it('取最重的一类', () => {
    expect(verdict({ test: 'node --test' })).toEqual({ remote: null, git: null, operation: 'run_command_in_worktree' });
    expect(verdict({ pretest: 'rm -rf dist && tsc', test: 'node --test' }).operation).toBe('delete_in_worktree');
    expect(verdict({ pretest: 'npm install', test: 'rm -rf dist' }).operation).toBe('install_dependencies');
    expect(verdict({ test: 'node --test', posttest: 'git push' }).operation).toBe('push_remote');
    expect(verdict({ test: 'node --test && cp a /etc/x' }).operation).toBe('write_outside_worktree');
    expect(verdict({ test: 'npm publish' }).remote).not.toBeNull();
    expect(verdict({ test: 'git config user.name x' }).git).not.toBeNull();
  });
});
