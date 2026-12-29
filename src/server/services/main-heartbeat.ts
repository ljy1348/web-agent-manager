import type { LocalizedText } from "../../shared/i18n";
import type { HeartbeatStatus } from "../../shared/computer-status";
import type { AppDatabase } from "../core/database";
import { createLogger } from "../core/logger";
import { TextError } from "../core/text-error";
import type { CredentialVault } from "./credential-vault";
import { createSecureWebhookTransport, type WebhookTransport } from "./webhook";

const log = createLogger("heartbeat");
const BEAT_MS = 60_000;
const TIMEOUT_MS = 10_000;

// 보내지 못한 이유를 사용자가 고칠 수 있는 말로 바꾼다. 주소는 비밀이라 넣지 않는다.
function failure(error: unknown): TextError {
  const message = error instanceof Error ? error.message : "";
  if (message === "unknown_check") return new TextError("감시 서비스에 없는 주소입니다. 주소를 다시 복사해 주세요.");
  if (message === "non_public_address" || /공개 네트워크/.test(message)) return new TextError("인터넷에 공개된 주소만 쓸 수 있습니다.");
  if (/^http_status_4/.test(message)) return new TextError("감시 서비스가 주소를 거절했습니다. 주소를 다시 복사해 주세요.");
  if (/^http_status_/.test(message)) return new TextError("감시 서비스에 문제가 있습니다. 잠시 뒤 다시 시도합니다.");
  return new TextError("감시 서비스에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.");
}

// 이 WAM이 살아 있다는 신호를 외부 감시 서비스에 매분 보낸다(#274). 신호가 끊기면 그 서비스가 알린다.
export class MainHeartbeat {
  private timer?: NodeJS.Timeout;
  // 보관함에서 매분 꺼내면 사용 기록이 쌓이므로 켜져 있는 동안 메모리에 둔다.
  // 저장할 때마다 새로 만들어, 보내는 사이 설정이 바뀌었는지 이것으로 안다. 같은 주소를 다시 저장해도 다른 설정이다.
  private target: { url: string } | null = null;
  private lastSuccessAt: string | null = null;
  private error: LocalizedText | null = null;
  private sending = false;
  // 바꾸거나 지우라고 한 횟수. 확인하는 사이 다른 요청이 있었으면 앞선 저장을 버린다.
  private changes = 0;

  constructor(private readonly database: AppDatabase, private readonly vault: CredentialVault, private readonly transport: WebhookTransport = createSecureWebhookTransport()) {}

  status(): HeartbeatStatus {
    const row = this.row();
    return { configured: Boolean(row), host: row?.host ?? null, lastSuccessAt: this.lastSuccessAt, error: this.error };
  }

  async start(): Promise<void> {
    const row = this.row();
    if (!row) return;
    try { await this.vault.withSecret(row.url_vault_id, "heartbeat", async (url) => { this.target = { url }; }); }
    catch { this.error = new TextError("저장한 주소를 읽지 못했습니다. 주소를 다시 넣어 주세요.").localized; log.warn("외부 감시 주소를 읽지 못했습니다"); return; }
    this.schedule();
    await this.beat();
  }

  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  // 먼저 신호를 보내 보고, 받아들여진 주소만 저장한다.
  async configure(input: unknown): Promise<HeartbeatStatus> {
    const text = typeof input === "string" ? input.trim() : "";
    let host = "";
    try { const url = new URL(text); if (url.protocol !== "https:") throw new Error(); host = url.hostname; } catch { throw new TextError("https로 시작하는 주소를 넣어 주세요."); }
    const change = ++this.changes;
    try { await this.send(text); } catch (error) { throw failure(error); }
    if (change !== this.changes) throw new TextError("확인하는 사이 감시 주소가 바뀌어 저장하지 않았습니다. 지금 설정을 확인해 주세요.", {}, 409);
    this.database.transaction(() => {
      const id = this.vault.put("system", "heartbeat", "monitoring", "url", text);
      this.database.prepare("INSERT INTO heartbeat_settings(id, url_vault_id, host) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET url_vault_id = excluded.url_vault_id, host = excluded.host, updated_at = CURRENT_TIMESTAMP").run(id, host);
    })();
    this.target = { url: text }; this.error = null; this.lastSuccessAt = new Date().toISOString();
    this.schedule();
    return this.status();
  }

  remove(): HeartbeatStatus {
    this.changes += 1;
    this.stop();
    const row = this.row();
    if (row) this.database.transaction(() => { this.database.prepare("DELETE FROM heartbeat_settings WHERE id = 1").run(); this.vault.remove(row.url_vault_id); })();
    this.target = null; this.error = null; this.lastSuccessAt = null;
    return this.status();
  }

  private schedule(): void {
    this.stop();
    this.timer = setInterval(() => { void this.beat(); }, BEAT_MS);
    this.timer.unref();
  }

  // 신호 한 번. 실패해도 멈추지 않고 다음 분에 다시 보내며, 처음 실패했을 때와 나아졌을 때만 기록한다.
  async beat(): Promise<void> {
    const { target } = this;
    if (!target || this.sending) return;
    this.sending = true;
    let error: LocalizedText | null = null;
    try { await this.send(target.url); } catch (caught) { error = failure(caught).localized; } finally { this.sending = false; }
    // 보내는 사이에 주소를 바꾸거나 지웠으면 옛 결과를 남기지 않는다.
    if (target !== this.target) return;
    if (error && !this.error) log.warn("외부 감시에 신호를 보내지 못했습니다", { reason: error.text });
    if (!error && this.error) log.info("외부 감시에 다시 신호를 보냅니다");
    this.error = error;
    if (!error) this.lastSuccessAt = new Date().toISOString();
  }

  private async send(url: string): Promise<void> {
    const { text } = await this.transport.send({ url, method: "GET", headers: { "user-agent": "web-agent-manager-heartbeat/1" }, body: "", signal: AbortSignal.timeout(TIMEOUT_MS) });
    // Healthchecks.io는 없는 주소에도 200과 함께 이렇게 답한다.
    if (/not found/i.test(text ?? "")) throw new Error("unknown_check");
  }

  private row(): { url_vault_id: string; host: string } | undefined {
    return this.database.prepare("SELECT url_vault_id, host FROM heartbeat_settings WHERE id = 1").get() as { url_vault_id: string; host: string } | undefined;
  }
}
