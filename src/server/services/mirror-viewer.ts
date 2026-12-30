import type { MirrorShot } from "../../shared/browser-mirror";
import type { MirrorBody } from "./page-mirror";

// 직접 그리는 화면에 답 없이 이어 보낼 묶음의 수와, 답이 끊겼다고 볼 시간
const WINDOW = 8;
const ACK_MS = 5_000;
// 아직 나가지 못한 양이 이보다 많으면 밀린 것으로 본다.
const BACKLOG_BYTES = 1024 * 1024;
// 다른 화면이 기다려 주는 시간. 지나면 느린 화면만 떼어 놓는다.
const PATIENCE_MS = 1_000;
// 연결된 컴퓨터에서 오는 통로는 한 번에 2MB까지만 받는다.
const PART_CHARS = 1_000_000;

// 묶음을 받을 화면. new는 처음부터 받아야 하는 화면, old는 앞의 것을 이미 받은 화면이다.
export type MirrorAudience = "all" | "new" | "old";

// 묶음을 보낼 글로 바꾼다. 길면 나눈다. id는 화면마다 달라 앞에 붙인다.
export function mirrorParts(body: MirrorBody): string[] {
  if (!("z" in body) || body.z.length <= PART_CHARS) return [JSON.stringify(body).slice(1)];
  const { page, z } = body; const count = Math.ceil(z.length / PART_CHARS);
  return Array.from({ length: count }, (_none, at) => JSON.stringify({ page, z: z.slice(at * PART_CHARS, (at + 1) * PART_CHARS), ...(at < count - 1 ? { more: true } : {}) }).slice(1));
}

// 직접 그리는 화면 하나가 어디까지 받았는지(#376). 화면마다 따로 두어, 느리거나 끊긴 화면이 다른 화면을 붙잡지 않게 한다.
export class MirrorViewer {
  // new는 처음 모습을 기다리는 중, behind는 밀리거나 끊겨 떼어 놓은 것이다.
  private state: "new" | "live" | "behind" = "new";
  private next = 1; private sent: Array<{ id: number; at: number }> = [];
  private fullSince: number | null = null; private slow = false; private lastShot = "";

  constructor(private readonly chatId: number, private readonly write: (text: string) => void, private readonly backlog: () => number) {}

  // 받을 화면이면 보낸다.
  send(parts: string[], audience: MirrorAudience): void {
    if (this.state === "behind" || audience === "new" && this.state !== "new" || audience === "old" && this.state !== "live") return;
    this.state = "live"; const id = this.next++; this.sent.push({ id, at: Date.now() });
    for (const part of parts) this.write(`{"type":"browser_mirror","payload":{"chatId":${this.chatId},"id":${id},${part}}`);
  }

  // 더 받을 수 있는지. new는 기다리지 않고 바로 받아야 하고, gone은 세지 않는다. 답이 끊긴 화면은 여기에서 떼어 놓는다.
  room(): "new" | "free" | "full" | "gone" {
    if (this.state !== "live") return this.state === "new" ? "new" : "gone";
    const now = Date.now(); const waiting = this.backlog();
    if (this.sent[0] && now - this.sent[0].at > ACK_MS && !waiting) { this.state = "behind"; return "gone"; }
    const full = this.sent.length >= WINDOW || waiting > BACKLOG_BYTES; this.fullSince = full ? this.fullSince ?? now : null;
    return full ? "full" : "free";
  }

  // 다른 화면은 받을 수 있는데 이 화면만 밀렸다. 한 번 떼어 놓았던 화면은 기다려 주지 않는다. 떼어 놓았으면 true를 준다.
  leave(): boolean {
    if (!this.slow && Date.now() - (this.fullSince ?? Date.now()) < PATIENCE_MS) return false;
    this.slow = true; this.state = "behind"; this.fullSince = null; return true;
  }

  // 받았다는 답. 떼어 놓았던 화면이 밀린 것을 다 받았으면 true를 준다. 빠진 것이 있으므로 처음부터 다시 줘야 한다.
  seen(id: number): boolean {
    this.sent = this.sent.filter((item) => item.id > id);
    if (this.state !== "behind" || this.sent.length) return false;
    this.state = "new"; return true;
  }

  // 구멍을 찍은 한 장. 이 화면에 앞서 보낸 것과 같으면 그림은 뺀다. blank면 화면에 보일 그림이 없어 꼭 보낸다.
  shot(shot: MirrorShot, blank: boolean): void {
    const text = JSON.stringify(shot); const same = !blank && text === this.lastShot; if (shot.data) this.lastShot = text;
    this.write(JSON.stringify({ type: "browser_shot", payload: { chatId: this.chatId, ...shot, ...(same ? { data: null } : {}) } }));
  }
}

// 보고 있는 화면들이 다음 묶음을 받을 수 있는지. 하나라도 받을 수 있으면 밀린 화면은 잠깐만 기다려 준다.
export function mirrorRoom(viewers: MirrorViewer[]): boolean {
  const rooms = viewers.map((viewer) => ({ viewer, room: viewer.room() }));
  if (rooms.some(({ room }) => room === "new")) return true;
  if (!rooms.some(({ room }) => room === "free")) return false;
  return rooms.filter(({ room }) => room === "full").map(({ viewer }) => viewer.leave()).every(Boolean);
}
