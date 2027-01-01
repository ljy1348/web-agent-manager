import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionLoader, createWebSession, requireAuth, requireCsrf } from "../src/server/core/auth";
import type { AppConfig } from "../src/server/core/config";
import { openDatabase } from "../src/server/core/database";
import { TextError } from "../src/server/core/text-error";
import { createPhoneRouter } from "../src/server/routes/phone-routes";
import { AgentBridge } from "../src/server/services/agent-bridge";
import { ChatPhoneService } from "../src/server/services/chat-phones";
import { hiddenBoxes, isSecret, labelOf, pressOf, sameAim, samePress, snapshot, typesFirst } from "../src/server/services/phone-screen";
import { CredentialVault } from "../src/server/services/credential-vault";
import { authenticateFederationAgent, createFederationAgentToken, FederationService } from "../src/server/services/federation";
import { ChatPromptQueueService } from "../src/server/services/chat-prompt-queue";
import { MobileDeviceTrustService } from "../src/server/services/mobile-device-trust";
import { PhoneHub, type PhoneRequest } from "../src/server/services/phone-hub";
import { PhoneMains, PhoneRelay } from "../src/server/services/phone-relay";
import { SessionManager } from "../src/server/services/session-manager";
import type { ToolApprovals } from "../src/server/services/tool-approvals";
import { lateAnswerKit } from "./late-answer-kit";
import { WAM_PAGE_ID, type PhoneElement, type PhoneReply, type PhoneScreen, type PhoneState, type PhoneVerdict } from "../src/shared/phones";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// 휴대폰 조작 API만 있는 WAM 한 대
async function computer(approvalWaitMs = 5_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wam-phone-")); const config = { rootDir: root, homeDir: root, dataDir: root, sessionTtlHours: 1, sessionIdleMinutes: 60 } as unknown as AppConfig;
  const database = openDatabase(config);
  database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1, 'boss', 'x', 'admin'); INSERT INTO projects(id, name, path) VALUES (1, 'a', '/a')");
  database.exec("INSERT INTO chats(id, project_id, provider, title, tmux_name, status) VALUES (1, 1, 'codex', '장보기', 't1', 'running'), (2, 1, 'grok', '다른 채팅', 't2', 'running')");
  database.exec("INSERT INTO audit_logs(user_id, action, target_type, target_id) VALUES (1, 'chat.prompt', 'chat', '1')");
  const wake = vi.fn(async (_token: string) => undefined);
  const hub = new PhoneHub({ database, push: { canWake: (token) => token === "push", wake }, wakeMs: 3_000, pollMs: 300 });
  const mains = new PhoneMains(); const states: PhoneState[] = [];
  const phones = new ChatPhoneService({ database, sources: [hub, mains], transport: { phoneState: (state) => states.push(state) }, approvalWaitMs });
  const app = express(); app.use(express.json({ limit: "2mb" })); app.use(createSessionLoader(database, 60)); app.use(authenticateFederationAgent(database)); app.use("/api", requireAuth, requireCsrf);
  app.use("/api", createPhoneRouter({ phones, hub, mains, trust: new MobileDeviceTrustService(database) }));
  app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(error instanceof TextError ? error.statusCode : 500).json({ error: error.message }); });
  const server = http.createServer(app); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); database.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const audits = (action: string): Array<{ user_id: number | null; details: Record<string, unknown> }> => (database.prepare("SELECT user_id, details FROM audit_logs WHERE action = ? ORDER BY id").all(action) as Array<{ user_id: number | null; details: string }>).map((row) => ({ user_id: row.user_id, details: JSON.parse(row.details) as Record<string, unknown> }));
  return { root, config, database, hub, mains, phones, states, wake, url, audits };
}
type Computer = Awaited<ReturnType<typeof computer>>;

const box = (index: number): PhoneElement["box"] => [0, index * 100, 1000, index * 100 + 100];
const button = (index: number, name: string, extra: Partial<PhoneElement> = {}): PhoneElement => ({ ref: `e${index}`, role: "button", name, box: box(index), depth: 1, ...extra });

// 앱이 하는 대로 물으러 오고, 누르기 바로 앞에 지금 화면을 보내 해도 되는지 묻고, 된다고 할 때만 누르는 가짜 휴대폰
class FakePhone {
  elements: PhoneElement[] = [button(1, "검색"), button(2, "장바구니")];
  app = "shop";
  replies: Array<Partial<PhoneReply>> = [];
  // 실제로 누른 것
  readonly pressed: Array<Extract<PhoneRequest, { type: "act" }>> = [];
  // 화면의 그 밖의 정보(대화상자, 뒤에 비치는 화면, WAM 화면)
  extra: Partial<PhoneScreen> = {};
  // 누른 뒤의 답을 바꾼다
  late: Partial<PhoneReply> = {};
  // 서버에 물은 답을 받는 사이
  afterCheck: () => void = () => undefined;
  // 일을 넘겨받고 사용자가 손을 떼기를 기다리는 동안
  beforeCheck: () => void | Promise<void> = () => undefined;
  readonly done: PhoneRequest[] = [];
  onAct: (request: PhoneRequest) => void = () => undefined;
  private live = true;
  private running?: Promise<void>;

  private constructor(private readonly main: Computer, private readonly headers: Record<string, string>) {}

  // 관리자 계정에 등록한 기기로 로그인한 앱을 만든다.
  static add(main: Computer, name = "갤럭시"): FakePhone {
    main.database.prepare("INSERT INTO mobile_trusted_devices(id, user_id, public_key, key_fingerprint, label) VALUES (?, 1, 'k', ?, ?)").run(name, name, name);
    const session = createWebSession(main.database, main.config, 1, name)!;
    const phone = new FakePhone(main, { "content-type": "application/json", cookie: `web_agent_manager_session=${session.token}`, "x-csrf-token": session.csrfToken });
    cleanups.push(() => phone.stop()); return phone;
  }

  async post(route: string, body: unknown): Promise<{ status: number; body: { verdict?: PhoneVerdict; request?: (PhoneRequest & { id: string }) | null; keep?: boolean; error?: string } }> {
    const reply = await fetch(`${this.main.url}/api/mobile/phone/${route}`, { method: "POST", headers: this.headers, body: JSON.stringify(body) });
    return { status: reply.status, body: await reply.json() as never };
  }

  async enable(enabled = true, pushToken: string | null = "push"): Promise<void> { expect((await this.post("register", { enabled, app: 23, pushToken })).status).toBe(200); }

  // 이어 두고 시키는 일을 한다.
  start(): void {
    this.running = (async () => {
      let answer: unknown = null;
      while (this.live) {
        const { status, body } = await this.post("next", { answer }).catch(() => ({ status: 0, body: {} as { request?: null } }));
        answer = null; if (status !== 200) return; if (!body.request) continue;
        this.done.push(body.request);
        let next = body.request.type === "release" ? undefined : this.replies.shift(); const { request } = body;
        if (request.type === "act" && !next) {
          await this.beforeCheck(); if (await this.confirm(request)) { if (this.late.acted !== false) { this.pressed.push(request); this.onAct(request); } } else next = { status: "changed" };
        }
        const image = body.request.type === "read" && body.request.screenshot ? { image: { data: "AAAA", mimeType: "image/jpeg" } } : {};
        answer = { id: body.request.id, status: "ok", ...image, screen: this.screen(), ...next, ...this.late };
      }
    })();
  }

  // 답을 받은 뒤 한 번 더 읽어, 겨눈 것이나 허용한 화면이 그사이 바뀌었으면 다시 묻는다(PhoneControlService.confirm과 PhoneScreen.same).
  private async confirm(request: Extract<PhoneRequest, { type: "act" }> & { id: string }): Promise<boolean> {
    const size = ({ box: [left, top, right, bottom] }: PhoneElement): number => (right - left) * (bottom - top); const { ref, x = 0, y = 0 } = request.at ?? {};
    const still = (name: string, clock: string): string => name.replace(new RegExp(clock, "g"), "#");
    // 겨눈 것과 그대로 있어야 하는 글. 누르려던 점이 지금 자리에서 벗어났으면 다른 것이다.
    const point = (screen: PhoneScreen): PhoneElement | undefined => screen.elements.find((item) => item.ref && item.ref === ref);
    const stays = (was: PhoneElement | undefined, is: PhoneElement | undefined): boolean => { if (!was || !is) return was === is; const [px, py] = [(was.box[0] + was.box[2]) >> 1, (was.box[1] + was.box[3]) >> 1]; return px >= is.box[0] && px < is.box[2] && py >= is.box[1] && py < is.box[3]; };
    const seen = ({ package: name, elements, wam }: PhoneScreen, { clock }: PhoneVerdict): string => {
      const found = elements.filter((item) => item.ref && (ref ? item.ref === ref : x >= item.box[0] && x < item.box[2] && y >= item.box[1] && y < item.box[3])).sort((left, right) => size(left) - size(right))[0];
      return JSON.stringify([name, wam, found && [found.ref, found.role, found.name.replace(/[\d.,:%+\-−▲▼]+/g, "#")], clock && elements.map((item) => [still(item.name, clock), item.value, item.states])]);
    };
    for (let turn = 0; turn < 5; turn += 1) {
      const before = this.screen(); const { verdict } = (await this.post("check", { id: request.id, screen: request.at && before })).body; if (!verdict?.go) return false;
      this.afterCheck(); if (!request.at || stays(point(before), point(this.screen())) && seen(before, verdict) === seen(this.screen(), verdict)) return true;
    }
    return false;
  }

  async stop(): Promise<void> { this.live = false; await this.running; }
  screen(): PhoneScreen { return { app: this.app === "shop" ? "쇼핑" : this.app, package: this.app, width: 1000, height: 2000, elements: this.elements, ...this.extra }; }
  acts(): string[] { return this.pressed.map((request) => `${request.action} ${request.at?.name ?? `${request.at?.x},${request.at?.y}`}`); }
}

type RelayedAnswer = { reply?: PhoneReply; error?: string };
// 메인에 일을 시키는 다른 컴퓨터. 해도 되는지 물으면 늘 정한 답(verdict)을 한다.
function otherComputer(main: Computer, verdict: () => { status?: number; body: unknown } = () => ({ body: { verdict: { go: true } } })) {
  const queue: unknown[] = []; const waiting = new Map<string, (answer: RelayedAnswer) => void>(); const asked: PhoneScreen[] = [];
  const reply = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: Buffer.from(JSON.stringify(body)) });
  const request = async (_node: string, route: string, _method: string, body: { id: string; screen: PhoneScreen; answer: RelayedAnswer }) => {
    if (route.endsWith("/next")) { for (let turn = 0; turn < 20 && !queue.length; turn += 1) await new Promise((resolve) => setTimeout(resolve, 10)); return reply({ request: queue.shift() ?? null }); }
    if (route.endsWith("/check")) { asked.push(body.screen); const answer = verdict(); return reply(answer.body, answer.status); }
    if (route.endsWith("/answer")) waiting.get(body.id)?.(body.answer);
    return reply({ ok: true });
  };
  const node = { id: "pc", name: "윈도우", access: "full", status: "online", created_by: 1 };
  const relay = new PhoneRelay({ list: () => [node], get: () => node, request } as unknown as ConstructorParameters<typeof PhoneRelay>[0], main.hub);
  relay.start(); cleanups.push(() => relay.stop());
  // 적은 그대로 메인에 시키고 답을 받는다.
  const order = (command: unknown): Promise<RelayedAnswer> => new Promise((resolve) => { const id = `r${waiting.size}`; waiting.set(id, resolve); queue.push({ id, phone: "갤럭시", by: { chatId: 1, title: "장보기" }, command }); });
  return { order, asked };
}
// 켜 둔 휴대폰 한 대가 있는 메인
async function mainWithPhone() { const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); return { main, phone }; }
const tap = (ref: string, extra: object = {}): object => ({ type: "act", action: "tap", at: { ref }, ...extra });

// 결제 카드가 뜨기를 기다린다.
const card = async (computer: Computer, chatId = 1) => { await vi.waitFor(() => expect(computer.phones.state(chatId).approval).not.toBeNull()); return computer.phones.state(chatId).approval!; };

describe("휴대폰에서 돈이 나가는 조작 알아보기 (#372)", () => {
  const press = (name: string, pays = false, extra: Partial<PhoneElement> = {}) => pressOf({ type: "act", action: "tap", at: { ref: "e9" } }, { app: "x", package: "x", width: 1000, height: 2000, elements: [{ role: "text", name: "합계 12,000원", box: box(0), depth: 1 }, button(9, name, extra)] }, pays);
  // 이름만으로 분명한 결제 단추는 AI가 밝히지 않아도 묻는다.
  it.each(["결제하기", "결제 하기", "결제 진행하기", "결제하기(12,000원)", "구매하기(2)", "12,000원 결제하기", "28,000원 결제", "모두 동의하고 결제하기", "밀어서 결제", "주문 완료하기", "송금하기", "Place your order", "Buy now", "Pay $12.00", "支払う", "购买", "立即购买"])("AI가 밝히지 않아도 묻는다: %s", (name) => { expect(press(name)).not.toBeNull(); });
  // 그 밖에는 글로 짐작하지 않는다. AI가 돈이 나간다고 밝히면 이름이 무엇이든 묻는다.
  it.each(["확인", "이체", "주문", "배달 주문", "시작하기", "무료 체험 시작하기", "구독하기", "구매 5,678", "구매 후기", "결제 내역", "결제 취소하기", "결제 비밀번호 변경하기", "충전소", "주문확인", "카카오페이", "Samsung Pay", "엄마 치킨 주문할게요 오후 3:21", "스타벅스 28,000원 결제", ""])("AI가 밝힐 때만 묻는다: %s", (name) => { expect(press(name)).toBeNull(); expect(press(name, true)).toMatchObject({ kind: "payment" }); });
  it("결제 수단을 고르는 것과 글만 넣는 것은 묻지 않고, 카드에 단추와 합계를 적는다", () => {
    expect(press("신용카드 결제하기", false, { role: "radio" })).toBeNull(); expect(press("확인", true)!.what).toContain("합계 12,000원");
    const type = { type: "act", action: "type", at: { ref: "e9" }, text: "1" } as const; const screen: PhoneScreen = { app: "x", package: "x", width: 1000, height: 2000, elements: [button(9, "받는 사람", { role: "edit" })] }; expect(pressOf(type, screen, true)).toBeNull(); expect(pressOf({ ...type, submit: true }, screen, true)).not.toBeNull();
  });
});

describe("고른 것이 지금 화면에서도 그것인지 (#372)", () => {
  const screen = (...elements: PhoneElement[]): PhoneScreen => ({ app: "x", package: "x", width: 1000, height: 2000, elements });
  const tap = { type: "act", action: "tap", at: { ref: "e1" } } as const;
  // 처음 본 이름과 누르기 바로 앞의 이름
  it.each([
    ["타임딜 02:11:09 우유 1L 3,200원", "타임딜 02:11:07 우유 1L 3,200원", true], ["삼성전자 71,200 0.52%", "삼성전자 71,300 0.66%", true], ["재전송 (28초)", "재전송 (25초)", true], ["검색 겨울 패딩", "검색 니트 특가", true],
    ["타임딜 02:11:09 우유 1L 3,200원", "타임딜 02:11:07 라면 5개 3,200원", false],
    ["재생", "일시정지", false], ["코스피 2,712.14 ▲ 12.30 0.45%", "코스피 2,710.02 ▼ 2.12 0.08%", true],
    ["삼성전자 71,200원 -370원 (0.5%)", "삼성전자 71,300원 -360원 (0.5%)", true], ["도지코인 215 1.42%", "도지코인 216 1.51%", true], ["Apple $231.45 0.52%", "Apple $231.60 0.58%", true],
  ])("%s → %s: %s", (before, after, same) => { expect(sameAim(tap, screen(button(1, before)), screen(button(1, after)))).toBe(same); });

  it("목록이 밀려 숫자만 다른 줄이 그 자리에 왔으면 다른 것이다", () => {
    const rows = ["우유 02:11:09 남음", "우유 05:30:00 남음"];
    expect(sameAim(tap, screen(button(1, rows[0]), button(2, rows[1])), screen(button(1, rows[1]), button(2, rows[0])))).toBe(false);
  });

  it("시각이나 수량만 다른 것이 여럿이면 숫자까지 같아야 한다", () => {
    const times = (...names: string[]): PhoneScreen => screen(...names.map((name, index) => button(index + 1, name)));
    expect(sameAim(tap, times("오후 2:00", "오후 3:00"), times("오후 2:00", "오후 3:00"))).toBe(true); expect(sameAim(tap, times("오후 2:00", "오후 3:00"), times("오후 3:00", "오후 4:00"))).toBe(false);
  });

  it("추천 검색어가 도는 검색창은 같은 자리에 있을 때만 같은 것으로 본다", () => {
    const search = (index: number, name: string) => button(1, name, { id: "search_bar", box: box(index) });
    expect(sameAim(tap, screen(search(1, "겨울 패딩")), screen(search(1, "니트 특가")))).toBe(true); expect(sameAim(tap, screen(search(1, "겨울 패딩")), screen(search(2, "니트 특가")))).toBe(false);
    // 검색 결과의 줄은 같은 id가 여럿이다.
    const row = (index: number, name: string) => button(index, name, { id: "search_result_item" }); expect(sameAim(tap, screen(row(1, "우유"), row(2, "라면")), screen(row(1, "라면"), row(2, "김")))).toBe(false);
  });

  it("금액이 단추보다 뒤에 읽혀도 금액이 바뀌면 다른 결제다", () => {
    const press = (price: string) => pressOf(tap, screen(button(1, "결제하기"), { role: "text", name: `합계 ${price}`, box: box(0), depth: 1 }))!;
    expect(samePress(press("12,000원"), press("12,000원"))).toBe(true); expect(samePress(press("12,000원"), press("19,000원"))).toBe(false);
  });
});

describe("채팅의 AI가 휴대폰을 조작하기 (#372)", () => {
  it("할인율과 금액이 한 줄에 있어도, 기다리는 사이 금액이 바뀌면 다시 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    const draw = (price: string): void => { phone.elements = [{ role: "text", name: "맛있는 우유 1L", box: box(0), depth: 1 }, { role: "text", name: price, box: box(1), depth: 1 }, button(4, "구매하기")]; };
    draw("-30% 8,400원"); await main.phones.agentRead(1, {}); const paying = main.phones.agentAct(1, { action: "tap", ref: "e4" }); const asked = await card(main); draw("-10% 10,800원"); main.phones.approve(1, asked.id, true, 1);
    await vi.waitFor(() => expect(main.phones.state(1).approval?.id ?? asked.id).not.toBe(asked.id)); expect(phone.pressed).toHaveLength(0); expect((await card(main)).summary).toContain("10,800원"); main.phones.approve(1, (await card(main)).id, false, 1); await paying;
  });

  it("서버를 다시 켠 뒤 휴대폰을 쓰기 전에 멈춰도 남는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); main.phones.stop(1, 1);
    expect((await main.phones.agentRead(1, {})).status).toBe("stopped"); main.phones.resume(1); expect((await main.phones.agentRead(1, {})).status).toBe("ok");
  });

  it("허용을 기다리는 사이에 광고 글이 바뀌어도 누르지만, 금액이 바뀌거나 AI가 다른 조작을 한 뒤면 다시 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    const draw = (banner: string, price: string): void => { phone.elements = [banner, "맛있는 우유 1L", "상품 설명 ".repeat(25).trim(), `합계 ${price}`].map((name, index): PhoneElement => ({ role: index ? "text" : "image", name, box: box(index), depth: 1 })).concat(button(5, "구매하기"), button(6, "찜")); };
    const pay = () => main.phones.agentAct(1, { action: "tap", ref: "e5" });
    draw("겨울 패딩 특가", "3,200원"); await main.phones.agentRead(1, {}); let paying = pay(); let asked = await card(main); draw("니트 모음전", "3,200원"); main.phones.approve(1, asked.id, true, 1);
    expect((await paying).status).toBe("ok"); expect(phone.pressed).toHaveLength(1);
    paying = pay(); asked = await card(main); draw("니트 모음전", "4,200원"); main.phones.approve(1, asked.id, true, 1);
    await vi.waitFor(() => expect(main.phones.state(1).approval?.id).not.toBe(asked.id)); asked = await card(main); expect(phone.pressed).toHaveLength(1);
    // 허용은 받았지만 누르지 못했고, 그 뒤에 AI가 다른 것을 했다.
    phone.late = { status: "user", acted: false }; main.phones.approve(1, asked.id, true, 1); expect((await paying).status).toBe("user"); phone.late = {};
    await main.phones.agentAct(1, { action: "tap", ref: "e6" }); draw("가을 세일", "4,200원"); await main.phones.agentRead(1, {}); paying = pay(); main.phones.approve(1, (await card(main)).id, false, 1); expect((await paying).status).not.toBe("ok");
  });

  // 처음 화면에서 물은 뒤, 기다리는 사이 바뀐 화면을 두고 허용한다. 새로 묻는지 준다.
  const text = (index: number, name: string): PhoneElement => ({ role: "text", name, box: box(index), depth: 1 });
  const edit = (index: number, name: string, value: string): PhoneElement => ({ ref: `e${index}`, role: "edit", name, value, box: box(index), depth: 1 });
  it.each<[string, PhoneElement[], PhoneElement[]]>([
    ["나눠 적은 금액", [text(0, "10"), text(1, "만원")], [text(0, "20"), text(1, "만원")]],
    ["수량 칸", [text(0, "합계 9,900원"), edit(1, "수량", "1")], [text(0, "합계 9,900원"), edit(1, "수량", "9")]],
    ["받는 사람", [text(0, "김민수에게"), text(1, "50,000원")], [text(0, "이영희에게"), text(1, "50,000원")]],
    ["상영 시각", [text(0, "강남 3관 14:00"), text(1, "28,000원")], [text(0, "강남 3관 19:00"), text(1, "28,000원")]], ["날짜", [text(0, "12월 30일"), text(1, "28,000원")], [text(0, "12월 31일"), text(1, "28,000원")]], ["좌석", [text(0, "H12"), text(1, "28,000원")], [text(0, "H13"), text(1, "28,000원")]],
    ["인원", [text(0, "예약 인원 2명"), text(1, "28,000원")], [text(0, "예약 인원 3명"), text(1, "28,000원")]], ["화면 위쪽의 받는 사람", [text(0, "김민수에게"), text(1, "안내 ".repeat(60).trim()), text(2, "50,000원")], [text(0, "이영희에게"), text(1, "안내 ".repeat(60).trim()), text(2, "50,000원")]],
    ["고른 결제 수단", [button(0, "카드", { role: "radio", states: ["checked"] }), button(1, "계좌", { role: "radio", states: ["unchecked"] }), text(2, "50,000원")], [button(0, "카드", { role: "radio", states: ["unchecked"] }), button(1, "계좌", { role: "radio", states: ["checked"] }), text(2, "50,000원")]],
    ["받는 계좌 칸", [edit(0, "받는 계좌", "110-1"), text(1, "50,000원")], [edit(0, "받는 계좌", "110-2"), text(1, "50,000원")]],
  ])("허용을 기다리는 사이 %s이 바뀌면 다시 묻는다", async (_name, before, after) => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const pay = button(9, "송금하기");
    phone.elements = [...before, pay]; await main.phones.agentRead(1, {}); const paying = main.phones.agentAct(1, { action: "tap", ref: "e9" }); const asked = await card(main);
    phone.elements = [...after, pay]; main.phones.approve(1, asked.id, true, 1); await vi.waitFor(() => expect(main.phones.state(1).approval?.id ?? asked.id).not.toBe(asked.id));
    expect(phone.pressed).toHaveLength(0); main.phones.approve(1, (await card(main)).id, false, 1); await paying;
  });

  // 흐른 시간은 물은 뒤 지난 만큼만 같은 것으로 본다.
  it.each<[string, string[], string[], boolean]>([
    ["따로 적힌 남은 시간", ["남은 시간", "04:59"], ["남은 시간", "04:19"], true], ["이름이 다른 남은 시간", ["결제 유효시간 14:59"], ["결제 유효시간 14:19"], true], ["분과 초", ["남은 시간 9분 32초"], ["남은 시간 8분 52초"], true], ["분만 적은 시간", ["10분 안에 결제"], ["9분 안에 결제"], true],
    ["상영 시각", ["강남 3관", "14:00"], ["강남 3관", "19:00"], false], ["사라진 할인가", ["이용권", "9,900원", "12,900원"], ["이용권", "12,900원"], false], ["나뉜 금액", ["9,900", "원", "12,900", "원"], ["12,900", "원"], false], ["몇 시간 뒤", ["2시간 후 픽업"], ["5시간 후 픽업"], false],
    ["새로 생긴 글", ["강남 3관"], ["강남 3관", "배송비 추가"], false], ["서로 바뀐 글", ["보내는 사람", "김민수", "받는 사람", "이영희"], ["보내는 사람", "이영희", "받는 사람", "김민수"], false],
  ])("허용한 결제와 견준다: %s", (_name, before, after, same) => {
    const press = (names: string[]) => pressOf({ type: "act", action: "tap", at: { ref: "e9" } }, { app: "x", package: "x", width: 1000, height: 2000, elements: [...names.map((name, index) => text(index, name)), text(8, "합계 28,000원"), button(9, "결제하기")] })!;
    expect(samePress(press(before), press(after))).toBe(same);
  });
  it("결제 카드는 AI가 읽은 화면이 아니라 누르기 바로 앞의 화면으로 만들어, 그사이 사라진 알림이나 흐른 시간 때문에 다시 묻지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const draw = (...top: string[]): void => { phone.elements = [...top.map((name, index) => text(index, name)), text(8, "합계 28,000원"), button(9, "결제하기")]; };
    draw("남은 시간", "04:59", "쿠폰 5,000원이 적용되었습니다"); await main.phones.agentRead(1, {}); draw("남은 시간", "04:58"); const paying = main.phones.agentAct(1, { action: "tap", ref: "e9" }); const asked = await card(main); expect(asked.summary).not.toContain("5,000원");
    draw("남은 시간", "04:57"); let turn = 0; phone.afterCheck = () => { turn += 1; if (turn === 1) draw("남은 시간", "04:56"); }; main.phones.approve(1, asked.id, true, 1); expect((await paying).status).toBe("ok"); expect(phone.acts()).toEqual(["tap 결제하기"]);
  });

  it("누르는 영역에 적힌 금액은 허용을 기다리는 사이에도 그대로여야 한다", () => {
    const press = (price: string) => pressOf({ type: "act", action: "tap", at: { ref: "e9" } }, { app: "x", package: "x", width: 1000, height: 2000, elements: [...["추천 상품", "배송지", "쿠폰", "포인트", "영수증"].map((name, index) => button(index, name)), button(7, `결제금액 ${price}`), button(9, "결제하기")] })!;
    expect(samePress(press("12,000원"), press("12,000원"))).toBe(true); expect(samePress(press("12,000원"), press("15,000원"))).toBe(false);
  });

  it("허용한 줄의 결제 단추만 누르고, 비용이 누르는 영역에 새로 생기면 다시 묻는다", () => {
    const press = (ref: string, ...elements: PhoneElement[]) => pressOf({ type: "act", action: "tap", at: { ref } }, { app: "x", package: "x", width: 1000, height: 2000, elements })!; const goods = ["우유 9,900원", "라면 9,900원"].flatMap((name, index) => [text(index * 2, name), button(index * 2 + 1, "구매하기")]); const same = ["", ""].flatMap((_name, index) => [text(index * 2, "9,900원"), button(index * 2 + 1, "구매하기")]);
    for (const list of [goods, same]) { expect(samePress(press("e1", ...list), press("e1", ...list))).toBe(true); expect(samePress(press("e3", ...list), press("e1", ...list))).toBe(false); }
    const order = (...more: PhoneElement[]) => press("e2", text(1, "상품 12,000원"), button(2, "결제하기"), ...more);
    expect(samePress(order(), order(button(3, "배송비 3,000원")))).toBe(false); expect(samePress(order(button(3, "겨울 패딩 특가")), order(button(3, "니트 모음전")))).toBe(true);
  });

  it("화면을 나눠 쓰면 카드에 그 앱의 이름을 적는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    phone.elements = [text(0, "영상"), { ...edit(5, "카드번호", ""), package: "bank" }]; phone.extra = { apps: { bank: "은행" } }; await main.phones.agentRead(1, {}); const typing = main.phones.agentAct(1, { action: "type", ref: "e5", text: "4111" }); expect(await card(main)).toMatchObject({ app: "은행", summary: "은행에 카드 정보 입력" }); main.phones.approve(1, main.phones.state(1).approval!.id, false, 1); await typing;
  });

  it("멈추기 전에 시킨 조작은 사용자가 다시 말한 뒤에 늦게 멈췄다고 답해도 다시 보내지 않고, 멈춘 뒤에는 쓰는 중으로 보이지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); await main.phones.agentRead(1, {}); const wrote = (at: number): unknown => main.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(at);
    phone.replies = [{ status: "stopped", agoMs: 0, screen: undefined }]; const now = Date.now(); wrote(now + 60_000); await expect(main.phones.agentAct(1, { action: "tap", ref: "e1" })).rejects.toThrow("멈추기 전에 시킨"); expect(phone.pressed).toEqual([]); expect(main.phones.state(1).stopped).toBe(false);
    wrote(now); phone.beforeCheck = () => { main.phones.stop(1, 1); main.phones.resume(1); }; await main.phones.agentAct(1, { action: "tap", ref: "e1" }).catch(() => undefined); expect(main.phones.state(1)).toMatchObject({ stopped: false, active: false });
  });

  it("줄마다 남은 시간이 흐르는 목록에서도 AI가 생각한 뒤에 누른다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const draw = (...clocks: string[]): void => { phone.elements = clocks.flatMap((clock, index) => [text(index * 2, clock), button(index * 2 + 1, "담기")]); };
    const now = vi.spyOn(Date, "now"); try {
      const start = 1_800_000_000_000; now.mockReturnValue(start); draw("04:59", "08:10"); await main.phones.agentRead(1, {}); now.mockReturnValue(start + 20_000); draw("04:39", "07:50");
      expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("ok");
    } finally { now.mockRestore(); }
  });

  it("허용한 뒤 브라우저의 주소 줄이 다시 보여도 같은 결제로 본다", () => {
    const press = (...top: PhoneElement[]) => pressOf({ type: "act", action: "tap", at: { ref: "e9" } }, { app: "x", package: "com.android.chrome", width: 1000, height: 2000, elements: [...top, text(8, "합계 28,000원"), button(9, "결제하기")] })!;
    expect(samePress(press(), press({ ref: "e1", role: "edit", name: "", id: "url_bar", value: "a.example", box: box(0), depth: 1 }))).toBe(true); expect(samePress(press(), press(edit(1, "받는 주소", "서울")))).toBe(false);
  });

  it("밀어서 하는 것은 어디까지 끌지 자리를 함께 적는다", () => {
    expect(snapshot({ app: "x", package: "x", width: 1000, height: 2000, elements: [{ role: "text", name: "밀어서 결제", box: [50, 1800, 950, 1900], depth: 0 }, text(1, "합계 12,000원")] })).toBe('- text "밀어서 결제" (x 50~950, y 1850)\n  - text "합계 12,000원"');
  });

  it("거래대금이 오르는 시세 줄은 같은 줄로 본다", () => {
    const quote = (price: string, amount: string): PhoneScreen => ({ app: "x", package: "x", width: 1000, height: 2000, elements: [button(1, `비트코인 BTC/KRW ${price} +1.25% ${amount}백만`), button(2, "이더리움 ETH/KRW 5,230,000 -0.35% 98,765백만")] });
    expect(sameAim({ type: "act", action: "tap", at: { ref: "e1" } }, quote("145,230,000", "354,123"), quote("145,240,000", "354,130"))).toBe(true);
  });

  it("이름이 같은 단추는 줄의 글까지 같아야 같은 것이다", () => {
    const list = (...names: string[]): PhoneScreen => ({ app: "x", package: "x", width: 1000, height: 2000, elements: names.flatMap((name, index) => [text(index * 2, name), text(index * 2, "3,200원"), button(index * 2 + 1, "담기")]) }); const tap = (ref: string) => ({ type: "act", action: "tap", at: { ref } } as const);
    const seen = list("우유", "라면", "김"); expect(sameAim(tap("e1"), seen, list("우유", "라면", "김"))).toBe(true); expect(sameAim(tap("e1"), seen, list("라면", "김", "빵"))).toBe(false); expect(sameAim(tap("e3"), seen, list("우유", "김", "빵"))).toBe(false);
    // 자리로 골라도 같다. 굴렀지만 같은 줄이고 번호도 그대로면 누른다.
    expect(sameAim({ type: "act", action: "tap", at: { x: 500, y: box(3)[1] + 5 } }, seen, list("우유", "김", "빵"))).toBe(false); expect(sameAim(tap("e3"), seen, { ...seen, elements: seen.elements.slice(3) })).toBe(true);
    // 배너가 돌아도 단추를 그대로 누른다. 이름 없는 목록은 굴린다.
    const home = (banner: string, page: string): PhoneScreen => ({ ...seen, elements: [{ ...button(0, ""), role: "list" }, text(0, banner), text(1, page), text(2, "오늘의 추천"), button(3, "더보기"), { ...button(4, ""), role: "list" }, text(4, "우유"), text(6, "많이 본 상품"), button(7, "더보기"), text(8, "라면")] });
    const [first, second] = [home("겨울 패딩 특가", "1/12"), home("니트 모음전", "2/12")]; for (const ref of ["e3", "e7"]) expect(sameAim(tap(ref), first, second)).toBe(true); expect(sameAim({ type: "act", action: "swipe", direction: "left", at: { ref: "e4" } }, first, second)).toBe(true);
    const renamed = { ...first, elements: first.elements.map((item) => item.name === "많이 본 상품" ? { ...item, name: "새로 나온 상품" } : item) }; expect(sameAim(tap("e7"), first, renamed)).toBe(false); expect(sameAim(tap("e3"), first, renamed)).toBe(true);
    // 줄마다 단추 바로 앞의 글이 같고 보이는 줄이 모두 바뀐 것도 안다.
    const shipped = (...names: string[]): PhoneScreen => ({ ...seen, elements: [...names.flatMap((name, index) => [text(index * 3, name), text(index * 3 + 1, "무료배송"), button(index * 3 + 2, "찜"), button(index + 20, "담기")]), text(9, "홈")] });
    for (const ref of ["e20", "e21"]) { expect(sameAim(tap(ref), shipped("우유", "라면"), shipped("김", "빵"))).toBe(false); expect(sameAim(tap(ref), shipped("우유", "라면"), shipped("우유", "라면"))).toBe(true); } expect(sameAim(tap("e20"), shipped("우유", "라면"), shipped("우유"))).toBe(true);
    const after = (...names: string[]): PhoneScreen => ({ ...seen, elements: names.flatMap((name, index) => [button(index, "담기"), text(index, name)]) }); expect(sameAim(tap("e0"), after("우유", "라면", "김"), after("라면", "김", "빵"))).toBe(false); expect(sameAim(tap("e0"), after("우유", "라면", "김"), after("우유", "라면", "김"))).toBe(true);
    // 맨 끝 줄은 뒤에 늘 같은 아래쪽 탭이 온다.
    const tabbed = (...names: string[]): PhoneScreen => ({ ...seen, elements: [...list(...names).elements, text(8, "홈"), text(9, "장바구니")] }); expect(sameAim({ type: "act", action: "tap", at: { x: 500, y: box(5)[1] + 5 } }, tabbed("우유", "라면", "김"), tabbed("라면", "김", "빵"))).toBe(false);
    // 줄마다 흐르는 남은 시간은 같고, 회차만 적힌 줄이 밀린 것은 다르다.
    expect(sameAim(tap("e3"), list("04:59", "08:10"), list("04:54", "08:05"))).toBe(true); expect(sameAim(tap("e3"), list("1회", "2회", "3회"), list("2회", "3회", "4회"))).toBe(false);
    // 한꺼번에 시킨 앞의 조작이 바꾼 수량은 보지 않는다.
    const cart = (count: string): PhoneScreen => ({ ...seen, elements: ["우유", "라면"].flatMap((name, index) => [text(index * 3, name), text(index * 3 + 1, count), button(index * 3 + 2, "더하기")]) }); expect(sameAim(tap("e2"), cart("1개"), cart("2개"))).toBe(true);
  });

  it("단추 뒤에 읽히는 최종 금액도 카드에 적고, 바뀌면 다른 결제로 본다", () => {
    const press = (...totals: string[]) => pressOf({ type: "act", action: "tap", at: { ref: "e1" } }, { app: "x", package: "x", width: 1000, height: 2000, elements: [text(0, "상품 12,000원"), button(1, "결제하기"), ...totals.map((name, index) => text(2 + index, name)), text(8, "추천 상품 7,700원")] })!;
    const before = press("최종 결제금액 15,000원"); expect(before.what).toContain("15,000원"); expect(before.what).not.toContain("7,700원"); expect(samePress(before, press("최종 결제금액 19,000원"))).toBe(false);
    expect(press("최종 결제금액", "15,000", "원").what).toContain("15,000");
  });

  it("결제하는 화면에서 글과 확인을 함께 시키면 글만 넣고, 넣은 뒤의 금액으로 다시 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const draw = (value: string): void => { phone.elements = [edit(1, "보낼 금액", value), button(2, "송금하기")]; };
    draw("10,000원"); await main.phones.agentRead(1, {}); phone.onAct = () => draw("100,000원");
    expect(await main.phones.agentAct(1, { action: "type", ref: "e1", text: "100000", submit: true, pays: true })).toMatchObject({ status: "ok", message: expect.stringContaining("확인은 누르지 않았습니다") as string }); expect(phone.pressed.at(-1)).toMatchObject({ text: "100000", submit: false });
    const entering = main.phones.agentAct(1, { action: "type", ref: "e1", text: "100000", submit: true, pays: true }); const asked = await card(main); expect(asked.summary).toContain("100,000원"); main.phones.approve(1, asked.id, true, 1); expect((await entering).status).toBe("ok"); expect(phone.pressed.at(-1)).toMatchObject({ submit: true });
  });

  it("카드 입력은 허용한 사이트에서만 하고, 카드 숫자판도 묻고, 자동 허용으로 넣은 것은 허용한 것으로 남기지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const typing = () => main.phones.agentAct(1, { action: "type", ref: "e2", text: "4111" });
    const at = (site: string): void => { phone.elements = [site.startsWith("b") ? { ...text(0, site), id: "url_bar" } : { ref: "e1", role: "edit", name: "", id: "url_bar", value: site, box: box(0), depth: 1 }, edit(2, "카드번호", "")]; };
    at("a.example"); await main.phones.agentRead(1, {}); let entering = typing(); const asked = await card(main); expect(asked.summary).toContain("a.example"); at("b.example"); main.phones.approve(1, asked.id, true, 1);
    await vi.waitFor(() => expect(main.phones.state(1).approval?.summary).toContain("b.example")); expect(phone.pressed).toHaveLength(0); main.phones.approve(1, (await card(main)).id, false, 1); await entering;
    main.phones.setAuto(1, true, 1); expect((await typing()).status).toBe("ok"); main.phones.setAuto(1, false, 1); entering = typing(); main.phones.approve(1, (await card(main)).id, false, 1); expect((await entering).status).toBe("denied");
    phone.app = "bank"; phone.elements = [text(0, "카드번호"), ...Array.from({ length: 10 }, (_item, index) => button(index + 1, String(index)))]; await main.phones.agentRead(1, {});
    entering = main.phones.agentAct(1, { action: "tap", ref: "e4" }); expect((await card(main)).kind).toBe("card"); main.phones.approve(1, (await card(main)).id, true, 1); expect((await entering).status).toBe("ok"); expect((await main.phones.agentAct(1, { action: "tap", ref: "e5" })).status).toBe("ok");
  });

  it("주소가 보이지 않는 다른 페이지로 넘어갔거나 옆 창의 앱이면 카드 입력을 다시 묻고, 넣는 사이에 자동 허용을 꺼도 허용으로 남기지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.app = "com.android.chrome"; const typing = (ref = "e2") => main.phones.agentAct(1, { action: "type", ref, text: "4111" });
    const denied = async (work: ReturnType<typeof typing>) => { main.phones.approve(1, (await card(main)).id, false, 1); expect((await work).status).toBe("denied"); };
    const page = (site?: string): void => { phone.elements = [...(site ? [{ ref: "e1", role: "edit", name: "", id: "url_bar", value: site, box: box(0), depth: 1 }] : []), edit(2, "카드번호", ""), button(3, "다음")]; };
    page("a.example"); await main.phones.agentRead(1, {}); const first = typing(); main.phones.approve(1, (await card(main)).id, true, 1); expect((await first).status).toBe("ok");
    // 굴려서 주소만 숨은 것은 같은 페이지다. 무엇을 눌러 넘어간 뒤에는 모른다.
    page(); expect((await typing()).status).toBe("ok"); expect((await main.phones.agentAct(1, { action: "tap", ref: "e3" })).status).toBe("ok"); await denied(typing());
    phone.elements = [edit(2, "카드번호", ""), { ...edit(4, "카드번호", ""), package: "other" }]; phone.app = "bank"; await main.phones.agentRead(1, {}); const bank = typing(); main.phones.approve(1, (await card(main)).id, true, 1); expect((await bank).status).toBe("ok"); await denied(typing("e4"));
    phone.app = "shop"; phone.elements = [edit(2, "카드번호", "")]; await main.phones.agentRead(1, {}); main.phones.setAuto(1, true, 1); phone.onAct = () => { main.phones.setAuto(1, false, 1); }; expect((await typing()).status).toBe("ok"); phone.onAct = () => undefined; await denied(typing());
  });

  it("주소 줄이 숨은 페이지에서도 허용한 결제를 다시 묻지 않고 누르고, 뒤로 간 뒤에는 카드 입력을 다시 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.app = "com.android.chrome"; let left = 59;
    const bar = { ref: "e1", role: "edit", name: "", id: "url_bar", value: "a.example", box: box(0), depth: 1 }; const draw = (...top: PhoneElement[]): void => { phone.elements = [...top, text(1, "합계 12,000원"), text(4, `남은 시간 ${left}초`), edit(2, "카드번호", ""), button(3, "결제하기")]; };
    draw(bar); await main.phones.agentRead(1, {}); draw(); await main.phones.agentRead(1, {}); const paying = main.phones.agentAct(1, { action: "tap", ref: "e3" }); const asked = await card(main);
    // 답을 받는 사이 광고 그림이 바뀌어 앱이 두 번 물었다. 아직 누르지 않았으므로 같은 페이지다.
    let turn = 0; phone.afterCheck = () => { turn += 1; left -= 1; draw(); phone.elements.push({ role: "image", name: "광고", box: box(6), depth: 1 }); };
    main.phones.approve(1, asked.id, true, 1); expect((await paying).status).toBe("ok"); expect(turn).toBe(2); expect(phone.acts().at(-1)).toBe("tap 결제하기");
    phone.afterCheck = () => undefined; draw(bar); await main.phones.agentRead(1, {}); const typing = () => main.phones.agentAct(1, { action: "type", ref: "e2", text: "4111" });
    const first = typing(); main.phones.approve(1, (await card(main)).id, true, 1); expect((await first).status).toBe("ok"); draw(); expect((await typing()).status).toBe("ok");
    // 무엇을 누르자마자 주소가 숨었으면, 카드는 처음부터 모르는 곳으로 뜨고 허용은 한 번에 듣는다.
    draw(bar); phone.elements.push(button(5, "약관 동의")); await main.phones.agentRead(1, {}); phone.onAct = () => draw(); expect((await main.phones.agentAct(1, { action: "tap", ref: "e5" })).status).toBe("ok"); phone.onAct = () => undefined;
    const second = main.phones.agentAct(1, { action: "tap", ref: "e3" }); main.phones.approve(1, (await card(main)).id, true, 1); expect((await second).status).toBe("ok"); draw(bar); await main.phones.agentRead(1, {}); draw();
    await main.phones.agentAct(1, { action: "back" }); const after = typing(); main.phones.approve(1, (await card(main)).id, false, 1); expect((await after).status).toBe("denied");
  });

  it("나눠 놓은 카드 칸과 이름이 칸에만 있는 숫자판도 카드 정보로 본다", () => {
    const cell = (index: number, extra: Partial<PhoneElement> = {}): PhoneElement => ({ ref: `e${index}`, role: "edit", name: "", hint: "0000", value: "4111", box: [index * 200, 0, index * 200 + 180, 100], depth: 1, ...extra });
    const screen = (elements: PhoneElement[]): PhoneScreen => ({ app: "x", package: "x", width: 1000, height: 2000, elements });
    const cells = screen([text(9, "결제 정보"), cell(0, { name: "카드번호" }), cell(1), cell(2), cell(3), { ...cell(4), box: [0, 300, 900, 400], hint: "받는 분" }]);
    expect(hiddenBoxes(cells)).toHaveLength(4); expect(snapshot(cells).match(/4111/g)).toHaveLength(1); expect(pressOf({ type: "act", action: "type", at: { ref: "e2" }, text: "1" }, cells)?.kind).toBe("card");
    const pad = Array.from({ length: 10 }, (_item, index) => button(index + 10, String(index))); const tap = { type: "act", action: "tap", at: { ref: "e12" } } as const;
    expect(pressOf(tap, screen([cell(0, { hint: "카드번호" }), ...pad]))?.kind).toBe("card"); expect(isSecret(tap, screen([cell(0, { hint: "인증번호" }), ...pad]))).toBe(true);
    expect(snapshot(screen([cell(0, { name: "유효기간 09/31", hint: "MM/YY" })]))).not.toContain("09/31"); expect(labelOf({ type: "act", action: "tap", at: { ref: "e0" } }, screen([cell(0, { name: "유효기간 09/31" })]))).not.toContain("09/31");
  });

  it("다른 관리자는 이 채팅이 쓰는 휴대폰의 결제를 허용하거나 자동 허용을 켜지 못하고, 거절과 멈추기는 할 수 있다", async () => {
    const main = await computer(); main.database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (2, 'second', 'x', 'admin')"); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기")]; await main.phones.agentRead(1, {});
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e1" }); const asked = await card(main); expect(() => main.phones.approve(1, asked.id, true, 2)).toThrow("쓰게 한 사람만"); expect(() => main.phones.setAuto(1, true, 2)).toThrow("쓰게 한 사람만");
    // 카드가 떠 있는 동안 다른 관리자가 말을 해도, 허용할 사람은 휴대폰을 쓰게 한 사람이다.
    main.database.exec("INSERT INTO audit_logs(user_id, action, target_type, target_id) VALUES (2, 'chat.prompt', 'chat', '1')"); expect(() => main.phones.approve(1, asked.id, true, 2)).toThrow("쓰게 한 사람만");
    main.phones.setAuto(1, false, 2); main.phones.approve(1, asked.id, false, 2); expect((await paying).status).toBe("denied");
  });

  it("휴대폰이 없는 다른 관리자가 도구를 불러도 앞서 뜬 카드는 휴대폰을 쓰게 한 사람만 허용한다", async () => {
    const main = await computer(50); main.database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (2, 'second', 'x', 'admin')"); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기")]; await main.phones.agentRead(1, {});
    expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("waiting_for_user"); const asked = await card(main);
    main.database.exec("INSERT INTO audit_logs(user_id, action, target_type, target_id) VALUES (2, 'chat.prompt', 'chat', '1')"); await expect(main.phones.agentRead(1, {})).rejects.toThrow();
    expect(main.phones.state(1).approval?.id).toBe(asked.id); expect(() => main.phones.approve(1, asked.id, true, 2)).toThrow("쓰게 한 사람만"); expect(main.phones.approve(1, asked.id, true, 1).approval).toBeNull();
  });

  it("멈추기 전에 줄을 선 조작은 바로 다시 쓰게 해도 하지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); await main.phones.agentRead(1, {}); let queued!: ReturnType<typeof main.phones.agentAct>;
    phone.beforeCheck = () => { queued ??= main.phones.agentAct(1, { action: "back" }); main.phones.stop(1, 1); main.phones.resume(1); };
    await main.phones.agentAct(1, { action: "home" }).catch(() => undefined); expect((await queued).status).toBe("stopped"); expect(phone.pressed).toHaveLength(0);
  });

  it("칸의 이름에 섞인 카드 값은 AI와 감사 기록에 주지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [edit(1, "CVC 123", "123"), text(2, "합계 9,900원"), button(3, "결제하기")]; expect((await main.phones.agentRead(1, {})).screen).not.toContain("123");
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e3" }); const asked = await card(main); expect(asked.summary).not.toContain("123"); main.phones.approve(1, asked.id, false, 1); await paying;
    const entering = main.phones.agentAct(1, { action: "tap", ref: "e1" }); await entering; expect(JSON.stringify(main.audits("phone.act"))).not.toContain("123");
  });

  it("옆으로 튕길 때는 손가락이 지나는 결제 손잡이까지 본다", () => {
    const elements = [button(1, "밀어서 결제", { box: [100, 100, 300, 200] }), text(2, "합계 9,900원")]; const swipe = (y: number) => pressOf({ type: "act", action: "swipe", at: { x: 500, y }, direction: "right" }, { app: "x", package: "x", width: 1000, height: 2000, elements });
    expect(swipe(150)).not.toBeNull(); expect(swipe(1_000)).toBeNull();
    // 손잡이에는 이름이 없고 옆에 글로만 적혀 있다. 끌어도 묻는다.
    elements[0] = button(1, "", { box: [100, 100, 200, 200] }); elements.push({ role: "text", name: "밀어서 결제", box: [250, 100, 900, 200], depth: 1 }); expect(swipe(150)).not.toBeNull();
    const drag = (toY: number) => pressOf({ type: "act", action: "drag", at: { ref: "e1" }, to: { x: 850, y: toY } }, { app: "x", package: "x", width: 1000, height: 2000, elements }); expect(drag(150)).not.toBeNull(); expect(drag(1_500)).toBeNull();
  });

  it("맡은 작업은 그 채팅에 예전에 말한 사람이 아니라 맡긴 사람의 휴대폰을 쓴다", async () => {
    const main = await computer(); main.database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (2, 'second', 'x', 'admin'); INSERT INTO audit_logs(user_id, action, target_type, target_id) VALUES (2, 'chat.prompt', 'chat', '2')");
    const phone = FakePhone.add(main); await phone.enable(); phone.start(); await expect(main.phones.agentRead(2, {})).rejects.toThrow();
    main.database.exec("INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status) VALUES ('d', 'k', 1, 2, 'x', 'sent')"); expect((await main.phones.agentRead(2, {})).status).toBe("ok");
    main.database.exec("UPDATE delegations SET completed_at = CURRENT_TIMESTAMP"); await expect(main.phones.agentRead(2, {})).rejects.toThrow();
  });

  it("한꺼번에 시킨 조작은 앞 조작으로 화면이 바뀌면 하지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); await main.phones.agentRead(1, {});
    phone.onAct = () => { phone.elements = [button(1, "삭제"), button(2, "보관")]; };
    const [first, second] = await Promise.all([main.phones.agentAct(1, { action: "tap", x: 500, y: 150 }), main.phones.agentAct(1, { action: "tap", x: 500, y: 150 })]);
    expect(first.status).toBe("ok"); expect(second.status).toBe("changed"); expect(phone.pressed).toHaveLength(1);
  });

  it("해도 된다고 했지만 휴대폰이 누르지 않았으면 허용을 남기고 기록을 바로잡는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기")]; await main.phones.agentRead(1, {});
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e1" }); const asked = await card(main); phone.late = { status: "user", acted: false }; main.phones.approve(1, asked.id, true, 1); expect((await paying).status).toBe("user");
    expect(main.audits("phone.act")).toHaveLength(1); expect(main.audits("phone.act_skipped")).toHaveLength(1);
    // 같은 결제는 다시 묻지 않고, 누른 뒤에는 다시 묻는다.
    phone.late = { acted: true }; expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("ok"); expect(main.audits("phone.act_skipped")).toHaveLength(1);
    const again = main.phones.agentAct(1, { action: "tap", ref: "e1" }); main.phones.approve(1, (await card(main)).id, false, 1); expect((await again).status).not.toBe("ok");
  });

  it("자는 휴대폰을 깨워 화면을 읽고 누르며, 누가 어느 채팅에서 시켰는지 남긴다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable();
    main.wake.mockImplementation(async () => { phone.start(); });
    expect(main.phones.agentList(1).phones).toEqual([{ name: "갤럭시", status: "asleep" }]);
    const bridge = new AgentBridge({ database: main.database, phones: main.phones, adapters: [], socketPath: "x" } as never);
    const read = await bridge.execute({ method: "phone.read", params: { sourceChatId: 1 } }) as Record<string, unknown>;
    expect(read).toMatchObject({ status: "ok", phone: "갤럭시", app: "쇼핑", size: "1000x2000" }); expect(read.image).toBeUndefined(); expect(read.screen).toContain('- button "검색" [ref=e1]');
    expect((await bridge.execute({ method: "phone.read", params: { sourceChatId: 1, screenshot: true } }) as Record<string, unknown>).image).toEqual({ data: "AAAA", mimeType: "image/jpeg" });
    phone.onAct = () => { phone.elements = [button(1, "우유")]; };
    expect((await bridge.execute({ method: "phone.act", params: { sourceChatId: 1, action: "tap", ref: "e1" } }) as Record<string, unknown>).screen).toContain("우유");
    expect(phone.done.at(-1)).toMatchObject({ type: "act", action: "tap", at: { ref: "e1", name: "검색" }, by: { chatId: 1, title: "장보기", computer: null } });
    expect(main.wake).toHaveBeenCalledTimes(1); expect(main.phones.state(1)).toMatchObject({ phone: "갤럭시", active: true, stopped: false });
    expect(main.audits("phone.use")).toEqual([{ user_id: 1, details: { phone: "갤럭시", chatId: 1, chat: "장보기" } }]);
    expect(main.audits("phone.act")).toEqual([{ user_id: 1, details: { phone: "갤럭시", chatId: 1, chat: "장보기", action: "tap", target: "검색" } }]);
    // 다른 채팅은 함께 쓰지 못한다.
    await expect(main.phones.agentRead(2, {})).rejects.toThrow("다른 채팅이 쓰고 있습니다");
  });

  it("켜지 않은 휴대폰과 옛 앱은 이유를 알리고, 등록하지 않은 앱의 요청은 받지 않는다", async () => {
    const main = await computer(); expect(main.phones.agentList(1).message).toContain("아이폰"); await expect(main.phones.agentRead(1, {})).rejects.toThrow("쓸 수 있는 휴대폰이 없습니다");
    const phone = FakePhone.add(main); expect(main.hub.list()).toEqual([{ id: "갤럭시", name: "갤럭시", status: "old" }]); await expect(main.phones.agentRead(1, {})).rejects.toThrow("새 앱");
    await phone.enable(false); await expect(main.phones.agentRead(1, {})).rejects.toThrow("휴대폰 조작이 꺼져"); expect((await phone.post("next", {})).status).toBe(403);
    expect((await phone.post("register", { enabled: true, app: 23, pushToken: "모르는 번호" })).body).toEqual({ keep: true }); expect((await phone.post("register", { enabled: true, app: 23, pushToken: "push" })).body).toEqual({ keep: false });
    await phone.enable(true, null); expect(main.hub.list()[0].status).toBe("away"); expect((await phone.post("next", {})).body).toEqual({ request: null, keep: true });
    // 브라우저로 로그인한 세션에는 기기가 없다.
    const session = createWebSession(main.database, main.config, 1)!;
    const plain = await fetch(`${main.url}/api/mobile/phone/register`, { method: "POST", headers: { "content-type": "application/json", cookie: `web_agent_manager_session=${session.token}`, "x-csrf-token": session.csrfToken }, body: "{\"enabled\":true}" });
    expect(plain.status).toBe(403);
    main.database.exec("UPDATE mobile_trusted_devices SET active = 0"); expect(main.hub.list()).toEqual([]);
    main.database.exec("UPDATE mobile_trusted_devices SET active = 1; UPDATE users SET role = 'user'"); expect(main.hub.list()).toEqual([]);
  });

  it("결제 단추만 묻고, 허용한 뒤 금액이 바뀌었으면 누르지 않고 다시 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    const pay = (price: string): PhoneElement[] => [{ role: "text", name: `합계 ${price}`, box: box(1), depth: 1 }, button(2, "결제하기"), button(3, "삭제"), button(4, "신용카드 결제", { role: "radio" })];
    phone.elements = pay("12,000원"); await main.phones.agentRead(1, {});
    await main.phones.agentAct(1, { action: "tap", ref: "e3" }); await main.phones.agentAct(1, { action: "tap", ref: "e4" }); expect(main.phones.state(1).approval).toBeNull();
    const pressing = main.phones.agentAct(1, { action: "tap", ref: "e2" }); const first = await card(main);
    expect(first).toMatchObject({ kind: "payment", phone: "갤럭시", app: "쇼핑" }); expect(first.summary).toContain("12,000원"); expect(phone.acts()).not.toContain("tap 결제하기");
    phone.elements = pay("99,000원"); main.phones.approve(1, first.id, true, 1);
    await vi.waitFor(() => expect(main.phones.state(1).approval?.summary).toContain("99,000원")); const second = await card(main); expect(phone.acts()).not.toContain("tap 결제하기");
    expect(() => main.phones.approve(1, first.id, true, 1)).toThrow("이미 끝난");
    main.phones.approve(1, second.id, true, 1); expect((await pressing).status).toBe("ok"); expect(phone.acts().filter((act) => act === "tap 결제하기")).toHaveLength(1);
    // 누를 때마다 묻고, 자리로 눌러도 묻는다. 거절하면 하지 않는다.
    const again = main.phones.agentAct(1, { action: "tap", x: 500, y: 250 }); main.phones.approve(1, (await card(main)).id, false, 1);
    expect(await again).toMatchObject({ status: "denied" }); expect(phone.acts()).toEqual(["tap 삭제", "tap 신용카드 결제", "tap 결제하기"]); expect(main.audits("phone.approval").map((row) => row.details.allow)).toEqual([true, true, false]);
  });

  it("이름 없는 자리와 이름이 애매한 단추는 AI가 돈이 나간다고 밝히면 묻고, 끌어서 결제하는 단추는 밝히지 않아도 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const { phones } = main;
    phone.elements = [text(0, "합계 9,900원"), button(1, "밀어서 결제하기"), button(2, "확인"), { ref: "e3", role: "list", name: "", states: ["scrollable"], box: [0, 0, 1000, 2000], depth: 0 }]; await phones.agentRead(1, {});
    await phones.agentAct(1, { action: "swipe", ref: "e3", direction: "up" }); await phones.agentAct(1, { action: "tap", x: 5, y: 1500 }); expect(phone.acts()).toEqual(["swipe ", "tap 5,1500"]);
    for (const params of [{ action: "drag", ref: "e1", to_x: 900, to_y: 150 }, { action: "tap", x: 5, y: 1500, pays: true }, { action: "tap", ref: "e2", pays: true }]) {
      const waiting = phones.agentAct(1, params); const asked = await card(main); expect(asked.summary).toContain("9,900원"); phones.approve(1, asked.id, false, 1); expect((await waiting).status).toBe("denied");
    }
  });

  it("결제 단추가 줄마다 있는 목록도 묻지 않고 위아래로 굴린다", async () => {
    const main = await computer(50); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    phone.elements = [{ ref: "e9", role: "list", name: "", states: ["scrollable"], box: [0, 0, 1000, 2000], depth: 0 }, button(9, "구매하기", { ref: "e1" }), button(10, "재주문하기", { ref: "e2" })]; await main.phones.agentRead(1, {});
    for (const params of [{ direction: "up" }, { ref: "e9", direction: "down" }, { ref: "e2", direction: "up" }]) expect((await main.phones.agentAct(1, { action: "swipe", ...params })).status).toBe("ok");
    expect((await main.phones.agentAct(1, { action: "swipe", ref: "e2", direction: "right" })).status).toBe("waiting_for_user");
  });

  it("휴대폰에서 허용하느라 번호가 새로 매겨져도 이름 없는 단추와 키보드의 확인을 다시 묻지 않는다", async () => {
    for (const params of [{ action: "tap" }, { action: "type", text: "10000", submit: true }]) {
      const main = await computer(50); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const draw = (ref: string): void => { phone.elements = [text(0, "합계 9,900원"), params.action === "tap" ? button(1, "", { ref }) : { ...edit(1, "보낼 금액", "10,000원"), ref }]; };
      draw("e1"); await main.phones.agentRead(1, {}); expect((await main.phones.agentAct(1, { ...params, ref: "e1", pays: true })).status).toBe("waiting_for_user"); draw("e7"); main.phones.approve(1, (await card(main)).id, true, 1);
      expect((await main.phones.agentAct(1, { ...params, ref: "e1", pays: true })).status).toBe("changed"); expect((await main.phones.agentAct(1, { ...params, ref: "e7", pays: true })).status).toBe("ok"); expect(phone.pressed).toHaveLength(1);
    }
  });

  it("다른 결제를 눌러도 거절한 단추는 기억하고, 사용자가 새로 시키면 잊는다", async () => {
    const main = await computer(50); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [text(0, "월 9,900원"), button(1, "시작하기"), button(2, "결제하기")]; await main.phones.agentRead(1, {});
    const tap = async (ref: string, pays = false) => (await main.phones.agentAct(1, { action: "tap", ref, ...(pays ? { pays } : {}) })).status;
    expect(await tap("e1", true)).toBe("waiting_for_user"); main.phones.approve(1, (await card(main)).id, false, 1); expect(await tap("e1")).toBe("denied");
    expect(await tap("e2")).toBe("waiting_for_user"); main.phones.approve(1, (await card(main)).id, true, 1); expect(await tap("e2")).toBe("ok");
    expect(await tap("e1")).toBe("waiting_for_user"); main.phones.approve(1, (await card(main)).id, false, 1); expect(await tap("e1")).toBe("denied");
    main.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now() + 1_000); expect(await tap("e1")).toBe("ok");
  });

  it("답이 없거나 답을 잃었거나 글을 쓴 뒤 거절해도 결제로 물은 단추를 잊지 않고, 거절한 뒤 새로 시키면 바로 다시 묻는다", async () => {
    const real = Date.now; let shift = 0; const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + shift); cleanups.push(() => clock.mockRestore());
    const main = await computer(50); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [text(0, "월 9,900원"), button(1, "시작하기")];
    const wrote = () => main.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now());
    const tap = async (pays = false): Promise<unknown> => { await main.phones.agentRead(1, {}); return (await main.phones.agentAct(1, { action: "tap", ref: "e1", ...(pays ? { pays } : {}) })).status; };
    // 답 없이 10분이 지나 카드가 끝나도 계속 묻는다.
    expect(await tap(true)).toBe("waiting_for_user"); shift += 6 * 60_000; expect(await tap()).toBe("waiting_for_user"); shift += 11 * 60_000; expect(await tap()).toBe("waiting_for_user");
    // 카드가 뜬 뒤 글을 쓰고 거절했다.
    wrote(); shift += 10; main.phones.approve(1, (await card(main)).id, false, 1); expect(await tap()).toBe("denied"); shift += 10; expect(await tap()).toBe("waiting_for_user");
    // 기다리는 쪽이 없을 때 거절하고 새로 시켰다.
    main.phones.approve(1, (await card(main)).id, false, 1); shift += 10; wrote(); shift += 10; expect(await tap(true)).toBe("waiting_for_user");
    // 허용받아 눌렀지만 휴대폰의 답을 잃었다.
    main.phones.approve(1, (await card(main)).id, true, 1); const { source } = (main.phones as unknown as { links: Map<number, { source: PhoneHub }> }).links.get(1)!; const send = source.send.bind(source);
    const lost = vi.spyOn(source, "send").mockImplementation(async (...args) => { const reply = await send(...args); if (args[1].type === "act") throw new Error("답을 잃음"); return reply; });
    await expect(main.phones.agentAct(1, { action: "tap", ref: "e1", pays: true })).rejects.toThrow("답을 잃음"); lost.mockRestore(); expect(phone.pressed).toHaveLength(1);
    expect(await tap()).toBe("waiting_for_user"); expect(phone.pressed).toHaveLength(1);
  });

  it("AI가 돌아간 뒤 허용하면 채팅에 알려 한 번만 누르고, 그사이 금액이 바뀌었으면 다시 묻는다 (#449)", async () => {
    const main = await computer(50); main.database.exec("UPDATE audit_logs SET created_at = datetime('now', '-1 minute')"); const kit = lateAnswerKit(main.database); cleanups.push(kit.close);
    const approvals = (main.phones as unknown as { approvals: ToolApprovals }).approvals; approvals.connect(kit.late); cleanups.push(() => approvals.close());
    const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [text(0, "합계 12,000원"), button(1, "결제하기")];
    const tap = async (): Promise<unknown> => { await main.phones.agentRead(1, {}); return (await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status; };
    expect(await tap()).toBe("waiting_for_user"); main.phones.approve(1, (await card(main)).id, true, 1); await vi.waitFor(() => expect(kit.sent).toEqual([{ chatId: 1, text: expect.stringContaining("허용했습니다") }]), { timeout: 5_000 }); expect(phone.pressed).toHaveLength(0);
    expect(await tap()).toBe("ok"); expect(phone.pressed).toHaveLength(1); expect(await tap()).toBe("waiting_for_user"); expect(phone.pressed).toHaveLength(1);
    main.phones.approve(1, (await card(main)).id, true, 1); phone.elements = [text(0, "합계 99,000원"), button(1, "결제하기")]; expect(await tap()).toBe("waiting_for_user"); expect(phone.pressed).toHaveLength(1);
    // 멈춘 뒤에는 이어서 하지 않는다.
    const { id } = await card(main); main.database.exec("INSERT INTO audit_logs(user_id, action, target_type, target_id) VALUES (1, 'chat.interrupt', 'chat', '1')"); expect(() => main.phones.approve(1, id, true, 1)).toThrow("작업을 멈춰서"); expect(phone.pressed).toHaveLength(1);
  });

  it("답에 싣지 않은 화면은 AI가 본 것으로 치지 않는다", async () => {
    const main = await computer(50); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기"), button(3, "우유 담기")]; await main.phones.agentRead(1, {});
    phone.elements = [button(1, "결제하기"), button(3, "맥주 담기")]; expect(await main.phones.agentAct(1, { action: "tap", ref: "e1" })).toMatchObject({ status: "waiting_for_user" });
    expect((await main.phones.agentAct(1, { action: "tap", ref: "e3" })).status).toBe("changed"); expect(phone.pressed).toHaveLength(0);
    expect((await main.phones.agentAct(1, { action: "tap", ref: "e3" })).status).toBe("ok");
  });

  it("승인을 기다리거나 거절당한 AI가 결제라고 밝히지 않고 같은 단추를 다시 눌러도 누르지 않는다", async () => {
    const main = await computer(50); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [text(0, "월 9,900원"), button(1, "시작하기")]; await main.phones.agentRead(1, {});
    expect((await main.phones.agentAct(1, { action: "tap", ref: "e1", pays: true })).status).toBe("waiting_for_user"); expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("waiting_for_user"); expect(phone.pressed).toHaveLength(0);
    main.phones.approve(1, (await card(main)).id, false, 1); expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("denied"); expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("waiting_for_user"); expect(phone.pressed).toHaveLength(0);
    main.phones.approve(1, (await card(main)).id, true, 1); expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("ok"); expect(phone.pressed).toHaveLength(1);
    // 허용받아 누른 뒤에는 이름이 같은 다른 단추를 묻지 않는다.
    expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("ok");
  });

  it("카드를 넣은 뒤 다른 앱으로 넘어가도, 허용은 넣은 앱에만 남는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const field = [button(1, "", { role: "edit", hint: "카드번호" })]; phone.elements = field; await main.phones.agentRead(1, {});
    phone.onAct = () => { phone.app = "bank"; }; const typing = main.phones.agentAct(1, { action: "type", ref: "e1", text: "4111", submit: true }); main.phones.approve(1, (await card(main)).id, true, 1); expect((await typing).status).toBe("ok");
    phone.onAct = () => undefined; const other = main.phones.agentAct(1, { action: "type", ref: "e1", text: "4111" }); main.phones.approve(1, (await card(main)).id, false, 1); expect((await other).status).toBe("denied");
    phone.app = "shop"; await main.phones.agentRead(1, {}); expect((await main.phones.agentAct(1, { action: "type", ref: "e1", text: "4111" })).status).toBe("ok");
  });

  it("카드 정보는 앱마다 한 번 묻고, 비밀번호는 사용자에게 맡긴다. 자동 허용이면 묻지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    const edit = (index: number, extra: Partial<PhoneElement>): PhoneElement => button(index, "", { role: "edit", ...extra });
    phone.elements = [{ role: "text", name: "카드번호", box: box(0), depth: 1 }, edit(1, { value: "4111111111111111" }), edit(2, { hint: "비밀번호", secret: true }), edit(3, { hint: "받는 분", value: "홍길동" }), button(4, "결제하기")];
    const read = String((await main.phones.agentRead(1, {})).screen); expect(read).not.toContain("4111"); expect(read).toContain("홍길동");
    const typing = main.phones.agentAct(1, { action: "type", ref: "e1", text: "4111" }); const asked = await card(main); expect(asked.kind).toBe("card"); expect(asked.summary).not.toContain("4111"); main.phones.approve(1, asked.id, true, 1); await typing;
    await main.phones.agentAct(1, { action: "type", ref: "e1", text: "4222" }); await main.phones.agentAct(1, { action: "type", ref: "e3", text: "김" });
    await expect(main.phones.agentAct(1, { action: "type", ref: "e2", text: "비밀" })).rejects.toThrow("사용자가 휴대폰에서 직접 입력");
    expect(JSON.stringify(main.audits("phone.act"))).not.toMatch(/4222|비밀"/);
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e4" }); await card(main); main.phones.setAuto(1, true, 1); expect((await paying).status).toBe("ok"); expect(main.phones.state(1).approval).toBeNull();
    await main.phones.agentAct(1, { action: "type", ref: "e2", text: "비밀" }); main.phones.setAuto(1, false, 1);
    main.database.exec("INSERT INTO cli_prompt_automation_settings(id, browser_auto) VALUES (1, 1)"); const asking = main.phones.agentAct(1, { action: "tap", ref: "e4" }); await card(main);
    main.database.exec("UPDATE cli_prompt_automation_settings SET phone_auto = 1"); main.phones.releaseAuto(); expect((await asking).status).toBe("ok");
    expect(main.audits("chat.phone_auto").map((row) => row.details.enabled)).toEqual([true, false]);
  });

  it("화면이나 휴대폰에서 멈추면 바로 그만두고, 사용자가 다시 말하면 이어 한다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기")]; await main.phones.agentRead(1, {});
    const waiting = main.phones.agentAct(1, { action: "tap", ref: "e1" }); const queued = main.phones.agentRead(1, {}); await card(main);
    expect(main.phones.stop(1, 1)).toMatchObject({ stopped: true, active: false, approval: null }); expect((await waiting).status).toBe("stopped"); expect((await queued).status).toBe("stopped");
    await vi.waitFor(() => expect(phone.done.at(-1)?.type).toBe("release")); expect((await main.phones.agentRead(1, {})).status).toBe("stopped");
    // 표시를 거뒀으므로 다른 채팅이 쓸 수 있다.
    expect((await main.phones.agentRead(2, {})).status).toBe("ok"); main.phones.stop(2, 1);
    main.database.exec("UPDATE chats SET user_wrote_at = phone_stopped_at + 1 WHERE id = 1"); expect((await main.phones.agentRead(1, {})).status).toBe("ok");
    phone.replies = [{ status: "stopped", agoMs: 0, screen: undefined }];
    expect((await main.phones.agentRead(1, {})).status).toBe("stopped"); expect(main.phones.state(1).stopped).toBe(true); main.phones.resume(1); expect((await main.phones.agentRead(1, {})).status).toBe("ok");
    // 휴대폰에서 멈춘 뒤에 다시 시킨 것이면 한 번 더 부른다.
    main.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now()); phone.replies = [{ status: "stopped", agoMs: 60_000, screen: undefined }]; expect((await main.phones.agentRead(1, {})).status).toBe("ok");
  });

  it("잠김, 사용자의 손길, 바뀐 화면, 사진을 막은 앱을 그대로 알린다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); await main.phones.agentRead(1, {});
    phone.replies = [{ status: "locked", screen: undefined }, { status: "user", screen: undefined }, { status: "changed" }, {}, { imageBlocked: true, image: undefined, screen: { app: "은행", package: "bank", width: 1000, height: 2000, elements: [] } }];
    expect(await main.phones.agentAct(1, { action: "home" })).toMatchObject({ status: "locked", message: expect.stringContaining("잠금은 풀지 않습니다") as string });
    expect((await main.phones.agentAct(1, { action: "back" })).status).toBe("user"); expect(await main.phones.agentAct(1, { action: "tap", ref: "e1" })).toMatchObject({ status: "changed", screen: expect.stringContaining("검색") as string });
    const blocked = await main.phones.agentRead(1, { screenshot: true }); expect(blocked.message).toContain("화면 찍기를 막아"); expect(blocked.image).toBeUndefined();
    await expect(main.phones.agentAct(1, { action: "tap", ref: "e1" })).rejects.toThrow("그 번호가 없습니다"); await expect(main.phones.agentAct(1, { action: "tap", x: 5_000, y: 1 })).rejects.toThrow("화면(1000x2000)"); await expect(main.phones.agentAct(1, { action: "unlock" })).rejects.toThrow("action은");
    main.database.prepare("UPDATE chats SET preset_config_json = ? WHERE id = 1").run(JSON.stringify({ permissions: { sandbox: "read-only" } })); expect((await main.phones.agentRead(1, {})).status).toBe("ok"); await expect(main.phones.agentAct(1, { action: "home" })).rejects.toThrow("읽기 전용");
  });

  it("휴대폰이 여럿이면 이름으로 고르고, 다시 설치한 앱은 새 등록만 보인다", async () => {
    const main = await computer(); const [first, second] = [FakePhone.add(main), FakePhone.add(main, "태블릿")]; await first.enable(); await second.enable(); first.start(); second.start();
    main.database.exec("INSERT INTO mobile_trusted_devices(id, user_id, public_key, key_fingerprint, label) VALUES ('옛것', 1, 'k', 'old', '갤럭시')"); expect(main.hub.list().map((phone) => phone.id).sort()).toEqual(["갤럭시", "태블릿"]);
    await expect(main.phones.agentRead(1, {})).rejects.toThrow("등록된 휴대폰: "); expect((await main.phones.agentRead(1, { phone: "태블릿" })).phone).toBe("태블릿"); expect((await main.phones.agentRead(1, {})).phone).toBe("태블릿"); expect((await main.phones.agentRead(1, { phone: "갤럭시" })).phone).toBe("갤럭시");
  });

  it("연결된 컴퓨터의 채팅도 메인에 등록된 휴대폰을 쓰고, 메인의 기록에 그 컴퓨터가 남는다", async () => {
    const main = await computer(); const pc = await computer(); const vault = new CredentialVault(main.database, main.root); const federation = new FederationService(main.database, vault, "http://10.0.0.1:1"); cleanups.push(() => federation.close());
    const token = vault.put("system", "pc", "federation", "agent-token", createFederationAgentToken(pc.database, 1));
    main.database.prepare("INSERT INTO federation_nodes(id, name, base_url, token_credential_id, access, created_by) VALUES ('pc', '윈도우', ?, ?, 'full', 1)").run(pc.url, token);
    const relay = new PhoneRelay(federation, main.hub); cleanups.push(() => relay.stop()); const phone = FakePhone.add(main);
    relay.start(); await new Promise((resolve) => setTimeout(resolve, 100)); expect(pc.phones.list(1)).toEqual([]); relay.stop();
    await phone.enable(); phone.start(); relay.start(); await vi.waitFor(() => expect(pc.phones.list(1)).toHaveLength(1), 5_000);
    phone.elements = [button(1, "결제하기"), button(2, "장바구니")]; expect(await pc.phones.agentRead(1, { screenshot: true })).toMatchObject({ status: "ok", phone: "갤럭시", image: { data: "AAAA" } });
    // 결제는 그 컴퓨터가 모두 자동 허용했어도 메인이 하지 않고, 카드도 띄우지 않는다. AI가 결제라고 밝힌 것도 같다.
    for (const auto of [false, true]) {
      pc.phones.setAuto(1, auto, 1);
      for (const params of [{ ref: "e1" }, { ref: "e2", pays: true }]) expect(await pc.phones.agentAct(1, { action: "tap", ...params })).toMatchObject({ status: "refused", message: expect.stringContaining("휴대폰에서 직접") as string });
    }
    expect(phone.pressed).toEqual([]); expect(pc.phones.state(1).approval).toBeNull(); expect(main.phones.state(1).approval).toBeNull();
    pc.phones.setAuto(1, false, 1); expect((await pc.phones.agentAct(1, { action: "tap", ref: "e2" })).status).toBe("ok");
    expect(phone.done.at(-1)).toMatchObject({ by: { chatId: 1, title: "장보기", computer: "윈도우" } }); expect(main.audits("phone.act")).toEqual([{ user_id: null, details: { phone: "갤럭시", chatId: 1, chat: "장보기", computer: "윈도우", user: "boss", action: "tap", target: "장바구니" } }]);
    // 이 컴퓨터의 도구 호출이 끊긴 것은 메인이 모르지만, 휴대폰이 묻는 것에 이 컴퓨터가 안 된다고 답한다.
    const gone = new AbortController(); const pressed = phone.pressed.length; phone.beforeCheck = () => gone.abort(); await expect(pc.phones.agentAct(1, { action: "home" }, gone.signal)).rejects.toThrow(); await new Promise((resolve) => setTimeout(resolve, 300)); expect(phone.pressed).toHaveLength(pressed); phone.beforeCheck = () => undefined;
    // 휴대폰에서 멈춘 것은 그 컴퓨터의 채팅에 전한다.
    expect((await phone.post("stopped", { chatId: 1, computer: "윈도우", agoMs: 0 })).status).toBe(200); expect(pc.phones.state(1).stopped).toBe(true); expect(main.phones.state(1).stopped).toBe(false); pc.phones.resume(1); expect((await pc.phones.agentRead(1, {})).status).toBe("ok");
    // 같은 번호라도 메인의 채팅과는 다른 채팅이다.
    await expect(main.phones.agentRead(1, {})).rejects.toThrow("다른 채팅이 쓰고"); pc.phones.stop(1, 1); await vi.waitFor(() => expect(phone.done.at(-1)?.type).toBe("release")); expect((await main.phones.agentRead(1, {})).status).toBe("ok");
    await phone.enable(false); await vi.waitFor(async () => { await expect(pc.phones.agentRead(2, {})).rejects.toThrow("꺼져 있습니다"); });
    const session = createWebSession(pc.database, pc.config, 1)!;
    expect((await fetch(`${pc.url}/api/phones/relay/next`, { method: "POST", headers: { "content-type": "application/json", cookie: `web_agent_manager_session=${session.token}`, "x-csrf-token": session.csrfToken }, body: "{}" })).status).toBe(403);
  }, 20_000);

  it("다른 컴퓨터의 결제와 카드 입력은 그 컴퓨터가 된다고 해도 메인이 거절하고, 메인의 채팅은 허용받아 누른다", async () => {
    const { main, phone } = await mainWithPhone(); const pc = otherComputer(main);
    phone.elements = [button(1, "28,000원 결제"), { role: "text", name: "카드번호", box: box(2), depth: 1 }, button(3, "", { role: "edit" }), button(4, "확인")];
    const pays = { status: "refused", acted: false, message: expect.stringContaining("결제할 수 없습니다") as string };
    for (const command of [tap("e1"), tap("e4", { pays: true }), { type: "act", action: "tap", at: { x: 500, y: 150 } }, { type: "act", action: "long_press", at: { ref: "e1" } }, { type: "act", action: "swipe", direction: "right", at: { ref: "e1" } }, { type: "act", action: "drag", at: { ref: "e4" }, to: { ref: "e1" } }]) expect((await pc.order(command)).reply).toMatchObject(pays);
    expect((await pc.order({ type: "act", action: "type", at: { ref: "e3" }, text: "4111" })).reply).toMatchObject({ status: "refused", message: expect.stringContaining("카드 정보") as string });
    expect(phone.pressed).toEqual([]); expect(pc.asked).toEqual([]); expect(main.audits("phone.act")).toEqual([]);
    expect((await pc.order(tap("e4"))).reply?.status).toBe("ok"); expect(phone.pressed).toHaveLength(1);
    main.hub.release("갤럭시", { chatId: 1, title: "", userId: 1, computer: { id: "pc", name: "윈도우" } });
    await main.phones.agentRead(1, {}); const paying = main.phones.agentAct(1, { action: "tap", ref: "e1" }); main.phones.approve(1, (await card(main)).id, true, 1); expect((await paying).status).toBe("ok"); expect(phone.pressed).toHaveLength(2);
  });

  it("그 컴퓨터가 결제로 허용받았다고 답한 조작도 메인이 거절한다", async () => {
    const { main, phone } = await mainWithPhone(); const pc = otherComputer(main, () => ({ body: { verdict: { go: true, clock: "x" } } }));
    expect((await pc.order(tap("e2"))).reply).toMatchObject({ status: "refused", message: expect.stringContaining("결제할 수 없습니다") as string }); expect(phone.pressed).toEqual([]);
  });

  it("다른 컴퓨터는 WAM 화면을 누르거나 쓰지 못하고 내용도 받지 못하지만, 굴리고 나갈 수는 있다", async () => {
    const { main, phone } = await mainWithPhone(); const pc = otherComputer(main); phone.extra = { wam: true }; phone.elements = [button(1, "채팅 입력", { role: "edit" }), button(2, "허용")];
    for (const command of [tap("e2"), { type: "act", action: "tap", at: { x: 500, y: 250 } }, { type: "act", action: "type", at: { ref: "e1" }, text: "안녕", submit: true }, { type: "act", action: "drag", at: { ref: "e1" }, to: { ref: "e2" } }]) expect((await pc.order(command)).reply).toMatchObject({ status: "refused", message: expect.stringContaining("WAM 화면") as string });
    expect(phone.pressed).toEqual([]);
    for (const command of [{ type: "read", screenshot: false }, { type: "read", screenshot: true, hide: [] }]) { const { reply } = await pc.order(command); expect(reply).toMatchObject({ status: "ok", screen: { wam: true } }); expect(reply?.image).toBeUndefined(); expect(JSON.stringify(reply)).not.toMatch(/채팅 입력|허용/); }
    expect((await pc.order({ type: "act", action: "swipe", direction: "up", at: { x: 500, y: 1000 } })).reply?.status).toBe("ok"); expect((await pc.order({ type: "act", action: "home" })).reply?.status).toBe("ok"); expect(JSON.stringify(pc.asked)).not.toMatch(/채팅 입력|허용/);
  });

  it("다른 컴퓨터는 비밀번호와 인증번호를 넣지 못하고, 가릴 칸의 값과 그 칸이 보이는 사진을 받지 못한다", async () => {
    const { main, phone } = await mainWithPhone(); const pc = otherComputer(main);
    phone.elements = [button(1, "", { role: "edit", hint: "비밀번호", secret: true, value: "hunter2" }), button(2, "", { role: "edit", hint: "인증번호", value: "493817" }), button(3, "메모", { role: "edit", value: "우유" })];
    for (const at of [{ ref: "e1" }, { ref: "e2" }, { x: 500, y: 150 }]) expect((await pc.order({ type: "act", action: "type", at, text: "1234" })).reply).toMatchObject({ status: "refused", message: expect.stringContaining("비밀번호와 인증번호") as string });
    const read = await pc.order({ type: "read", screenshot: false }); expect(JSON.stringify(read)).not.toMatch(/hunter2|493817/); expect(JSON.stringify(read)).toContain("우유");
    const open = await pc.order({ type: "read", screenshot: true, hide: [box(1)] }); expect(open.reply?.image).toBeUndefined(); expect(open.reply?.message).toContain("사진을 주지 않습니다");
    expect((await pc.order({ type: "read", screenshot: true, hide: [box(1), box(2)] })).reply?.image).toBeDefined();
    expect((await pc.order({ type: "act", action: "type", at: { ref: "e3" }, text: "빵" })).reply?.status).toBe("ok"); expect(JSON.stringify(pc.asked)).not.toMatch(/hunter2|493817/); expect(phone.pressed).toHaveLength(1);
    phone.elements = [{ role: "text", name: "결제 비밀번호", box: box(0), depth: 1 }, ...Array.from({ length: 10 }, (_, index) => button(index + 1, String(index)))];
    expect((await pc.order(tap("e5"))).reply?.status).toBe("refused"); expect(phone.pressed).toHaveLength(1);
  });

  it("메인은 다른 컴퓨터가 적은 종류와 이름을 믿지 않고, 모르는 일이나 모르는 자리는 하지 않는다", async () => {
    const { main, phone } = await mainWithPhone(); const pc = otherComputer(main); phone.elements = [button(1, "결제하기"), button(2, "장바구니"), button(3, "")];
    expect((await pc.order({ type: "act", action: "tap", at: { ref: "e1", name: "검색", x: 500, y: 250 }, label: "검색" })).reply?.status).toBe("refused");
    for (const command of [undefined, { type: "release" }, { type: "tap", at: { ref: "e2" } }, { type: "act", action: "install" }, { type: "act", action: "tap" }, { type: "act", action: "tap", at: { x: "1", y: 2 } }, { type: "act", action: "type", at: { ref: "e2" } }, { type: "act", action: "drag", at: { ref: "e2" } }]) expect((await pc.order(command)).error).toContain("모르는 조작");
    for (const command of [tap("e9"), tap("e3"), { type: "act", action: "tap", at: { x: 500, y: 1900 } }, { type: "act", action: "tap", at: { x: 5_000, y: 250 } }, { type: "act", action: "type", at: { ref: "e2" }, text: "a" }]) expect((await pc.order(command)).reply).toMatchObject({ status: "refused", message: expect.stringContaining("알 수 없어") as string });
    phone.elements = [button(2, "장바구니"), { ref: "e4", role: "button", box: box(4), depth: 1 } as PhoneElement]; expect((await pc.order(tap("e2"))).reply).toMatchObject({ status: "refused", message: expect.stringContaining("확인하지 못해") as string });
    expect(phone.pressed).toEqual([]); phone.elements = [button(2, "장바구니")]; expect((await pc.order(tap("e2", { label: "검색" }))).reply?.status).toBe("ok"); expect(main.audits("phone.act").map((row) => row.details.target)).toEqual(["장바구니"]);
  });

  it("그 컴퓨터가 안 된다고 하거나, 제때 답하지 않거나, 알아볼 수 없게 답하면 누르지 않고 까닭을 알린다", async () => {
    const { main, phone } = await mainWithPhone(); let verdict = (): { status?: number; body: unknown } => ({ body: { verdict: { go: false } } }); const pc = otherComputer(main, () => verdict());
    expect((await pc.order(tap("e2"))).reply?.status).toBe("changed");
    for (const answer of [() => { throw new Error("timeout"); }, () => ({ status: 404, body: {} }), () => ({ body: {} }), () => ({ body: null }), () => ({ body: { verdict: { go: "yes" } } })]) { verdict = answer; expect((await pc.order(tap("e2"))).reply).toMatchObject({ status: "refused", message: expect.stringContaining("제때 답하지 않아") as string }); }
    expect(phone.pressed).toEqual([]);
  });

  it("허용한 뒤나 기다리는 사이에 겨눈 것이 바뀌었으면 누르지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기"), button(2, "다음")]; await main.phones.agentRead(1, {});
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e1" }); const asked = await card(main); phone.elements = [button(1, "주문 취소")]; main.phones.approve(1, asked.id, true, 1);
    expect(await paying).toMatchObject({ status: "changed", message: expect.stringContaining("허용한 화면이 아니어서") as string }); expect(phone.acts()).toEqual([]);
    // 로딩이 끝나 그 자리에 다른 단추가 왔다.
    phone.elements = []; await main.phones.agentRead(1, {}); phone.elements = [button(1, "결제하기")]; expect((await main.phones.agentAct(1, { action: "tap", x: 500, y: 150 })).status).toBe("changed");
    phone.elements = [button(2, "다음")]; await main.phones.agentRead(1, {}); phone.beforeCheck = () => { phone.elements = [button(2, "구매하기")]; }; expect((await main.phones.agentAct(1, { action: "tap", x: 500, y: 250 })).status).toBe("changed");
    expect(phone.acts()).toEqual([]); expect(main.audits("phone.act")).toEqual([]);
  });

  it("휴대폰에 넘어간 일도 멈추면 누르지 않고, 도구 호출이 끊겨도 누르지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); await main.phones.agentRead(1, {});
    phone.beforeCheck = () => { main.phones.stop(1, 1); }; expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("stopped"); await vi.waitFor(() => expect(phone.done.at(-1)?.type).toBe("release"));
    main.phones.resume(1); phone.beforeCheck = () => undefined; await main.phones.agentRead(1, {}); const gone = new AbortController();
    phone.beforeCheck = () => gone.abort(); await expect(main.phones.agentAct(1, { action: "home" }, gone.signal)).rejects.toThrow(); phone.beforeCheck = () => undefined;
    expect((await main.phones.agentRead(1, {})).status).toBe("ok"); expect(phone.acts()).toEqual([]);
    expect((await phone.post("check", { id: "없는 일", screen: phone.screen() })).body.verdict).toEqual({ go: false });
  });

  it("멈추기 전에 써 둔 대기 글은 나가도 멈춤을 풀지 않고, 멈춤은 서버를 다시 켜도 남는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); await main.phones.agentRead(1, {});
    const user = { id: 1, username: "boss", role: "admin" } as never; const manager = { database: main.database, inputQueues: new Map(), assertNotDeleting: () => undefined, sendPromptNow: async () => "" };
    const send = (writtenAt: number): Promise<string> => SessionManager.prototype.sendPrompt.call(manager as never, 1, "이어서 해", user, { writtenAt });
    const queue = new ChatPromptQueueService(main.database, { broadcast: () => undefined } as never, (_chatId, _text, _user, _key, writtenAt) => send(writtenAt), { subscribeIdle: false });
    const { item } = queue.enqueueIdempotent(1, "다음 일", user, "k1", false, Date.now()); await new Promise((resolve) => setTimeout(resolve, 5)); main.phones.stop(1, 1);
    await queue.sendNow(1, item.id, null); expect((await main.phones.agentRead(1, {})).status).toBe("stopped");
    // PR 의견처럼 WAM이 사용자 이름으로 넣은 글은 멈춘 뒤에 넣어도 풀지 않는다.
    await queue.sendNow(1, queue.enqueueIdempotent(1, "PR 의견", user, "k2").item.id, null); expect((await main.phones.agentRead(1, {})).status).toBe("stopped");
    const restarted = new ChatPhoneService({ database: main.database, sources: [main.hub], transport: { phoneState: () => undefined } }); expect(restarted.state(1).stopped).toBe(true); expect((await restarted.agentRead(1, {})).status).toBe("stopped");
    await new Promise((resolve) => setTimeout(resolve, 5)); await send(Date.now()); expect((await main.phones.agentRead(1, {})).status).toBe("ok");
  });

  it("휴대폰에서 바로 허용해 WAM이 앞에 떠 있어도, 하던 앱으로 돌아가면 다시 묻지 않고 한 번 누른다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기")]; await main.phones.agentRead(1, {});
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e1" }); const asked = await card(main); const shop = phone.elements; phone.app = "WAM"; phone.elements = [button(9, "허용")]; main.phones.approve(1, asked.id, true, 1);
    expect(await paying).toMatchObject({ status: "changed", app: "WAM", message: expect.stringContaining("하던 앱으로 돌아가") as string });
    phone.onAct = (request) => { if (request.type === "act" && request.action === "back") { phone.app = "shop"; phone.elements = shop; } }; await main.phones.agentAct(1, { action: "back" });
    expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("ok"); expect(phone.acts()).toEqual(["back undefined,undefined", "tap 결제하기"]);
    const again = main.phones.agentAct(1, { action: "tap", ref: "e1" }); main.phones.approve(1, (await card(main)).id, false, 1); expect((await again).status).toBe("denied");
  });

  it("칸이 아닌 것에는 쓰지 않고, 키보드의 확인으로 결제하는 것은 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    phone.elements = [button(1, "결제하기"), button(2, "수량", { role: "edit" }), button(3, "검색", { role: "edit" }), { role: "text", name: "비밀번호", box: box(4), depth: 1 }, button(5, "", { role: "edit", secret: true, states: ["focused"] })]; await main.phones.agentRead(1, {});
    for (const ref of ["e1", undefined]) await expect(main.phones.agentAct(1, { action: "type", ...(ref ? { ref } : { x: 500, y: 450 }), text: "1" })).rejects.toThrow("글을 쓰는 칸이 아닙니다");
    await main.phones.agentAct(1, { action: "type", ref: "e2", text: "2" }); await main.phones.agentAct(1, { action: "type", ref: "e3", text: "우유", submit: true });
    phone.elements = phone.elements.map((item) => item.ref === "e2" ? { ...item, value: "2" } : item); await main.phones.agentRead(1, {});
    const entering = main.phones.agentAct(1, { action: "type", ref: "e2", text: "2", submit: true, pays: true }); expect((await card(main)).kind).toBe("payment"); main.phones.approve(1, (await card(main)).id, false, 1); expect((await entering).status).toBe("denied");
    // 이름 없는 자리는 비밀번호 칸을 쓰는 동안의 키보드일 수 있다.
    phone.elements = phone.elements.slice(3); await main.phones.agentRead(1, {}); await expect(main.phones.agentAct(1, { action: "tap", x: 10, y: 1900 })).rejects.toThrow("직접 입력");
  });

  it("비밀번호 숫자판은 사용자에게 맡기고, 누른 숫자와 인증번호를 감사 기록에 남기지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const pad = Array.from({ length: 10 }, (_value, index) => button(index, String(index)));
    phone.elements = [...pad, button(11, "인증번호 482913 입력해 주세요")]; await main.phones.agentRead(1, {}); await expect(main.phones.agentAct(1, { action: "tap", ref: "e3" })).rejects.toThrow("직접 입력");
    await main.phones.agentAct(1, { action: "tap", ref: "e11" }); main.phones.setAuto(1, true, 1); await main.phones.agentAct(1, { action: "tap", ref: "e4" }); main.phones.setAuto(1, false, 1);
    // 전화와 계산기의 숫자판은 막지 않는다.
    phone.elements = pad; await main.phones.agentRead(1, {}); await main.phones.agentAct(1, { action: "tap", ref: "e5" });
    expect(main.audits("phone.act").map((row) => row.details.target)).toEqual(["인증번호 [숫자] 입력해 주세요", "[가림]", "[가림]"]);
  });

  it("사진에서도 카드와 비밀번호 칸을 가리게 하고, 가릴 자리가 어긋난 사진은 주지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "카드번호", { role: "edit", value: "4111" }), button(2, "비밀번호", { role: "edit", secret: true }), button(3, "받는 분", { role: "edit" })];
    expect((await main.phones.agentRead(1, { screenshot: true })).image).toBeDefined(); expect(phone.done.at(-1)).toMatchObject({ type: "read", screenshot: true, hide: [box(1), box(2)] });
    phone.replies = [1, 2, 3, 4].map((turn) => ({ image: { data: "AAAA", mimeType: "image/jpeg" }, screen: { ...phone.screen(), elements: [button(1, "카드번호", { role: "edit", value: "4111", box: box(turn) })] } }));
    const moving = await main.phones.agentRead(1, { screenshot: true }); expect(moving.image).toBeUndefined(); expect(moving.message).toContain("사진을 주지 않습니다");
  });

  it("브라우저 앱에서는 카드 정보를 사이트마다 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.app = "chrome";
    const show = (site: string | null): void => { phone.elements = [...(site ? [button(1, "", { role: "edit", id: "url_bar", hint: "주소 입력", value: site })] : []), button(2, "카드번호", { role: "edit" })]; };
    const type = () => main.phones.agentAct(1, { action: "type", ref: "e2", text: "4111" });
    show("shop.example.com/pay"); await main.phones.agentRead(1, {}); const first = type(); main.phones.approve(1, (await card(main)).id, true, 1); expect((await first).status).toBe("ok");
    // 굴려서 주소창이 숨어도 같은 사이트로 본다.
    show(null); await main.phones.agentRead(1, {}); expect((await type()).status).toBe("ok");
    show("other.example.net"); await main.phones.agentRead(1, {}); const other = type(); main.phones.approve(1, (await card(main)).id, false, 1); expect((await other).status).toBe("denied");
  });

  it("시킨 관리자의 휴대폰만 쓰고, 이름이 같으면 번호를 붙여 고르게 한다", async () => {
    const main = await computer(); const [mine, twin] = [FakePhone.add(main, "aaaa1111"), FakePhone.add(main, "bbbb2222")]; await mine.enable(); await twin.enable(); main.database.exec("UPDATE mobile_trusted_devices SET label = '갤럭시'"); mine.start(); twin.start();
    expect((main.phones.agentList(1).phones as Array<{ name: string }>).map((phone) => phone.name).sort()).toEqual(["갤럭시 (aaaa)", "갤럭시 (bbbb)"]); await main.phones.agentRead(1, { phone: "갤럭시 (bbbb)" }); expect(twin.done).toHaveLength(1);
    main.database.exec("INSERT INTO users(id, username, password_hash, role) VALUES (2, 'other', 'x', 'admin'); UPDATE mobile_trusted_devices SET user_id = 2 WHERE id = 'bbbb2222'");
    expect(main.phones.agentList(1).phones).toEqual([{ name: "갤럭시", status: "ready" }]); expect((await main.phones.agentRead(1, {})).status).toBe("ok"); expect(mine.done).toHaveLength(1);
    await expect(main.hub.send("bbbb2222", { type: "read", screenshot: false }, { chatId: 1, title: "", userId: 1 })).rejects.toThrow("등록이 해제");
    // 누가 시켰는지 모르는 채팅은 주인이 여럿이면 쓰지 않는다.
    await expect(main.phones.agentRead(2, {})).rejects.toThrow("쓸 수 있는 휴대폰이 없습니다");
  });

  it("휴대폰이 막 연결을 끊었으면 이어진 것으로 보지 않고 깨운다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); expect((await phone.post("next", {})).body.request).toBeNull(); expect(main.hub.list()[0].status).toBe("ready");
    main.wake.mockImplementation(async () => { phone.start(); }); expect((await main.phones.agentRead(1, {})).status).toBe("ok"); expect(main.wake).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("WAM 화면의 표식은 화면과 안드로이드 앱이 같다", () => {
    expect(/WAM_PAGE_ID = "([^"]+)"/.exec(fs.readFileSync("android/app/src/main/java/com/webagentmanager/android/PhoneScreen.java", "utf8"))![1]).toBe(WAM_PAGE_ID);
  });

  it("칸 앞의 이름표와 나뉜 칸까지 보아 카드와 인증번호를 가린다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const text = (index: number, name: string): PhoneElement => ({ role: "text", name, box: box(index), depth: 1 });
    const edit = (index: number, extra: Partial<PhoneElement>): PhoneElement => button(index, "", { role: "edit", ...extra });
    phone.elements = [text(0, "카드번호"), edit(1, { hint: "0000", value: "4111" }), text(2, "-"), edit(3, { value: "2222" }), text(4, "-"), edit(5, { value: "3333" }), edit(6, { hint: "받는 분", value: "홍길동" }),
      // 앞의 비밀번호 안내 때문에 이름 칸까지 가리지 않는다. `MM/YY`는 쓰는 방법일 뿐이라 앞의 이름을 본다.
      text(11, "비밀번호가 일치합니다"), edit(12, { hint: "이름을 입력하세요", value: "김영희" }), text(13, "유효기간"), edit(14, { hint: "MM/YY", value: "09/31" }),
      text(7, "인증번호"), edit(8, { hint: "6자리 숫자", value: "482913" }), text(9, "인증번호 받을 휴대폰 번호"), edit(10, { value: "01012345678" })];
    const read = String((await main.phones.agentRead(1, {})).screen); expect(read).not.toMatch(/4111|2222|3333|482913|09\/31/); expect(read).toContain("홍길동"); expect(read).toContain("김영희"); expect(read).toContain("01012345678");
    await expect(main.phones.agentAct(1, { action: "type", ref: "e8", text: "1" })).rejects.toThrow("직접 입력"); const typing = main.phones.agentAct(1, { action: "type", ref: "e5", text: "1" }); expect((await card(main)).kind).toBe("card"); main.phones.approve(1, (await card(main)).id, false, 1); await typing;
  });

  it("창 뒤에 비치는 카드 칸도 사진에서 가리고, 다 읽지 못한 화면의 사진은 주지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "확인")];
    phone.extra = { behind: [{ role: "text", name: "카드번호", box: box(3), depth: 0 }, { role: "edit", name: "", box: box(4), depth: 0 }] };
    const read = await main.phones.agentRead(1, { screenshot: true }); expect(read.image).toBeDefined(); expect(read.screen).not.toContain("카드번호"); expect(phone.done.at(-1)).toMatchObject({ hide: [box(4)] });
    // 길어서 나뉜 목록은 이름이 앞쪽에 남는다.
    phone.elements = [{ role: "text", name: "카드번호", box: box(1), depth: 0 }]; phone.extra = { more: true, behind: [{ role: "edit", name: "", box: box(5), depth: 0 }] }; await main.phones.agentRead(1, { screenshot: true }); expect(phone.done.at(-1)).toMatchObject({ hide: [box(5)] });
    phone.extra = { unseen: true, more: true }; expect((await main.phones.agentRead(1, { screenshot: true })).image).toBeUndefined();
  });

  it("좌표 자리에 겹친 결제 단추는 묻고, 번호로 고른 단추는 그것만 본다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    phone.elements = [button(1, "담기", { box: [100, 100, 200, 200] }), button(2, "결제하기", { box: [0, 80, 1000, 220] })]; await main.phones.agentRead(1, {}); const act = main.phones.agentAct(1, { action: "tap", x: 150, y: 150 }); main.phones.approve(1, (await card(main)).id, false, 1); expect((await act).status).toBe("denied");
    expect((await main.phones.agentAct(1, { action: "tap", ref: "e1" })).status).toBe("ok");
  });

  it("상품 카드와 대화방 줄은 묻지 않고, 잘린 글의 금액까지 보고 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const row = (index: number, ...parts: string[]): PhoneElement => button(index, parts.join(" "));
    phone.elements = [row(1, "맛있는 우유 1L", "3,200원", "5천 명 이상 구매했어요"), row(2, "민수", "어제 결제했어", "오후 3:20"), row(3, "우유", "오늘 결제 부탁해요", "오후 3:21"), row(4, "총 2건", "합계 12,000원", "결제하기")]; await main.phones.agentRead(1, {});
    for (const ref of ["e1", "e2", "e3"]) expect((await main.phones.agentAct(1, { action: "tap", ref })).status).toBe("ok");
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e4" }); expect((await card(main)).summary).toContain("12,000원"); main.phones.approve(1, (await card(main)).id, false, 1); await paying;
  });

  it("남은 시간과 시세가 바뀌는 화면에서도 누르고, 묻는 사이에 금액이 바뀌면 누르지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); let left = 59; let price = "12,000원"; let quote: number | null = null;
    const draw = (): void => { left -= 1; phone.elements = [{ role: "text", name: `결제 남은 시간 04:${left}`, box: box(0), depth: 1 }, { role: "text", name: `합계 ${price} (남은 시간 04:${left})`, box: box(1), depth: 1 }, button(2, "결제하기"), button(3, `재전송 (2:${left})`), button(4, `삼성전자 71,2${quote ?? left} +1.${quote ?? left}%`), button(5, "오전 10시"), button(6, "")]; };
    draw(); await main.phones.agentRead(1, {}); phone.beforeCheck = draw; phone.afterCheck = draw;
    for (const ref of ["e3", "e4", "e5"]) expect((await main.phones.agentAct(1, { action: "tap", ref })).status).toBe("ok");
    // 결제할 때 흘러도 되는 것은 남은 시간뿐이다.
    for (const [was, is] of [["Reserved for 45 seconds", "Reserved for 40 seconds"], ["残り2分5秒", "残り1分5秒"], ["剩余 3分钟", "剩余 2分钟"]]) { const at = (left: string) => pressOf({ type: "act", action: "tap", at: { ref: "e1" } }, { app: "x", package: "x", width: 1000, height: 2000, elements: [text(0, left), button(1, "결제하기")] })!; expect(samePress(at(was), at(is))).toBe(true); expect(samePress(at(is), at(was))).toBe(false); }
    quote = 10; draw();
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e2" }); main.phones.approve(1, (await card(main)).id, true, 1); expect((await paying).status).toBe("ok"); expect(phone.acts().at(-1)).toBe("tap 결제하기"); const { length } = phone.pressed;
    phone.afterCheck = () => { price = "99,000원"; draw(); }; const again = main.phones.agentAct(1, { action: "tap", ref: "e2" }); main.phones.approve(1, (await card(main)).id, true, 1);
    await vi.waitFor(() => expect(main.phones.state(1).approval?.summary).toContain("99,000원")); main.phones.approve(1, (await card(main)).id, false, 1); expect((await again).status).toBe("denied"); expect(phone.pressed).toHaveLength(length);
  });

  it("칸에 적은 금액까지 카드에 보이고, 허용한 뒤 칸의 금액이 바뀌면 다시 묻는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    const draw = (amount: string): void => { phone.elements = [button(1, "", { role: "edit", hint: "받는 계좌", value: "110222333444" }), button(2, "", { role: "edit", hint: "얼마나 보낼까요?", value: amount }), button(3, "송금하기")]; };
    draw("10,000"); await main.phones.agentRead(1, {}); const paying = main.phones.agentAct(1, { action: "tap", ref: "e3" }); const asked = await card(main); expect(asked.summary).toContain("10,000"); expect(asked.summary).not.toContain("110222333444");
    phone.beforeCheck = () => draw("100,000"); main.phones.approve(1, asked.id, true, 1); await vi.waitFor(() => expect(main.phones.state(1).approval?.summary).toContain("100,000")); expect(phone.pressed).toHaveLength(0);
    main.phones.approve(1, (await card(main)).id, true, 1); expect((await paying).status).toBe("ok"); expect(phone.acts()).toEqual(["tap 송금하기"]);
  });

  it("금액이 여러 조각으로 나뉘어 있어도 허용한 대로 누르고, 자동 허용이면 바뀌는 금액이 막지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); const text = (index: number, name: string): PhoneElement => ({ role: "text", name, box: box(index), depth: 1 }); let price = 71_200;
    phone.elements = [text(0, "리뷰 1,234"), text(1, "천연 비누"), text(2, "10"), text(3, "만원"), button(4, "결제하기")]; await main.phones.agentRead(1, {});
    const paying = main.phones.agentAct(1, { action: "tap", ref: "e4" }); main.phones.approve(1, (await card(main)).id, true, 1); expect((await paying).status).toBe("ok");
    const draw = (): void => { price += 100; phone.elements = [text(0, `현재가 ${price.toLocaleString("en")}원`), button(4, "매수")]; };
    main.phones.setAuto(1, true, 1); draw(); await main.phones.agentRead(1, {}); phone.beforeCheck = draw; phone.afterCheck = draw; expect((await main.phones.agentAct(1, { action: "tap", ref: "e4" })).status).toBe("ok");
  });

  it("비밀번호나 카드 칸을 쓰던 화면에서도 나가고, 이름 없는 단추를 누른다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start();
    for (const hint of ["인증번호", "카드번호"]) {
      phone.elements = [button(1, "", { role: "edit", hint, states: ["focused"] }), button(2, "")]; await main.phones.agentRead(1, {});
      for (const params of [{ action: "back" }, { action: "home" }, { action: "recents" }, { action: "tap", ref: "e2" }]) expect((await main.phones.agentAct(1, params)).status).toBe("ok");
    }
    // 아무것도 읽히지 않은 자리는 화면에 뜬 키보드일 수 있다.
    const typing = main.phones.agentAct(1, { action: "tap", x: 5, y: 1900 }); expect((await card(main)).kind).toBe("card"); main.phones.approve(1, (await card(main)).id, false, 1); await typing;
  });

  it("누르는 사이에 멈췄다가 다시 시키면 같은 결제를 다시 보내지 않는다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기")]; await main.phones.agentRead(1, {}); const paying = main.phones.agentAct(1, { action: "tap", ref: "e1" });
    phone.onAct = () => { phone.late = { status: "stopped", agoMs: 5_000 }; main.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now()); };
    main.phones.approve(1, (await card(main)).id, true, 1); expect(await paying).toMatchObject({ status: "failed", message: expect.stringContaining("이미 눌렸을 수") as string }); expect(phone.pressed).toHaveLength(1);
    phone.onAct = () => undefined; phone.late = {}; const again = main.phones.agentAct(1, { action: "tap", ref: "e1" }); main.phones.approve(1, (await card(main)).id, false, 1); expect((await again).status).toBe("denied");
  });

  it("맡은 작업에서 멈추면 맡긴 채팅도 멈추고, 맡긴 채팅에 다시 말하면 함께 이어 한다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "확인")]; main.database.exec("INSERT INTO delegations(id, idempotency_key, source_chat_id, target_chat_id, prompt, status) VALUES ('d', 'd', 1, 2, 'x', 'sent')");
    expect((await main.phones.agentRead(2, {})).status).toBe("ok"); main.phones.stop(2, 1); expect([main.phones.state(1).stopped, main.phones.state(2).stopped]).toEqual([true, true]); expect((await main.phones.agentRead(1, {})).status).toBe("stopped");
    await new Promise((resolve) => setTimeout(resolve, 5)); main.database.prepare("UPDATE chats SET user_wrote_at = ? WHERE id = 1").run(Date.now()); expect((await main.phones.agentRead(2, {})).status).toBe("ok");
    // 맡긴 채팅에서 멈추면 하던 작업도 멈춘다. 일이 끝난 뒤에 그 채팅에 직접 말하면 따로 이어 한다.
    await new Promise((resolve) => setTimeout(resolve, 5)); main.phones.stop(1, 1); expect((await main.phones.agentRead(2, {})).status).toBe("stopped"); main.database.exec("UPDATE delegations SET completed_at = CURRENT_TIMESTAMP"); main.phones.resume(2); expect([main.phones.state(1).stopped, main.phones.state(2).stopped]).toEqual([true, false]);
  });

  it("WAM 화면에서는 자동 허용이어도 읽고 굴리고 나가기만 한다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); main.phones.setAuto(1, true, 1); phone.extra = { wam: true }; phone.elements = [button(1, "채팅 입력", { role: "edit" }), button(2, "전송")]; await main.phones.agentRead(1, {});
    for (const params of [{ action: "type", ref: "e1", text: "!whoami" }, { action: "tap", ref: "e2" }, { action: "tap", x: 5, y: 1900 }]) expect(await main.phones.agentAct(1, params)).toMatchObject({ status: "refused", message: expect.stringContaining("사용자가 직접") as string });
    expect((await main.phones.agentAct(1, { action: "swipe", direction: "up" })).status).toBe("ok"); expect((await main.phones.agentAct(1, { action: "home" })).status).toBe("ok");
    // 같은 브라우저에서 읽은 뒤에 WAM으로 바뀌었다.
    phone.extra = {}; await main.phones.agentRead(1, {}); phone.beforeCheck = () => { phone.extra = { wam: true }; }; expect((await main.phones.agentAct(1, { action: "tap", ref: "e2" })).status).toBe("changed"); expect(phone.acts()).toEqual(["swipe 500,1000", "home undefined,undefined"]);
  });

  it("휴대폰에서 누른 멈추기를 바로 알리고, 푼 뒤에 늦게 온 것은 버린다", async () => {
    const main = await computer(); const phone = FakePhone.add(main); await phone.enable(); phone.start(); phone.elements = [button(1, "결제하기")]; await main.phones.agentRead(1, {}); const waiting = main.phones.agentAct(1, { action: "tap", ref: "e1" }); await card(main);
    expect((await phone.post("stopped", { chatId: 1, computer: null, agoMs: 0 })).status).toBe(200); expect((await waiting).status).toBe("stopped"); expect(main.phones.state(1)).toMatchObject({ stopped: true, approval: null });
    main.phones.resume(1); await phone.post("stopped", { chatId: 1, computer: null, agoMs: 60_000 }); expect(main.phones.state(1).stopped).toBe(false); expect(main.audits("phone.stop")).toEqual([{ user_id: 1, details: { phone: "갤럭시", from: "phone" } }]);
  });
});
