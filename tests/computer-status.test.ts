import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fullestDisk, parseSystemSummary, tightestMemory, type SystemSummary } from "../src/shared/computer-status";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { loadConfig } from "../src/server/core/config";
import { createCapacityReader, hostAvailableMemory, parseMacAvailableMemory } from "../src/server/core/server-capacity";
import { errorBody } from "../src/server/core/text-error";
import { createComputerRouter } from "../src/server/routes/computer-routes";
import { ComputerAlertService } from "../src/server/services/computer-alerts";
import { ComputerStatusService } from "../src/server/services/computer-status";
import { meaningfulDisks, readSystemSummary, runsInContainer } from "../src/server/services/system-summary";
import { agoLabel } from "../src/client/lib/format";

const GIB = 1024 ** 3;
const summary = (extra: Partial<SystemSummary> = {}): SystemSummary => ({
  measuredAt: "2026-12-28T00:00:00.000Z", version: "1.0.0", platform: "linux", container: false, uptimeSeconds: 90_000,
  cpu: { percent: 12, cores: 4, scope: "computer" }, memory: { total: 16 * GIB, available: 6 * GIB, scope: "computer" },
  disks: [{ mount: "/", size: 100 * GIB, used: 60 * GIB, usePercent: 60 }], ...extra,
});
const reply = (status: number, body: unknown) => ({ status, body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)), contentType: "application/json" });

let folder: string;
let database: AppDatabase;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-computers-"));
  database = openDatabase({ ...loadConfig(), dataDir: folder, databasePath: path.join(folder, "test.sqlite") } as ReturnType<typeof loadConfig>);
});
afterEach(() => { database.close(); fs.rmSync(folder, { recursive: true, force: true }); });

// 연결된 컴퓨터 목록과 컴퓨터별 응답을 흉내 낸다. 동시에 몇 대에 묻는지도 센다.
function world(names: string[], answer: (id: string) => Promise<ReturnType<typeof reply>>) {
  const state = { names, active: 0, peak: 0, calls: [] as Array<[string, string, number | undefined]> };
  for (const name of names) {
    database.prepare("INSERT INTO credential_vault_entries(id, owner_type, owner_id, purpose, secret_name, encrypted_value, nonce, auth_tag) VALUES (?, 'system', ?, 'federation', 'token', 'x', 'x', 'x')").run(`key-${name}`, name);
    database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id) VALUES (?, ?, 'http://192.0.2.1', ?)").run(name, name, `key-${name}`);
  }
  const federation = {
    list: () => state.names.map((name) => ({ id: name, name })) as never,
    request: async (id: string, route: string, _method?: string, _body?: unknown, timeout?: number) => {
      state.calls.push([id, route, timeout]);
      state.peak = Math.max(state.peak, ++state.active);
      try { await new Promise((resolve) => setTimeout(resolve, 5)); return await answer(id); } finally { state.active -= 1; }
    },
  };
  return { state, federation };
}

describe("전체 컴퓨터 현황 수집 (#271)", () => {
  it("두 대씩 5초 제한으로 묻고, 응답에 따라 상태를 나눈다", async () => {
    const { state, federation } = world(["a", "b", "c", "d", "e", "f"], async (id) => {
      if (id === "a") return reply(200, summary());
      if (id === "b") return reply(404, { error: "없음" });
      if (id === "c") return reply(200, "<!doctype html>");
      if (id === "d") return reply(401, {});
      if (id === "e") return reply(503, {});
      throw new Error("연결 실패");
    });
    const service = new ComputerStatusService(database, federation, () => summary({ version: "local" }));
    expect(service.list().map((item) => item.state)).toEqual(["online", ...Array(6).fill("checking")]);
    await service.refresh();
    expect(service.list().map((item) => [item.id, item.state, item.mode, !!item.summary, !!item.lastResponseAt])).toEqual([
      ["local", "online", "always", true, true], ["a", "online", "sometimes", true, true], ["b", "outdated", "sometimes", false, true],
      ["c", "outdated", "sometimes", false, true], ["d", "denied", "sometimes", false, true], ["e", "offline", "sometimes", false, false], ["f", "offline", "sometimes", false, false],
    ]);
    expect(state.peak).toBe(2);
    expect(state.calls).toHaveLength(6);
    expect(state.calls.every(([, route, timeout]) => route === "/system/summary" && timeout === 5_000)).toBe(true);
  });

  it("꺼진 뒤에도 마지막 응답 시각을 기억하고, 다시 시작해도 남는다", async () => {
    let online = true;
    let time = Date.parse("2026-12-28T00:00:00Z");
    const { federation } = world(["a"], async () => { if (!online) throw new Error("꺼짐"); return reply(200, summary()); });
    const service = new ComputerStatusService(database, federation, () => null, () => time);
    await service.refresh();
    online = false; time += 600_000;
    await service.refresh();
    expect(service.list()[1]).toMatchObject({ state: "offline", summary: null, lastResponseAt: "2026-12-28T00:00:00.000Z", checkedAt: "2026-12-28T00:10:00.000Z" });
    const restarted = new ComputerStatusService(database, federation, () => null, () => time);
    expect(restarted.list()[1]).toMatchObject({ state: "checking", lastResponseAt: "2026-12-28T00:00:00.000Z" });
  });

  it("묻는 중에 다시 부르면 같은 결과를 기다리고, 지운 컴퓨터의 기록은 남지 않는다", async () => {
    const { state, federation } = world(["a", "b"], async (id) => {
      if (id === "b") { state.names = ["a"]; database.prepare("DELETE FROM federation_nodes WHERE id = 'b'").run(); }
      return reply(200, summary());
    });
    const service = new ComputerStatusService(database, federation, () => null);
    await Promise.all([service.refresh(), service.refresh()]);
    expect(state.calls).toHaveLength(2);
    expect(service.list().map((item) => item.id)).toEqual(["local", "a"]);
    expect(database.prepare("SELECT computer_id FROM computer_watch").all()).toEqual([{ computer_id: "a" }]);
  });

  it("라우트로 요약과 현황을 주고, 상시·수시를 바꾸면 기억한다", async () => {
    database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
    const { federation } = world(["a"], async () => reply(200, summary()));
    let local: SystemSummary | null = null;
    let role = "admin";
    const service = new ComputerStatusService(database, federation, () => local);
    const app = express();
    app.use(express.json());
    app.use((request: any, _response, next) => { request.authUser = { id: 1, username: "admin", role }; request.authSession = { temporary: false }; next(); });
    app.use("/api", createComputerRouter(database, service, new ComputerAlertService(database, { notify: async () => undefined }), () => local, () => true, {} as never, {} as never, { status: () => ({ configured: false, host: null, lastSuccessAt: null, error: null }) } as never));
    app.use((error: any, _request: any, response: any, _next: any) => response.status(error.statusCode ?? 400).json(errorBody(error)));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${route}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    try {
      expect((await call("GET", "/system/summary")).status).toBe(503);
      local = summary();
      expect(parseSystemSummary((await call("GET", "/system/summary")).body)).toEqual(local);
      expect((await call("POST", "/federation/computers/refresh")).body.computers[1]).toMatchObject({ id: "a", state: "online" });
      expect((await call("PUT", "/federation/computers/a", { mode: "always" })).body.computers[1].mode).toBe("always");
      expect(new ComputerStatusService(database, federation, () => null).list()[1].mode).toBe("always");
      expect(await call("PUT", "/federation/computers/a", { mode: "x" })).toMatchObject({ status: 400, body: { errorText: { text: "상시와 수시 중에서 골라 주세요." } } });
      expect((await call("PUT", "/federation/computers/none", { mode: "always" })).status).toBe(404);
      role = "user";
      expect((await call("GET", "/federation/computers")).status).toBe(403);
      expect((await call("PUT", "/federation/computers/a", { mode: "sometimes" })).status).toBe(403);
    } finally { server.closeAllConnections(); server.close(); }
  });
});

describe("컴퓨터 요약 값 (#271)", () => {
  it("컨테이너에서 같은 디스크의 중복 연결을 하나로 보고 읽기 전용 이미지는 뺀다", () => {
    const same = { size: 500, used: 300, use: 66, available: 160 };
    expect(meaningfulDisks([
      { fs: "/dev/nvme0n1p2", type: "ext4", mount: "/usr/sbin/docker-init", ...same },
      { fs: "overlay", type: "overlay", mount: "/", rw: false, ...same },
      { fs: "/dev/sdb1", type: "ext4", mount: "/data", size: 900, used: 100, use: 11, available: 800 },
      { fs: "/dev/loop3", type: "squashfs", mount: "/snap/core/1", size: 60, used: 60, use: 100, available: 0 },
      { fs: "tmpfs", type: "tmpfs", mount: "/run", size: 10, used: 9, use: 90, available: 1 },
    ]).map((disk) => disk.mount)).toEqual(["/", "/data"]);
  });

  it("맥은 실제 파일이 있는 볼륨만 /로 보이고, 외장 디스크는 남기고 설치 파일은 뺀다", () => {
    const row = (mount: string, use: number, rw = true, fs = mount) => ({ fs, type: "APFS", mount, size: 1000, used: use * 10, use, available: 1000 - use * 10, rw });
    expect(meaningfulDisks([row("/", 5, false), row("/System/Volumes/Data", 91), row("/System/Volumes/VM", 1), row("/Volumes/Backup", 40), row("/Volumes/Installer", 100, false),
      row("/private/tmp/dmg", 100, false), row("/private/var/run/com.apple.security.cryptexd/mnt/SimulatorRuntime", 97), row("/Library/Developer/CoreSimulator/Volumes/iOS", 97), row("/System/Developer", 30)]))
      .toEqual([{ mount: "/", size: 1000, used: 910, usePercent: 91 }, { mount: "/Volumes/Backup", size: 1000, used: 400, usePercent: 40 }]);
  });

  it("윈도우 드라이브와 크기가 같은 서로 다른 디스크는 모두 보인다", () => {
    const row = (mount: string) => ({ fs: mount, type: "NTFS", mount, size: 1000, used: 10, use: 1, available: 990, rw: true });
    expect(meaningfulDisks([row("D:"), row("C:")]).map((disk) => disk.mount)).toEqual(["C:", "D:"]);
  });

  it("옛 버전의 맥이 보낸 설치 파일과 시뮬레이터도 디스크로 치지 않는다 (#344)", () => {
    const disk = (mount: string, usePercent: number) => ({ mount, size: 100, used: usePercent, usePercent });
    const sent = { measuredAt: "2026-12-29T00:00:00.000Z", version: "1.0.0-preview.72", platform: "darwin", container: false, uptimeSeconds: 1, cpu: { percent: 1, cores: 10, scope: "computer" }, memory: { total: 10, available: 5, scope: "computer" }, disks: [disk("/", 39), disk("/private/tmp/dmg", 100), disk("/System/Developer", 30), disk("/Volumes/Backup", 40)] };
    expect(parseSystemSummary(sent)!.disks.map((item) => item.mount)).toEqual(["/", "/Volumes/Backup"]);
    expect(parseSystemSummary({ ...sent, platform: "linux" })!.disks).toHaveLength(4);
  });

  it("컨테이너에 한도가 있어도 컴퓨터 전체를 보이고, 할당된 몫은 따로 준다 (#344)", () => {
    const metrics = { snapshot: () => ({ latest: { timestamp: "2026-12-28T00:00:00.000Z", cpuPercent: 40, memory: { total: 64 * GIB, available: 30 * GIB }, uptimeSeconds: 10 } as never, recent: [] }), disks: () => [] };
    const files: Record<string, string> = { "/sys/fs/cgroup/cpu.max": "200000 100000", "/sys/fs/cgroup/memory.max": String(8 * GIB), "/sys/fs/cgroup/memory.current": String(6 * GIB), "/sys/fs/cgroup/cpu.stat": "usage_usec 0", "/proc/meminfo": `MemAvailable: ${30 * 1024 * 1024} kB` };
    let at = 0;
    const reader = createCapacityReader({ readFile: (file) => files[file] ?? null, hostCores: () => 16, hostAvailableMemory: () => 30 * GIB, loadAverage: () => 1, now: () => at });
    expect(readSystemSummary(metrics, reader(), "1.0.0", true, 16)!.limit).toEqual({ cores: 2, cpuPercent: null, memoryTotal: 8 * GIB, memoryAvailable: 2 * GIB });
    at = 10_000; files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 10000000";
    const limited = readSystemSummary(metrics, reader(), "1.0.0", true, 16)!;
    expect(limited).toMatchObject({ container: true, cpu: { percent: 40, cores: 16, scope: "computer" }, memory: { total: 64 * GIB, available: 30 * GIB, scope: "computer" }, limit: { cores: 2, cpuPercent: 50 } });
    expect(parseSystemSummary(limited)!.limit).toEqual(limited.limit);
    // 컴퓨터에 여유가 있어도 컨테이너의 몫이 모자라면 그 값으로 알린다.
    expect(tightestMemory(limited)).toEqual({ total: 8 * GIB, available: 2 * GIB });
    // 이 시험을 도커 한도 안에서 돌려도 컴퓨터 전체의 코어 수를 준다.
    expect(readSystemSummary(metrics, reader(), "1.0.0", true)!.cpu.cores).toBe(os.cpus().length);
    const plain = createCapacityReader({ readFile: () => null, hostCores: () => 16, hostAvailableMemory: () => 30 * GIB, loadAverage: () => 1, now: () => 0 });
    expect(readSystemSummary(metrics, plain(), "1.0.0", false, 16)).toMatchObject({ cpu: { percent: 40, cores: 16, scope: "computer" }, memory: { total: 64 * GIB, available: 30 * GIB, scope: "computer" } });
    expect(readSystemSummary({ snapshot: () => ({ latest: null, recent: [] }), disks: () => [] }, plain(), "1")).toBeNull();
    expect(runsInContainer("linux", (file) => file === "/.dockerenv")).toBe(true);
    expect(runsInContainer("darwin", () => true)).toBe(false);
  });

  it("맥에서는 비울 수 있는 캐시를 남은 메모리로 센다 (#322)", () => {
    const output = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                4123.
Pages active:                            391204.
Pages inactive:                          380112.
Pages speculative:                         9120.
Pages wired down:                        131072.
Pages purgeable:                          16384.
"Translation faults":                 912345678.
File-backed pages:                       360000.
Anonymous pages:                         409600.
Pages occupied by compressor:             65536.
`;
    // 빈 페이지는 64MB뿐이어도 앱(6.25-0.25)·고정(2)·압축(1)을 뺀 7GB를 쓸 수 있다.
    expect(parseMacAvailableMemory(output, 16 * GIB)).toBe(7 * GIB);
    expect(parseMacAvailableMemory("", 16 * GIB)).toBeNull();
    expect(hostAvailableMemory()).toBeGreaterThan(0);
  });

  it("다른 컴퓨터가 보낸 이상한 값은 받지 않거나 범위 안으로 맞춘다", () => {
    for (const bad of [null, "x", [], {}, summary({ measuredAt: "어제" }), summary({ disks: null as never }), summary({ cpu: { percent: -1, cores: 1, scope: "computer" } }), summary({ memory: { total: Number.NaN, available: 0, scope: "computer" } })]) expect(parseSystemSummary(bad)).toBeNull();
    const parsed = parseSystemSummary({ ...summary(), extra: "버림", version: "v".repeat(500), disks: [...Array(100).fill({ mount: "m".repeat(900), size: 1, used: 1, usePercent: 300 }), null] })!;
    expect(parsed).not.toHaveProperty("extra");
    expect([parsed.version.length, parsed.disks.length, parsed.disks[0].mount.length, parsed.disks[0].usePercent]).toEqual([60, 64, 200, 100]);
    expect(fullestDisk([{ mount: "a", size: 1, used: 1, usePercent: 3 }, { mount: "b", size: 1, used: 1, usePercent: 9 }])?.mount).toBe("b");
    expect(fullestDisk([])).toBeNull();
  });

  it("마지막 응답을 짧게 적는다", () => {
    const now = new Date("2026-12-28T12:00:00Z");
    expect([agoLabel("2026-12-28T11:59:40Z", now), agoLabel("2026-12-28T11:57:00Z", now), agoLabel("2026-12-28T09:30:00Z", now), agoLabel("2026-12-25T12:00:00Z", now), agoLabel(null, now)]).toEqual(["방금", "3분 전", "2시간 전", "3일 전", null]);
  });
});
