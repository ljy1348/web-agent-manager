import type { MirrorPiece, MirrorShot } from "../../shared/browser-mirror";

// 한 번에 보내는 조각의 크기. 연결된 컴퓨터에서 오는 통로는 한 번에 2MB까지만 받는다.
const PIECE_CHARS = 128 * 1024;
// 답을 받지 않고 이어 보낼 양. 통로는 4MB가 밀리면 끊기고, 다른 신호도 같은 통로를 쓴다.
const FLYING_BYTES = 512 * 1024;
const FLYING_PIECES = 8;
// 앞의 것을 다 받지 못한 화면에 쌓아 둘 변화의 양. 넘으면 버리고, 다 받은 뒤에 지금 모습을 처음부터 준다.
const LATE_CHARS = 512 * 1024;

// 묶음을 받을 화면. new는 처음부터 받아야 하는 화면, old는 앞의 것을 이미 받은 화면이다. all과 new로 보내는 것은 처음부터 담은 모습이다.
export type MirrorAudience = "all" | "new" | "old";
// 화면에 보낼 묶음 하나. zip이면 압축한 글이다.
export type MirrorBody = Pick<MirrorPiece, "kind" | "page" | "text" | "zip">;

// 직접 그리는 화면 하나에 보낼 것의 줄(#376). 크기와 속도는 모두 여기에서만 센다. 화면마다 따로 두어, 느리거나 끊긴 화면이 다른 화면을 붙잡지 않게 한다.
export class MirrorViewer {
  // new는 처음 모습을 기다리는 중, behind는 버린 변화가 있어 다 받으면 처음부터 다시 줘야 하는 것이다.
  private state: "new" | "live" | "behind" = "new";
  // 번호를 아무 데서나 시작해, 다시 켜기 전의 답이 섞이지 않게 한다.
  private next = Math.floor(Math.random() * 1e9);
  private waiting: Array<{ body: MirrorBody & { id?: number }; at: number; late: boolean }> = [];
  private flying: Array<{ id: number; bytes: number }> = [];
  private lastShot = "";

  constructor(private readonly chatId: number, private readonly write: (text: string) => void) {}

  // 받을 화면이면 줄에 넣는다.
  send(body: MirrorBody, audience: MirrorAudience): void {
    if (audience === "new" && this.state !== "new" || audience === "old" && this.state !== "live") return;
    // 처음부터 담은 모습이 오면 앞의 것은 필요 없다.
    if (audience !== "old") { this.waiting = []; this.lastShot = ""; this.state = "live"; }
    else if (this.waiting.length && this.waiting.reduce((sum, { late, body: { text } }) => sum + (late ? Math.min(text.length, PIECE_CHARS) : 0), body.text.length) > LATE_CHARS) {
      this.waiting = this.waiting.filter(({ late }) => !late); this.lastShot = ""; this.state = "behind"; return;
    }
    this.put(body, audience === "old");
  }

  // 구멍을 찍은 한 장. 이 화면에 앞서 보낸 것과 같으면 그림은 뺀다. blank면 화면에 보일 그림이 없어 꼭 보낸다.
  shot(shot: MirrorShot, blank: boolean): void {
    if (this.state !== "live") return;
    const text = JSON.stringify(shot); const same = !blank && text === this.lastShot; if (shot.data) this.lastShot = text;
    this.put({ kind: "shot", page: shot.page, text: same ? JSON.stringify({ ...shot, data: null }) : text }, true);
  }

  // 지금 바뀐 것을 바로 받을 수 있는지. 처음 모습을 기다리는 화면은 언제나 받는다.
  get ready(): boolean { return this.state === "new" || this.state === "live" && !this.waiting.length && this.hasRoom(); }

  // 조각 하나를 받았다는 답. 버린 변화가 있던 화면이 보낸 것을 다 받았으면 true를 준다. 처음부터 다시 줘야 한다.
  seen(id: number): boolean {
    if (this.flying[0]?.id === id) this.flying.shift();
    this.pump(); if (this.state !== "behind" || this.flying.length) return false;
    this.state = "new"; return true;
  }

  private put(body: MirrorBody, late: boolean): void {
    const shared = { ...body }; for (let at = 0; at === 0 || at < body.text.length; at += PIECE_CHARS) this.waiting.push({ body: shared, at, late });
    this.pump();
  }

  private hasRoom(): boolean { return this.flying.length < FLYING_PIECES && this.flying.reduce((sum, { bytes }) => sum + bytes, 0) < FLYING_BYTES; }

  // 자리가 있는 만큼 보낸다. 번호는 첫 조각을 보낼 때 매겨, 버린 것 때문에 번호가 비지 않게 한다.
  private pump(): void {
    while (this.waiting.length && this.hasRoom()) {
      const { body, at } = this.waiting.shift()!; const { kind, page, zip } = body; const id = body.id ??= this.next += 1; const end = at + PIECE_CHARS;
      const piece: MirrorPiece & { chatId: number } = { chatId: this.chatId, id, kind, page, text: body.text.slice(at, end), ...(zip ? { zip } : {}), ...(end < body.text.length ? { more: true } : {}) };
      const text = `{"type":"browser_mirror","payload":${JSON.stringify(piece)}}`; this.flying.push({ id, bytes: Buffer.byteLength(text) }); this.write(text);
    }
  }
}
