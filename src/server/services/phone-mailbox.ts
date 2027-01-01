import crypto from "node:crypto";

interface Entry<Q, A, S, V> { id: string; request: Q; check?: (seen: S) => V | Promise<V>; settle: (answer: A) => void; fail: (error: Error) => void }

// 스스로 찾아와 기다리는 쪽(휴대폰이나 메인)에 요청을 하나씩 넘기고 답을 돌려준다(#372).
// 상대에게 먼저 걸 수 없을 때 쓴다. 넘긴 요청은 답을 잃어도 다시 보내지 않아, 같은 단추를 두 번 누르지 않는다.
export class Mailbox<Q, A, S = never, V = never> {
  private readonly queue: Array<Entry<Q, A, S, V>> = [];
  private readonly sent = new Map<string, Entry<Q, A, S, V>>();
  private waiting: ((entry: Entry<Q, A, S, V> | null) => void) | null = null;
  private lastAt = 0;

  // graceMs는 답을 받고 다시 물으러 오기까지 끊긴 것으로 보지 않는 시간이다.
  constructor(private readonly graceMs: number) {}

  // 상대가 지금 이어져 있는지. 요청을 처리하는 동안에는 물으러 오지 않는다.
  get connected(): boolean { return this.here || Date.now() - this.lastAt < this.graceMs; }

  // 방금 다녀간 것까지 치지 않고, 지금 기다리거나 일하는 중인지
  get here(): boolean { return this.waiting !== null || this.sent.size > 0; }

  // 요청을 넣고 답을 기다린다. 넘기기 전에 그만두면 없던 일로 하고, 넘긴 뒤에는 상대가 하기 바로 앞에 묻는 것(check)에 답하지 않아 하지 못하게 한다.
  ask(request: Q, timeoutMs: number, signal?: AbortSignal, check?: Entry<Q, A, S, V>["check"]): Promise<A> {
    return new Promise<A>((resolve, reject) => {
      const done = (finish: () => void): void => {
        clearTimeout(timer); signal?.removeEventListener("abort", abort); this.sent.delete(entry.id);
        const index = this.queue.indexOf(entry); if (index >= 0) this.queue.splice(index, 1);
        finish();
      };
      const entry: Entry<Q, A, S, V> = { id: crypto.randomUUID(), request, check, settle: (answer) => done(() => resolve(answer)), fail: (error) => done(() => reject(error)) };
      const abort = (): void => entry.fail(new Error("멈췄습니다."));
      const timer = setTimeout(() => entry.fail(new Error("제때 답이 오지 않았습니다. 이미 했을 수도 있으니 화면을 다시 읽어 확인하세요.")), timeoutMs);
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      this.queue.push(entry); this.deliver();
    });
  }

  // 다음 요청을 기다린다. 같은 상대가 다시 걸어 왔으면 앞의 기다림은 끊긴 연결로 본다.
  next(waitMs: number, signal?: AbortSignal): Promise<{ id: string; request: Q } | null> {
    this.waiting?.(null); this.lastAt = Date.now();
    return new Promise((resolve) => {
      const finish = (entry: Entry<Q, A, S, V> | null): void => {
        clearTimeout(timer); signal?.removeEventListener("abort", gone); if (this.waiting === finish) this.waiting = null;
        this.lastAt = Date.now(); resolve(entry && { id: entry.id, request: entry.request });
      };
      const gone = (): void => { finish(null); this.lastAt = 0; };
      const timer = setTimeout(() => finish(null), waitMs);
      signal?.addEventListener("abort", gone, { once: true });
      this.waiting = finish; this.deliver();
    });
  }

  // 상대가 넘겨받은 일을 하기 바로 앞에 지금 본 것을 알리고 해도 되는지 묻는다. 그만두었거나 때를 넘긴 요청이면 null이다.
  async check(id: unknown, seen: S): Promise<V | null> {
    const entry = this.sent.get(String(id)); if (!entry?.check) return null;
    const verdict = await entry.check(seen);
    return this.sent.get(entry.id) === entry ? verdict : null;
  }

  answer(id: unknown, answer: A): void { this.sent.get(String(id))?.settle(answer); }

  // 상대가 일을 그만두었다. 기다리던 요청을 모두 끝낸다.
  close(reason: string): void {
    this.waiting?.(null); this.lastAt = 0;
    for (const entry of [...this.queue, ...this.sent.values()]) entry.fail(new Error(reason));
  }

  private deliver(): void {
    if (!this.waiting || !this.queue.length) return;
    const entry = this.queue.shift()!; this.sent.set(entry.id, entry); this.waiting(entry);
  }
}
