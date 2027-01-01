import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 화면 없이 훅의 상태만 돌린다. 이 훅이 쓰는 useState, useRef, useEffect만 React와 같은 차례로 흉내 낸다.
const hooks = vi.hoisted(() => {
  let cells: any[] = []; let at = 0; let changed = false; let effects: Array<() => void> = [];
  return {
    reset: (): void => { cells = []; },
    render: <T>(component: () => T): T => {
      for (let count = 0; count < 50; count += 1) { changed = false; at = 0; effects = []; const result = component(); if (!changed) for (const run of effects) run(); if (!changed) return result; }
      throw new Error("상태가 멈추지 않고 바뀝니다.");
    },
    useState: (first: unknown) => {
      const cell = cells[at] ??= { value: typeof first === "function" ? first() : first }; at += 1;
      return [cell.value, (next: unknown) => { const value = typeof next === "function" ? next(cell.value) : next; if (!Object.is(value, cell.value)) { cell.value = value; changed = true; } }];
    },
    useRef: (first: unknown) => { const cell = cells[at] ??= { current: first }; at += 1; return cell; },
    useEffect: (run: () => unknown, needs: unknown[]) => {
      const index = at; at += 1; const old = cells[index];
      if (!old || needs.some((value, place) => !Object.is(value, old.needs[place]))) effects.push(() => { old?.clean?.(); cells[index] = { needs, clean: run() }; });
    },
  };
});
// 서버는 온 차례대로 바꾸고, 답은 시험이 정한 때에 간다.
const server = vi.hoisted(() => ({ chosen: {} as Record<number, string | null>, down: [] as string[], puts: [] as Array<{ chat: number; computer: string | null; answer: () => void }> }));
vi.mock("react", async (original) => ({ ...await original<object>(), useState: hooks.useState, useRef: hooks.useRef, useEffect: hooks.useEffect }));
vi.mock("../src/client/lib/computer-socket", () => ({ useComputerSocket: () => null }));
vi.mock("../src/client/api", () => ({
  getActiveFederationNode: () => null,
  api: (path: string, options: { method?: string; body?: string } = {}) => {
    const chat = Number(/^\/chats\/(\d+)\/browser-computer$/.exec(path)![1]); const place = (): unknown => ({ place: { nodeId: server.chosen[chat], name: server.chosen[chat], chatId: 900 + chat, projectId: 1 } });
    if (options.method !== "PUT") return Promise.resolve(place());
    const { computer } = JSON.parse(options.body!) as { computer: string | null }; const failed = computer !== null && server.down.includes(computer);
    if (!failed) server.chosen[chat] = computer;
    const reply = place(); return new Promise((resolve, reject) => { server.puts.push({ chat, computer, answer: () => failed ? reject(new Error("꺼져 있습니다.")) : resolve(reply) }); });
  },
}));
const { useBrowserView } = await import("../src/client/features/browser/browser-place");

describe("채팅 옆 브라우저를 켤 컴퓨터 고르기 (#396)", () => {
  beforeEach(() => { vi.stubGlobal("window", globalThis); hooks.reset(); Object.assign(server, { chosen: { 1: null, 2: null }, down: [], puts: [] }); });
  afterEach(() => { vi.unstubAllGlobals(); });

  // 채팅 목록은 refresh를 부른 뒤에만 새것이 된다.
  function screen() {
    let listed = { ...server.chosen }; let shown = 1; const computers = ["pc", "mac"].map((id) => ({ id, name: id })); const refresh = async (): Promise<void> => { listed = { ...server.chosen }; };
    const view = () => hooks.render(() => useBrowserView({ id: shown, project_id: 1, browser_node: listed[shown] }, null, computers, true, refresh));
    // 온 답을 모두 반영하고 다시 그린다.
    const settled = async () => { for (let count = 0; count < 5; count += 1) { await new Promise((resolve) => setImmediate(resolve)); view(); } return view(); };
    return { view, settled, open: (chat: number) => { shown = chat; return settled(); } };
  }

  // 다른 탭에 다녀오면 화면이 새로 만들어진다. 나중에 고른 컴퓨터가 꺼져 있으면 서버에는 앞에서 고른 것이 남는다.
  it.each([["다른 채팅", []], ["다른 채팅", ["mac"]], ["다른 탭", []], ["다른 탭", ["mac"]]] as Array<[string, string[]]>)("답이 오기 전에 %s에 다녀와도 화면은 서버에 남은 컴퓨터와 같다. 꺼진 컴퓨터: %j", async (where, down) => {
    const { view, settled, open } = screen(); server.down = down;
    view().choose("pc"); if (where === "다른 채팅") await open(2); else hooks.reset(); (await open(1)).choose("mac"); await settled();
    // 답이 거꾸로 온다.
    for (const { answer } of [...server.puts].reverse()) { answer(); await settled(); }
    expect(view().chosen).toBe(server.chosen[1]);
    // 앞의 답이 왔으면 다시 고를 수 있고, 고른 대로 된다.
    const count = server.puts.length; expect(view().saving).toBe(false); view().choose(null); await settled(); expect(server.puts).toHaveLength(count + 1); server.puts.at(-1)!.answer();
    expect(await settled()).toMatchObject({ chosen: null, saving: false, error: "" }); expect(server.chosen[1]).toBeNull();
  });

  it("바꾸는 중인 채팅만 잠그고, 다녀오면 잠긴 채로 답을 기다린다", async () => {
    const { view, settled, open } = screen();
    view().choose("pc"); expect(view().saving).toBe(true);
    expect((await open(2)).saving).toBe(false); view().choose("mac"); expect(view().saving).toBe(true);
    expect((await open(1)).saving).toBe(true); view().choose("mac"); await settled();
    expect(server.puts.map(({ chat, computer }) => [chat, computer])).toEqual([[1, "pc"], [2, "mac"]]);
    server.puts[0].answer(); expect(await settled()).toMatchObject({ chosen: "pc", saving: false, place: { chatId: 901 } });
    expect((await open(2)).saving).toBe(true); server.puts[1].answer(); expect(await settled()).toMatchObject({ chosen: "mac", saving: false, place: { chatId: 902 } });
  });

  it("다른 채팅을 보는 사이 바꾸지 못했어도 잠긴 채로 남지 않고, 보고 있으면 이유를 알린다", async () => {
    const { view, settled, open } = screen(); server.down = ["pc"];
    view().choose("pc"); await open(2); server.puts[0].answer(); await settled(); expect(await open(1)).toMatchObject({ chosen: null, saving: false });
    view().choose("pc"); await open(2); await open(1); server.puts[1].answer(); expect(await settled()).toMatchObject({ chosen: null, saving: false, error: "꺼져 있습니다." });
  });
});
