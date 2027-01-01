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
import { mayUseAsset } from "../src/server/services/browser-rules";
import { MirrorViewer } from "../src/server/services/mirror-viewer";
import { assetType, MirrorAssets, PageAssets } from "../src/server/services/page-assets";
import { PageMirror } from "../src/server/services/page-mirror";
import { RealtimeHub } from "../src/server/services/realtime";
import { parseBrowserInput } from "../src/shared/browser";
import type { MirrorPiece, MirrorShot } from "../src/shared/browser-mirror";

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

  it("오래 켜 두어도 이름표가 끝없이 늘지 않는다", () => {
    const assets = new MirrorAssets(); const names = Array.from({ length: 300 }, (_, at) => assets.name(`https://a.example/${at}?${"x".repeat(50_000)}`));
    expect(assets.url(names[0])).toBeUndefined(); expect(assets.url(names.at(-1)!)).toContain("/299?"); expect(names.filter((name) => assets.url(name)).length).toBeGreaterThan(100);
  });

  it("휠은 요소의 자리와 움직인 양으로 받는다", () => {
    const roll = { kind: "roll", page: "t:1", node: 5, rect: 0, fx: 0.5, fy: 0.5, dx: 0, dy: -120 }; expect(parseBrowserInput(roll)).toEqual(roll); for (const wrong of [{ node: 0 }, { dy: "1" }, { dy: 1e9 }, { rect: -1 }]) expect(parseBrowserInput({ ...roll, ...wrong }), JSON.stringify(wrong)).toBeNull();
  });

  it("줄바꿈은 Enter를 누르는 고침으로 받는다", () => {
    const edit = { kind: "edit", page: "t:1", node: 5, start: 1, end: 1, text: "\n", value: "a\nb", edit: 7, enter: "shift" };
    expect(parseBrowserInput(edit)).toEqual(edit); expect(parseBrowserInput({ ...edit, enter: "alt" })).not.toHaveProperty("enter");
  });

  it("바깥 페이지는 이 컴퓨터와 내부망의 자원을 못 쓰고, 직접 연 내부 화면은 쓰며, WAM과 클라우드 내부 주소는 늘 막는다", async () => {
    const own = ["http://127.0.0.1:14003"]; const lookup = async (host: string): Promise<string[]> => ({ "rebind.example": ["10.0.0.5"], "cloud.example": ["169.254.169.254"], "me.example": ["127.0.0.1"] })[host] ?? ["93.184.216.34"];
    const may = (url: string, page: string, test = false): Promise<boolean> => mayUseAsset(url, { url: page, test }, own, lookup);
    const inside = ["http://127.0.0.1:3000/a.png", "http://localhost:3000/a.png", "http://192.168.0.1/logo.png", "http://nas/a.png", "http://rebind.example/a.png", "http://[::1]:3000/a.png"];
    for (const url of inside) { expect(await may(url, "https://shop.example/"), url).toBe(false); expect(await may(url, "http://127.0.0.1:5173/"), url).toBe(true); expect(await may(url, "http://127.0.0.1:5173/", true), url).toBe(false); }
    for (const url of ["http://169.254.169.254/latest", "http://cloud.example/a", "http://127.0.0.1:14003/api/chats", "http://localhost:14003/a", "http://me.example:14003/a"]) for (const page of ["https://shop.example/", "http://127.0.0.1:5173/"]) expect(await may(url, page), url).toBe(false);
    expect(await may("https://cdn.example/a.png", "https://shop.example/", true)).toBe(true);
  });

  it("자원은 한 문에서만 읽는다: 넘어간 주소까지 보고, 페이지가 받은 것만 꺼내고, CSS가 아닌 스타일과 너무 큰 것은 주지 않는다", async () => {
    const image = Buffer.from("\x89PNG\r\n", "latin1"); const held = new Map<string, Buffer>([["https://a.example/seen.png", image], ["http://10.0.0.1/a.png", image], ["https://a.example/away.png", image], ["https://a.example/big.png", Buffer.concat([image, Buffer.alloc(21 * 1024 * 1024)])], ["https://a.example/page.png", Buffer.from("<html>")]]);
    const loaded: string[] = []; const css = (mime: string, text: string): { mime: string; data: Buffer } => ({ mime, data: Buffer.from(text) });
    // 페이지가 받은 글꼴과 스타일. away.css는 받는 동안 내부 주소로 넘어갔다.
    const bodies = new Map([["https://a.example/a.woff2", css("font/woff2", "wOF2글꼴")], ["http://10.0.0.1/a.woff2", css("font/woff2", "wOF2글꼴")], ["https://a.example/a.css", css("text/css", "a{}")], ["https://a.example/away.css", css("text/css", "a{}")], ["https://a.example/mail", css("text/html", "<p>비밀</p>")], ["https://a.example/big.css", css("text/css", "a".repeat(5 * 1024 * 1024))]]);
    const page = {
      documentKey: () => "t:1", mainFrameId: "f", landed: (url: string) => url.includes("away") ? ["http://10.0.0.1/a.png"] : url.includes("late") ? ["https://b.example/x"] : [], received: async (url: string) => bodies.get(url) ?? null,
      mainSession: { send: async (method: string, params: any) => {
        if (method === "Page.getResourceTree") return { frameTree: { resources: [{ url: "https://a.example/old.css", mimeType: "text/css" }] } };
        const found = method === "Page.getResourceContent" ? held.get(params.url) : undefined; if (!found) throw new Error("없음"); return { content: found.toString("base64"), base64Encoded: true };
      } },
    };
    const names = new MirrorAssets(); const allowed = vi.fn(async (url: string) => !url.startsWith("http://10."));
    const assets = new PageAssets({ page: page as any, names, allowed, inside: { read: async () => null, load: async (url) => { loaded.push(url); if (url.includes("late")) held.set(url, image); } } }); const asset = (url: string) => assets.asset(names.name(url));
    expect(await asset("https://a.example/seen.png")).toMatchObject({ type: "image/png" }); expect(loaded).toEqual([]);
    for (const url of ["http://10.0.0.1/a.png", "https://a.example/away.png", "https://a.example/big.png", "https://a.example/page.png", "file:///etc/passwd", "ftp://a.example/a.png"]) expect(await asset(url), url).toBeNull(); expect(loaded).toEqual([]);
    expect(await asset("https://a.example/late.png")).toMatchObject({ type: "image/png" }); expect(await asset("https://a.example/none.png")).toBeNull(); expect(loaded).toEqual(["https://a.example/late.png", "https://a.example/none.png"]);
    expect(await asset("https://a.example/a.woff2")).toMatchObject({ type: "font/woff2" }); expect(await asset("http://10.0.0.1/a.woff2")).toBeNull(); expect(loaded).toHaveLength(2);
    expect(await assets.asset("모르는 이름")).toBeNull(); expect(allowed.mock.calls.filter(([url]) => url.startsWith("https://a.example"))).toHaveLength(1);
    held.set("https://a.example/old.css", Buffer.from("b{}")); const styles = await Promise.all(["a.css", "old.css", "away.css", "mail", "big.css", "none.css"].map((name) => assets.style(`https://a.example/${name}`))); expect(styles).toEqual(["a{}", "b{}", null, null, null, null]); expect(loaded).toHaveLength(2);
  });

  it("너무 큰 페이지는 한 번만 읽고 그만두며, 나중에 온 화면에도 알리고, 새 문서에서 다시 시작한다", async () => {
    let key = "t:1"; let fulls = 0; const sent: any[] = []; const wakes = new Set<() => void>();
    const page = {
      documentKey: () => key, mainFrameId: "f", landed: () => [], mainFrame: () => ({ waitForPaint: async () => undefined }), on: (_name: string, run: () => void) => wakes.add(run), off: (_name: string, run: () => void) => wakes.delete(run),
      mainSession: { send: async (method: string, { expression }: any) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (expression.includes(".full(")) { fulls += 1; if (key === "t:1") return { exceptionDetails: { text: "Error: too many nodes" } }; return { result: { value: [null, JSON.stringify({ full: { id: 1, tag: "html" }, scroll: [0, 40] })] } }; }
        if (expression.includes(".next(")) return new Promise(() => undefined);
        return { result: { value: expression.includes(".missing(") ? [] : undefined } };
      } },
    };
    const mirror = new PageMirror({ page: page as any, assets: new MirrorAssets(), allowed: async () => true, room: () => true, send: (body, audience) => sent.push([body.page, JSON.parse(body.text).off ?? "그림", audience]) }); cleanup.push(() => mirror.stop());
    await vi.waitFor(() => expect(sent).toEqual([["t:1", "failed", "all"]])); mirror.refresh(); await vi.waitFor(() => expect(sent.at(-1)).toEqual(["t:1", "failed", "new"])); expect(fulls).toBe(1); mirror.top = 700; expect(mirror.top).toBe(700);
    // 굴러간 자리는 그 문서에서만 쓴다.
    key = "t:2"; expect(mirror.top).toBeNull(); for (const wake of wakes) wake(); await vi.waitFor(() => expect(sent.at(-1)).toEqual(["t:2", "그림", "all"])); expect(mirror.top).toBe(40);
  });

  // 실제 실시간 연결에 붙은 화면 하나
  const connect = async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-mirror-")); const database = openDatabase({ dataDir: root } as AppConfig);
    database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')"); const server = http.createServer(); const hub = new RealtimeHub(server, database);
    server.listen(0, "127.0.0.1"); await once(server, "listening"); cleanup.push(() => { hub.close(); server.close(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const asked: string[] = []; const answers: Array<(shot: MirrorShot) => void> = [];
    hub.setBrowserHandlers({ view: () => undefined, unview: () => undefined, frameSeen: () => undefined, input: () => undefined, mirror: (id, on) => asked.push(`${id} ${on}`), mirrorSeen: () => undefined, shot: (_id, key, nodes, answer) => { asked.push(`shot ${key} ${nodes.join()}`); answers.push(answer); }, reframe: (_id, fresh) => asked.push(`reframe ${fresh}`) });
    const join = async () => {
      const { token } = createWebSession(database, { sessionTtlHours: 1 } as unknown as AppConfig, 1)!; const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, { headers: { Cookie: `web_agent_manager_session=${token}` } });
      const got: any[] = []; ws.on("message", (raw) => { const message = JSON.parse(raw.toString()); if (message.type.startsWith("browser_")) got.push(message); }); await once(ws, "open"); cleanup.push(() => ws.terminate());
      const say = (value: object): void => ws.send(JSON.stringify({ chatId: 1, ...value })); const of = (type: string): any[] => got.filter((item) => item.type === type).map((item) => item.payload);
      const before = asked.filter((item) => item === "1 true").length; say({ type: "browser_view", width: 384, height: 700, scale: 3 }); say({ type: "browser_mirror", on: true }); await vi.waitFor(() => expect(asked.filter((item) => item === "1 true")).toHaveLength(before + 1));
      return { got, say, of, batches: (): string[] => of("browser_mirror").filter((item) => item.kind === "batch").map((item) => item.text), shots: (): Array<string | null> => of("browser_mirror").filter((item) => item.kind === "shot").map((item) => JSON.parse(item.text).data) };
    };
    const here = new Set([1]); return { hub, asked, answers, join, here, send: (audience: "all" | "new" | "old", tall: string): void => hub.browserMirror(here, { kind: "batch", page: "p", text: tall }, audience) };
  };

  it("새로 온 화면에만 처음부터 보내고, 구멍 사진은 청한 화면에만 답한다", async () => {
    const { hub, answers, join, here, send } = await connect(); const first = await join(); send("old", "너무 이름"); send("all", "처음"); send("old", "가"); const second = await join();
    expect(hub.mirrorRoom(here)).toBe(true); send("old", "나"); send("new", "두 번째의 처음"); send("old", "다");
    await vi.waitFor(() => { expect(first.batches()).toEqual(["처음", "가", "나", "다"]); expect(second.batches()).toEqual(["두 번째의 처음", "다"]); }); const ids = second.of("browser_mirror").map((item) => item.id); expect(ids[1] - ids[0]).toBe(1);
    const shot: MirrorShot = { page: "p", data: "a", width: 1, height: 1, holes: [[4, 0, 0]] }; const ask = async (who: typeof first, blank: boolean): Promise<void> => { const count = answers.length; who.say({ type: "browser_shot", page: "p", nodes: [4, "x"], blank }); await vi.waitFor(() => expect(answers).toHaveLength(count + 1)); answers.at(-1)!(shot); };
    await ask(first, true); await ask(first, false); await ask(second, false); await vi.waitFor(() => { expect(first.shots()).toEqual(["a", null]); expect(second.shots()).toEqual(["a"]); });
  });

  // 받은 조각에 스스로 답하는 화면. 멈추면(stop) 답을 모아 두었다가 이어서 답한다.
  const viewer = () => {
    const pieces: Array<MirrorPiece & { size: number }> = []; const restarts: number[] = []; let answered = 0; let going = true; let unanswered = 0; let most = 0;
    const made = new MirrorViewer(1, (text) => { const size = Buffer.byteLength(text); pieces.push({ ...JSON.parse(text).payload, size }); unanswered += size; most = Math.max(most, unanswered); });
    const answer = (): void => { while (going && answered < pieces.length) { const { id, size } = pieces[answered]; answered += 1; unanswered -= size; if (made.seen(id)) restarts.push(id); } };
    const whole = (): string[] => { const out = new Map<number, string>(); for (const { id, text } of pieces) out.set(id, (out.get(id) ?? "") + text); return [...out.values()]; };
    return { made, pieces, restarts, answer, whole, stop: () => { going = false; }, go: () => { going = true; answer(); }, most: () => most };
  };
  const batch = (text: string) => ({ kind: "batch" as const, page: "p", text });

  it("큰 묶음과 사진을 조각으로 나누고, 받은 만큼만 이어 보내며, 다 받으면 되풀이하지 않는다", () => {
    const { made, pieces, restarts, answer, whole, most } = viewer(); const big = "가나다라".repeat(1_250_000); made.send(batch(big), "all"); expect(made.ready).toBe(false); const first = pieces.length; expect(first).toBeLessThan(5); answer();
    expect(whole()).toEqual([big]); expect(Math.max(...pieces.map((piece) => piece.size))).toBeLessThan(1024 * 1024); expect(most()).toBeLessThan(2 * 1024 * 1024); expect(pieces.map((piece) => piece.more ?? false).indexOf(false)).toBe(pieces.length - 1); expect(restarts).toEqual([]); expect(made.ready).toBe(true);
    const shot: MirrorShot = { page: "p", data: "사진".repeat(600_000), width: 1, height: 1, holes: [] }; made.shot(shot, true); answer(); expect(JSON.parse(whole()[1])).toEqual(shot); expect(pieces.at(-1)!.kind).toBe("shot"); expect(most()).toBeLessThan(2 * 1024 * 1024);
  });

  it("답이 끊긴 화면에는 정해진 만큼만 쌓고, 버린 것이 있을 때만 처음부터 다시 청하며, 번호는 비지 않는다", () => {
    const { made, pieces, restarts, answer, whole, stop, go } = viewer(); made.send(batch("처음"), "all"); stop(); const small = "나".repeat(1_000); for (let turn = 0; turn < 20; turn += 1) made.send(batch(small), "old"); expect(pieces.length).toBeLessThan(20); go(); expect(restarts).toEqual([]); expect(whole()).toHaveLength(21);
    stop(); for (let turn = 0; turn < 50; turn += 1) made.send(batch("다".repeat(100_000)), "old"); go(); expect(restarts).toHaveLength(1); const count = pieces.length; made.send(batch("버림"), "old"); expect(pieces).toHaveLength(count); made.send(batch("다시"), "new"); answer(); expect(whole().at(-1)).toBe("다시");
    const ids = [...new Set(pieces.map((piece) => piece.id))]; expect(ids).toEqual(ids.map((_id, at) => ids[0] + at)); made.send(batch("이어서"), "old"); answer(); expect(whole().at(-1)).toBe("이어서"); expect(restarts).toHaveLength(1);
  });

  it("답이 끊긴 화면이 있어도 다른 화면은 이어 받고, 돌아온 화면에만 처음부터 준다", async () => {
    const { hub, asked, join, here, send } = await connect(); const fast = await join(); const stuck = await join(); const ack = (who: typeof fast): void => { for (const { id } of who.of("browser_mirror").slice(answered.get(who) ?? 0)) who.say({ type: "browser_mirror_ack", id }); answered.set(who, who.of("browser_mirror").length); }; const answered = new Map<typeof fast, number>();
    const text = "변".repeat(100_000); send("all", "처음"); for (let turn = 0; turn < 12; turn += 1) { send("old", text); await vi.waitFor(() => expect(fast.batches()).toHaveLength(turn + 2)); ack(fast); await vi.waitFor(() => expect(hub.mirrorRoom(here)).toBe(true)); } expect(stuck.batches().length).toBeLessThan(8);
    const count = asked.length; await vi.waitFor(() => { ack(stuck); expect(asked).toHaveLength(count + 1); }); expect(asked.at(-1)).toBe("1 true"); send("new", "다시"); await vi.waitFor(() => expect(stuck.batches().at(-1)).toBe("다시")); expect(fast.batches()).toHaveLength(13);
  });

  it("구멍이 보이지 않으면 장면을 받지 않고, 다시 받을 때는 새로 켠다", async () => {
    const { hub, asked, join, here } = await connect(); const { say, of } = await join();
    const frame = (): boolean => hub.browserFrame(here, { data: "a", width: 1, height: 1 }); expect(hub.framesWanted(here)).toBe(true); say({ type: "browser_frames", want: "none" }); await vi.waitFor(() => expect(asked.at(-1)).toBe("reframe false")); expect(frame()).toBe(false); expect(hub.framesWanted(here)).toBe(false);
    say({ type: "browser_frames", want: "all" }); await vi.waitFor(() => expect(asked.at(-1)).toBe("reframe true")); expect(hub.framesWanted(here)).toBe(true); expect(hub.framesWanted(new Set([2]))).toBe(false); expect(frame()).toBe(true); await vi.waitFor(() => expect(of("browser_frame")).toHaveLength(1));
    say({ type: "browser_leave" }); await vi.waitFor(() => expect(asked.at(-1)).toBe("1 false"));
  });
});
