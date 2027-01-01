import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { CredentialVault } from "../src/server/services/credential-vault";
import { FcmNotifier } from "../src/server/services/fcm";
import { NotificationHub, type Notifier } from "../src/server/services/notifier";
import { NtfyNotifier } from "../src/server/services/ntfy";
import { PushEventJournal } from "../src/server/services/push-event-journal";
import { SlackNotifier } from "../src/server/services/slack";
import { WebhookNotifier } from "../src/server/services/webhook";

vi.mock("google-auth-library", () => ({ GoogleAuth: class { getProjectId = async () => "p"; getClient = async () => ({ getAccessToken: async () => "t" }); } }));

const MINUTE = 60_000;
const closers: Array<() => void> = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); while (closers.length) closers.pop()!(); });

function createDatabase(): { database: AppDatabase; config: ReturnType<typeof loadConfig> } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wam-retry-"));
  process.env.WEB_AGENT_MANAGER_DATA_DIR = dataDir;
  const config = loadConfig(); const database = openDatabase(config);
  closers.push(() => { database.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { database, config };
}

const answer = (status: number, body: unknown = {}): Response => new Response(JSON.stringify(body), { status });
const refused = (): Error => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" }) });
const late = (): Error => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

// 보낼 때마다 정해 둔 답을 차례로 주고, 마지막 답은 되풀이한다.
function replies(...list: Array<number | Error>) {
  const times: number[] = []; const startedAt = Date.now();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const next = list[Math.min(times.length, list.length - 1)]; times.push(Math.round((Date.now() - startedAt) / 1_000));
    if (next instanceof Error) throw next;
    return answer(next, { ok: next === 200 });
  });
  return times;
}

// ntfy, Slack, webhook을 하나씩 켠다.
function channel(name: string): { notifier: Notifier; status: () => unknown } {
  const { database, config } = createDatabase();
  if (name === "ntfy") { const ntfy = new NtfyNotifier(config, database); ntfy.updateSettings("topic", "https://ntfy.sh"); return { notifier: ntfy, status: () => database.prepare("SELECT status FROM ntfy_deliveries").pluck().get() }; }
  if (name === "slack") { config.slack = { botToken: "xoxb-test", channelId: "C1" } as never; return { notifier: new SlackNotifier(config, database), status: () => database.prepare("SELECT status FROM notification_deliveries").pluck().get() }; }
  const webhook = new WebhookNotifier(database, new CredentialVault(database, config.dataDir), { send: async () => ({ statusCode: (await fetch("x")).status }) });
  webhook.updateSettings("https://hooks.example.com/x", "0123456789abcdef0123456789abcdef", true);
  return { notifier: webhook, status: () => database.prepare("SELECT status FROM webhook_deliveries").pluck().get() };
}

describe("실패한 알림 다시 보내기 (#432)", () => {
  it.each(["ntfy", "slack", "webhook"])("%s: 간격을 늘려 가며 다시 보내고, 성공하면 그만둔다", async (name) => {
    vi.useFakeTimers(); const times = replies(503, refused(), 200); const { notifier, status } = channel(name);
    await new NotificationHub([notifier]).notify("e", "task_completed", "끝");
    expect(times).toEqual([0]); expect(status()).toBe("failed");
    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(times).toEqual([0, 30, 150]); expect(status()).toBe("sent");
  });

  it.each(["ntfy", "slack", "webhook"])("%s: 계속 실패하면 정한 횟수에서 멈추고, 받았을지 모르거나 설정이 틀린 실패는 다시 보내지 않는다", async (name) => {
    vi.useFakeTimers();
    for (const [failure, count] of [[503, 5], [late(), 1], [504, 1], [403, 1]] as const) {
      const times = replies(failure); await new NotificationHub([channel(name).notifier]).notify("e", "task_completed", "끝");
      await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
      expect(times.length, String(failure)).toBe(count); vi.restoreAllMocks();
    }
  });

  it("실패한 채널을 기다리지 않고 다른 채널에는 한 번만 보낸다", async () => {
    vi.useFakeTimers(); replies(503); const other = vi.fn(async () => undefined);
    await new NotificationHub([channel("ntfy").notifier, { notify: other }]).notify("e", "task_completed", "끝");
    expect(other).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120 * MINUTE); expect(other).toHaveBeenCalledTimes(1);
  });

  it("앱 푸시는 받지 못한 것이 분명한 기기에만 다시 보낸다", async () => {
    const { database, config } = createDatabase(); config.fcm = { enabled: true, projectId: "p" } as never;
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')");
    const fcm = new FcmNotifier(config, database);
    for (const name of ["received", "offline", "unsure"]) fcm.registerDevice(1, `${name}-0123456789abcdefghij`);
    vi.useFakeTimers(); const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const name = (JSON.parse(String(init!.body)).message.fid as string).split("-")[0]; sent.push(name);
      if (name === "unsure") throw late();
      if (name === "offline" && sent.filter((item) => item === name).length < 3) throw refused();
      return answer(200);
    });
    await new NotificationHub([fcm]).notify("e", "task_completed", "끝");
    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(sent).toEqual(["received", "offline", "unsure", "offline", "offline"]);
    expect(database.prepare("SELECT status FROM fcm_deliveries ORDER BY device_id").pluck().all()).toEqual(["sent", "sent", "unknown"]);
  });

  it("연결된 컴퓨터의 알림을 메인이 늦게 가져가면 이미 답한 요청은 빼고 준다", async () => {
    const journal = new PushEventJournal(createDatabase().database); let open = true;
    await journal.notify("approval:a", "approval_requested", "권한", { stillNeeded: () => open }); await journal.notify("b", "task_completed", "끝");
    expect(journal.list(0).map((event) => event.event_type)).toEqual(["approval_requested", "task_completed"]);
    open = false; expect(journal.list(0).map((event) => event.event_type)).toEqual(["task_completed"]);
  });
});
