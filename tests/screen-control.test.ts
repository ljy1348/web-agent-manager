import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { matchTarget, parseScreenCommand } from "../src/server/services/screen/screen-command";
import { parseSteps, ScreenControlService } from "../src/server/services/screen/screen-control";
import { elevationScript, type ScreenElement, type ScreenStep, type ScreenView } from "../src/server/services/screen/screen-helper";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.useRealTimers(); });

const element = (id: number, name: string, patch: Partial<ScreenElement> = {}): ScreenElement => ({ id, role: "button", name, enabled: true, action: true, password: false, box: [100 + id * 100, 200, 80, 40], ...patch });
const view = (elements: ScreenElement[], patch: Partial<ScreenView["window"]> = {}): ScreenView => ({ window: { id: "7", title: "문서", app: "notepad", blocked: false, box: [100, 100, 2800, 1400], ...patch }, elements });

// 가짜 도우미와 함께 서비스를 연다. 채팅 1과 2가 있다.
function setup(options: { view?: ScreenView; platform?: NodeJS.Platform; decide?: { choice: string; probability: number } | null; enabled?: boolean; environment?: NodeJS.ProcessEnv } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-screen-"));
  const database = openDatabase({ dataDir: root, homeDir: root } as AppConfig);
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'a', 'x', 'admin'); INSERT INTO projects(id, name, path, source) VALUES (1, 'p', '/p', 'manual'); INSERT INTO chats(id, project_id, provider, tmux_name, status, title) VALUES (1, 1, 'codex', 'a', 'running', 'x'), (2, 1, 'grok', 'b', 'running', 'y')");
  const state = { view: options.view ?? view([element(1, "저장(S)"), element(2, "취소"), element(3, "이름", { role: "edit" })]) };
  const helper = {
    list: vi.fn(async () => state.view), stop: vi.fn(), configure: vi.fn(), driverError: "",
    act: vi.fn(async (steps: ScreenStep[]) => ({ done: steps.length })),
    shot: vi.fn(async (file: string, crop?: { box: number[]; size: number[] }) => { fs.writeFileSync(file, "그림"); return { file, box: crop?.box ?? [] }; }),
  };
  const active: boolean[] = [];
  const decide = vi.fn(async () => options.decide ? { ...options.decide, ms: 1 } : null);
  const service = new ScreenControlService({ database, dataDir: root, helper, platform: options.platform ?? "win32", environment: options.environment ?? {}, decisions: { decide }, onActive: (value) => active.push(value) });
  if (options.enabled !== false && (options.platform ?? "win32") !== "linux") service.save({ enabled: true });
  helper.stop.mockClear();
  cleanups.push(() => { service.stop(); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { service, database, helper, state, active, decide, root };
}

describe("쉬운 명령 알아듣기(#216)", () => {
  const steps = (said: string, mac = false): unknown => { const command = parseScreenCommand(said, mac); return command?.kind === "steps" ? command.steps : command; };
  it.each([
    ["저장 버튼 눌러줘", { kind: "target", target: "저장 버튼" }],
    ["파일 메뉴를 열어 주세요", { kind: "target", target: "파일 메뉴" }],
    ["보고서.docx 두 번 클릭해", { kind: "target", target: "보고서.docx", count: 2 }],
    ["사진 오른쪽 클릭", { kind: "target", target: "사진", button: "right" }],
    ["이름에 홍길동 입력해줘", { kind: "target", target: "이름", text: "홍길동" }],
    ["제목 칸에 \"주간 보고\" 적어줘", { kind: "target", target: "제목 칸", text: "주간 보고" }],
    ["안녕하세요라고 써줘", [{ type: "text", text: "안녕하세요" }]],
    ["아래로 내려줘", [{ type: "scroll", amount: 6 }]],
    ["조금 위로 올려", [{ type: "scroll", amount: -2 }]],
    ["맨 위로 올려줘", [{ type: "key", keys: "ctrl home" }]],
    ["밑으로 조금 내려줘", [{ type: "scroll", amount: 2 }]],
    ["올려줘", [{ type: "scroll", amount: -6 }]],
    ["F5 눌러", [{ type: "key", keys: "f5" }]],
    ["엔터 눌러", [{ type: "key", keys: "enter" }]],
    ["ctrl+shift+t 눌러줘", [{ type: "key", keys: "ctrl shift t" }]],
    ["저장해줘", [{ type: "key", keys: "ctrl s" }]],
    ["전체 선택해줘", [{ type: "key", keys: "ctrl a" }]],
  ])("%s", (said, expected) => { expect(steps(said)).toEqual(expected); });

  it("맥에서는 cmd를 쓰고, 생각이 필요한 말은 AI에게 넘긴다", () => {
    expect(steps("복사해줘", true)).toEqual([{ type: "key", keys: "cmd c" }]);
    for (const said of ["보고서 요약해서 써줘", "이 메일에 답장해줘", "가장 싼 거 찾아줘", "창 닫아", "왜 안 돼?", ""]) expect(parseScreenCommand(said, false)).toBeNull();
  });

  it("이름이 맞는 것이 하나일 때만 고른다", () => {
    const items = [element(1, "저장(S)"), element(2, "다른 이름으로 저장…"), element(3, "삭제"), element(4, "삭제"), element(5, "결제 수단 관리")];
    expect(matchTarget("저장 버튼", items)?.id).toBe(1);
    expect(matchTarget("다른 이름으로 저장", items)?.id).toBe(2);
    expect(matchTarget("결제 수단", items)?.id).toBe(5);
    expect(matchTarget("삭제", items)).toBeNull();
    expect(matchTarget("없는 것", items)).toBeNull();
  });
});

describe("화면 조작 관리(#216)", () => {
  it("설정에서 켜고 채팅에서 시작해야만 되고, 한 번에 채팅 하나만 조작한다", async () => {
    const { service, active, helper } = setup({ enabled: false });
    await expect(service.start(1, 1)).rejects.toThrow("설정");
    await expect(service.read(1, {})).rejects.toThrow("화면 조작 시작");
    service.save({ enabled: true, admin: true });
    await service.start(1, 1);
    expect(helper.configure).toHaveBeenLastCalledWith(true, null);
    expect(service.state().session?.chatId).toBe(1);
    await expect(service.read(2, {})).rejects.toThrow("화면 조작 시작");
    await expect(service.start(2, 1)).rejects.toThrow("#1");
    service.stop();
    expect(active).toEqual([true, false]);
    await expect(service.act(1, { steps: [{ type: "key", keys: "enter" }] })).rejects.toThrow("화면 조작 시작");
  });

  it("화면이 없는 리눅스 서버와 Wayland에서는 이유를 알리고, Xorg에서는 쓸 수 있다", async () => {
    const at = (environment: NodeJS.ProcessEnv) => setup({ platform: "linux", environment }).service;
    expect(at({}).state()).toMatchObject({ supported: false, reason: expect.stringContaining("화면이 연결된") });
    await expect(at({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }).start(1, 1)).rejects.toThrow("Xorg");
    const xorg = at({ DISPLAY: ":0" }); xorg.save({ enabled: true });
    expect((await xorg.start(1, 1)).session?.chatId).toBe(1);
  });

  it("하드웨어 입력을 골랐는데 드라이버가 없으면 다른 방식으로 몰래 바꾸지 않는다", async () => {
    const { service } = setup();
    service.save({ enabled: true, driver: true });
    await expect(service.start(1, 1)).rejects.toThrow("드라이버가 설치되지 않았습니다");
    expect(service.state().session).toBeNull();
  });

  it("위치는 줄인 그림의 점으로 알리고, 받은 점은 실제 화면 위치로 되돌린다", async () => {
    const { service, helper, root } = setup();
    await service.start(1, 1);
    const read = await service.read(1, {}) as { elements: string[]; window: { size: number[] }; image: { data: string } };
    expect(read.window.size).toEqual([1400, 700]);
    expect(read.elements[0]).toBe('1 button "저장(S)" [70,60]');
    expect(helper.shot.mock.calls[0]![1]).toEqual({ box: [100, 100, 2800, 1400], size: [1400, 700] });
    expect(Buffer.from(read.image.data, "base64").toString()).toBe("그림");
    expect(fs.readdirSync(root)).not.toContain("screen-view.jpg");
    await service.act(1, { steps: [{ type: "click", x: 70, y: 60 }, { type: "click", element: 2 }, { type: "key", keys: "Ctrl+S" }] });
    expect(helper.act).toHaveBeenLastCalledWith([{ type: "click", x: 240, y: 220 }, { type: "click", element: 2 }, { type: "key", keys: "ctrl s" }]);
  });

  it("WAM 창에서는 스스로 허용을 누르지 못하고, 다른 창으로 옮기는 키만 된다", async () => {
    const { service, helper } = setup({ view: view([element(1, "허용")], { app: "Chrome", title: "web-agent-manager" }) });
    await service.start(1, 1);
    const read = await service.read(1, { image: false });
    expect(String(read.warning)).toContain("WAM");
    await expect(service.act(1, { steps: [{ type: "click", element: 1 }] })).rejects.toThrow("WAM");
    await expect(service.act(1, { steps: [{ type: "key", keys: "enter" }] })).rejects.toThrow("WAM");
    await expect(service.act(1, { steps: [{ type: "key", keys: "alt tab" }, { type: "key", keys: "enter" }] })).rejects.toThrow("WAM");
    expect(helper.act).not.toHaveBeenCalled();
    await service.act(1, { steps: [{ type: "key", keys: "alt tab" }] });
    expect(helper.act).toHaveBeenCalledTimes(1);
    expect(await service.command(1, "허용 눌러")).toEqual({ handled: false });
  });

  it("비밀번호 칸에는 번호로 누르든 점으로 누르든 입력하지 않는다", async () => {
    const { service, helper } = setup({ view: view([element(1, "암호", { role: "edit", password: true, box: [200, 200, 200, 40] }), element(2, "이름", { role: "edit" })]) });
    await service.start(1, 1);
    await service.read(1, { image: false });
    await expect(service.act(1, { steps: [{ type: "click", element: 1 }, { type: "text", text: "secret" }] })).rejects.toThrow("비밀번호");
    await expect(service.act(1, { steps: [{ type: "click", x: 60, y: 55 }, { type: "text", text: "secret" }] })).rejects.toThrow("비밀번호");
    expect(helper.act).not.toHaveBeenCalled();
    await service.act(1, { steps: [{ type: "click", element: 1 }, { type: "click", element: 2 }, { type: "text", text: "이름" }] });
    expect(helper.act).toHaveBeenCalledTimes(1);
  });

  it("쉬운 명령은 바로 하고, 결정 모델은 확신할 때만, 위험한 이름은 짐작으로 누르지 않는다", async () => {
    const items = [element(1, "저장"), element(2, "주문 취소하기"), element(3, "재생목록에 추가")];
    const sure = setup({ view: view(items), decide: { choice: "e3", probability: 0.9 } });
    await sure.service.start(1, 1);
    expect(await sure.service.command(1, "저장 눌러")).toMatchObject({ handled: true, by: "rule" });
    expect(sure.decide).not.toHaveBeenCalled();
    expect(await sure.service.command(1, "내 목록에 넣는 거 눌러")).toMatchObject({ handled: true, by: "model" });
    expect(sure.helper.act).toHaveBeenLastCalledWith([{ type: "click", element: 3 }]);
    expect(await sure.service.command(1, "가장 싼 거 찾아줘")).toEqual({ handled: false });
    for (const decide of [{ choice: "e3", probability: 0.4 }, { choice: "e2", probability: 0.99 }]) {
      const unsure = setup({ view: view(items), decide });
      await unsure.service.start(1, 1);
      expect(await unsure.service.command(1, "그거 눌러")).toEqual({ handled: false });
      expect(unsure.helper.act).not.toHaveBeenCalled();
    }
  });

  it("멈추면 기다리던 동작도 하지 않는다", async () => {
    const { service, helper } = setup();
    await service.start(1, 1);
    await service.read(1, { image: false });
    let release: () => void = () => undefined;
    helper.act.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ done: 1 }); }));
    const first = service.act(1, { steps: [{ type: "key", keys: "a" }] }); const second = service.act(1, { steps: [{ type: "key", keys: "b" }] });
    await vi.waitFor(() => expect(helper.act).toHaveBeenCalledTimes(1));
    service.stop(); release();
    await expect(first).rejects.toThrow("멈췄습니다");
    await expect(second).rejects.toThrow("멈췄습니다");
    expect(helper.act).toHaveBeenCalledTimes(1);
    expect(helper.stop).toHaveBeenCalled();
  });

  it("켠 채팅이 종료되면 함께 끝난다", async () => {
    const { service, database } = setup();
    await service.start(1, 1);
    database.prepare("UPDATE chats SET status = 'stopped' WHERE id = 1").run();
    await expect(service.read(1, {})).rejects.toThrow("화면 조작 시작");
    expect(service.state().session).toBeNull();
  });

  it("10분 동안 쓰지 않으면 스스로 꺼진다", async () => {
    const { service } = setup();
    vi.useFakeTimers();
    await service.start(1, 1);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(service.state().session).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(service.state().session).toBeNull();
  });

  it("모르는 동작과 빠진 값은 실행하기 전에 거른다", () => {
    for (const steps of [[], "x", [{ type: "run", command: "x" }], [{ type: "click" }], [{ type: "text", text: "" }], [{ type: "key" }], Array.from({ length: 21 }, () => ({ type: "wait" }))]) expect(() => parseSteps(steps)).toThrow();
    expect(parseSteps([{ type: "wait", ms: 99_999, extra: 1 }])).toEqual([{ type: "wait", ms: 10_000 }]);
  });
});

describe("관리자 실행과 데스크톱 표시(#216)", () => {
  it("관리자 명령은 도우미 내용의 지문을 확인한 뒤에만 실행한다", () => {
    const script = elevationScript("C:\\사용자\\it's\\helper.ps1", "내용", "wam-screen-1");
    const inner = Buffer.from(/'-EncodedCommand','([^']+)'/.exec(script)![1]!, "base64").toString("utf16le");
    expect(script).toContain("-Verb RunAs");
    expect(inner).toContain("'C:\\사용자\\it''s\\helper.ps1'");
    expect(inner.indexOf("exit 1")).toBeLessThan(inner.indexOf("Invoke-Expression"));
    expect(inner).not.toContain("-File");
    // 윈도우 명령줄 한도(약 32,000자)를 넘지 않는다.
    expect(script.length * 8 / 3).toBeLessThan(16_000);
  });

  it("나뉘어 들어온 서버 출력에서 표시 줄만 찾는다", () => {
    const { createMarkReader } = createRequire(import.meta.url)("../electron/screen-banner.cjs") as { createMarkReader(onChange: (active: boolean) => void): (chunk: Buffer) => void };
    const seen: boolean[] = []; const read = createMarkReader((active) => seen.push(active));
    for (const chunk of ["로그\n@@wam-screen-", "control on\n로그 @@wam-screen-control off\n", "@@wam-screen-control off\r\n"]) read(Buffer.from(chunk));
    expect(seen).toEqual([true, false]);
  });

  it("눌러라고 하지 않아도 화면에 있는 이름을 말하면 누른다", async () => {
    const items = ["저장", "확인", "삭제", "글꼴 바꾸기"].map((name, index) => element(index + 1, name));
    const { service, helper } = setup({ view: view(items) }); service.save({ enabled: true }); await service.start(1, 1);
    for (const [said, element] of [["저장", 1], ["확인이요", 2], ["저장해 줘", 1], ["글꼴 바꾸기", 4]] as const) {
      expect(await service.command(1, said)).toMatchObject({ handled: true, by: "rule" });
      expect(helper.act).toHaveBeenLastCalledWith([{ type: "click", element }]);
    }
    // 이어 말한 이름은 하나씩 하고 나머지를 돌려준다.
    expect(await service.command(1, "저장 확인", { mode: "loose" })).toMatchObject({ handled: true, rest: "확인" });
    const count = helper.act.mock.calls.length;
    // 되돌리기 어려운 것은 이름만으로 누르지 않고, 이름 뒤에 다른 말이 있으면 고르지 않는다.
    for (const said of ["삭제", "저장 위치 바꿔 줘"]) expect(await service.command(1, said, { mode: "loose" })).toEqual({ handled: false });
    expect(helper.act.mock.calls.length).toBe(count);
  });

  it("이름과 다른 말은 결정 모델이 확실할 때만 고른다", async () => {
    const items = ["저장", "확인"].map((name, index) => element(index + 1, name));
    for (const [choice, handled] of [["e1", true], ["none", false]] as const) {
      const { service } = setup({ view: view(items), decide: { choice, probability: 0.9 } }); service.save({ enabled: true }); await service.start(1, 1);
      expect((await service.command(1, "이거 보관해 둘래", { mode: "loose" })).handled).toBe(handled);
      // 적어서 시킨 말은 짐작하지 않고 AI에게 맡긴다.
      expect((await service.command(1, "이거 보관해 둘래")).handled).toBe(false);
    }
  });

  it("말하는 중에는 이름 하나로 누르지 않고, 결정 모델이 아주 확실할 때만 먼저 한다", async () => {
    const items = ["저장", "확인"].map((name, index) => element(index + 1, name));
    for (const [probability, handled] of [[0.8, false], [0.95, true]] as const) {
      const { service, decide } = setup({ view: view(items), decide: { choice: "e1", probability } }); service.save({ enabled: true }); await service.start(1, 1);
      expect((await service.command(1, "저장", { mode: "partial", done: ["'확인'을(를) 눌렀습니다"] })).handled).toBe(handled);
      expect(decide).toHaveBeenLastCalledWith("저장", expect.objectContaining({ none: expect.any(String) }), { alreadyDone: ["'확인'을(를) 눌렀습니다"] });
    }
    // 뒤에 다른 이름이 이어지면 결정 모델 없이도 앞의 것을 먼저 한다.
    const { service } = setup({ view: view(items) }); service.save({ enabled: true }); await service.start(1, 1);
    expect((await service.command(1, "저장", { mode: "partial" })).handled).toBe(false);
    expect(await service.command(1, "저장 확인", { mode: "partial" })).toMatchObject({ handled: true, rest: "확인" });
  });
});
