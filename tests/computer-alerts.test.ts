import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diskAlertLevel, type ComputerMode, type ComputerState, type ComputerStatus, type SummaryDisk } from "../src/shared/computer-status";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { errorBody } from "../src/server/core/text-error";
import { createComputerRouter } from "../src/server/routes/computer-routes";
import { ComputerAlertService, durationLabel } from "../src/server/services/computer-alerts";
import { ComputerStatusService } from "../src/server/services/computer-status";
import { NotificationHub, type Notifier } from "../src/server/services/notifier";
import { NtfyNotifier } from "../src/server/services/ntfy";
import { PushEventJournal } from "../src/server/services/push-event-journal";

const GIB = 1024 ** 3;
const disk = (mount: string, usePercent: number): SummaryDisk => ({ mount, size: 100 * GIB, used: usePercent * GIB, usePercent });
let folder: string; let database: AppDatabase; let time: number; let sent: Array<[string, string, string]>; let service: ComputerAlertService;
const channel: Notifier = { notify: async (id, type, _text, presentation) => { if (!sent.some((item) => item[0] === id)) sent.push([id, type, presentation!.title!]); } };
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-alerts-"));
  database = openDatabase({ ...loadConfig(), dataDir: folder, databasePath: path.join(folder, "test.sqlite") } as ReturnType<typeof loadConfig>);
  time = Date.parse("2026-12-28T00:00:00Z"); sent = [];
  service = new ComputerAlertService(database, channel, () => time);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); database.close(); fs.rmSync(folder, { recursive: true, force: true }); });

// 컴퓨터 한 대의 상태를 만든다. free는 남은 메모리 비율이다.
function computer(id: string, state: ComputerState, mode: ComputerMode = "always", disks: SummaryDisk[] = [disk("/", 50)], free = 50): ComputerStatus {
  return { id, name: id === "local" ? "" : id, mode, access: "full", state, checkedAt: null, lastResponseAt: null, summary: state === "online" ? { measuredAt: "", version: "1", platform: "linux", container: false, uptimeSeconds: 1, cpu: { percent: 1, cores: 1, scope: "computer" }, memory: { total: 100 * GIB, available: free * GIB, scope: "computer" }, disks } : null };
}
// 1분마다 한 번씩 차례대로 확인한 것처럼 돌린다.
async function minutes(...steps: ComputerStatus[][]): Promise<string[]> {
  const before = sent.length;
  for (const step of steps) { time += 60_000; await service.evaluate(step); }
  return sent.slice(before).map((item) => item[2]);
}
const times = (count: number, ...step: ComputerStatus[]): ComputerStatus[][] => Array.from({ length: count }, () => step);

describe("컴퓨터 꺼짐 알림 (#272)", () => {
  it("상시 컴퓨터는 세 번 연속 답이 없을 때 한 번, 두 번 연속 답하면 회복을 한 번 알린다", async () => {
    const off = computer("a", "offline"); const on = computer("a", "online");
    expect(await minutes([on], [off], [off], [on], [off], [off])).toEqual([]);
    expect(await minutes([off])).toEqual(["a 응답 없음"]);
    expect(await minutes(...times(20, off), [on], [off], [on])).toEqual([]);
    expect(await minutes([on])).toEqual(["a 다시 응답함"]);
    expect(await minutes(...times(20, on))).toEqual([]);
    expect(service.describe([on])[0].alerts).toMatchObject([{ kind: "offline", level: "danger", closedAt: expect.any(String) }]);
  });

  it("수시 컴퓨터와 옛 버전, 연결 거절, 확인 중은 꺼짐으로 알리지 않는다", async () => {
    expect(await minutes(...times(10, computer("a", "offline", "sometimes"), computer("b", "outdated"), computer("c", "denied"), computer("d", "checking")))).toEqual([]);
    await minutes(...times(3, computer("e", "offline")));
    expect(sent).toHaveLength(1);
    // 수시로 바꾸거나 연결을 지우면 조용히 끝난다.
    expect(await minutes([computer("e", "offline", "sometimes")])).toEqual([]);
    await minutes(...times(3, computer("f", "offline")));
    expect(await minutes([], [])).toEqual([]);
    expect(database.prepare("SELECT COUNT(*) AS count FROM computer_alerts WHERE closed_at IS NULL").get()).toEqual({ count: 0 });
  });

  it("WAM을 다시 시작해도 같은 일을 다시 알리지 않고, 회복은 알린다", async () => {
    await minutes(...times(3, computer("a", "offline")));
    service = new ComputerAlertService(database, channel, () => time);
    expect(await minutes(...times(10, computer("a", "offline")))).toEqual([]);
    expect(await minutes(...times(2, computer("a", "online")))).toEqual(["a 다시 응답함"]);
  });
});

describe("디스크와 메모리 알림 (#272)", () => {
  it("볼륨마다 주의와 위험을 한 번씩 알리고, 85% 아래로 내려가야 풀린다", async () => {
    const at = (percent: number, other = 20) => [computer("a", "online", "sometimes", [disk("/", percent), disk("/data", other)])];
    expect(await minutes(at(89.9), at(90), at(93), at(89), at(91))).toEqual(["a 디스크 90% 사용"]);
    expect(await minutes(at(95), at(94), at(96), at(85))).toEqual(["a 디스크 95% 사용"]);
    expect(await minutes(at(84.9), at(84.9))).toEqual(["a 디스크 여유 회복"]);
    expect(await minutes(at(20, 97), at(91, 97))).toEqual(["a 디스크 97% 사용", "a 디스크 91% 사용"]);
    // 꺼져서 값을 못 받는 동안에는 풀린 것으로 보지 않는다.
    expect(await minutes(...times(5, computer("a", "offline", "sometimes")), at(91, 97))).toEqual([]);
  });

  it("기준을 바꾸거나 끄면 그 볼륨에만 적용되고, 진행 중이던 알림은 조용히 끝난다", async () => {
    const now = [computer("a", "online", "always", [disk("/", 91), disk("/data", 91)])];
    expect(await minutes(now)).toHaveLength(2);
    service.setLimits("a", { disk: { mount: "/", limit: 95 } });
    service.setLimits("a", { disk: { mount: "/data", limit: 0 } });
    expect(await minutes(now, now)).toEqual([]);
    const described = service.describe(now)[0];
    expect(described.limits.disks).toEqual([{ mount: "/", limit: 95 }, { mount: "/data", limit: 0 }]);
    expect(described.alerts.every((alert) => alert.closedAt)).toBe(true);
    service.setLimits("a", { disk: { mount: "/data", limit: 90 } });
    expect(await minutes(now)).toEqual(["a 디스크 91% 사용"]);
    expect([diskAlertLevel(97, 98), diskAlertLevel(98, 98), diskAlertLevel(96, 95), diskAlertLevel(80, 80), diskAlertLevel(100, 0)]).toEqual([null, "danger", "danger", "warn", null]);
  });

  it("뽑은 디스크는 세 번 안 보이면 조용히 끝난다", async () => {
    await minutes([computer("a", "online", "always", [disk("/", 10), disk("/usb", 99)])]);
    const without = [computer("a", "online", "always", [disk("/", 10)])];
    await minutes(without, without);
    expect(service.describe(without)[0].alerts[0].closedAt).toBeNull();
    expect(await minutes(without)).toEqual([]);
    expect(service.describe(without)[0].alerts[0].closedAt).not.toBeNull();
  });

  it("메모리 부족은 10분 이어질 때만 알리고, 잠깐 모자란 것은 넘긴다", async () => {
    const free = (percent: number) => computer("local", "online", "always", undefined, percent);
    expect(await minutes(...times(9, free(5)), [free(11)], ...times(9, free(10)))).toEqual([]);
    expect(await minutes([free(10)])).toEqual(["이 컴퓨터 메모리 부족"]);
    expect(await minutes(...times(5, free(12)), [free(20)], [free(12)], [free(20)])).toEqual([]);
    expect(await minutes([free(20)])).toEqual(["이 컴퓨터 메모리 여유 회복"]);
    service.setLimits("local", { memory: false });
    expect(await minutes(...times(15, free(1)))).toEqual([]);
  });
});

describe("알림 멈추기와 전송 (#272)", () => {
  it("점검하는 동안은 멈추고, 끝난 뒤에도 이상이 남아 있으면 그때 알린다", async () => {
    service.mute("a", 1);
    const off = computer("a", "offline");
    expect(service.describe([off])[0].mutedUntil).toBe("2026-12-28T01:00:00.000Z");
    expect(await minutes(...times(59, off))).toEqual([]);
    expect(await minutes([off])).toEqual(["a 응답 없음"]);
    service.mute("a", 4);
    expect(await minutes(...times(3, computer("a", "online")))).toEqual([]);
    service.mute("a", 0);
    expect(await minutes(...times(3, computer("a", "online")))).toEqual([]);
    expect(service.describe([off])[0].mutedUntil).toBeNull();
  });

  it("인터넷이 끊겨 못 보내면 다음 확인에서 다시 보내고, 보낸 뒤에는 되풀이하지 않는다", async () => {
    const config = { ...loadConfig(), ntfy: { topic: "test", serverUrl: "http://192.0.2.1" } } as ReturnType<typeof loadConfig>;
    let online = false; const posts: any[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: any) => { if (!online) throw new Error("끊김"); posts.push(JSON.parse(init.body)); return new Response("{}"); });
    service = new ComputerAlertService(database, new NotificationHub([new NtfyNotifier(config, database), new PushEventJournal(database)]), () => time);
    const full = [computer("a", "online", "always", [disk("/", 96)])];
    await minutes(full, full);
    expect(posts).toHaveLength(0);
    online = true;
    await minutes(...Array(10).fill(full));
    expect(posts).toMatchObject([{ title: "a 디스크 96% 사용", message: "/: 100.0 GiB 중 96.0 GiB 사용", tags: ["warning"], priority: 4 }]);
    // 메인이 직접 보므로 연결된 컴퓨터는 이 알림을 메인에 넘기지 않는다.
    expect(new PushEventJournal(database).list(0)).toEqual([]);
  });

  it("이력은 끝난 지 30일이 지나면 지운다", async () => {
    await minutes([computer("a", "online", "always", [disk("/", 96)])], [computer("a", "online")]);
    const later = [computer("a", "online")];
    time += 29 * 86_400_000; await minutes(later);
    expect(service.describe(later)[0].alerts).toHaveLength(1);
    time += 86_400_000; await minutes(later);
    expect(service.describe(later)[0].alerts).toHaveLength(0);
    expect([durationLabel(10_000), durationLabel(12 * 60_000), durationLabel(185 * 60_000), durationLabel(120 * 60_000), durationLabel(27 * 3_600_000), durationLabel(48 * 3_600_000)]).toEqual(["1분", "12분", "3시간 5분", "2시간", "1일 3시간", "2일"]);
  });

  it("1분마다의 확인만 세고, 화면에서 누른 새로고침은 세지 않는다", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const checked = vi.fn(async () => undefined);
    const status = new ComputerStatusService(database, { list: () => [], request: async () => { throw new Error(); } } as never, () => null);
    status.start(checked);
    await vi.waitFor(() => expect(checked).toHaveBeenCalledTimes(1));
    for (let index = 0; index < 5; index += 1) await status.refresh();
    expect(checked).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(() => expect(checked).toHaveBeenCalledTimes(2));
    status.stop();
  });

  it("라우트는 정해진 값만 받고 관리자만 바꾼다", async () => {
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    const summary = computer("local", "online").summary;
    const status = new ComputerStatusService(database, { list: () => [], request: async () => { throw new Error(); } } as never, () => summary);
    let role = "admin";
    const app = express();
    app.use(express.json());
    app.use((request: any, _response, next) => { request.authUser = { id: 1, username: "admin", role }; request.authSession = { temporary: false }; next(); });
    app.use("/api", createComputerRouter(database, status, service, () => summary, () => false, {} as never, {} as never, { status: () => ({ configured: false, host: null, lastSuccessAt: null, error: null }) } as never));
    app.use((error: any, _request: any, response: any, _next: any) => response.status(error.statusCode ?? 400).json(errorBody(error)));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const put = async (id: string, body: unknown) => { const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/federation/computers/${id}/alerts`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() as any }; };
    try {
      expect((await put("local", { muteHours: 1 })).body).toMatchObject({ channelReady: false, computers: [{ mutedUntil: "2026-12-28T01:00:00.000Z" }] });
      expect((await put("local", { muteHours: 0 })).body.computers[0].mutedUntil).toBeNull();
      expect((await put("local", { memory: false })).body.computers[0].limits.memory).toBe(false);
      expect((await put("local", { disk: { mount: "/", limit: 95 } })).body.computers[0].limits.disks).toEqual([{ mount: "/", limit: 95 }]);
      for (const bad of [{}, { muteHours: 9999 }, { muteHours: "1" }, { memory: "x" }, { disk: { mount: "/", limit: 1 } }, { disk: { mount: "/none", limit: 95 } }]) expect((await put("local", bad)).status).toBe(400);
      expect((await put("none", { muteHours: 1 })).status).toBe(404);
      role = "user";
      expect((await put("local", { muteHours: 1 })).status).toBe(403);
    } finally { server.closeAllConnections(); server.close(); }
  });
});
