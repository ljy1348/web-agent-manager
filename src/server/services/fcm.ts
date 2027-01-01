import { GoogleAuth } from "google-auth-library";
import type { AppConfig } from "../core/config";
import type { AppDatabase } from "../core/database";
import { neverArrived, SEND_TIMEOUT_MS, SendLater, type NotificationPresentation, type Notifier } from "./notifier";
import { TextError } from "../core/text-error";

interface PushDeviceRow {
  id: number;
  token: string;
}

interface SendResult {
  success: boolean;
  errorCode?: string;
  // 답을 받지 못해 기기에 갔는지 모른다. 다시 보내면 두 번 갈 수 있다(#432).
  unknown?: boolean;
}

type FcmSender = (tokens: string[], title: string, body: string, data: Record<string, string>) => Promise<SendResult[]>;

// 현재 Android SDK는 registration token 대신 Firebase Installation ID(FID)를 등록한다.
// HTTP v1의 두 대상 필드는 다르므로 FID를 token 필드에 넣지 않는다.
// 제목이 없으면 알림을 띄우지 않고 앱만 깨운다(#372). 늦게 온 것은 쓸모가 없어 30초만 둔다.
export function fcmMessagePayload(fid: string, title: string, body: string, data: Record<string, string>) {
  if (!title) return { message: { fid, data, android: { priority: "HIGH", ttl: "30s" } } };
  return { message: {
    fid,
    notification: { title, body },
    data,
    android: { priority: "HIGH", notification: { channel_id: "web_agent_manager_events", click_action: "OPEN_WEB_AGENT_MANAGER" } },
  } };
}

// 운영 이벤트 유형을 Android 알림 제목으로 변환한다.
export function fcmTitle(eventType: string): string {
  if (eventType === "wam_update_available") return "앱 업데이트";
  if (eventType === "task_completed") return "작업 완료";
  if (eventType === "task_failed") return "작업 오류";
  if (eventType === "approval_requested") return "권한 요청";
  if (eventType === "approval_reminder") return "권한 요청 곧 마감";
  if (eventType === "approval_unused") return "허용했지만 실행하지 않음";
  if (eventType === "rate_limit_hit") return "사용량 한도 도달";
  if (eventType === "limit_handover") return "다른 곳에서 이어가는 중";
  if (eventType === "rate_limit_reset") return "사용량 한도 초기화";
  if (eventType === "usage_session_reset") return "사용량 세션 초기화";
  if (eventType === "codex_reset_credits_changed") return "Codex 초기화권 변경";
  if (eventType === "claude_reset_credits_changed") return "Claude 초기화권 변경";
  if (eventType === "codex_reset_credit_auto_redeemed" || eventType === "codex_reset_credit_auto_redeem_failed") return "Codex 초기화권 자동 사용";
  if (eventType === "claude_reset_credit_auto_redeemed" || eventType === "claude_reset_credit_auto_redeem_failed") return "Claude 초기화권 자동 사용";
  if (eventType === "usage_keepalive_exhausted") return "세션 유지 실패";
  if (eventType === "terminal_exited") return "터미널 종료";
  if (eventType === "computer_alert") return "컴퓨터 이상";
  if (eventType === "computer_recovered") return "컴퓨터 회복";
  if (eventType === "watch_alert") return "감시 알림";
  if (eventType === "watch_recovered") return "감시 회복";
  if (eventType === "test") return "알림 테스트";
  return "웹 에이전트 관리자";
}

// Google 기본 자격증명으로 FCM HTTP v1 액세스 토큰을 받아 지정 기기들에 전송한다.
async function sendWithFirebase(config: AppConfig, tokens: string[], title: string, body: string, data: Record<string, string>): Promise<SendResult[]> {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/firebase.messaging"] });
  const projectId = config.fcm?.projectId || await auth.getProjectId();
  if (!projectId) throw new Error("Firebase 프로젝트 ID를 확인할 수 없습니다.");
  const client = await auth.getClient();
  const access = await client.getAccessToken();
  const accessToken = typeof access === "string" ? access : access.token;
  if (!accessToken) throw new Error("FCM 액세스 토큰을 발급받지 못했습니다.");
  const send = async (fid: string): Promise<SendResult> => {
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(fcmMessagePayload(fid, title, body, data)),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (response.ok) return { success: true };
    const failure = await response.json().catch(() => ({})) as { error?: { status?: string; details?: Array<{ errorCode?: string }> } };
    const fcmCode = failure.error?.details?.find((detail) => detail.errorCode)?.errorCode;
    if (fcmCode === "UNREGISTERED") return { success: false, errorCode: "messaging/registration-token-not-registered" };
    if (fcmCode === "INVALID_ARGUMENT") return { success: false, errorCode: "messaging/invalid-registration-token" };
    return { success: false, errorCode: failure.error?.status ?? `HTTP_${response.status}`, unknown: response.status === 504 };
  };
  // 한 기기의 실패가 이미 받은 다른 기기까지 실패로 만들면 다시 보낼 때 두 번 간다.
  return Promise.all(tokens.map((fid) => send(fid).catch((error: unknown): SendResult => ({ success: false, errorCode: error instanceof Error ? error.name : "FCM 전송 실패", unknown: !neverArrived(error) }))));
}

// 로그인한 Android 기기 목록을 관리하고 기존 운영 알림을 FCM으로 중복 없이 전달한다.
export class FcmNotifier implements Notifier {
  private readonly sender: FcmSender;

  // 설정·DB와 테스트 가능한 전송 함수를 연결한다.
  constructor(private readonly config: AppConfig, private readonly database: AppDatabase, sender?: FcmSender) {
    this.sender = sender ?? ((tokens, title, body, data) => sendWithFirebase(config, tokens, title, body, data));
  }

  // 현재 사용자에게 FCM 토큰을 귀속시키고 토큰 회전 시 기존 행을 갱신한다.
  registerDevice(userId: number, token: string, label?: string): void {
    const normalizedToken = token.trim();
    if (normalizedToken.length < 20 || normalizedToken.length > 4096) throw new TextError("FCM 등록 정보가 올바르지 않습니다.");
    const normalizedLabel = label?.trim().slice(0, 120) || null;
    this.database.prepare(`
      INSERT INTO push_devices(user_id, platform, token, label, active)
      VALUES (?, 'android', ?, ?, 1)
      ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, label = excluded.label,
        active = 1, updated_at = CURRENT_TIMESTAMP
    `).run(userId, normalizedToken, normalizedLabel);
  }

  // 이 사용자가 이미 등록해 알림을 받고 있는 기기인지 본다.
  isRegistered(userId: number, token: unknown): boolean {
    return typeof token === "string" && this.database.prepare("SELECT 1 FROM push_devices WHERE user_id = ? AND token = ? AND active = 1").get(userId, token.trim()) !== undefined;
  }

  // 현재 사용자에게 속한 지정 토큰을 비활성화한다.
  unregisterDevice(userId: number, token: string): void {
    this.database.prepare("UPDATE push_devices SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND token = ?")
      .run(userId, token.trim());
  }

  // 자격증명 원문 없이 FCM 활성 여부와 등록 기기 수만 반환한다.
  status(): { enabled: boolean; projectConfigured: boolean; registeredDevices: number } {
    const row = this.database.prepare("SELECT COUNT(*) AS count FROM push_devices WHERE active = 1").get() as { count: number };
    return { enabled: this.config.fcm?.enabled === true, projectConfigured: Boolean(this.config.fcm?.projectId), registeredDevices: row.count };
  }

  // 이 번호의 앱을 깨울 수 있는지. 등록이 해제된 기기는 깨우지 않는다(#372).
  canWake(token: string | null): boolean {
    return this.config.fcm?.enabled === true && token !== null && this.database.prepare("SELECT 1 FROM push_devices WHERE token = ? AND active = 1").get(token) !== undefined;
  }

  // 휴대폰 조작을 시키려고 앱을 깨운다. 실패하면 이유를 알린다.
  async wake(token: string): Promise<void> {
    const [result] = await this.sender([token], "", "", { eventType: "phone_wake" });
    if (!result?.success) throw new Error(`휴대폰을 깨우지 못했습니다(${result?.errorCode ?? "응답 없음"}). 사용자에게 휴대폰에서 WAM 앱을 열어 달라고 알리세요.`);
  }

  // 보내는 중인 알림. 같은 일을 이 컴퓨터와 연결된 컴퓨터가 함께 알리면 앞의 것이 끝난 뒤에 남은 기기만 보낸다(#393).
  private readonly sending = new Map<string, Promise<void>>();

  // 같은 번호의 알림을 차례로 보낸다.
  async notify(eventId: string, eventType: string, text: string, presentation?: NotificationPresentation): Promise<void> {
    if (this.config.fcm?.enabled !== true) return;
    const id = presentation?.shared ?? eventId;
    const turn = (this.sending.get(id) ?? Promise.resolve()).catch(() => undefined).then(() => this.deliver(id, eventType, text, presentation));
    this.sending.set(id, turn);
    try { await turn; } finally { if (this.sending.get(id) === turn) this.sending.delete(id); }
  }

  // 전송이 필요한 활성 기기를 500개씩 나눠 보내고 만료된 토큰을 자동 비활성화한다.
  private async deliver(eventId: string, eventType: string, text: string, presentation?: NotificationPresentation): Promise<void> {
    let retryableFailure = false;
    const devices = this.database.prepare(`
      SELECT d.id, d.token FROM push_devices d
      LEFT JOIN fcm_deliveries f ON f.device_id = d.id AND f.event_id = ? AND f.status IN ('sent', 'unknown')
      WHERE d.active = 1 AND f.device_id IS NULL ORDER BY d.id
    `).all(eventId) as PushDeviceRow[];
    for (let offset = 0; offset < devices.length; offset += 500) {
      const batch = devices.slice(offset, offset + 500);
      let results: SendResult[];
      try {
        const push = presentation?.push;
        const data: Record<string, string> = { eventType, eventId };
        if (push?.chatId) data.chatId = String(push.chatId);
        results = await this.sender(batch.map((device) => device.token), push?.title ?? presentation?.title ?? fcmTitle(eventType), push?.body ?? text, data);
      } catch (error) {
        const code = error instanceof Error ? error.name : "FCM 전송 실패";
        for (const device of batch) this.recordDelivery(eventId, eventType, device.id, "failed", code);
        retryableFailure = true;
        continue;
      }
      for (let index = 0; index < batch.length; index += 1) {
        const device = batch[index];
        const result = results[index] ?? { success: false, errorCode: "missing-response" };
        this.recordDelivery(eventId, eventType, device.id, result.success ? "sent" : result.unknown ? "unknown" : "failed", result.errorCode ?? null);
        if (["messaging/registration-token-not-registered", "messaging/invalid-registration-token"].includes(result.errorCode ?? "")) {
          this.database.prepare("UPDATE push_devices SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(device.id);
        } else if (!result.success && !result.unknown) retryableFailure = true;
      }
    }
    // 원격 WAM 집계 커서는 실패 시 움직이지 않는다. 이미 보낸 기기는 delivery 기록으로 중복 전송하지 않는다.
    if (retryableFailure) throw new SendLater("FCM 전송 실패: 나중에 다시 시도합니다.");
  }

  // 기기별 전송 결과를 이벤트 단위로 갱신한다.
  private recordDelivery(eventId: string, eventType: string, deviceId: number, status: "sent" | "failed" | "unknown", errorCode: string | null): void {
    this.database.prepare(`
      INSERT INTO fcm_deliveries(event_id, device_id, event_type, status, attempts, last_error)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(event_id, device_id) DO UPDATE SET status = excluded.status, attempts = attempts + 1,
        last_error = excluded.last_error, updated_at = CURRENT_TIMESTAMP
    `).run(eventId, deviceId, eventType, status, errorCode);
  }
}
