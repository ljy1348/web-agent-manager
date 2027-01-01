import { untouched, type PhoneCaller, type PhoneCheck, type PhoneCommand, type PhoneInfo, type PhoneReply, type PhoneScreen, type PhoneStopListener, type PhoneVerdict } from "../../shared/phones";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";
import type { FcmNotifier } from "./fcm";
import { Mailbox } from "./phone-mailbox";
import { maskSecrets } from "./shared-memory";

// 휴대폰이 한 번 물으러 와서 기다리는 시간. 앱의 읽기 제한과 중간 서버의 제한보다 짧게 둔다.
const POLL_MS = 25_000;
const GRACE_MS = 5_000;
// 자는 휴대폰을 깨워 이어질 때까지 기다리는 시간
const WAKE_MS = 25_000;
const COMMAND_MS = 40_000;
// 한 채팅이 이만큼 쓰지 않으면 다른 채팅이 쓸 수 있다.
export const PHONE_IDLE_MS = 90_000;

interface PhoneRow { id: string; userId: number; name: string | null; enabled: number | null; token: string | null }
// release는 다 썼으니 표시를 거두라는 뜻이다.
export type PhoneRequest = (PhoneCommand | { type: "release" }) & { by: { chatId: number; title: string; computer: string | null } };
type PhoneBox = Mailbox<PhoneRequest, PhoneReply, PhoneScreen | undefined, PhoneVerdict>;
interface Lease { key: string; at: number; stop: AbortController }

const callerKey = (by: PhoneCaller): string => `${by.computer?.id ?? ""} ${by.chatId}`;

// 이 서버에 등록한 휴대폰과 이어진 길(#372). 휴대폰은 다른 앱을 쓰는 동안에도 스스로 물으러 오고, 자고 있으면 FCM으로 깨운다.
// 늘 이어 두면 배터리를 쓰므로 시킬 일이 있을 때만 잇는다.
export class PhoneHub {
  private readonly boxes = new Map<string, PhoneBox>();
  private readonly leases = new Map<string, Lease>();
  private readonly stopListeners: PhoneStopListener[] = [];

  constructor(private readonly dependencies: { database: AppDatabase; push: Pick<FcmNotifier, "canWake" | "wake">; wakeMs?: number; pollMs?: number }) {}

  // 관리자 계정에 등록한 휴대폰만 본다. owner를 주면 그 사람의 것만 준다. 앱을 다시 설치하면 등록이 하나 더 생기므로, 같은 이름으로 남은 옛 등록은 뺀다.
  list(owner?: number | null): PhoneInfo[] {
    const phones = this.rows(owner).map((row) => ({ id: row.id, name: row.name ?? "Android", status: this.status(row) }));
    return phones.filter((phone, index) => phone.status === "ready" || phone.status === "asleep" || phones.findIndex((item) => item.name === phone.name) === index);
  }

  // 새 앱이 휴대폰 조작을 켰는지와 깨울 때 쓸 번호를 알려 온다. 깨울 방법이 없어 스스로 이어 두어야 하면 keep을 준다.
  register(deviceId: string, userId: number, body: { enabled?: unknown; app?: unknown; pushToken?: unknown }): { keep: boolean } {
    const { database } = this.dependencies; const enabled = body.enabled === true ? 1 : 0;
    const before = database.prepare("SELECT enabled FROM phone_controls WHERE device_id = ?").get(deviceId) as { enabled: number } | undefined;
    const token = typeof body.pushToken === "string" && body.pushToken.length <= 4_096 ? body.pushToken : null;
    database.prepare(`INSERT INTO phone_controls(device_id, enabled, app_version, push_token) VALUES (?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET enabled = excluded.enabled, app_version = excluded.app_version, push_token = excluded.push_token, updated_at = CURRENT_TIMESTAMP`)
      .run(deviceId, enabled, Number(body.app) || 0, token);
    if ((before?.enabled ?? 0) !== enabled) writeAudit(database, userId, "phone.setup", "phone", deviceId, { enabled: enabled === 1 });
    if (!enabled) this.boxes.get(deviceId)?.close("휴대폰에서 휴대폰 조작을 껐습니다.");
    return { keep: enabled === 1 && !this.dependencies.push.canWake(token) };
  }

  // 휴대폰이 앞의 답을 내고 다음 일을 기다린다. keep이면 깨울 방법이 없으므로 화면이 켜진 동안 계속 이어 둔다.
  async next(deviceId: string, answer: unknown, signal: AbortSignal): Promise<{ request: ({ id: string } & PhoneRequest) | null; keep: boolean }> {
    const row = this.rows().find((item) => item.id === deviceId);
    if (!row?.enabled) throw new TextError("이 휴대폰은 휴대폰 조작이 꺼져 있습니다.", {}, 403);
    const box = this.box(deviceId);
    if (answer && typeof answer === "object") box.answer((answer as { id?: unknown }).id, answer as PhoneReply);
    const found = await box.next(this.dependencies.pollMs ?? POLL_MS, signal);
    return { request: found && { ...found.request, id: found.id }, keep: !this.dependencies.push.canWake(row.token) };
  }

  // 휴대폰이 누르기 바로 앞에 지금 화면을 보내 해도 되는지 묻는다. 시킨 쪽이 그만두었거나 때를 넘겼으면 하지 못하게 한다.
  async check(deviceId: string, id: unknown, screen: unknown): Promise<PhoneVerdict> {
    if (!this.rows().find((item) => item.id === deviceId)?.enabled) return { go: false };
    return await this.box(deviceId).check(id, screen && typeof screen === "object" ? screen as PhoneScreen : undefined) ?? { go: false };
  }

  // 휴대폰에서 멈추기를 누르면 부른다.
  onStop(listener: PhoneStopListener): void { this.stopListeners.push(listener); }

  // 휴대폰에서 멈추기를 눌렀다. 일의 답에 실으면 늦거나 잃을 수 있어 따로 받는다.
  async stopped(deviceId: string, body: { chatId?: unknown; computer?: unknown; agoMs?: unknown }): Promise<{ ok: true }> {
    const chatId = Number(body.chatId); const computer = typeof body.computer === "string" && body.computer ? body.computer : null; const at = Date.now() - Math.max(0, Number(body.agoMs) || 0);
    if (this.rows().some((item) => item.id === deviceId) && Number.isInteger(chatId) && chatId > 0) for (const listener of this.stopListeners) await listener(chatId, computer, at);
    return { ok: true };
  }

  // 휴대폰에 일을 시키고 답을 받는다. 조작은 휴대폰이 하기 바로 앞에 check로 묻고, 누가 어느 채팅에서 시켰는지 남긴 뒤에만 한다.
  async send(phoneId: string, command: PhoneCommand, by: PhoneCaller, signal?: AbortSignal, check?: PhoneCheck): Promise<PhoneReply> {
    const row = this.rows(by.userId).find((item) => item.id === phoneId);
    if (!row) throw new Error("그 휴대폰은 등록이 해제됐습니다.");
    const status = this.status(row);
    if (status === "old") throw new Error(`${row.name}의 WAM 앱이 휴대폰 조작을 모르는 옛 버전입니다. 사용자에게 새 앱을 설치하고 앱 설정(톱니)의 '휴대폰 조작'을 켜 달라고 알리세요.`);
    if (status === "off") throw new Error(`${row.name}에서 휴대폰 조작이 꺼져 있습니다. 앱이 스스로 켤 수 없으므로, 사용자에게 휴대폰의 WAM 앱 설정(톱니) → '휴대폰 조작'에서 켜 달라고 알리세요.`);
    const lease = this.lease(row, by);
    const stop = signal ? AbortSignal.any([signal, lease.stop.signal]) : lease.stop.signal;
    let noted = false;
    const allowed: PhoneCheck = async (screen) => {
      const verdict = await check?.(screen) ?? { go: false };
      if (verdict.go && !noted && command.type === "act") {
        this.audit(row, by, "phone.act", { action: command.action, ...(command.label ? { target: maskSecrets(command.label).slice(0, 80) } : {}), ...(command.text === undefined ? {} : { length: command.text.length }) });
        noted = true;
      }
      return verdict;
    };
    await this.connect(row, stop);
    try {
      const reply = await this.box(row.id).ask({ ...command, by: { chatId: by.chatId, title: by.title, computer: by.computer?.name ?? null } }, COMMAND_MS, stop, allowed);
      // 해도 된다고 하면서 먼저 남긴 기록을 바로잡는다.
      if (noted && untouched(reply)) this.audit(row, by, "phone.act_skipped", { action: command.type === "act" ? command.action : command.type });
      return reply;
    } finally { lease.at = Date.now(); }
  }

  // 이 채팅이 휴대폰을 다 썼다. 하던 일을 그만두고 휴대폰의 표시를 거둔다.
  release(phoneId: string, by: PhoneCaller): void {
    const lease = this.leases.get(phoneId); if (lease?.key !== callerKey(by)) return;
    this.leases.delete(phoneId); lease.stop.abort();
    // 막 끊긴 것으로 보여도 휴대폰은 아직 일하는 중일 수 있으므로 늘 넣어 둔다.
    void this.box(phoneId).ask({ type: "release", by: { chatId: by.chatId, title: by.title, computer: by.computer?.name ?? null } }, COMMAND_MS).catch(() => undefined);
  }

  private box(id: string): PhoneBox {
    const box: PhoneBox = this.boxes.get(id) ?? new Mailbox(GRACE_MS); this.boxes.set(id, box); return box;
  }

  // 휴대폰은 한 번에 한 채팅만 쓴다. 처음 쓸 때 한 번 기록한다.
  private lease(row: PhoneRow, by: PhoneCaller): Lease {
    const key = callerKey(by); const now = this.leases.get(row.id);
    if (now && now.key !== key && Date.now() - now.at < PHONE_IDLE_MS) throw new Error(`${row.name}을(를) 다른 채팅이 쓰고 있습니다. 잠시 뒤 다시 시도하세요.`);
    if (now?.key === key && Date.now() - now.at < PHONE_IDLE_MS) { now.at = Date.now(); return now; }
    const lease = { key, at: Date.now(), stop: new AbortController() }; this.leases.set(row.id, lease);
    this.audit(row, by, "phone.use", {});
    return lease;
  }

  private audit(row: PhoneRow, by: PhoneCaller, action: string, details: Record<string, unknown>): void {
    // 연결된 컴퓨터의 사용자 번호는 이 서버의 것이 아니므로 컴퓨터 이름으로 남긴다.
    writeAudit(this.dependencies.database, by.computer ? null : by.userId, action, "phone", row.id, { phone: row.name, chatId: by.chatId, chat: by.title, ...(by.computer ? { computer: by.computer.name, ...(by.user ? { user: by.user } : {}) } : {}), ...details });
  }

  // 이어져 있지 않으면 깨우고 기다린다.
  private async connect(row: PhoneRow, signal: AbortSignal): Promise<void> {
    const box = this.box(row.id);
    // 방금 다녀갔으면 다시 올 때까지 잠깐 보고, 오지 않으면 끊은 것이므로 깨운다.
    while (box.connected && !box.here && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 50));
    if (box.here) return;
    const { push } = this.dependencies;
    // 깨울 방법이 없으면 기다려도 오지 않는다.
    const wakes = push.canWake(row.token); if (wakes) await push.wake(row.token!);
    const until = Date.now() + (wakes ? this.dependencies.wakeMs ?? WAKE_MS : 0);
    while (!box.here && Date.now() < until && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!box.here && !signal.aborted) throw new Error(`${row.name}이(가) 답하지 않습니다. 꺼져 있거나 인터넷이 끊겼을 수 있습니다. 사용자에게 휴대폰에서 WAM 앱을 한 번 열어 달라고 알리세요.`);
  }

  private status(row: PhoneRow): PhoneInfo["status"] {
    if (row.enabled === null) return "old";
    if (!row.enabled) return "off";
    return this.boxes.get(row.id)?.connected ? "ready" : this.dependencies.push.canWake(row.token) ? "asleep" : "away";
  }

  // owner가 null이면 누가 시켰는지 모르는 것이라, 휴대폰의 주인이 한 사람뿐일 때만 준다.
  private rows(owner?: number | null): PhoneRow[] {
    const rows = this.dependencies.database.prepare(`SELECT d.id, d.user_id AS userId, d.label AS name, c.enabled, c.push_token AS token FROM mobile_trusted_devices d
      JOIN users u ON u.id = d.user_id AND u.role = 'admin' LEFT JOIN phone_controls c ON c.device_id = d.id
      WHERE d.active = 1 ORDER BY c.enabled DESC, COALESCE(d.last_used_at, d.created_at) DESC, d.id`).all() as PhoneRow[];
    if (owner === null) return new Set(rows.map((row) => row.userId)).size > 1 ? [] : rows;
    return owner === undefined ? rows : rows.filter((row) => row.userId === owner);
  }
}
