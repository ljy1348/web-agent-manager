// 같은 이름의 일은 온 차례대로 하나씩 한다. 이름이 다르면 서로 기다리지 않고, 앞의 일이 실패해도 다음 일은 한다.
export class KeyedQueue {
  private readonly last = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => T | Promise<T>): Promise<T> {
    const result = (this.last.get(key) ?? Promise.resolve()).then(task);
    const done: Promise<unknown> = result.catch(() => undefined).then(() => { if (this.last.get(key) === done) this.last.delete(key); });
    this.last.set(key, done);
    return result;
  }
}
