// 원격 브라우저의 장면을 그린다. 굴리는 동안에는 가운데만 밀고, 고정된 머리글과 아래 줄은 그대로 둔다(#369).
const SAMPLE_WIDTH = 32;
// 멎은 뒤에 오는 두 배로 선명한 그림과도 견줄 수 있게, 그림의 크기와 상관없이 같은 줄 수로 줄인다.
const SAMPLE_ROWS = 200;
// 압축 때문에 조금씩 달라지는 것은 같은 줄로 본다.
const SAME_ROW = 6;
// 줄의 단위로 이만큼은 굴러가야 고정된 줄과 굴러간 줄을 가릴 수 있다.
const MIN_MOVE = 4;
// 고정된 줄은 위아래로 이 비율 안에서만 찾고, 한 번에 MAX_MOVE보다 많이 굴러간 장면은 견주지 않는다. 그래야 안쪽 줄이 반대편의 고정된 줄에 닿지 않는다.
const MAX_BAND = 0.35;
const MAX_MOVE = 0.3;

// y는 페이지가 굴러간 양을 rows의 줄 단위로 바꾼 값이다.
interface Sample { rows: Uint8ClampedArray; count: number; y: number }

// 위아래에서부터 고정된 줄의 비율. 굴러갔는데도 그대로인 줄은 고정된 것이다.
// 색이 한 가지인 부분은 굴러가도 그대로이므로, 굴러갔다면 달라졌을 마지막 줄까지만 고정으로 본다.
export function fixedBands(before: Sample, after: Sample): { top: number; bottom: number } {
  const size = SAMPLE_WIDTH * 4;
  const { count } = after; const move = Math.round(after.y - before.y);
  const same = (a: number, b: number): boolean => {
    let sum = 0;
    for (let at = 0; at < size; at += 1) sum += Math.abs(before.rows[a * size + at] - after.rows[b * size + at]);
    return sum / size <= SAME_ROW;
  };
  // 이 줄이 함께 굴러갔다면 화면 안쪽(inner)의 줄과 이어져야 한다. 바깥쪽은 고정된 줄에 가려 알 수 없다.
  const stays = (row: number, inner: number): boolean => inner >= 0 && inner < count && !(inner > row === move > 0 ? same(inner, row) : same(row, inner));
  let top = 0; for (let row = 0; row < count * MAX_BAND && same(row, row); row += 1) if (stays(row, row + Math.abs(move))) top = row + 1;
  let bottom = 0; for (let row = count - 1; row >= count * (1 - MAX_BAND) && same(row, row); row -= 1) if (stays(row, row - Math.abs(move))) bottom = count - row;
  return { top: top / count, bottom: bottom / count };
}

export class FrameCanvas {
  private bitmap: ImageBitmap | null = null;
  private sample: Sample | null = null;
  private bands: Array<{ top: number; bottom: number }> = [];
  private newest = 0; private shown = 0; private page: string | undefined;
  private readonly small = document.createElement("canvas");

  constructor(private readonly canvas: HTMLCanvasElement) {}

  // 지금 장면. 직접 그린 화면의 구멍을 채울 때 쓴다(#376).
  picture: Blob | null = null;

  // 장면을 풀어 둔다. 늦게 풀린 옛 장면이면 false를 준다. scrolled는 굴러간 양을 화면 높이로 나눈 값이다.
  async load(data: string, scrolled: number | undefined, page?: string): Promise<boolean> {
    const turn = this.newest += 1;
    const text = atob(data); const bytes = new Uint8Array(text.length);
    for (let at = 0; at < text.length; at += 1) bytes[at] = text.charCodeAt(at);
    const picture = new Blob([bytes], { type: "image/jpeg" }); const bitmap = await createImageBitmap(picture);
    if (turn < this.shown) { bitmap.close(); return false; }
    this.shown = turn;
    this.bitmap?.close(); this.bitmap = bitmap; this.picture = picture;
    // 다른 문서의 고정된 줄은 쓰지 않는다.
    if (page !== this.page) { this.page = page; this.sample = null; this.bands = []; }
    if (scrolled !== undefined) this.learn(bitmap, scrolled);
    return true;
  }

  // shift는 그림을 위로 밀 양을 화면 높이로 나눈 값이다.
  draw(shift: number): void {
    const { bitmap, canvas } = this; const context = canvas.getContext("2d");
    if (!bitmap || !context) return;
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) { canvas.width = bitmap.width; canvas.height = bitmap.height; }
    const { width, height } = bitmap; const move = Math.round(shift * height);
    context.drawImage(bitmap, 0, 0);
    if (!move) return;
    // 흰 바탕의 빈 줄도 고정된 것처럼 보일 수 있어, 최근 것 가운데 가장 좁은 것을 쓴다.
    const top = Math.round(Math.min(...this.bands.map((band) => band.top), 1) * height) % height; const bottom = Math.round(Math.min(...this.bands.map((band) => band.bottom), 1) * height) % height;
    context.save();
    context.beginPath(); context.rect(0, top, width, height - top - bottom); context.clip();
    context.fillStyle = this.background(move > 0 ? 1 - bottom / height : top / height); context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, top, width, height - top - bottom, 0, top - move, width, height - top - bottom);
    context.restore();
  }

  // 그려 둔 것을 지운다. 풀고 있던 옛 장면도 그리지 않는다.
  clear(): void { this.close(); this.canvas.getContext("2d")?.clearRect(0, 0, this.canvas.width, this.canvas.height); }

  close(): void { this.newest += 1; this.shown = this.newest; this.bitmap?.close(); this.bitmap = null; }

  // 아직 오지 않은 부분에 칠할 색. 새로 드러나는 가장자리(edge, 높이의 비율)의 색을 이어 쓴다.
  private background(edge: number): string {
    const { sample } = this;
    if (!sample) return "#fff";
    const at = Math.min(sample.count - 1, Math.max(0, Math.round(edge * sample.count) - (edge > 0.5 ? 1 : 0))) * SAMPLE_WIDTH * 4;
    return `rgb(${sample.rows[at]}, ${sample.rows[at + 1]}, ${sample.rows[at + 2]})`;
  }

  // 굴러간 앞뒤 장면을 견주어 고정된 줄을 찾는다.
  private learn(bitmap: ImageBitmap, scrolled: number): void {
    const count = SAMPLE_ROWS; const { small } = this; const y = scrolled * count;
    if (small.width !== SAMPLE_WIDTH || small.height !== count) { small.width = SAMPLE_WIDTH; small.height = count; }
    const context = small.getContext("2d", { willReadFrequently: true });
    if (!context) return;
    context.drawImage(bitmap, 0, 0, SAMPLE_WIDTH, count);
    const next = { rows: context.getImageData(0, 0, SAMPLE_WIDTH, count).data, count, y };
    // 그대로 있으면 새로 그려진 내용으로 바꿔 두고, 조금 굴러간 것은 더 굴러갈 때까지 기다린다.
    if (this.sample && y !== this.sample.y && Math.abs(y - this.sample.y) < MIN_MOVE) return;
    if (this.sample && y !== this.sample.y && Math.abs(y - this.sample.y) <= count * MAX_MOVE) this.bands = [...this.bands.slice(-2), fixedBands(this.sample, next)];
    this.sample = next;
  }
}
