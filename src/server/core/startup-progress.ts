import fs from "node:fs";
import { createLogger } from "./logger";

const BLOCK_CHECK_MS = 500;
const BLOCK_REPORT_MS = 1_000;
const BLOCK_WATCH_MS = 2 * 60_000;

// 켠 뒤 밀린 기록을 읽는 사이에 쉴 시간. 큰 파일 하나가 오래 붙잡았으면 그만큼 쉬어, 그동안 쌓인 요청이 다음 파일 전에 모두 지나가게 한다(#205).
export function restMs(workedMs: number): number {
  return workedMs < 100 ? 15 : Math.min(1_000, Math.round(workedMs));
}

// 서버를 켤 때 단계마다 걸린 시간을 로그로 남기고, 감시 스크립트가 "시작 중"과 "멈춤"을 구분하도록 지금 단계를 파일에 적는다(#205).
export class StartupProgress {
  private readonly log = createLogger("startup");
  private current: { name: string; startedAt: number } | null = null;
  private count = 0;

  constructor(private readonly file: string | undefined, private readonly now: () => number = () => performance.now()) {}

  // 앞 단계를 끝내고 다음 단계를 시작한다.
  step(name: string): void {
    this.finish();
    this.current = { name, startedAt: this.now() };
    this.count += 1;
    this.write(`${this.count} ${name}`);
  }

  // 응답을 시작했음을 남긴다. 프로세스를 띄운 때부터 잰다.
  listening(): void {
    this.log.info("응답을 시작했습니다", { totalMs: Math.round(this.now()) });
  }

  // 마지막 단계를 끝내고 전체 시간을 남긴다.
  done(): void {
    this.finish();
    this.write("ready");
    this.log.info("시작을 마쳤습니다", { totalMs: Math.round(this.now()) });
  }

  // 뒤로 옮긴 일의 시간을 따로 잰다. 실패해도 서버는 계속 쓴다.
  async background(name: string, work: () => Promise<unknown>): Promise<void> {
    const startedAt = this.now();
    try {
      await work();
      this.log.info("뒤에서 하던 시작 작업을 마쳤습니다", { step: name, ms: Math.round(this.now() - startedAt) });
    } catch (error) {
      this.log.error("뒤에서 하던 시작 작업이 실패했습니다", { step: name, ms: Math.round(this.now() - startedAt), error });
    }
  }

  // 켠 직후 한 작업이 오래 붙잡아 다른 요청에 답하지 못한 구간을 남긴다.
  watchBlocking(): void {
    const startedAt = this.now();
    let last = startedAt;
    const timer = setInterval(() => {
      const now = this.now();
      const blocked = now - last - BLOCK_CHECK_MS;
      last = now;
      if (blocked >= BLOCK_REPORT_MS) this.log.warn("켠 직후 잠시 응답하지 못했습니다", { ms: Math.round(blocked) });
      if (now - startedAt >= BLOCK_WATCH_MS) clearInterval(timer);
    }, BLOCK_CHECK_MS);
    timer.unref();
  }

  private finish(): void {
    if (this.current) this.log.info("시작 단계", { step: this.current.name, ms: Math.round(this.now() - this.current.startedAt) });
    this.current = null;
  }

  private write(text: string): void {
    if (!this.file) return;
    try { fs.writeFileSync(this.file, text, { mode: 0o600 }); } catch { /* 적지 못하면 감시 스크립트는 예전처럼 전체 시간으로 판단한다. */ }
  }
}
