/**
 * 桌宠音效（P4-22）：用 WebAudio 现场合成三种短音，不带音频文件（没有素材授权的问题）。
 * done：任务完成；alert：主动打断（和「一个事项只打断一次」同一时刻）；touch：戳、摸。
 * 是否响由页面判断（设置开着、没免打扰、没锁屏），这里只管发声。
 */
export type SoundName = 'done' | 'alert' | 'touch';

const NOTES: Record<SoundName, { f: number; at: number; len: number }[]> = {
  done: [
    { f: 660, at: 0, len: 0.12 },
    { f: 880, at: 0.1, len: 0.18 },
  ],
  alert: [
    { f: 740, at: 0, len: 0.1 },
    { f: 740, at: 0.16, len: 0.1 },
  ],
  touch: [{ f: 520, at: 0, len: 0.08 }],
};

let ctx: AudioContext | undefined;

export function play(name: SoundName, volume: number): void {
  try {
    ctx ??= new AudioContext();
    const now = ctx.currentTime;
    for (const n of NOTES[name]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = n.f;
      gain.gain.setValueAtTime(0, now + n.at);
      gain.gain.linearRampToValueAtTime(0.25 * volume, now + n.at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.at + n.len);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + n.at);
      osc.stop(now + n.at + n.len + 0.02);
    }
  } catch {
    // 没有声卡或被系统拦了：不响就是了
  }
}
