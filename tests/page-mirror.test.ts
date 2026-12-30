import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createWebSession } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { assetType, MirrorAssets } from "../src/server/services/page-mirror";
import { RealtimeHub } from "../src/server/services/realtime";
import { parseBrowserInput } from "../src/shared/browser";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.useRealTimers(); for (const item of cleanup.splice(0).reverse()) await item(); });

describe("페이지를 직접 그리기 (#376)", () => {
  it("그림과 글꼴만 내주고, 사이트가 그림이라고 한 HTML은 내주지 않는다", () => {
    const type = (text: string): string | null => assetType(Buffer.from(text, "latin1"));
    expect(["\x89PNG\r\n", "\xff\xd8\xff\xe0", "GIF89a", "RIFF\0\0\0\0WEBPVP8", "\0\0\0\x20ftypavif", "wOF2\0", "wOFF\0", "OTTO", "\0\x01\0\0\0"].map(type)).toEqual(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "font/woff2", "font/woff", "font/otf", "font/ttf"]);
    expect(type('<?xml version="1.0"?>\n<!-- 그림 -->\n<svg xmlns="http://www.w3.org/2000/svg"/>')).toBe("image/svg+xml"); expect(type("  <svg>")).toBe("image/svg+xml");
    for (const text of ["<!doctype html><svg>", "<html><svg></svg></html>", "<script>alert(1)</script>", "{}", "", "body{background:url(a)}", "\0\0\0\x20ftypisom"]) expect(type(text), text).toBeNull();
  });

  it("자원의 이름은 같은 주소에 늘 같고, 만들어 준 것만 찾을 수 있다", () => {
    const assets = new MirrorAssets(); const name = assets.name("https://a.example/x.png?token=1");
    expect(name).toMatch(/^[\w-]{27}$/); expect(assets.name("https://a.example/x.png?token=1")).toBe(name); expect(assets.url(name)).toBe("https://a.example/x.png?token=1");
    // 주소를 알아도 다른 브라우저의 이름은 만들 수 없다.
    expect(assets.url(new MirrorAssets().name("https://a.example/x.png?token=1"))).toBeUndefined(); expect(assets.url("https://a.example/x.png?token=1")).toBeUndefined();
  });

  it("요소 번호로 온 조작의 형식을 확인한다", () => {
    const node = { kind: "node", type: "tap", page: "t:1", node: 5, rect: 0, fx: 0.5, fy: 0.5, button: "left", clicks: 1 };
    expect(parseBrowserInput(node)).toEqual(node); expect(parseBrowserInput({ ...node, type: "move", held: "left" })).toMatchObject({ held: "left" });
    for (const wrong of [{ node: 0 }, { node: 1.5 }, { node: "5" }, { page: 3 }, { page: "x".repeat(201) }, { fx: Infinity }, { type: "press" }, { button: "side" }, { rect: -1 }]) expect(parseBrowserInput({ ...node, ...wrong }), JSON.stringify(wrong)).toBeNull();
    const edit = { kind: "edit", page: "t:1", node: 5, start: 1, end: 2, text: "가", value: "나가", edit: 7 };
    expect(parseBrowserInput(edit)).toEqual(edit); for (const wrong of [{ start: 3 }, { text: 1 }, { value: undefined }, { value: "x".repeat(200_001) }, { edit: -1 }]) expect(parseBrowserInput({ ...edit, ...wrong }), JSON.stringify(wrong).slice(0, 60)).toBeNull();
    expect(parseBrowserInput({ kind: "choose", page: "t:1", node: 5, value: [0, 2] })).toMatchObject({ value: [0, 2] }); expect(parseBrowserInput({ kind: "choose", page: "t:1", node: 5, value: [-1] })).toBeNull();
    expect(parseBrowserInput({ kind: "scroll", page: "t:1", node: 0, x: 0, y: 900, anchor: [4, -20] })).toEqual({ kind: "scroll", page: "t:1", node: 0, x: 0, y: 900, anchor: [4, -20] });
    expect(parseBrowserInput({ kind: "scroll", page: "t:1", node: 0, x: 0, y: 1, anchor: ["a", 1] })).toMatchObject({ anchor: null });
  });

  it("화면이 받은 만큼만 보내고, 답이 끊겼다가 돌아온 화면에는 처음부터 다시 준다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mirror-")); const database = openDatabase({ dataDir: root } as AppConfig);
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')"); const server = http.createServer(); const hub = new RealtimeHub(server, database);
    server.listen(0, "127.0.0.1"); await once(server, "listening"); cleanup.push(() => { hub.close(); server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const asked: string[] = []; hub.setBrowserHandlers({ view: () => undefined, unview: () => undefined, frameSeen: () => undefined, input: () => undefined, mirror: (id, on) => asked.push(`${id} ${on}`), mirrorSeen: () => undefined, shot: (_id, key, nodes, blank) => asked.push(`shot ${key} ${nodes.join()} ${blank}`), reframe: (_id, fresh) => asked.push(`reframe ${fresh}`) });
    const { token } = createWebSession(database, { sessionTtlHours: 1 } as unknown as AppConfig, 1)!; const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, { headers: { Cookie: `web_agent_manager_session=${token}` } });
    const got: any[] = []; ws.on("message", (raw) => { const message = JSON.parse(raw.toString()); if (message.type.startsWith("browser_")) got.push(message); }); await once(ws, "open"); cleanup.push(() => ws.terminate());
    const say = (value: object): void => ws.send(JSON.stringify({ chatId: 1, ...value })); const here = new Set([1]); const send = (full = false): void => hub.browserMirror(here, { page: "p", batch: {} }, full);
    say({ type: "browser_view", width: 384, height: 700, scale: 3 }); say({ type: "browser_mirror", on: true }); await vi.waitFor(() => expect(asked).toEqual(["1 true"]));
    // 처음 모습보다 먼저 만든 변화는 보내지 않는다.
    send(); send(true); send(); await vi.waitFor(() => expect(got.map((item) => item.payload.id)).toEqual([1, 2])); expect(got[0].payload).toEqual({ chatId: 1, id: 1, page: "p", batch: {} });
    for (let turn = 0; turn < 6; turn += 1) send(); expect(hub.mirrorRoom(here)).toBe(false); say({ type: "browser_mirror_ack", id: 8 }); await vi.waitFor(() => expect(hub.mirrorRoom(here)).toBe(true));
    // 구멍이 보이지 않으면 장면을 받지 않고, 다시 받을 때는 새로 켠다.
    const frame = (): boolean => hub.browserFrame(here, { data: "a", width: 1, height: 1 }); expect(hub.framesWanted(here)).toBe(true); say({ type: "browser_frames", want: "none" }); await vi.waitFor(() => expect(asked.at(-1)).toBe("reframe false")); expect(frame()).toBe(false); expect(hub.framesWanted(here)).toBe(false);
    say({ type: "browser_shot", page: "p", nodes: [4, "x", 5], blank: true }); await vi.waitFor(() => expect(asked.at(-1)).toBe("shot p 4,5 true")); hub.browserShot(1, { page: "p", data: "a", width: 1, height: 1, holes: [[4, 0, 0]] }); hub.browserShot(2, { page: "p", data: "a", width: 1, height: 1, holes: [] });
    await vi.waitFor(() => expect(got.filter((item) => item.type === "browser_shot").map((item) => item.payload.holes)).toEqual([[[4, 0, 0]]]));
    say({ type: "browser_frames", want: "all" }); await vi.waitFor(() => expect(asked.at(-1)).toBe("reframe true")); expect(hub.framesWanted(here)).toBe(true); expect(hub.framesWanted(new Set([2]))).toBe(false); expect(frame()).toBe(true); await vi.waitFor(() => expect(got.filter((item) => item.type === "browser_frame")).toHaveLength(1));
    send(); await vi.waitFor(() => expect(got.at(-1).type).toBe("browser_mirror")); const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now + 6_000); expect(hub.mirrorRoom(here)).toBe(false); clock.mockRestore();
    const count = got.length; send(); send(true); say({ type: "browser_mirror_ack", id: 9 }); await vi.waitFor(() => expect(asked.filter((item) => item === "1 true")).toHaveLength(2)); expect(got).toHaveLength(count);
    send(true); await vi.waitFor(() => expect(got).toHaveLength(count + 1)); say({ type: "browser_leave" }); await vi.waitFor(() => expect(asked.at(-1)).toBe("1 false"));
  });
});
