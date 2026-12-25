import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../../core/database";
import { writeAudit } from "../../core/audit";
import type { DecisionModelService } from "../decision-model";
import { InputDriverService, type InputDriverState } from "./input-driver";
import type { SpokenMode } from "./spoken-commands";
import { matchTarget, namedElement, splitNames, parseScreenCommand, targetCandidates } from "./screen-command";
import { ScreenHelper, type ScreenElement, type ScreenStep, type ScreenView } from "./screen-helper";

const IDLE_MS = 10 * 60_000;
const IMAGE_SIDE = 1_400;
const MAX_STEPS = 20;
const SETTLE_MS = 350;
// 이보다 최근에 읽은 화면은 다시 읽지 않고 쓴다. 누르기 직전에 앞 창이 그대로인지는 도우미가 확인한다.
const FRESH_MS = 800;
const SURE = 0.7;
// 말하는 중인 앞부분만 듣고 먼저 할 때는 더 확실해야 한다.
const SURE_PARTIAL = 0.9;
const SLOW_GUESS_MS = 400;
// 잘못 고르면 되돌리기 어려운 이름. 결정 모델의 짐작만으로는 누르지 않는다.
const RISKY = /삭제|지우|결제|구매|주문|송금|이체|보내|전송|탈퇴|초기화|제출|게시|delete|remove|pay|buy|order|send|submit|publish|post|reset/i;
// WAM을 조작하면 AI가 자기 권한 요청을 스스로 허용할 수 있다. 앞에 있을 때는 다른 창으로 옮기는 키만 받는다.
const WAM = /web-agent-manager/i;
const SWITCH_KEYS = /^(?:(?:alt|cmd)(?: shift)? tab|win(?: [a-z0-9])?|cmd space)$/i;

export interface ScreenSettings { enabled: boolean; admin: boolean; driver: boolean }
export interface ScreenControlState {
  supported: boolean; os: "windows" | "macos" | "linux"; reason: string; settings: ScreenSettings; driver: InputDriverState;
  session: { chatId: number; expiresAt: string; last: string } | null;
}
type HelperLike = Pick<ScreenHelper, "list" | "shot" | "act" | "stop"> & { configure?(admin: boolean, driver: string | null): void; readonly driverError?: string };
interface Dependencies {
  database: AppDatabase; dataDir: string; decisions?: Pick<DecisionModelService, "decide">; helper?: HelperLike; platform?: NodeJS.Platform; environment?: NodeJS.ProcessEnv; driver?: InputDriverService;
  // 조작을 시작하고 끝낼 때 데스크톱 앱이 화면에 표시를 띄우게 한다.
  onActive?: (active: boolean) => void;
}
interface Session { chatId: number; userId: number; lastAt: number; last: string; view: ScreenView | null; viewedAt: number; preparing: boolean; scale: number; password: boolean }

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// 사용자가 켜 둔 동안만 채팅 하나가 이 컴퓨터의 화면을 읽고 조작하게 한다(#216).
export class ScreenControlService {
  private readonly helper: HelperLike;
  private readonly platform: NodeJS.Platform;
  readonly driver: InputDriverService;
  private guessMs = 0;
  private session: Session | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dependencies: Dependencies) {
    this.platform = dependencies.platform ?? process.platform;
    this.helper = dependencies.helper ?? new ScreenHelper(dependencies.dataDir);
    this.driver = dependencies.driver ?? new InputDriverService({ dataDir: dependencies.dataDir, platform: this.platform });
  }

  settings(): ScreenSettings {
    const row = this.dependencies.database.prepare("SELECT enabled, admin, driver FROM screen_control_settings WHERE id = 1").get() as { enabled: number; admin: number; driver: number } | undefined;
    return { enabled: row?.enabled === 1, admin: row?.admin === 1, driver: row?.driver === 1 };
  }

  save(value: { enabled?: unknown; admin?: unknown; driver?: unknown }): ScreenControlState {
    const problem = this.problem(); if (problem) throw new Error(problem);
    const windows = this.platform === "win32";
    const next = { enabled: value.enabled === true, admin: value.admin === true && windows, driver: value.driver === true && windows };
    this.dependencies.database.prepare("INSERT INTO screen_control_settings(id, enabled, admin, driver) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, admin = excluded.admin, driver = excluded.driver, updated_at = CURRENT_TIMESTAMP").run(Number(next.enabled), Number(next.admin), Number(next.driver));
    // 권한과 입력 방식이 바뀌면 도우미를 새로 켜야 한다.
    this.stop();
    return this.state();
  }

  state(): ScreenControlState {
    this.endWithChat();
    const session = this.session;
    return {
      supported: !this.problem(), reason: this.problem(), os: this.platform === "win32" ? "windows" : this.platform === "darwin" ? "macos" : "linux", settings: this.settings(), driver: this.driver.state(),
      session: session ? { chatId: session.chatId, expiresAt: new Date(session.lastAt + IDLE_MS).toISOString(), last: session.last } : null,
    };
  }

  // 화면을 한 번 읽어 권한까지 확인한 뒤에 켠다. 한 번에 채팅 하나만 조작한다.
  async start(chatId: number, userId: number): Promise<ScreenControlState> {
    const problem = this.problem(); if (problem) throw new Error(problem);
    if (!this.settings().enabled) throw new Error("설정 → 화면 조작에서 먼저 켜세요.");
    if (!this.dependencies.database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)) throw new Error("채팅을 찾을 수 없습니다.");
    if (this.session && this.session.chatId !== chatId) throw new Error(`채팅 #${this.session.chatId}이 화면을 조작하고 있습니다. 먼저 멈추세요.`);
    const session: Session = this.session ?? { chatId, userId, lastAt: Date.now(), last: "", view: null, viewedAt: 0, preparing: false, scale: 1, password: false };
    this.session = session;
    try {
      const { admin, driver } = this.settings(); const useDriver = driver && this.driver.state().installed;
      this.helper.configure?.(admin, useDriver ? this.driver.library : null);
      await this.enqueue(() => this.helper.list(1));
    } catch (error) {
      // 앞에 창이 없는 것은 문제가 아니다. 바탕 화면만 떠 있을 수 있다.
      if (!/앞에 열린 창이 없/.test(String(error))) { if (this.session === session) this.stop(); throw error; }
    }
    if (this.session !== session) throw new Error("화면 조작을 멈췄습니다.");
    // 드라이버를 골랐는데 켜지지 않았으면 조용히 다른 방식으로 바꾸지 않고 알린다.
    if (this.settings().driver && (this.helper.driverError || !this.driver.state().installed)) { const reason = this.helper.driverError || "하드웨어 입력 드라이버가 설치되지 않았습니다."; this.stop(); throw new Error(`${reason} 설정 → 화면 조작에서 끄거나 다시 설치하세요.`); }
    this.touch(session);
    this.dependencies.onActive?.(true);
    writeAudit(this.dependencies.database, userId, "screen_control.start", "chat", chatId, { admin: this.settings().admin });
    return this.state();
  }

  // 하던 동작까지 바로 멈추도록 도우미를 끈다.
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const session = this.session;
    this.session = null;
    this.helper.stop();
    if (!session) return;
    this.dependencies.onActive?.(false);
    writeAudit(this.dependencies.database, session.userId, "screen_control.stop", "chat", session.chatId, {});
  }

  // AI가 앞 창을 읽는다. 위치는 모두 창 왼쪽 위를 0으로 한 그림의 점으로 알려 그림과 바로 맞춰 볼 수 있게 한다.
  async read(chatId: unknown, params: { image?: unknown }): Promise<Record<string, unknown>> {
    const session = this.require(chatId);
    return this.enqueue(async () => {
      const view = await this.look(session);
      return { ...this.describe(view, session.scale), ...(params.image === false ? {} : { image: await this.picture(view, session.scale) }) };
    });
  }

  // 동작을 차례로 하고, 바뀐 화면을 다시 읽어 돌려준다.
  async act(chatId: unknown, params: { steps?: unknown; image?: unknown }): Promise<Record<string, unknown>> {
    const session = this.require(chatId);
    const steps = parseSteps(params.steps);
    return this.enqueue(async () => {
      if (!session.view) throw new Error("먼저 화면을 읽어야 합니다.");
      await this.perform(session, steps.map((step) => this.toScreen(step, session)));
      session.last = `${steps.length}개 동작`;
      await wait(SETTLE_MS);
      this.requireActive(session);
      const view = await this.look(session).catch((error: Error) => error);
      if (view instanceof Error) return { done: steps.length, note: `동작은 했지만 화면을 다시 읽지 못했습니다: ${view.message}` };
      return { done: steps.length, ...this.describe(view, session.scale), ...(params.image === true ? { image: await this.picture(view, session.scale) } : {}) };
    });
  }

  // 사용자가 직접 적거나 말한 쉬운 명령을 바로 실행한다. 확실하지 않으면 handled: false로 돌려 채팅의 AI가 처리하게 한다.
  // fresh면 화면을 새로 읽는다. mode가 loose면 말끝이 없는 말도 결정 모델에게 물어 고르고, partial이면 말하는 중인 앞부분이라 더 확실할 때만 고른다. rest는 이어 말한 것 가운데 아직 하지 않은 말이다.
  async command(chatId: number, said: string, { fresh = false, mode = "strict", done = [] }: { fresh?: boolean; mode?: SpokenMode; done?: string[] } = {}): Promise<{ handled: boolean; did?: string; by?: "rule" | "model"; rest?: string }> {
    const session = this.require(chatId);
    const partial = mode === "partial"; const command = partial ? null : parseScreenCommand(said, this.platform === "darwin");
    // 결정 모델이 느린 컴퓨터에서 말할 때마다 물으면 정작 다 들린 명령이 밀린다.
    if (partial && this.guessMs > SLOW_GUESS_MS) return { handled: false };
    if (!said.trim() || said.length > 300 || said.includes("\n")) return { handled: false };
    return this.enqueue(async () => {
      // 말하는 동안 미리 읽어 둔 화면이 있으면 다시 읽지 않는다.
      const view = !fresh && session.view && Date.now() - session.viewedAt < FRESH_MS ? session.view : await this.look(session);
      if (this.isWam(view)) return { handled: false };
      const candidates = targetCandidates(view.elements, command?.kind === "target" && command.text !== undefined);
      let element: ScreenElement | null = null; let by: "rule" | "model" = "rule"; let rest: string | undefined;
      if (command?.kind === "target") element = matchTarget(command.target, candidates);
      else {
        // "눌러" 없이 이름만 말한 때. 되돌리기 어려운 것은 "눌러"라고 해야 누른다.
        // 말하는 중이면 "저장 위치"처럼 다른 이름의 앞부분일 수 있어 이름 하나만으로는 누르지 않는다.
        element = partial ? null : namedElement(said, candidates);
        if (!element && !command && mode !== "strict") { const names = splitNames(said, candidates); if (names) { element = names.first; rest = names.rest; } }
        if (element && RISKY.test(element.name)) return { handled: false };
        if (!element && command) { await this.perform(session, command.steps); session.last = command.did; return { handled: true, did: command.did, by }; }
      }
      if (!element && (command || mode !== "strict")) { element = await this.guess(said, candidates, partial ? SURE_PARTIAL : SURE, done); by = "model"; }
      this.requireActive(session);
      if (!element) return { handled: false };
      const target = command?.kind === "target" ? command : null;
      const steps: ScreenStep[] = [{ type: "click", element: element.id, ...(target?.button ? { button: target.button } : {}), ...(target?.count ? { count: target.count } : {}) }];
      if (target?.text !== undefined) steps.push({ type: "text", text: target.text });
      await this.perform(session, steps);
      session.last = target?.text === undefined ? `'${element.name}'을(를) 눌렀습니다` : `'${element.name}'에 입력했습니다`;
      return { handled: true, did: session.last, by, ...(rest ? { rest } : {}) };
    });
  }

  active(chatId: number): boolean { this.endWithChat(); return this.session?.chatId === chatId; }

  // 명령이 다 들리기 전에 화면을 미리 읽어 둔다. 실패하면 명령을 할 때 다시 읽는다.
  prepare(chatId: number): void {
    if (!this.active(chatId)) return;
    const session = this.require(chatId);
    if (session.preparing || Date.now() - session.viewedAt < FRESH_MS / 2) return;
    session.preparing = true;
    void this.enqueue(() => this.look(session)).catch(() => undefined).finally(() => { session.preparing = false; });
  }

  // 이 컴퓨터에서 쓸 수 없는 이유. 쓸 수 있으면 빈 글이다.
  private problem(): string {
    if (this.platform === "win32" || this.platform === "darwin") return "";
    const environment = this.dependencies.environment ?? process.env;
    if (this.platform !== "linux" || !(environment.DISPLAY || environment.WAYLAND_DISPLAY)) return "화면이 연결된 윈도우, 맥, 리눅스 데스크톱에서 쓸 수 있습니다.";
    if (environment.WAYLAND_DISPLAY || environment.XDG_SESSION_TYPE === "wayland") return "Wayland 화면은 아직 지원하지 않습니다. 로그인 화면에서 Xorg를 고르면 쓸 수 있습니다.";
    return "";
  }

  // 켠 채팅이 종료되거나 지워졌으면 화면 조작도 끝낸다.
  private endWithChat(): void {
    if (!this.session) return;
    const chat = this.dependencies.database.prepare("SELECT status FROM chats WHERE id = ?").get(this.session.chatId) as { status: string } | undefined;
    if (!chat || chat.status === "stopped") this.stop();
  }

  private require(chatId: unknown): Session {
    this.endWithChat();
    if (!this.session || this.session.chatId !== Number(chatId)) throw new Error("이 채팅은 화면을 조작할 수 없습니다. 사용자가 채팅의 ⋯ 메뉴에서 '화면 조작 시작'을 눌러야 합니다.");
    this.touch(this.session);
    return this.session;
  }

  private requireActive(session: Session): void { if (this.session !== session) throw new Error("사용자가 화면 조작을 멈췄습니다."); }

  // 동작 사이에 다른 요청이 끼어들지 않게 하나씩 한다.
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const session = this.session;
    const next = this.queue.then(() => { if (this.session !== session) throw new Error("사용자가 화면 조작을 멈췄습니다."); return run(); });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private touch(session: Session): void {
    session.lastAt = Date.now();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(), IDLE_MS);
    this.timer.unref?.();
  }

  private async look(session: Session): Promise<ScreenView> {
    const view = await this.helper.list();
    this.requireActive(session);
    // 비밀번호 칸을 누른 뒤 화면만 다시 읽었으면 여전히 그 칸에 있다.
    if (session.view?.window.id !== view.window.id) session.password = false;
    session.view = view; session.viewedAt = Date.now();
    session.scale = Math.min(1, IMAGE_SIDE / Math.max(1, view.window.box[2], view.window.box[3]));
    return view;
  }

  private isWam(view: ScreenView): boolean { return WAM.test(view.window.app) || WAM.test(view.window.title); }

  private describe(view: ScreenView, scale: number): Record<string, unknown> {
    const [left, top, width, height] = view.window.box;
    return {
      window: { title: view.window.title, app: view.window.app, size: [Math.round(width * scale), Math.round(height * scale)] },
      ...(view.window.blocked ? { warning: "관리자 권한으로 실행한 창이라 입력이 들어가지 않습니다. 사용자가 설정 → 화면 조작에서 관리자 권한을 켜야 합니다." } : {}),
      ...(this.isWam(view) ? { warning: "앞에 있는 창이 WAM이라 조작할 수 없습니다. 셸 명령으로 필요한 프로그램을 앞으로 띄운 뒤 다시 읽으세요." } : {}),
      // 번호 종류 이름 [가운데 x,y]. 짧게 적어 토큰을 아낀다.
      elements: view.elements.map((element) => `${element.id} ${element.role} ${JSON.stringify(element.name)} [${Math.round((element.box[0] + element.box[2] / 2 - left) * scale)},${Math.round((element.box[1] + element.box[3] / 2 - top) * scale)}]${element.enabled ? "" : " 꺼짐"}${element.password ? " 비밀번호" : ""}`),
    };
  }

  // 앞 창만 찍는다. 읽은 뒤에는 화면 그림을 남기지 않는다.
  private async picture(view: ScreenView, scale: number): Promise<{ mimeType: string; data: string }> {
    const file = path.join(this.dependencies.dataDir, "screen-view.jpg");
    try {
      await this.helper.shot(file, { box: view.window.box, size: [Math.max(1, Math.round(view.window.box[2] * scale)), Math.max(1, Math.round(view.window.box[3] * scale))] });
      return { mimeType: "image/jpeg", data: fs.readFileSync(file).toString("base64") };
    } finally { fs.rmSync(file, { force: true }); }
  }

  // 그림의 점을 실제 화면 위치로 바꾼다.
  private toScreen(step: ScreenStep, session: Session): ScreenStep {
    if (!("x" in step) || step.x === undefined || step.y === undefined) return step;
    const [left, top] = session.view!.window.box;
    return { ...step, x: Math.round(left + step.x / session.scale), y: Math.round(top + step.y / session.scale) };
  }

  private async perform(session: Session, steps: ScreenStep[]): Promise<void> {
    const view = session.view!;
    if (this.isWam(view) && !(steps.length === 1 && steps[0]!.type === "key" && SWITCH_KEYS.test(steps[0]!.keys))) throw new Error("앞에 있는 창이 WAM이라 조작하지 않았습니다. 다른 프로그램을 앞으로 띄운 뒤 다시 읽으세요.");
    if (view.window.blocked) throw new Error("관리자 권한으로 실행한 창이라 입력할 수 없습니다. 설정 → 화면 조작에서 관리자 권한을 켜세요.");
    for (const step of steps) {
      if (step.type === "click") session.password = this.isPassword(view.elements, step);
      if (step.type === "key" && /\b(?:tab|enter|esc)\b/i.test(step.keys)) session.password = false;
      if (step.type === "text" && session.password) throw new Error("비밀번호 칸에는 입력하지 않습니다. 사용자가 직접 입력해야 합니다.");
    }
    // 누르고 나면 화면이 바뀌므로 읽어 둔 것을 더 쓰지 않는다.
    try { await this.helper.act(steps); } finally { session.viewedAt = 0; }
    this.requireActive(session);
  }

  private isPassword(elements: ScreenElement[], step: Extract<ScreenStep, { type: "click" }>): boolean {
    if (step.element) return elements.find((element) => element.id === step.element)?.password === true;
    return elements.some(({ password, box }) => password && step.x !== undefined && step.y !== undefined && step.x >= box[0] && step.x <= box[0] + box[2] && step.y >= box[1] && step.y <= box[1] + box[3]);
  }

  // 결정 모델이 켜져 있고 확신할 때만 고른다.
  // 말한 뜻에 맞는 것을 결정 모델이 고른다. 화면에 없거나 말이 덜 끝났다고 보면 고르지 않는다.
  private async guess(said: string, candidates: ScreenElement[], sure: number, done: string[]): Promise<ScreenElement | null> {
    const shown = candidates.slice(0, 40);
    const decision = await this.dependencies.decisions?.decide(said, Object.fromEntries(shown.map((element) => [`e${element.id}`, `${element.name} (${element.role})`]).concat([["none", "None of these, or the user has not finished the request"]])), done.length ? { alreadyDone: done } : undefined);
    if (decision) this.guessMs = decision.ms;
    if (!decision || decision.probability < sure) return null;
    const element = shown.find(({ id }) => `e${id}` === decision.choice) ?? null;
    return element && !RISKY.test(element.name) ? element : null;
  }
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 100_000;

// AI가 보낸 동작에서 아는 값만 골라 받는다.
export function parseSteps(value: unknown): ScreenStep[] {
  if (!Array.isArray(value) || !value.length) throw new Error("steps에 할 동작을 하나 이상 넣으세요.");
  if (value.length > MAX_STEPS) throw new Error(`한 번에 ${MAX_STEPS}개까지 할 수 있습니다.`);
  return value.map((raw, index) => {
    const step = (raw ?? {}) as Record<string, unknown>; const bad = (why: string): Error => new Error(`${index + 1}번째 동작: ${why}`);
    const place = { ...(isNumber(step.element) ? { element: step.element } : {}), ...(isNumber(step.x) && isNumber(step.y) ? { x: step.x, y: step.y } : {}) };
    const hold = isNumber(step.hold) ? { hold: step.hold } : {};
    switch (step.type) {
      case "click":
        if (!Object.keys(place).length) throw bad("누를 곳(element 또는 x, y)이 없습니다.");
        return { type: "click", ...place, ...hold, ...(step.button === "right" ? { button: "right" as const } : {}), ...(isNumber(step.count) ? { count: step.count } : {}) };
      case "move": return { type: "move", ...place, ...(isNumber(step.dx) ? { dx: step.dx, dy: isNumber(step.dy) ? step.dy : 0 } : {}) };
      case "scroll": if (!isNumber(step.amount)) throw bad("amount가 없습니다."); return { type: "scroll", amount: Math.round(step.amount), ...(isNumber(step.element) ? { element: step.element } : {}) };
      case "key": if (typeof step.keys !== "string" || !step.keys.trim()) throw bad("keys가 없습니다."); return { type: "key", keys: step.keys.trim().replace(/\s*\+\s*/g, " ").toLowerCase(), ...hold };
      case "text": if (typeof step.text !== "string" || !step.text || step.text.length > 5_000) throw bad("text는 1~5000자여야 합니다."); return { type: "text", text: step.text };
      case "wait": return { type: "wait", ms: isNumber(step.ms) ? Math.max(0, Math.min(10_000, step.ms)) : 300 };
      default: throw bad("모르는 동작입니다.");
    }
  });
}
