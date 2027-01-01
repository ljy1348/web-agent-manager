// 원격 브라우저의 장면을 그린다.
export class FrameCanvas {
  private newest = 0; private shown = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {}

  // 지금 장면. 직접 그린 화면의 구멍을 채울 때 쓴다(#376).
  picture: Blob | null = null;

  // 장면을 풀어 바로 그린다. 늦게 풀린 옛 장면이면 그리지 않고 false를 준다.
  async show(data: string | Uint8Array): Promise<boolean> {
    const turn = this.newest += 1;
    // 옛 서버와 직접 잇지 못한 회선에서는 글자로 온다.
    let bytes = data; if (typeof bytes === "string") { const text = atob(bytes); bytes = new Uint8Array(text.length); for (let at = 0; at < text.length; at += 1) bytes[at] = text.charCodeAt(at); }
    const picture = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }); const bitmap = await createImageBitmap(picture);
    const { canvas } = this; const context = canvas.getContext("2d");
    if (turn < this.shown || !context) { bitmap.close(); return false; }
    this.shown = turn; this.picture = picture;
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) { canvas.width = bitmap.width; canvas.height = bitmap.height; }
    context.drawImage(bitmap, 0, 0); bitmap.close(); return true;
  }

  // 그려 둔 것을 지운다. 풀고 있던 옛 장면도 그리지 않는다.
  clear(): void { this.close(); this.canvas.getContext("2d")?.clearRect(0, 0, this.canvas.width, this.canvas.height); }

  close(): void { this.newest += 1; this.shown = this.newest; }
}
