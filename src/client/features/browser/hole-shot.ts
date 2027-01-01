// 구멍 하나(다른 사이트의 틀, 멈춘 동영상, 바뀌지 않는 캔버스)를 언제 다시 찍어야 하는지 정한다(#376).
// 구멍이 보인다고 계속 찍지 않는다. 처음 보일 때, 더 많이 보일 때, 크기나 내용이 바뀌었을 때, 만졌을 때 한 장씩만 받는다.
export interface Region { x: number; y: number; width: number; height: number }

// 틀은 불러온 뒤에 늦게 그려지는 일이 많아 처음 한 번만 더 본다.
const FIRST_AGAIN_MS = 2_500;
// 만진 뒤에는 바로 바뀌는 것과 불러온 뒤에 바뀌는 것을 한 번씩 본다.
const TOUCHED_MS = [300, 1_200]; const CHANGED_MS = [300];
// 저절로 바뀌는 광고 때문에 다시 찍는 간격. 바뀌지 않았으면 두 배씩 늘린다.
const REFRESH_MS = 10_000; const REFRESH_MAX_MS = 60_000;
const FAILED_MS = 2_000; const NEAR_PX = 4;

const holds = (outer: Region, inner: Region): boolean => inner.x >= outer.x - NEAR_PX && inner.y >= outer.y - NEAR_PX && inner.x + inner.width <= outer.x + outer.width + NEAR_PX && inner.y + inner.height <= outer.y + outer.height + NEAR_PX;

export class HoleShot {
  // 찍어 둔 곳과, 마지막으로 달라고 했을 때 보이던 곳. 구멍의 왼쪽 위가 기준이다.
  private covered: Region | null = null; private tried: { seen: Region; width: number; height: number } | null = null;
  private nextAt = -Infinity; private every = REFRESH_MS; private soon: number[] = [FIRST_AGAIN_MS]; private waiting = false;

  // 아직 보일 그림이 없는지
  get empty(): boolean { return !this.covered; }

  // seen은 지금 보이는 부분이고 width와 height는 구멍의 크기다.
  due(now: number, seen: Region, width: number, height: number): boolean {
    if (this.waiting) return false;
    if (now >= this.nextAt) return true;
    const { covered, tried } = this; if (!covered || !tried) return false;
    if (Math.abs(tried.width - width) > 2 || Math.abs(tried.height - height) > 2) return true;
    return !holds(covered, seen) && !holds(tried.seen, seen);
  }

  asked(seen: Region, width: number, height: number): void { this.waiting = true; this.tried = { seen, width, height }; }

  // 찍은 것이 왔다. region이 null이면 찍지 못한 것이고, same이면 앞의 것과 같다.
  took(now: number, region: Region | null, same: boolean): void {
    this.waiting = false;
    if (!region) { this.nextAt = now + FAILED_MS; return; }
    this.covered = region; const soon = this.soon.shift();
    if (soon !== undefined) { this.nextAt = now + soon; return; }
    this.every = same ? Math.min(REFRESH_MAX_MS, this.every * 2) : REFRESH_MS; this.nextAt = now + this.every;
  }

  // 사용자가 만졌거나(touched) 원격에서 내용이 바뀌었다고 알려 왔다.
  stir(now: number, touched: boolean): void {
    this.soon = [...(touched ? TOUCHED_MS : CHANGED_MS)]; this.every = REFRESH_MS;
    if (!this.waiting) this.nextAt = now + this.soon.shift()!;
  }
}
