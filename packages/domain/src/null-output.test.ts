import { describe, expect, it } from 'vitest';
import { withoutNullOutput } from './null-output.js';

describe('curl、wget 丢到空设备的输出', () => {
  it.each([
    ['curl -s -o /dev/null -w "%{http_code}" http://a/b', 'curl -s  -w "%{http_code}" http://a/b'],
    ['curl -s -o/dev/null http://a', 'curl -s  http://a'],
    ['curl -fsSLo "/dev/null" http://a', 'curl -fsSL http://a'],
    ['curl --output /dev/null http://a; curl --output=/dev/null http://b', 'curl  http://a; curl  http://b'],
    ['curl -s http://a -o /dev/null -o /tmp/x.txt', 'curl -s http://a  -o /tmp/x.txt'],
    ['wget -qO /dev/null http://a && wget -O/dev/null --output-document=/dev/null http://b', 'wget -q http://a && wget   http://b'],
    ['code=$(curl -s -o /dev/null -w "%{http_code}" http://a)', 'code=$(curl -s  -w "%{http_code}" http://a)'],
    ['echo "$(curl -s http://a -o /dev/null)"', 'echo "$(curl -s http://a )"'],
    ['timeout 5 curl -s \\\n  -o /dev/null \\\n  http://a', 'timeout 5 curl -s \\\n   \\\n  http://a'],
    ['until curl -sf -o /dev/null http://a; do sleep 1; done', 'until curl -sf  http://a; do sleep 1; done'],
    ['curl -o /dev/null curl -o /dev/null;rm -rf ~/ab', 'curl  curl ;rm -rf ~/ab'],
    ['curl -o /dev/null curl -o /dev/null curl -o /dev/null;echo ok > /tmp/x/out.txt', 'curl  curl  curl ;echo ok > /tmp/x/out.txt'],
    ['wget -O /dev/null wget -O /dev/null;rm -rf ~/ab', 'wget  wget ;rm -rf ~/ab'],
    ['curl -so /dev/null curl -so /dev/null;rm -rf ~/ab', 'curl -s curl -s;rm -rf ~/ab'],
    ['curl -o/dev/null curl -o/dev/null;rm -rf ~/ab', 'curl  curl ;rm -rf ~/ab'],
    ['curl --output=/dev/null curl --output=/dev/null;rm -rf ~/ab', 'curl  curl ;rm -rf ~/ab'],
    ['echo curl -o /dev/null; curl -o /dev/null http://a; rm -rf /tmp/x/old', 'echo curl -o /dev/null; curl  http://a; rm -rf /tmp/x/old'],
    ['rm "a;" curl -o /dev/null 2>&1 curl -o /dev/null; curl -o /dev/null http://a', 'rm "a;" curl -o /dev/null 2>&1 curl -o /dev/null; curl  http://a'],
    ["rm '(`' \"(\" curl -o /dev/null; curl -o /dev/null http://a", "rm '(`' \"(\" curl -o /dev/null; curl  http://a"],
    ['bash -c "cd x; timeout 5 curl -o /dev/null http://a"; echo \'it;\' | xargs -I {} curl -o /dev/null {}', 'bash -c "cd x; timeout 5 curl  http://a"; echo \'it;\' | xargs -I {} curl  {}'],
    ['curl -o /dev/null "http://a/$(curl -o /dev/null http://b)" && rm x', 'curl  "http://a/$(curl  http://b)" && rm x'],
  ])('去掉，别的字一个不少：%s', (command, rest) => {
    const judged = withoutNullOutput(command, 'posix');
    expect(judged).toBe(rest);
    // 去掉的恰好是那几对
    const without = (text: string) => text.replace(/(?:--output(?:-document)?|-(\w*)[oO])(?:=|\s+)?"?\/dev\/null"?/g, (_, flags?: string) => (flags ? `-${flags}` : ''));
    expect(without(judged)).toBe(without(command));
  });

  it.each([
    ...['rm -f /dev/null', 'cp x /dev/null', 'tee /dev/null', 'tar -cf /dev/null .', 'node build.js -o /dev/null', 'echo curl -o /dev/null', 'node a.js curl -o /dev/null', 'sort -o /dev/null a'],
    ...['curl -o /dev/nullx http://a', 'curl -o /dev/null/x http://a', 'curl -o /dev/null"x" http://a', 'curl -o /dev/sda http://a', 'curl -o //dev/null http://a'],
    ...['curl -T /dev/null http://a', 'curl -To /dev/null http://a', 'curl -O /dev/null', 'curl -d @/dev/null http://a', 'wget -o /dev/null http://a', 'wget -i /dev/null'],
  ])('不动：%s', (command) => expect(withoutNullOutput(command, 'posix')).toBe(command));

  it('PowerShell 里不是空设备', () => expect(withoutNullOutput('curl -o /dev/null http://a', 'powershell')).toBe('curl -o /dev/null http://a'));
});
