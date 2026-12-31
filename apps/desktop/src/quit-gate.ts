export interface QuitGateDeps {
  /** 不用问就退：测试时、系统已经说了在关机。 */
  skipAsk(): boolean;
  /** 问他「等它做完 / 现在停掉」，返回要不要退；没什么可问的直接返回 true。系统来关机时 signal 收掉那个框。 */
  ask(signal: AbortSignal): Promise<boolean>;
  /** 他选了等：不退，留在托盘。 */
  stay(): void;
  /** 收尾并退出，只调一次。 */
  stop(): void;
  log(message: string): void;
}

/**
 * 退出这道门（0.6.0-p6.2）：来了退出请求先问，答了再收尾；问着、收着尾的时候再来的请求不重复处理。
 * 问着的时候系统来关机（macOS、Linux）：不等他答，直接收尾。之后那个框才答的不算。Windows 关机不走这里（见 main.ts 的 watchSessionEnd）。
 */
export class QuitGate {
  private asking: AbortController | undefined;
  private stopping = false;

  constructor(private readonly deps: QuitGateDeps) {}

  request(): void {
    if (this.stopping || this.asking) return;
    if (this.deps.skipAsk()) return this.stop();
    this.asking = new AbortController();
    void this.deps
      .ask(this.asking.signal)
      .catch((error: unknown) => {
        // 问不成的照退：他要退，不能退不掉
        this.deps.log(`quit dialog failed: ${(error as Error).message}`);
        return true;
      })
      .then((go) => {
        this.asking = undefined;
        if (this.stopping) return;
        if (go) this.stop();
        else this.deps.stay();
      });
  }

  /** 系统在关机：框开着就不等了。没在问的不管，系统接着会来要求退出。 */
  systemShutdown(): void {
    if (!this.asking || this.stopping) return;
    this.stop();
    this.asking.abort();
  }

  private stop(): void {
    this.stopping = true;
    this.deps.stop();
  }
}
