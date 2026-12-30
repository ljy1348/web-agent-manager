import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requiresRecentReauthentication } from "../src/server/core/auth";
import { loadConfig } from "../src/server/core/config";
import { openDatabase, type AppDatabase } from "../src/server/core/database";
import { requiresTrustedNetworkOrMfa } from "../src/server/core/network";
import { errorBody } from "../src/server/core/text-error";
import { createHostServiceRouter } from "../src/server/routes/host-service-routes";
import { HostServicesService } from "../src/server/services/host-services";
import { parseDockerPs, serviceManager, type ServiceEntry, type ToolResult, type ToolRun } from "../src/server/services/host-tools";
import { ancestorsOf, containerIdsFrom, protectContainer, protectService, readOwnPlace, type OwnPlace } from "../src/server/services/restart-guard";

const result = (extra: Partial<ToolResult> = {}): ToolResult => ({ code: 0, stdout: "", stderr: "", missing: false, timedOut: false, ...extra });
const id = (letter: string): string => letter.repeat(64);
const row = (name: string, letter: string, extra: Record<string, string> = {}): string => JSON.stringify({ ID: id(letter), Image: "example/app:1", Labels: "", Names: name, Networks: "bridge", Ports: "", State: "running", Status: "Up 1 hour", ...extra });
const native: OwnPlace = { pids: new Set([500, 40]), groups: ["/system.slice/wam-host.service"], container: false, containerIds: [] };
const inContainer: OwnPlace = { pids: new Set([7]), groups: [], container: true, containerIds: [id("a")] };
const unit = (name: string, extra: Partial<ServiceEntry> = {}): ServiceEntry => ({ kind: "service", name, title: name, state: "running", detail: "", pid: 900, group: `/system.slice/${name}`, dependents: [], ...extra });

describe("재시작 보호 (#277)", () => {
  it("이름이 달라도 WAM이 그 안에서 돌면 막는다", () => {
    expect(protectService(unit("plain.service", { pid: 40, group: "" }), native, false)).toBe("wam");
    expect(protectService(unit("plain.service", { pid: 0, group: "/system.slice/wam-host.service" }), native, false)).toBe("wam");
    // 계정 전체를 띄우는 서비스 안에서 도는 경우
    expect(protectService(unit("session.service", { group: "/user.slice/user-1000.slice/user@1000.service" }), { ...native, pids: new Set([500]), groups: ["/user.slice/user-1000.slice/user@1000.service/app.slice/x.service"] }, false)).toBe("wam");
    // 앞부분만 같은 다른 서비스
    expect(protectService(unit("other.service", { group: "/system.slice/wam-host.serv" }), native, false)).toBeNull();
    expect(protectService(unit("db.service", { dependents: ["wam-host.service"] }), native, false)).toBe("connection");
    const all = parseDockerPs([row("renamed", "a", { Labels: "com.docker.compose.project=home" }), row("side", "b", { Labels: "com.docker.compose.project=home" }), row("shop", "c")].join("\n"));
    const reasons = (own: OwnPlace) => Object.fromEntries(all.map((item) => [item.name, protectContainer(item, all, own, false)]));
    expect(reasons(inContainer)).toEqual({ renamed: "wam", side: "connection", shop: null });
    expect(reasons({ ...inContainer, containerIds: ["aaaaaaaaaaaa"] }).renamed).toBe("wam");
    expect(reasons(native)).toEqual({ renamed: null, side: null, shop: null });
  });

  it("WAM이 어디서 도는지 모르면 막는다", () => {
    const [shop] = parseDockerPs(row("shop", "c"));
    expect(protectContainer(shop, [shop], { ...inContainer, containerIds: [] }, false)).toBe("unsure");
    expect(protectService(unit("shop.service"), { ...native, pids: null }, false)).toBe("unsure");
  });

  it("터널과 컴퓨터에 필요한 서비스를 막고, 프록시는 그 길로 접속했을 때만 막는다", () => {
    const service = (name: string, proxied = false) => protectService(unit(name), native, proxied);
    for (const name of ["web-agent-manager.service", "gui/501/com.example.wam", "myagent.service"]) expect(service(name), name).toBe("wam");
    for (const name of ["cloudflared.service", "tailscaled.service", "wg-quick@wg0.service", "ssh.service", "sshd", "user/ngrok.service", "ZeroTierOneService"]) expect(service(name), name).toBe("connection");
    for (const name of ["docker.service", "NetworkManager.service", "systemd-resolved.service", "user@1000.service", "RpcSs", "com.docker.service"]) expect(service(name), name).toBe("system");
    for (const name of ["postgresql.service", "docker-registry.service", "swamp.service", "gui/501/com.example.api", "Spooler"]) expect(service(name), name).toBeNull();
    expect([service("nginx.service"), service("nginx.service", true)]).toEqual([null, "connection"]);
    const items = parseDockerPs([row("edge", "b", { Image: "nginx:1", Ports: "0.0.0.0:443->443/tcp" }), row("inner", "c", { Image: "nginx:1", Ports: "0.0.0.0:8080->80/tcp" }), row("tunnel", "d", { Image: "cloudflare/cloudflared:latest" }), row("front", "e", { Image: "caddy:2", Networks: "host" })].join("\n"));
    const seen = (proxied: boolean) => Object.fromEntries(items.map((item) => [item.name, protectContainer(item, items, native, proxied)]));
    expect(seen(false)).toEqual({ edge: null, inner: null, tunnel: "connection", front: null });
    expect(seen(true)).toEqual({ edge: "connection", inner: null, tunnel: "connection", front: "connection" });
  });

  it("부모 프로세스와 컨테이너 번호를 읽는다", async () => {
    expect([...ancestorsOf(30, [{ pid: 30, parentPid: 20 }, { pid: 20, parentPid: 1 }, { pid: 1, parentPid: 0 }, { pid: 99, parentPid: 1 }])!]).toEqual([30, 20]);
    expect(ancestorsOf(30, [])).toBeNull();
    expect(containerIdsFrom(`1 2 254:1 /var/lib/docker/containers/${id("a")}/hostname /etc/hostname rw`, "0::/", "my-host")).toEqual([id("a")]);
    expect(containerIdsFrom("", `0::/system.slice/docker-${id("b")}.scope`, "bbbbbbbbbbbb")).toEqual([id("b"), "bbbbbbbbbbbb"]);
    expect(containerIdsFrom("", "0::/", "my-host")).toEqual([]);
    // 이 시험을 돌리는 프로세스 자신도 찾는다.
    expect((await readOwnPlace(false)).pids?.has(process.pid)).toBe(true);
  });
});

let folder: string;
let database: AppDatabase;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "wam-restart-"));
  database = openDatabase({ ...loadConfig(), dataDir: folder, databasePath: path.join(folder, "test.sqlite") } as ReturnType<typeof loadConfig>);
  database.prepare("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run();
});
afterEach(() => { database.close(); fs.rmSync(folder, { recursive: true, force: true }); });

// 재시작 명령의 답을 시험이 정한 때에 준다.
function world(own: OwnPlace = native) {
  const calls: string[] = []; const waiting: Array<(value: ToolResult) => void> = [];
  const state = { pid: () => 77, ps: [row("shop", "c"), row("cloudflared", "d"), row("other", "e")].join("\n") };
  const run: ToolRun = async (file, args) => {
    if (args[0] === "ps") return result({ stdout: state.ps });
    if (args.includes("list-units")) return args.includes("--user") ? result({ code: 1, stderr: "Failed to connect to bus: No medium found" }) : result({ stdout: "backup.service loaded active running Backup\n" });
    if (args.includes("show")) return result({ stdout: `Id=backup.service\nDescription=Backup\nLoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${state.pid()}\nControlGroup=/system.slice/backup.service\n` });
    if (args.includes("list-unit-files")) return result();
    calls.push([file, ...args].join(" "));
    return new Promise((resolve) => waiting.push(resolve));
  };
  const history = { start: () => undefined, stop: () => undefined, clear: () => undefined, list: () => [] };
  const host = new HostServicesService({ database, history, openPorts: async () => [], container: false, run, manager: serviceManager(run, "linux"), own: async () => own, settleMs: 0 });
  host.setEnabled(true);
  const last = async (name: string) => { const seen = await host.overview(); return [...seen.docker.items, ...seen.services.items].find((item) => item.name === name)?.restart?.last ?? null; };
  return { host, calls, waiting, state, last };
}
const UUIDS = Array.from({ length: 9 }, (_, index) => `00000000-0000-4000-8000-00000000000${index}`);
const actions = () => (database.prepare("SELECT action, details FROM audit_logs ORDER BY id").all() as Array<{ action: string; details: string }>).map((item) => [item.action, JSON.parse(item.details).state]);

describe("등록한 대상만 재시작 (#277)", () => {
  it("보기만 허용한 대상은 거절하고, 등록하면 그 번호로 한 번만 실행한다", async () => {
    const { host, calls, waiting, last } = world();
    await expect(host.restart(UUIDS[0], "container", "shop", 1, false)).rejects.toMatchObject({ statusCode: 403 });
    await host.allowRestart("container", "shop", true, false);
    // 두 번 누르기: 같은 번호로 함께, 다른 번호로 함께, 끝난 뒤 같은 번호로 다시.
    await Promise.all([host.restart(UUIDS[0], "container", "shop", 1, false), host.restart(UUIDS[0], "container", "shop", 1, false), host.restart(UUIDS[1], "container", "shop", 1, false)]);
    expect(calls).toEqual([`docker restart ${id("c")}`]);
    expect(await last("shop")).toMatchObject({ id: UUIDS[0], state: "running", finishedAt: null });
    waiting[0](result());
    await expect.poll(async () => (await last("shop"))?.state).toBe("done");
    await host.restart(UUIDS[0], "container", "shop", 1, false);
    expect(calls).toHaveLength(1);
    expect(actions()).toEqual([["host_services.restart", undefined], ["host_services.restart_result", "done"]]);
    // 새로 누른 것은 새로 실행한다.
    await host.restart(UUIDS[2], "container", "shop", 1, false);
    expect(calls).toHaveLength(2);
  });

  it("명령은 성공했어도 곧바로 멈추면 재시작했다고 적지 않는다", async () => {
    const { host, waiting, state, last } = world();
    await host.allowRestart("container", "shop", true, false);
    for (const [index, [now, status, expected]] of ([["exited", "Exited (1) 2 seconds ago", "failed"], ["restarting", "Restarting (1) 1 second ago", "unknown"], ["exited", "Exited (0) 2 seconds ago", "unknown"], ["running", "Up 5 seconds", "done"]] as const).entries()) {
      await host.restart(UUIDS[index], "container", "shop", 1, false);
      const before = state.ps; state.ps = row("shop", "c", { State: now, Status: status }); waiting[index](result());
      await expect.poll(async () => (await last("shop"))?.state).toBe(expected);
      expect((await last("shop"))!.error).toBe(expected === "done" ? "" : status); state.ps = before;
    }
  });

  it("다시 떴어도 그사이 프로세스가 바뀌었으면 재시작했다고 적지 않는다", async () => {
    const { host, waiting, state, last } = world();
    await host.watch("backup.service", true); await host.allowRestart("service", "backup.service", true, false);
    let pid = 100; for (const [index, [next, expected]] of ([[() => pid, "done"], [() => pid += 1, "unknown"]] as Array<[() => number, string]>).entries()) {
      await host.restart(UUIDS[index], "service", "backup.service", 1, false); state.pid = next; waiting[index](result());
      await expect.poll(async () => (await last("backup.service"))?.state).toBe(expected);
    }
    // 명령이 옛 프로세스가 끝나기 전에 돌아와도, 새 프로세스가 뜨면 된 것이다. 끝까지 옛 프로세스면 재시작되지 않은 것이다.
    for (const [index, [replies, expected]] of ([[[5, 6], "done"], [[5, 5], "unknown"]] as Array<[number[], string]>).entries()) {
      state.pid = () => 5; await host.restart(UUIDS[index + 2], "service", "backup.service", 1, false);
      const left = [...replies]; state.pid = () => left.length > 1 ? left.shift()! : left[0]; waiting[index + 2](result());
      await expect.poll(async () => (await last("backup.service"))?.state).toBe(expected);
    }
  });

  it("답이 끊기면 성공이나 실패가 아니라 결과 미확인으로 남긴다", async () => {
    const { host, waiting, last } = world();
    await host.allowRestart("container", "shop", true, false);
    const outcomes: Array<[Partial<ToolResult>, string]> = [
      [{ code: null, timedOut: true }, "unknown"], [{ code: 1, stderr: "error during connect: Post \"http://docker/restart\": EOF" }, "unknown"],
      [{ code: 1, stderr: "Error response from daemon: Cannot restart container shop: port is already allocated" }, "failed"], [{ code: 1, stderr: "permission denied while trying to connect to the Docker daemon socket" }, "denied"],
    ];
    for (const [index, [reply, state]] of outcomes.entries()) {
      await host.restart(UUIDS[index], "container", "shop", 1, false);
      waiting[index](result(reply));
      await expect.poll(async () => (await last("shop"))?.state).toBe(state);
    }
  });

  it("재시작하는 사이 WAM이 다시 켜지면 결과 미확인이 된다", async () => {
    const { host, last } = world();
    await host.allowRestart("container", "shop", true, false);
    await host.restart(UUIDS[0], "container", "shop", 1, false);
    const again = world();
    again.host.start();
    expect(await again.last("shop")).toMatchObject({ id: UUIDS[0], state: "unknown", finishedAt: expect.any(String) });
    expect((await last("shop"))?.state).toBe("unknown");
    again.host.stop();
  });

  it("보호한 대상은 등록하지 못하고, 등록한 뒤에 보호 대상이 되어도 실행하지 않는다", async () => {
    const { host, calls, state } = world();
    await expect(host.allowRestart("container", "cloudflared", true, false)).rejects.toMatchObject({ statusCode: 403 });
    await expect(host.allowRestart("container", "none", true, false)).rejects.toMatchObject({ statusCode: 404 });
    await host.allowRestart("container", "shop", true, false);
    state.ps = row("shop", "c", { Image: "cloudflare/cloudflared:latest" });
    await expect(host.restart(UUIDS[0], "container", "shop", 1, false)).rejects.toMatchObject({ statusCode: 403 });
    expect((await host.overview()).docker.items[0].restart).toMatchObject({ allowed: false, blocked: "connection" });
    state.ps = "";
    await expect(host.restart(UUIDS[0], "container", "shop", 1, false)).rejects.toMatchObject({ statusCode: 404 });
    expect(calls).toEqual([]);
  });

  it("서비스는 볼 서비스로 등록한 것만 고르고, 암호를 묻지 않으며, 목록에서 빼면 재시작 등록도 빠진다", async () => {
    const { host, calls, waiting, last } = world();
    await expect(host.allowRestart("service", "backup.service", true, false)).rejects.toMatchObject({ statusCode: 404 });
    await host.watch("backup.service", true);
    await host.allowRestart("service", "backup.service", true, false);
    await host.restart(UUIDS[0], "service", "backup.service", 1, false);
    expect(calls).toEqual(["systemctl --no-ask-password restart -- backup.service"]);
    waiting[0](result({ code: 1, stderr: "Failed to restart backup.service: Interactive authentication required." }));
    await expect.poll(async () => (await last("backup.service"))?.state).toBe("denied");
    // 화면에는 판단에만 쓰는 값을 보내지 않는다.
    expect(Object.keys((await host.overview()).services.items[0]).sort()).toEqual(["detail", "kind", "name", "restart", "state", "title"]);
    await host.watch("backup.service", false); await host.watch("backup.service", true);
    await expect(host.restart(UUIDS[1], "service", "backup.service", 1, false)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("맥과 윈도우의 재시작 명령도 이름을 명령 글에 섞지 않는다", async () => {
    const seen: Array<[string, string[], Record<string, string> | undefined]> = [];
    const answer = (reply: Partial<ToolResult>): ToolRun => async (file, args, options) => { seen.push([file, args, options?.env]); return result(reply); };
    expect(await serviceManager(answer({}), "darwin", 501)!.restart(unit("gui/501/com.example.api"))).toEqual({ state: "done", error: "" });
    expect(seen[0].slice(0, 2)).toEqual(["/bin/launchctl", ["kickstart", "-k", "gui/501/com.example.api"]]);
    expect((await serviceManager(answer({ code: 5, stderr: "열 수 없습니다" }), "win32")!.restart(unit("a'; b"))).state).toBe("denied");
    expect(seen[1][1].join(" ")).not.toContain("a'; b");
    expect(seen[1][2]).toEqual({ WAM_SERVICE_NAME: "a'; b" });
    expect((await serviceManager(answer({}), "win32")!.restart(unit("*"))).state).toBe("failed");
    expect(seen).toHaveLength(2);
  });

  it("최근 본인 확인과, 외부망에서는 2단계 인증을 요구하고, 프록시를 거쳐 왔으면 프록시를 막는다", async () => {
    const { host, calls, state } = world();
    state.ps = [row("shop", "c"), row("edge", "b", { Image: "nginx:1", Ports: "0.0.0.0:443->443/tcp" })].join("\n");
    const who: Record<string, unknown> = { trustedNetwork: true, recentReauth: true, mfa: undefined };
    const app = express();
    app.use(express.json());
    app.use((request: any, _response, next) => { request.authUser = { id: 1, username: "admin", role: "admin", access_scope: "standard" }; request.authSession = { temporary: false }; Object.assign(request, who); next(); });
    app.use("/api", createHostServiceRouter(database, host));
    app.use((error: any, _request: any, response: any, _next: any) => response.status(error.statusCode ?? 400).json(errorBody(error)));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const call = async (method: string, route: string, body: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/system/services${route}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    const target = { kind: "container", name: "shop" };
    try {
      for (const [method, route, body] of [["PUT", "/restart-targets", { ...target, allowed: true }], ["POST", "/restart", { ...target, id: UUIDS[0] }]] as const) {
        expect([requiresRecentReauthentication(method, `/system/services${route}`), requiresTrustedNetworkOrMfa(method, `/system/services${route}`)]).toEqual([true, true]);
        Object.assign(who, { recentReauth: false });
        expect(await call(method, route, body)).toMatchObject({ status: 403, body: { reauthRequired: true } });
        Object.assign(who, { recentReauth: true, trustedNetwork: false });
        expect(await call(method, route, body)).toMatchObject({ status: 403, body: { mfaUnlocks: true } });
        Object.assign(who, { mfa: "enabled" });
        expect(await call(method, route, body)).toMatchObject({ status: 403, body: { reauthRequired: true } });
        Object.assign(who, { mfa: "verified" });
        expect((await call(method, route, body)).status).toBe(method === "PUT" ? 200 : 202);
        Object.assign(who, { trustedNetwork: true, mfa: undefined });
      }
      expect(calls).toHaveLength(1);
      expect((await call("POST", "/restart", { ...target, id: "x" })).status).toBe(400);
      const edge = { kind: "container", name: "edge", allowed: true };
      expect((await call("PUT", "/restart-targets", edge, { "x-forwarded-for": "203.0.113.9" })).body.error).toContain("접속하는 데 쓰는 것");
      expect((await call("PUT", "/restart-targets", edge)).status).toBe(200);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });
});
