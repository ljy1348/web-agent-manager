import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BrowserChannel } from "../../shared/browser";
import { createLogger } from "../core/logger";
import { isLocalPage } from "./browser-rules";

const log = createLogger("browser-cdp");

const DEFAULT_TIMEOUT_MS = 20_000;
const DAY_MS = 24 * 60 * 60_000;
// 크롬이 이만큼 답하지 않으면 찍기를 포기한다. 새 문서로 넘어갔으면 답이 오지 않는 일이 많아 조금만 더 기다린다.
const SHOT_LIMIT_MS = 20_000; const SHOT_MOVED_MS = 300; const SHOT_CHECK_MS = 50;
const KEY_CODES: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " " },
  " ": { code: "Space", keyCode: 32, text: " " },
};
// 브라우저가 도는 컴퓨터의 복사·전체 선택 키. 맥만 Command이다.
const MAC = process.platform === "darwin";
const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8, ControlOrMeta: MAC ? 4 : 2 };
// 맥의 크롬은 키만 받아서는 편집하지 않고, 운영체제가 정해 주던 편집 명령을 함께 받아야 한다. 앞의 숫자는 함께 누른 키다.
const MAC_COMMANDS: Record<string, string> = {
  "4 a": "selectAll", "4 c": "copy", "4 x": "cut", "4 v": "paste", "4 z": "undo", "12 z": "redo", "4 y": "redo",
  "4 Backspace": "deleteToBeginningOfLine", "1 Backspace": "deleteWordBackward", "1 Delete": "deleteWordForward",
  "4 ArrowLeft": "moveToLeftEndOfLine", "4 ArrowRight": "moveToRightEndOfLine", "4 ArrowUp": "moveToBeginningOfDocument", "4 ArrowDown": "moveToEndOfDocument",
  "12 ArrowLeft": "moveToLeftEndOfLineAndModifySelection", "12 ArrowRight": "moveToRightEndOfLineAndModifySelection",
  "12 ArrowUp": "moveToBeginningOfDocumentAndModifySelection", "12 ArrowDown": "moveToEndOfDocumentAndModifySelection",
  "1 ArrowLeft": "moveWordLeft", "1 ArrowRight": "moveWordRight", "9 ArrowLeft": "moveWordLeftAndModifySelection", "9 ArrowRight": "moveWordRightAndModifySelection",
};

interface Point { x: number; y: number }
const MOUSE_BITS = { left: 1, right: 2, middle: 4 };
// stale은 기다린 뒤 누르기 바로 앞에서, 이제 누르면 안 되는지 묻는다.
interface MouseOptions { button?: "left" | "middle" | "right"; clickCount?: number; stale?: () => boolean }
// 고른 요소와 그 자리에서 실제로 눌리는 요소를 함께 읽는 함수. 페이지 안에서 실행한다.
type PressReader<T> = (element: Element, hit?: Element) => T;
// 누를 자리와, 그때 읽은 값
interface ClickTarget<T> { point: Point; value: T }

// 누르기 바로 앞에서 보니 누르려던 것이 아니어서 누르지 않았다.
export class PressRefused extends Error {
  constructor() { super("누르려던 자리의 내용이 바뀌어 누르지 않았습니다. 화면을 다시 읽어 주세요."); }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  sessionId?: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface TargetInfo {
  targetId: string;
  type: string;
  title?: string;
  url?: string;
  openerId?: string;
  parentFrameId?: string;
  canAccessOpener?: boolean;
}

// 뒤로 갈 수 있는 문서를 이만큼 기억한다.
const MAX_OPENED = 50;
const MAX_REDIRECTS = 2_000;
const MAX_RECEIVED = 1_000;
// 끝까지 읽히지 않는 페이지도 있어 이만큼만 여는 중으로 본다.
const OPENING_LIMIT_MS = 15_000;
// 다시 여는 것이 이보다 오래 걸리면 옛 화면이라도 다시 쓸 수 있게 한다.
const RENEW_LIMIT_MS = 20_000;
// 페이지를 만졌는지 물을 때 기다리는 시간
const USED_WAIT_MS = 1_000;
// 사이트에 알리는 기기. null이면 이 컴퓨터의 브라우저 그대로다.
export type DeviceKind = "phone" | "tablet" | null;
// 문서를 어떤 기기로 열었는지, 폼을 보내 열었는지(모르면 null), 그 뒤 만졌는지, 기기에 맞게 다시 연 적이 있는지(#370)
interface OpenedDocument { device: DeviceKind; posted: boolean | null; touched: boolean; renewed: boolean; unused?: boolean }

interface FrameTree {
  frame: { id: string; url: string };
  childFrames?: FrameTree[];
}

interface AxValue {
  value?: unknown;
}

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  properties?: Array<{ name: string; value?: AxValue }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}

// 어느 사이트 안에서 심은 쿠키인지(CHIPS, `Partitioned`). 이름이 같아도 이 값이 다르면 다른 쿠키다.
export interface CookiePartition { topLevelSite: string; hasCrossSiteAncestor: boolean }

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  partitionKey?: CookiePartition;
}

export interface CookieInput {
  name: string;
  value: string;
  domain?: string;
  url?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  partitionKey?: CookiePartition;
}

export interface CdpRequest {
  url(): string;
  method(): string;
  frame(): CdpFrame | null;
  isNavigationRequest(): boolean;
  failure(): { errorText: string } | null;
}

export interface CdpResponse {
  url(): string;
  status(): number;
  request(): CdpRequest;
}

export interface CdpConsoleMessage {
  type(): string;
  text(): string;
  location(): { url: string };
}

// Node 내장 WebSocket 위에서 동작하는 순수 CDP 전송 계층.
class CdpConnection extends EventEmitter {
  private nextId = 0;
  private readonly pending = new Map<number, PendingCall>();
  private open = true;

  constructor(private readonly ws: WebSocket) {
    super();
    ws.addEventListener("message", (event) => {
      let message: CdpMessage;
      try { message = JSON.parse(String(event.data)) as CdpMessage; } catch { return; }
      if (typeof message.id === "number") {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (entry.timer) clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message || `CDP error ${message.error.code ?? ""}`));
        else entry.resolve(message.result ?? {});
        return;
      }
      if (message.method) {
        // 닫히거나 죽은 탭과 워커에 보낸 명령에는 답이 오지 않는다. 시간이 다 될 때까지 기다리지 않고 바로 끝낸다.
        if (message.method === "Target.detachedFromTarget") this.dropPending(message.params?.sessionId);
        if (message.method === "Inspector.targetCrashed") this.dropPending(message.sessionId);
        // 붙은 채 죽은 서비스 워커는 되살아날 때 다시 멈춘 채로 뜨는데, 새로 붙었다는 알림은 오지 않는다. 풀지 않으면 그 사이트가 열리지 않는다.
        if (message.method === "Inspector.targetReloadedAfterCrash") void this.send("Runtime.runIfWaitingForDebugger", {}, message.sessionId).catch(() => undefined);
        this.emit("cdpEvent", { method: message.method, params: message.params ?? {}, sessionId: message.sessionId });
      }
    });
    const onClose = (): void => {
      if (!this.open) return;
      this.open = false;
      const error = new Error("CDP 연결이 닫혔습니다.");
      for (const entry of this.pending.values()) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
      this.emit("close");
    };
    ws.addEventListener("close", onClose, { once: true });
    ws.addEventListener("error", onClose, { once: true });
  }

  // 떨어지거나 죽은 연결이 기다리던 명령을 모두 실패로 끝낸다.
  private dropPending(sessionId: unknown): void {
    for (const [id, entry] of this.pending) if (entry.sessionId && entry.sessionId === sessionId) { this.pending.delete(id); clearTimeout(entry.timer); entry.reject(new Error("CDP 대상이 닫혔습니다.")); }
  }

  // HTTP 또는 WS 주소로 CDP WebSocket을 연다.
  static async connect(endpoint: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CdpConnection> {
    const wsUrl = await resolveWsEndpoint(endpoint, timeoutMs);
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("CDP 연결 시간이 지났습니다.")); }, timeoutMs);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("ECONNREFUSED: CDP 연결에 실패했습니다.")); }, { once: true });
    });
    return new CdpConnection(ws);
  }

  isConnected(): boolean { return this.open; }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (!this.open) return Promise.reject(new Error("CDP 연결이 닫혀 있습니다."));
    const id = ++this.nextId;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        // 부르는 쪽이 이 오류를 넘기는 곳이 많아 어디에서 멈췄는지 여기에 남긴다.
        log.warn("브라우저가 답하지 않았습니다", { method, timeoutMs });
        reject(new Error(`CDP 명령(${method}) 응답 시간이 지났습니다.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, sessionId });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (!this.open) return;
    try { this.ws.close(); } catch { /* 이미 닫힘 */ }
  }
}

// Chrome/Edge 채널 이름이나 HTTP 주소를 실제 WebSocket 디버거 URL로 변환한다.
async function resolveWsEndpoint(endpoint: string, timeoutMs: number): Promise<string> {
  if (/^wss?:\/\//i.test(endpoint)) return endpoint;
  if (/^https?:\/\//i.test(endpoint)) {
    const base = endpoint.replace(/\/+$/, "");
    const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    const data = await res.json() as { webSocketDebuggerUrl?: string };
    if (typeof data.webSocketDebuggerUrl === "string") return data.webSocketDebuggerUrl;
    throw new Error("DevToolsActivePort: CDP 연결 주소를 찾지 못했습니다.");
  }
  const file = devToolsActivePortPath(endpoint as BrowserChannel);
  if (!file || !fs.existsSync(file)) throw new Error("DevToolsActivePort 파일을 찾지 못했습니다.");
  const [portLine, wsPath] = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  if (!portLine || !wsPath) throw new Error("DevToolsActivePort 파일 형식이 올바르지 않습니다.");
  return `ws://127.0.0.1:${portLine.trim()}${wsPath.trim()}`;
}

// OS별 기본 Chrome/Edge 프로필의 DevToolsActivePort 경로를 찾는다.
function devToolsActivePortPath(channel: BrowserChannel): string | null {
  const home = os.homedir();
  const candidates = process.platform === "darwin"
    ? [path.join(home, "Library/Application Support", channel === "chrome" ? "Google/Chrome" : "Microsoft Edge", "DevToolsActivePort")]
    : process.platform === "win32"
      ? [path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData/Local"), channel === "chrome" ? "Google/Chrome/User Data" : "Microsoft/Edge/User Data", "DevToolsActivePort")]
      : [path.join(home, ".config", channel === "chrome" ? "google-chrome" : "microsoft-edge", "DevToolsActivePort")];
  return candidates.find((item) => fs.existsSync(item)) ?? candidates[0] ?? null;
}

// 특정 타깃(또는 브라우저 루트)에 연결된 CDP 세션.
export class CdpSession extends EventEmitter {
  private detached = false;
  private readonly onEvent: (event: { method: string; params: Record<string, unknown>; sessionId?: string }) => void;

  constructor(private readonly connection: CdpConnection, readonly sessionId?: string, private readonly ownsSession = false) {
    super();
    this.onEvent = ({ method, params, sessionId: eventSessionId }) => {
      if (eventSessionId !== this.sessionId) return;
      this.emit(method, params);
    };
    this.connection.on("cdpEvent", this.onEvent);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.detached) return Promise.reject(new Error("CDP 세션이 분리되었습니다."));
    return this.connection.send<T>(method, params, this.sessionId, timeoutMs);
  }

  isAttached(): boolean { return !this.detached && this.connection.isConnected(); }

  async detach(): Promise<void> {
    if (this.detached) return;
    this.detached = true;
    this.connection.off("cdpEvent", this.onEvent);
    this.removeAllListeners();
    if (this.ownsSession && this.sessionId && this.connection.isConnected()) {
      await this.connection.send("Target.detachFromTarget", { sessionId: this.sessionId }).catch(() => undefined);
    }
  }
}

// JS 확인창(alert/confirm/prompt/beforeunload) 래퍼.
export class CdpDialog {
  private handled = false;
  constructor(
    private readonly session: CdpSession,
    private readonly kind: string,
    private readonly text: string,
  ) {}

  type(): string { return this.kind; }
  message(): string { return this.text; }

  async accept(promptText?: string): Promise<void> {
    if (this.handled) return;
    this.handled = true;
    await this.session.send("Page.handleJavaScriptDialog", { accept: true, ...(promptText !== undefined ? { promptText } : {}) });
  }

  async dismiss(): Promise<void> {
    if (this.handled) return;
    this.handled = true;
    await this.session.send("Page.handleJavaScriptDialog", { accept: false });
  }
}

// RemoteObject(objectId) 기반 DOM 요소 핸들.
export class CdpElementHandle {
  constructor(
    private readonly frame: CdpFrame,
    readonly objectId: string,
    readonly session: CdpSession,
  ) {}

  asElement(): CdpElementHandle { return this; }

  async evaluate<R, Arg = unknown>(fn: (element: Element, arg: Arg) => R, arg?: Arg): Promise<R> {
    return callFunctionOnObject<R, Arg>(this.session, this.objectId, fn, arg);
  }

  // 이 요소를 가리키는 번호. 같은 요소면 언제 물어도 같다.
  async nodeId(): Promise<number> {
    return (await this.session.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId: this.objectId })).node.backendNodeId;
  }

  // 이 요소에서 다른 요소를 찾는다. 없으면 null이다.
  async find<Arg = undefined>(fn: (element: Element, arg: Arg) => Element | null, arg?: Arg): Promise<CdpElementHandle | null> {
    const { result } = await this.session.send<{ result?: { objectId?: string } }>("Runtime.callFunctionOn", { objectId: this.objectId, functionDeclaration: `function() { return (${inPage(fn)})(this, ${JSON.stringify(arg)}); }`, returnByValue: false });
    return result?.objectId ? new CdpElementHandle(this.frame, result.objectId, this.session) : null;
  }

  async contentFrame(): Promise<CdpFrame | null> {
    try {
      const { node } = await this.session.send<{ node?: { frameId?: string; contentDocument?: { frameId?: string } } }>("DOM.describeNode", { objectId: this.objectId, depth: 1 });
      const frameId = node?.contentDocument?.frameId ?? (node?.frameId && node.frameId !== this.frame.id ? node.frameId : undefined);
      if (!frameId) return null;
      return this.frame.page.frameById(frameId);
    } catch { return null; }
  }

  async dispose(): Promise<void> {
    await this.session.send("Runtime.releaseObject", { objectId: this.objectId }).catch(() => undefined);
  }
}

// 페이지 내 프레임(메인 프레임, 동일 출처 iframe, OOPIF) 래퍼.
export class CdpFrame {
  urlValue: string;
  session: CdpSession;
  private isolatedContextId: number | null = null;
  private painted: Promise<void> | null = null;

  constructor(
    readonly page: CdpPage,
    readonly id: string,
    url: string,
    session: CdpSession,
    readonly parentId?: string,
  ) {
    this.urlValue = url;
    this.session = session;
  }

  url(): string { return this.urlValue; }

  // 문서가 바뀌면 앞 문서에서 얻은 것을 버린다.
  resetContext(): void { this.isolatedContextId = null; this.painted = null; }

  // 크롬은 문서를 처음 그리기 전에 온 키와 클릭을 버리면서도 성공했다고 답한다. 문서마다 한 번, 그릴 때까지 기다린다.
  // 그릴 것이 없는 빈 문서도 있어 1초까지만 기다리고, 알림 창이 떠 페이지가 멈췄으면 그보다 조금 뒤에 넘어간다.
  waitForPaint(): Promise<void> {
    return this.painted ??= Promise.race([sleep(1_500), this.evaluate(async () => {
      const end = performance.now() + 1_000;
      while (!performance.getEntriesByType("paint").length && performance.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
    }).catch(() => undefined)]);
  }

  // 세션마다 맨 위 프레임은 기본 컨텍스트, 그 안의 자식 프레임은 격리 월드 ID를 얻어 Runtime.enable 없이 평가한다.
  async executionContextId(): Promise<number | undefined> {
    if (this.id === this.page.mainFrameId || this.page.oopifTargetId(this)) return undefined;
    if (this.isolatedContextId !== null) return this.isolatedContextId;
    const { executionContextId } = await this.session.send<{ executionContextId: number }>("Page.createIsolatedWorld", {
      frameId: this.id, worldName: "wam-frame", grantUniveralAccess: true,
    });
    this.isolatedContextId = executionContextId;
    return executionContextId;
  }

  async evaluate<R, Arg = unknown>(fn: ((arg: Arg) => R) | string, arg?: Arg): Promise<R> {
    const contextId = await this.executionContextId();
    return evaluateInSession<R, Arg>(this.session, fn, arg, contextId);
  }

  async evaluateHandle<Arg = unknown>(fn: (arg: Arg) => unknown, arg?: Arg): Promise<CdpElementHandle | { asElement(): null; dispose(): Promise<void> }> {
    const contextId = await this.executionContextId();
    const expression = typeof fn === "string" ? fn : `(${inPage(fn)})(${arg === undefined ? "" : JSON.stringify(arg)})`;
    const response = await this.session.send<{ result?: { objectId?: string; subtype?: string; type?: string }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", {
      expression, ...(contextId !== undefined ? { contextId } : {}), returnByValue: false, awaitPromise: true,
    });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text || "스크립트 실행 오류");
    const objectId = response.result?.objectId;
    if (!objectId || response.result?.subtype === "null" || response.result?.type === "undefined") {
      return { asElement: () => null, dispose: async () => undefined };
    }
    return new CdpElementHandle(this, objectId, this.session);
  }

  locator(selector: string): CdpLocator {
    return new CdpLocator(this.page, this, selector);
  }
}

// aria-ref, CSS, text= 선택자를 지원하는 순수 CDP 로케이터.
export class CdpLocator {
  private pickLast = false;

  constructor(
    private readonly page: CdpPage,
    private readonly frame: CdpFrame,
    private readonly selector: string,
  ) {}

  last(): CdpLocator {
    const clone = new CdpLocator(this.page, this.frame, this.selector);
    clone.pickLast = true;
    return clone;
  }

  first(): CdpLocator { return this; }

  private async resolve(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<{ handle: CdpElementHandle; frame: CdpFrame }> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = await this.tryResolve();
      if (found) return found;
      if (Date.now() >= deadline) throw new Error(`요소를 찾지 못했습니다: ${this.selector}`);
      await sleep(50);
    }
  }

  private async tryResolve(): Promise<{ handle: CdpElementHandle; frame: CdpFrame } | null> {
    if (this.selector.startsWith("aria-ref=")) {
      const ref = this.selector.slice("aria-ref=".length);
      const target = this.page.resolveAriaRef(ref);
      if (!target) return null;
      const frame = this.page.frameById(target.frameId) ?? this.page.mainFrame();
      try {
        const { object } = await target.session.send<{ object?: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: target.backendNodeId });
        if (!object?.objectId) return null;
        const handle = new CdpElementHandle(frame, object.objectId, target.session);
        // 페이지에서 지워진 요소도 한동안 찾아지므로 아직 붙어 있는지 본다.
        if (await handle.evaluate((el) => el.isConnected)) return { handle, frame };
        await handle.dispose();
        return null;
      } catch { return null; }
    }
    const contextId = await this.frame.executionContextId().catch(() => undefined);
    const expr = this.selector.startsWith("text=")
      ? `(() => {
          const want = ${JSON.stringify(this.selector.slice(5))};
          const all = [...document.querySelectorAll("a, button, label, span, div, p, li, h1, h2, h3, h4, [role=button], [role=link]")];
          const matched = all.filter((el) => (el.textContent || "").trim().includes(want));
          return matched.length ? matched[${this.pickLast ? "matched.length - 1" : "0"}] : null;
        })()`
      : `(() => {
          const list = document.querySelectorAll(${JSON.stringify(this.selector)});
          return list.length ? list[${this.pickLast ? "list.length - 1" : "0"}] : null;
        })()`;
    const res = await this.frame.session.send<{ result?: { objectId?: string; subtype?: string } }>("Runtime.evaluate", {
      expression: expr, ...(contextId !== undefined ? { contextId } : {}), returnByValue: false,
    }).catch(() => null);
    const objectId = res?.result?.objectId;
    if (!objectId || res?.result?.subtype === "null") return null;
    return { handle: new CdpElementHandle(this.frame, objectId, this.frame.session), frame: this.frame };
  }

  async evaluate<R, Arg = unknown>(fn: (element: Element, arg: Arg) => R, arg?: Arg, options?: { timeout?: number }): Promise<R> {
    const { handle } = await this.resolve(options?.timeout ?? DEFAULT_TIMEOUT_MS);
    try { return await handle.evaluate(fn, arg); } finally { await handle.dispose(); }
  }

  // 여러 겹의 틀과 확대·축소까지 반영한, 화면 전체 기준의 자리
  async boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    const { handle, frame } = await this.resolve(5_000);
    try {
      const corners = (await Promise.all((await quadsOf(handle)).map((quad) => this.page.toScreen(frame, quad)))).flat();
      if (!corners.length) return null;
      const xs = corners.map((item) => item.x); const ys = corners.map((item) => item.y); const x = Math.min(...xs); const y = Math.min(...ys);
      return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
    } finally { await handle.dispose(); }
  }

  // 이 요소를 가리키는 번호
  async nodeId(): Promise<number> {
    const { handle } = await this.resolve(1_000);
    try { return await handle.nodeId(); } finally { await handle.dispose(); }
  }

  // 요소를 화면에 보이게 하고 누를 자리를 정한다. 다른 요소가 덮고 있으면 비켜날 때까지 기다리고, 끝내 가려져 있으면 오류를 낸다.
  private async reach<T>(handle: CdpElementHandle, frame: CdpFrame, deadline: number, read: PressReader<T>): Promise<ClickTarget<T>> {
    await this.page.waitForPaint(frame);
    for (let hoverAt = Date.now() + 1_000; ;) {
      await handle.evaluate((el) => { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); });
      const target = await this.page.clickTarget(handle, frame, read);
      if (target) return target;
      // 줄에 마우스를 올려야 나타나는 단추가 있다. 1초 넘게 보이지 않으면 그 둘레에 올려 본다.
      if (Date.now() >= hoverAt) { hoverAt += 1_000; await this.hoverNear(handle, frame); }
      if (Date.now() >= deadline) throw new Error("그 자리를 다른 요소가 가리고 있거나 화면에 보이지 않아 누르지 않았습니다. 화면을 다시 읽어 주세요.");
      await sleep(100);
    }
  }

  // 요소의 가운데에 마우스를 올린다. 요소가 자리를 차지하지 않으면 자리가 있는 가장 가까운 바깥 요소에 올린다.
  private async hoverNear(handle: CdpElementHandle, frame: CdpFrame): Promise<void> {
    const near = await handle.find((el) => { let node: Element | null = el; while (node && !node.getClientRects().length) node = node.assignedSlot ?? node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null; return node; });
    if (!near) return;
    try {
      const [quad] = await quadsOf(near);
      if (!quad) return;
      const [point] = await this.page.toScreen(frame, [{ x: quad.reduce((sum, item) => sum + item.x, 0) / 4, y: quad.reduce((sum, item) => sum + item.y, 0) / 4 }]);
      await this.page.mouse.move(point.x, point.y);
    } finally { await near.dispose(); }
  }

  // 요소에 마우스를 올리고, 거기서 무엇이 눌리는지 읽는다. 올리면 메뉴가 열리거나 자리가 바뀌는 페이지가 있어 자리가 멈출 때까지 본다.
  private async aim<T>(handle: CdpElementHandle, frame: CdpFrame, deadline: number, read: PressReader<T>): Promise<ClickTarget<T>> {
    while (true) {
      const { point } = await this.reach(handle, frame, deadline, () => null);
      await this.page.mouse.move(point.x, point.y);
      await sleep(50 + Math.floor(Math.random() * 40));
      const now = await this.page.clickTarget(handle, frame, read);
      if (now && Math.abs(now.point.x - point.x) < 1 && Math.abs(now.point.y - point.y) < 1) return { point, value: now.value };
      if (Date.now() >= deadline) throw new Error("그 자리가 계속 움직이거나 가려져 누르지 않았습니다. 화면을 다시 읽어 주세요.");
    }
  }

  // 요소를 누른다. expected가 있으면 그 자리에 있는 요소를 다시 읽고, 누르기를 보내기 바로 앞에서 물어 받아들일 때만 누른다.
  async click<T>(options?: { timeout?: number; expected?: { read: PressReader<T>; accept: (value: T) => boolean } }): Promise<void> {
    const deadline = Date.now() + (options?.timeout ?? DEFAULT_TIMEOUT_MS); const { expected } = options ?? {};
    const { handle, frame } = await this.resolve(options?.timeout ?? DEFAULT_TIMEOUT_MS);
    try {
      const { point, value } = await this.aim<T | null>(handle, frame, deadline, expected?.read ?? (() => null));
      let refused = false;
      await this.page.mouse.down(point.x, point.y, { stale: () => refused = Boolean(expected && !expected.accept(value as T)) });
      if (refused) throw new PressRefused();
      await sleep(50 + Math.floor(Math.random() * 40));
      await this.page.mouse.up(point.x, point.y);
    } finally { await handle.dispose(); }
  }

  async focus(options?: { timeout?: number }): Promise<void> {
    const { handle } = await this.resolve(options?.timeout ?? DEFAULT_TIMEOUT_MS);
    try { await handle.evaluate((el) => { (el as HTMLElement).focus(); }); } finally { await handle.dispose(); }
  }

  // 칸의 글을 바꾼다. 사용자가 치는 것처럼 넣어야 자체 상태를 가진 편집기도 받아들인다. 날짜나 색처럼 글로 칠 수 없는 칸만 값을 직접 넣는다.
  // 이름표를 골랐으면 그 칸으로 먼저 바꾼다. 써도 되는지(check), 초점, 입력, 확인을 모두 그 칸에 한다. accept는 글을 보내기 바로 앞에서 묻는다.
  // kindOf는 페이지 안에서 칸의 종류를 본다. 값을 읽거나 바꾸는 일은 같은 실행 안에서 종류가 그대로인지 보고 해서, 그사이 다른 종류로 바뀐 칸을 다루지 않는다.
  async fill(text: string, options?: { timeout?: number; accept?: () => boolean; kindOf?: (element: Element) => string; check?: (kind: string) => void }): Promise<void> {
    const { handle: picked, frame } = await this.resolve(options?.timeout ?? DEFAULT_TIMEOUT_MS);
    const field = await picked.find((el) => (el as HTMLLabelElement).control ?? el) ?? picked;
    const kindOf = options?.kindOf ?? (() => ""); let kind = "";
    const check = async (): Promise<void> => { kind = await field.evaluate(kindOf); options?.check?.(kind); };
    // 종류가 그대로일 때만 하고, 바뀌었으면 하지 않는다.
    const whileSame = async <R, Arg>(fn: (element: Element, arg: Arg) => R, arg: Arg): Promise<R> => {
      const done = await field.evaluate(joined(kindOf, fn), { kind, arg });
      if (!done) throw new PressRefused(); return done.value as R;
    };
    const valueOf = (el: Element): string => "value" in el ? String((el as HTMLInputElement).value) : el.textContent ?? "";
    try {
      await this.page.waitForPaint(frame);
      await this.page.wake();
      // 써도 되는 칸인지 본 뒤에 읽는다. 쓰지 않을 비밀번호 칸의 값을 가져오지 않는다.
      await check();
      const before = await whileSame(valueOf, null); if (options?.accept && !options.accept()) throw new PressRefused();
      this.page.touch();
      const typed = await whileSame((el, value) => {
        const input = el as HTMLInputElement | HTMLTextAreaElement; const box = el as HTMLElement;
        const isInput = el instanceof HTMLInputElement; const isText = isInput || el instanceof HTMLTextAreaElement;
        if (!isText && !box.isContentEditable || isInput && ["button", "checkbox", "file", "hidden", "image", "radio", "reset", "submit"].includes(input.type)) throw new Error("글을 쓸 수 있는 칸이 아닙니다.");
        if (isText && (input.disabled || input.readOnly)) throw new Error("지금은 쓸 수 없는 칸입니다.");
        if (isInput && ["color", "date", "datetime-local", "month", "range", "time", "week"].includes(input.type)) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
          for (const type of ["input", "change"]) el.dispatchEvent(new Event(type, { bubbles: true }));
          return false;
        }
        box.focus();
        if (isText) input.select();
        else {
          const range = document.createRange(); range.selectNodeContents(el);
          const selection = getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
        }
        return true;
      }, text);
      if (typed) {
        // 글은 초점이 있는 곳에 들어간다. 알림 창 등이 초점을 가져갔으면 다른 칸을 바꾸게 되므로 넣지 않는다.
        if (!await this.page.hasFocus(field, frame)) throw new Error("다른 창이나 칸이 초점을 가져가 글을 넣지 않았습니다. 떠 있는 창을 먼저 닫고 화면을 다시 읽어 주세요.");
        // 초점을 받으면 비밀번호 칸으로 바뀌는 칸도 있다.
        await check();
        if (text) await this.page.keyboard.insertText(text, options?.accept);
        else if (before) await this.page.keyboard.press("Delete", options?.accept);
      }
      // 칸이 모양을 고쳐 적는 것은 괜찮지만, 들어가지 않은 것을 넣었다고 답하지 않는다.
      const after = await field.evaluate(valueOf); // 자릿수 구분과 하이픈은 모양이지만, 숫자 앞의 부호나 소수점은 값이다.
      const plain = (value: string): string => value.replace(/[\s,()]|(?<=\d)-(?=\d)/g, "");
      if (text ? after === before && plain(before) !== plain(text) || !after.trim() && Boolean(text.trim()) : Boolean(after.trim())) throw new Error("글이 칸에 들어가지 않았습니다. 화면을 다시 읽어 확인해 주세요.");
    } finally { await field.dispose(); await picked.dispose(); }
  }

  // 항목을 고른다. accept가 있으면 고르기 바로 앞에서 물어 받아들일 때만 한다.
  async selectOption(value: string, options?: { timeout?: number; accept?: () => boolean }): Promise<void> {
    const { handle } = await this.resolve(options?.timeout ?? DEFAULT_TIMEOUT_MS);
    try {
      if (options?.accept && !options.accept()) throw new PressRefused();
      this.page.touch();
      await handle.evaluate((el, wanted) => {
        const select = el as HTMLSelectElement;
        const option = [...select.options].find((item) => item.value === wanted || item.label === wanted || item.text === wanted);
        if (!option) throw new Error(`선택할 항목을 찾지 못했습니다: ${wanted}`);
        select.value = option.value;
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }, value);
    } finally { await handle.dispose(); }
  }

  async pressSequentially(text: string): Promise<void> {
    await this.focus();
    for (const ch of text) await this.page.keyboard.press(ch);
  }
}

// iframe 내부 요소를 찾기 위한 프레임 로케이터(테스트 호환용).
class CdpFrameLocator {
  private pickLast = false;
  constructor(private readonly page: CdpPage, private readonly frameSelector: string) {}
  last(): CdpFrameLocator { const copy = new CdpFrameLocator(this.page, this.frameSelector); copy.pickLast = true; return copy; }
  locator(selector: string): { click(): Promise<void> } {
    return {
      click: async () => {
        const host = this.pickLast ? this.page.locator(this.frameSelector).last() : this.page.locator(this.frameSelector);
        const handle = await this.page.mainFrame().evaluateHandle((sel: { s: string; last: boolean }) => {
          const items = document.querySelectorAll(sel.s);
          return items.length ? items[sel.last ? items.length - 1 : 0] : null;
        }, { s: this.frameSelector, last: this.pickLast });
        const el = handle.asElement();
        if (!el) throw new Error(`프레임을 찾지 못했습니다: ${this.frameSelector}`);
        try {
          const inner = await el.contentFrame();
          if (!inner) throw new Error("안쪽 프레임에 접근하지 못했습니다.");
          await inner.locator(selector).click();
        } finally {
          await handle.dispose();
          void host;
        }
      },
    };
  }
}

// ready는 페이지가 크기를 답할 때까지 기다리는 시간이고, 차례가 왔을 때 cancelled가 true면 찍지 않는다.
interface ScreenshotOptions { type?: "jpeg" | "png"; quality?: number; density?: number; clip?: { x: number; y: number; width: number; height: number }; timeout?: number; ready?: number; cancelled?: () => boolean }

// 정한 시간 안에 끝나지 않으면 기다리기를 그만둔다. 하던 일은 그대로 이어진다.
export function within<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([task, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${ms}ms 안에 끝나지 않았습니다.`)), ms); })]).finally(() => clearTimeout(timer));
}

// 단일 브라우저 탭(Page 타깃) 래퍼. 외부 사이트에서는 Runtime.enable을 호출하지 않는다.
export class CdpPage extends EventEmitter {
  readonly targetId: string;
  readonly mainSession: CdpSession;
  mainFrameId = "";
  private readonly frameMap = new Map<string, CdpFrame>();
  private readonly extraSessions = new Map<string, CdpSession>();
  private readonly oopifTargets = new Map<string, string>();
  // 화면 글에 적은 요소 번호. 번호는 다시 쓰지 않고 같은 요소에는 같은 번호를 줘, 앞에서 읽은 번호가 다른 요소를 가리키지 않게 한다.
  private readonly ariaRefs = new Map<string, { backendNodeId: number; frameId: string; session: CdpSession }>();
  private readonly refsByNode = new Map<string, string>();
  private refCounter = 0;
  private readonly requests = new Map<string, { url: string; method: string; frameId: string; isNav: boolean }>();
  private runtimeEnabled = false;
  private closed = false;
  private openerTargetId?: string;
  private domLoaded = true;
  // 새 문서를 열기 시작한 때와, 여는 중이라고 알렸는지
  private openingAt = 0; private toldOpening = false; private openingTimer?: NodeJS.Timeout;
  // 메인 틀이 새 문서로 넘어간 횟수와 확인창이 떠 있는지
  private documents = 0; private dialogOpen = false;
  private readonly domLoadWaiters = new Set<() => void>();
  private userAgent: Record<string, unknown> | null = null;
  // 다음에 여는 문서에 알릴 기기
  device: DeviceKind = null;
  // 연 창과 이어진 새 창인지. 로그인이나 결제 창이면 한 번만 쓰는 주소일 수 있다.
  readonly tied: boolean;
  // 진행 중인 이동. 한 번에 하나뿐이다. id는 그 요청의 번호(loaderId)이고, renew는 고른 기기에 맞게 우리가 다시 여는 것이다.
  private moving: { id: string | null; renew: boolean; at: number } | null = null;
  // 뒤로 가서 되살아난 문서도 알아보도록 연 번호(loaderId)로 적어 둔다.
  private readonly opened = new Map<string, OpenedDocument>();
  private readonly redirects = new Map<string, Set<string>>();
  // 페이지가 다 받은 글꼴과 스타일의 주소, 형식, 요청 번호들
  private readonly bodies = new Map<string, { mime: string; ids: string[] }>();
  document: OpenedDocument = { device: null, posted: null, touched: false, renewed: false };

  // 사용자와 에이전트가 함께 쓴다. 앞서 옮긴 자리를 기억하지 않고 누를 때마다 좌표를 받는다.
  readonly mouse: {
    move: (x: number, y: number, held?: MouseOptions["button"]) => Promise<void>;
    down: (x: number, y: number, options?: MouseOptions) => Promise<void>;
    up: (x: number, y: number, options?: MouseOptions) => Promise<void>;
    wheel: (x: number, y: number, dx: number, dy: number) => Promise<void>;
  };
  // 손가락 하나. at은 손가락이 실제로 움직인 때(초)다. 크롬이 이것으로 튕긴 속도를 잰다.
  readonly finger: { start: (x: number, y: number, at: number) => Promise<void>; move: (x: number, y: number, at: number) => Promise<void>; end: (at: number) => Promise<void>; cancel: () => Promise<void> };

  // accept가 있으면 보내기 바로 앞에서 물어 받아들일 때만 보낸다.
  readonly keyboard: {
    insertText: (text: string, accept?: () => boolean) => Promise<void>;
    press: (key: string, accept?: () => boolean | Promise<boolean>) => Promise<void>;
  };

  constructor(
    readonly context: CdpContext,
    private readonly connection: CdpConnection,
    target: TargetInfo,
    session: CdpSession,
  ) {
    super();
    this.targetId = target.targetId;
    this.openerTargetId = target.openerId;
    this.tied = Boolean(target.canAccessOpener);
    this.mainSession = session;
    const initialFrame = new CdpFrame(this, target.targetId, target.url || "about:blank", session);
    this.mainFrameId = target.targetId;
    this.frameMap.set(this.mainFrameId, initialFrame);

    const mouse = async (type: string, x: number, y: number, extra: Record<string, unknown> = {}): Promise<void> => { await this.mainSession.send("Input.dispatchMouseEvent", { type, x, y, ...extra }); };
    this.mouse = {
      // 단추를 누른 채 움직이면 그 단추도 알려야 글을 고르거나 끌 수 있다.
      move: (x, y, held) => mouse("mouseMoved", x, y, held ? { button: held, buttons: MOUSE_BITS[held] } : {}),
      down: async (x, y, { button = "left", clickCount = 1, stale } = {}) => { await this.waitForPaint(); if (stale?.()) return; this.touch(); await mouse("mousePressed", x, y, { button, clickCount, buttons: MOUSE_BITS[button] }); },
      up: (x, y, { button = "left", clickCount = 1 } = {}) => mouse("mouseReleased", x, y, { button, clickCount, buttons: 0 }),
      // 이어서 굴릴 때 차례가 바뀌지 않게 부르는 즉시 보낸다. 새 문서에서는 부르는 쪽이 waitForPaint로 먼저 기다린다.
      wheel: (x, y, deltaX, deltaY) => mouse("mouseWheel", x, y, { deltaX, deltaY }),
    };
    const touch = async (type: string, touchPoints: Array<{ x: number; y: number; id: number }>, timestamp?: number): Promise<void> => { await this.mainSession.send("Input.dispatchTouchEvent", { type, touchPoints, ...(timestamp ? { timestamp } : {}) }); };
    this.finger = {
      start: (x, y, at) => touch("touchStart", [{ x, y, id: 1 }], at),
      move: (x, y, at) => touch("touchMove", [{ x, y, id: 1 }], at), end: (at) => touch("touchEnd", [], at), cancel: () => touch("touchCancel", []),
    };

    this.keyboard = {
      insertText: async (text, accept) => {
        this.touch();
        await this.waitForPaint(); if (accept && !accept()) throw new PressRefused();
        await this.mainSession.send("Input.insertText", { text });
      },
      press: async (combo, accept) => {
        this.touch();
        await this.waitForPaint(); if (accept && !await accept()) throw new PressRefused();
        await dispatchKeyCombo(this.mainSession, combo);
      },
    };

    this.bindSessionEvents(session, true);
  }

  // Page/DOM/Network/Accessibility 도메인만 초기화한다(Runtime.enable 미호출).
  async init(): Promise<void> {
    await this.mainSession.send("Page.enable");
    await this.mainSession.send("DOM.enable");
    await this.mainSession.send("Network.enable");
    await this.mainSession.send("Accessibility.enable").catch(() => undefined);
    await this.watchFrames(this.mainSession);
    const { frameTree } = await this.mainSession.send<{ frameTree: FrameTree }>("Page.getFrameTree");
    this.syncFrameTree(frameTree);
    if (this.context.device || this.context.ownName) await this.rename(this.context.device);
    await this.syncRuntimeMode(this.url());
  }

  // 사이트에 알릴 기기를 바꾼다. 다음에 여는 문서부터 쓰이고, 지금 문서가 무엇으로 열렸는지는 document.device에 남는다(#370).
  async setDevice(device: DeviceKind): Promise<void> {
    if (this.device !== device) await this.rename(device);
  }

  // 그 기기에 맞는 이름을 이 탭과 그 안의 다른 사이트 틀, 탭들이 함께 쓰는 워커에 알린다.
  async rename(device: DeviceKind = this.device): Promise<void> {
    const mobile = device ? await this.context.mobileUserAgent(device) : null; const paused = Boolean(this.userAgent);
    this.userAgent = mobile ?? this.context.ownName; const sessions = [this.mainSession, ...this.extraSessions.values()];
    await Promise.all([this.context.nameWorkers(this.userAgent), ...sessions.map((session) => session.send("Emulation.setUserAgentOverride", this.userAgent ?? { userAgent: "" }).catch(() => undefined))]);
    if (paused !== Boolean(this.userAgent)) await Promise.all(sessions.map((session) => this.watchFrames(session)));
    this.device = device;
  }

  // 다른 사이트의 틀이 생기면 붙는다. 알릴 이름이 있으면 틀을 멈춘 채로 받아, 이름을 정한 뒤에 스크립트를 돌린다. 늦으면 틀만 브라우저의 원래 이름을 쓴다(#391).
  private async watchFrames(session: CdpSession): Promise<void> {
    await session.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: Boolean(this.userAgent), flatten: true }).catch(() => undefined);
  }

  // 붙기 전에 열려 요청을 보지 못한 문서면, 방문 기록에 남은 여는 방법으로 폼을 보낸 결과인지 알아 둔다. 알 수 없으면 그런 것으로 본다.
  async learnPosted(): Promise<void> {
    const { document } = this;
    if (document.posted !== null) return;
    const history = await this.mainSession.send<{ currentIndex: number; entries: Array<{ transitionType: string }> }>("Page.getNavigationHistory").catch(() => null);
    document.posted = !history || history.entries[history.currentIndex]?.transitionType === "form_submit";
  }

  // 지금 문서를 그 기기에 어떻게 맞출지 정한다(#370). 다시 열지, 안내만 할지는 여기서만 판단한다.
  // 개발 중인 로컬 화면은 채우던 내용을 지키려고 크기만 바꾼다. 만진 문서와 폼을 보낸 결과, 연 창과 이어진 창, 만졌는지 알 수 없는 사용자의 브라우저는 다시 열면 잃을 것이 있어 그대로 둔다.
  // 다른 곳으로 가는 중이면(wait) 그 이동을 밀어내지 않고, 새 문서가 온 뒤에 다시 판단한다.
  fitting(device: DeviceKind): "fits" | "renew" | "wait" | "keep" {
    const { document } = this; const url = this.url();
    if (document.device === device || !/^https?:/.test(url) || isLocalPage(url)) return "fits";
    if (this.moving) return "wait";
    return this.context.attached || this.tied || document.touched || document.posted || document.renewed ? "keep" : "renew";
  }

  // 사이트에 알릴 기기를 바꾸고, 다시 열어도 되는 문서면 다시 연다. 다 열릴 때까지 기다리지 않는다.
  async fit(device: DeviceKind): Promise<void> {
    await this.setDevice(device);
    if (this.device !== device || this.fitting(device) !== "renew") return;
    const { document } = this;
    // 크롬 창에서 직접 누르거나 쓴 것은 WAM을 거치지 않으므로 페이지에 묻는다. 바빠서 답이 늦으면 답이 왔을 때 다시 판단한다.
    const asked = this.evaluate(() => navigator.userActivation?.hasBeenActive ?? false); asked.catch(() => undefined);
    const known = document.unused; document.unused = undefined;
    const [used] = await Promise.all([within(asked, USED_WAIT_MS).catch(() => known ? false : null), this.learnPosted()]);
    if (used === null) {
      void asked.then((late) => { if (late) document.touched = true; else document.unused = true; this.emit("stayed"); }, () => undefined);
      return;
    }
    if (used) document.touched = true;
    // 기다리는 동안 다른 기기로 또 바꿨거나 다른 곳으로 갔으면 그쪽이 한다. 판단한 뒤에는 기다리는 일 없이 바로 연다.
    if (this.document === document && this.device === device && this.fitting(device) === "renew") this.renew();
  }

  // 만졌다고 적는다. 만진 문서는 저절로 다시 열지 않는다.
  touch(): void { this.document.touched = true; }

  // 고른 기기에 맞게 다시 여는 중인지. 그동안 옛 화면에 쓴 글은 사라지므로 부르는 쪽이 받지 않는다. 끝을 놓쳐도 계속 막지 않게 오래되면 아닌 것으로 본다.
  renewing(): boolean { return Boolean(this.moving?.renew) && Date.now() - this.moving!.at < RENEW_LIMIT_MS; }

  // 저장해 둔 앞 기기용 페이지를 쓰지 않게 새로 받는다. 주소의 # 뒤와 보던 자리는 남는다. 새 문서를 주지 않는 주소도 있어 문서마다 한 번만 한다.
  private renew(): void {
    this.document.renewed = true; const move = this.startMove(true);
    void this.command(move, this.mainSession.send("Page.reload", { ignoreCache: true })).catch(() => undefined);
    // 너무 오래 걸려 다시 쓸 수 있게 된 것을 화면에 알린다.
    setTimeout(() => { if (this.moving === move) this.emit("stayed"); }, RENEW_LIMIT_MS + 50).unref();
  }

  // 이동을 시작한다고 적는다. 앞서 하던 이동은 크롬이 그만둔다.
  private startMove(renew = false): NonNullable<CdpPage["moving"]> { this.domLoaded = false; this.moving = { id: null, renew, at: Date.now() }; this.tellOpening(); return this.moving; }

  // 이동하라는 명령을 기다린다. 요청을 보내기도 전에 오류로 끝났으면 이동도 없던 것이다.
  private async command<T>(move: CdpPage["moving"], sent: Promise<T>): Promise<T> {
    try { return await sent; } catch (error) { if (this.moving === move && !move?.id) this.endMove(); throw error; }
  }

  // 새 문서 없이 이동이 끝났다. 옛 문서가 그대로 남는다.
  private endMove(): void { this.moving = null; this.markLoaded(); this.emit("stayed"); }

  // 로컬 개발 페이지에서만 Runtime.enable을 켜 오류를 수집하고, 외부 사이트에서는 꺼서 봇 탐지를 피한다.
  private async syncRuntimeMode(url: string): Promise<void> {
    const want = isLocalPage(url);
    if (want === this.runtimeEnabled) return;
    this.runtimeEnabled = want;
    await this.mainSession.send(want ? "Runtime.enable" : "Runtime.disable").catch(() => undefined);
  }

  private syncFrameTree(tree: FrameTree): void {
    const main = tree.frame;
    if (this.mainFrameId !== main.id) {
      const existing = this.frameMap.get(this.mainFrameId);
      this.frameMap.delete(this.mainFrameId);
      this.mainFrameId = main.id;
      const frame = existing ?? new CdpFrame(this, main.id, main.url || "about:blank", this.mainSession);
      (frame as { id: string }).id = main.id;
      frame.urlValue = main.url || "about:blank";
      this.frameMap.set(main.id, frame);
    } else {
      const frame = this.frameMap.get(main.id)!;
      frame.urlValue = main.url || "about:blank";
    }
    this.addChildFrames(tree, this.mainSession);
  }

  // 새 문서를 받아 읽는 중인지. 끝나지 않는 페이지도 있어 OPENING_LIMIT_MS까지만 그렇게 본다.
  opening(): boolean { return (Boolean(this.moving) || !this.domLoaded) && Date.now() - this.openingAt < OPENING_LIMIT_MS; }

  // 여는 중인지가 바뀌면 opening으로 알린다.
  private tellOpening(): void {
    clearTimeout(this.openingTimer);
    // 이동마다 시작한 때부터 센다.
    if (this.moving) this.openingAt = this.moving.at;
    const next = this.opening(); if (next) this.openingTimer = setTimeout(() => this.tellOpening(), this.openingAt + OPENING_LIMIT_MS + 50 - Date.now()).unref();
    if (next !== this.toldOpening) { this.toldOpening = next; this.emit("opening", next); }
  }

  private markLoaded(): void {
    this.domLoaded = true; this.tellOpening();
    for (const wake of [...this.domLoadWaiters]) { this.domLoadWaiters.delete(wake); wake(); }
  }

  // 이미 있던 안쪽 틀을 목록에 넣는다.
  private addChildFrames(tree: FrameTree, session: CdpSession): void {
    for (const child of tree.childFrames ?? []) {
      if (!this.frameMap.has(child.frame.id)) this.frameMap.set(child.frame.id, new CdpFrame(this, child.frame.id, child.frame.url || "about:blank", session, tree.frame.id));
      this.addChildFrames(child, session);
    }
  }

  private bindSessionEvents(session: CdpSession, isMain: boolean): void {
    session.on("Page.frameAttached", (params: { frameId: string; parentFrameId?: string }) => {
      if (!this.frameMap.has(params.frameId)) {
        this.frameMap.set(params.frameId, new CdpFrame(this, params.frameId, "about:blank", session, params.parentFrameId));
      }
    });
    const receiving = new Map<string, { url: string; mime: string }>();
    session.on("Network.loadingFinished", (params: { requestId: string }) => { this.requests.delete(params.requestId); const body = receiving.get(params.requestId); if (body) { receiving.delete(params.requestId); this.noteBody(body, params.requestId); } });
    session.on("Page.frameNavigated", (params: { frame: { id: string; url: string; parentId?: string; loaderId?: string } }) => {
      const { id, url, parentId, loaderId } = params.frame;
      let frame = this.frameMap.get(id);
      if (!frame) {
        frame = new CdpFrame(this, id, url, session, parentId);
        this.frameMap.set(id, frame);
      } else {
        frame.urlValue = url;
        frame.session = session;
        frame.resetContext();
      }
      this.forgetRefs(id);
      if (isMain && id === this.mainFrameId) {
        this.documents += 1; this.dialogOpen = false;
        // 요청을 보지 못한 문서는 원래 기기로 열린 것으로 본다. 우리가 다시 연 것이면 바꾼 기기로 열린 것이다.
        this.document = this.opened.get(loaderId ?? "") ?? { device: this.moving?.renew ? this.device : null, posted: null, touched: false, renewed: false };
        // 앞서 가던 곳이 늦게 넘어온 것이면 새로 가는 이동은 아직 남아 있다.
        // 시작을 보지 못한 이동은 지금부터 센다.
        if (!this.moving) this.openingAt = Date.now(); else if (!this.moving.id || this.moving.id === loaderId) this.moving = null;
        this.domLoaded = false; this.tellOpening();
        void this.syncRuntimeMode(url);
      }
      this.emit("framenavigated", frame);
    });
    session.on("Page.navigatedWithinDocument", (params: { frameId: string; url: string }) => {
      const frame = this.frameMap.get(params.frameId);
      if (!frame) return;
      frame.urlValue = params.url;
      // 문서를 새로 읽지 않는 이동은 읽기를 마쳤다는 신호가 따로 오지 않는다.
      // 다른 문서를 받는 중에 옛 문서가 주소를 고쳐 쓴 것과, 받은 문서가 읽히는 중에 스스로 고쳐 쓴 것은 이동이 끝난 것이 아니다.
      if (isMain && params.frameId === this.mainFrameId && this.moving && !this.moving.id && !this.moving.renew) { this.moving = null; this.markLoaded(); }
      // 보던 주소를 그대로 다시 적은 것도 알린다. 같은 주소에서 다른 내용을 보이는 사이트가 있다.
      this.emit("framenavigated", frame);
    });
    session.on("Page.frameDetached", (params: { frameId: string; reason?: string }) => {
      // 다른 프로세스로 옮겨 간 것이면 틀은 그대로 있다.
      if (params.reason === "swap") return;
      const frame = this.frameMap.get(params.frameId);
      if (!frame || params.frameId === this.mainFrameId) return;
      this.frameMap.delete(params.frameId);
      this.forgetRefs(params.frameId);
      this.emit("framedetached", frame);
    });
    // 새 문서를 받는 중에 옛 문서가 보낸 신호로 다 열렸다고 보지 않는다.
    session.on("Page.domContentEventFired", () => {
      if (!isMain || this.moving) return;
      this.markLoaded();
    });
    session.on("Page.loadEventFired", () => {
      if (!isMain) return;
      if (!this.moving) this.markLoaded();
      this.emit("load");
    });
    session.on("Page.frameStoppedLoading", (params: { frameId: string }) => {
      if (!isMain || params.frameId !== this.mainFrameId || this.moving?.id || this.moving?.renew) return;
      this.moving = null; this.markLoaded();
    });
    session.on("Page.javascriptDialogOpening", (params: { type: string; message: string }) => {
      const dialog = new CdpDialog(session, params.type, params.message); this.dialogOpen = true;
      for (const wake of [...this.domLoadWaiters]) { this.domLoadWaiters.delete(wake); wake(); }
      this.emit("dialog", dialog);
      this.context.emit("dialog", dialog);
    });
    session.on("Page.javascriptDialogClosed", () => { this.dialogOpen = false; });
    session.on("Network.requestWillBeSent", (params: { requestId: string; loaderId?: string; frameId?: string; type?: string; request: { url: string; method: string }; redirectResponse?: { url: string } }) => {
      if (params.redirectResponse) this.noteRedirect(params.redirectResponse.url, params.request.url);
      else if (isMain && (params.type === "Font" || params.type === "Stylesheet")) receiving.set(params.requestId, { url: params.request.url, mime: "" });
      const record = { url: params.request.url, method: params.request.method, frameId: params.frameId ?? this.mainFrameId, isNav: params.type === "Document" };
      this.requests.set(params.requestId, record);
      if (isMain && record.isNav && record.frameId === this.mainFrameId && params.loaderId) {
        this.opened.set(params.loaderId, { device: this.device, posted: record.method !== "GET", touched: false, renewed: false });
        // 우리가 시작한 이동의 첫 요청이면 번호를 적고, 아니면 페이지가 스스로 시작한 이동이다. 넘겨주기는 번호가 같다.
        if (this.moving && !this.moving.id) this.moving.id = params.loaderId; else if (this.moving?.id !== params.loaderId) this.moving = { id: params.loaderId, renew: false, at: Date.now() };
        this.tellOpening();
        if (this.opened.size > MAX_OPENED) this.opened.delete(this.opened.keys().next().value!);
      }
      this.emit("request", this.wrapRequest(record));
    });
    // 이동이 새 문서 없이 끝났는지 본다. 페이지를 여는 요청의 번호는 문서의 번호(loaderId)와 같다.
    const stayed = (requestId: string): void => { if (isMain && this.moving?.id === requestId) this.endMove(); };
    session.on("Network.responseReceived", (params: { requestId: string; response: { url: string; status: number; mimeType?: string } }) => {
      const body = receiving.get(params.requestId); if (body) body.mime = params.response.mimeType ?? "";
      if ([204, 205].includes(params.response.status)) stayed(params.requestId);
      const record = this.requests.get(params.requestId) ?? { url: params.response.url, method: "GET", frameId: this.mainFrameId, isNav: false };
      const req = this.wrapRequest(record);
      this.emit("response", { url: () => params.response.url, status: () => params.response.status, request: () => req } satisfies CdpResponse);
    });
    session.on("Network.loadingFailed", (params: { requestId: string; errorText?: string }) => {
      stayed(params.requestId); receiving.delete(params.requestId);
      const record = this.requests.get(params.requestId);
      if (!record) return;
      this.requests.delete(params.requestId);
      this.emit("requestfailed", this.wrapRequest(record, params.errorText ?? "실패"));
    });
    session.on("Runtime.consoleAPICalled", (params: { type: string; args?: Array<{ value?: unknown; description?: string }>; stackTrace?: { callFrames?: Array<{ url?: string }> } }) => {
      const text = (params.args ?? []).map((item) => item.value !== undefined ? String(item.value) : (item.description ?? "")).join(" ");
      const url = params.stackTrace?.callFrames?.[0]?.url ?? "";
      this.emit("console", { type: () => params.type, text: () => text, location: () => ({ url }) } satisfies CdpConsoleMessage);
    });
    session.on("Runtime.exceptionThrown", (params: { exceptionDetails?: { text?: string; exception?: { description?: string } } }) => {
      const message = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "오류";
      const error = new Error(message);
      error.stack = message;
      this.emit("pageerror", error);
    });
    session.on("Target.attachedToTarget", (params: { sessionId: string; targetInfo: TargetInfo }) => {
      // 틀이나 페이지가 만든 워커는 만든 쪽의 이름을 쓴다. 멈춘 채로 오므로 풀어 주기만 한다. 붙을 것을 틀로만 거르면 크롬이 페이지를 5초 넘게 붙잡는다(#391).
      if (params.targetInfo.type !== "iframe") { void this.connection.send("Runtime.runIfWaitingForDebugger", {}, params.sessionId).catch(() => undefined); return; }
      const childSession = new CdpSession(this.connection, params.sessionId, true);
      this.extraSessions.set(params.targetInfo.targetId, childSession);
      this.oopifTargets.set(params.targetInfo.targetId, params.targetInfo.targetId);
      this.bindSessionEvents(childSession, false);
      const frame = this.frameMap.get(params.targetInfo.targetId) ?? new CdpFrame(this, params.targetInfo.targetId, params.targetInfo.url || "about:blank", childSession, params.targetInfo.parentFrameId ?? this.mainFrameId);
      this.forgetRefs(frame.id);
      frame.session = childSession;
      frame.resetContext();
      frame.urlValue = params.targetInfo.url || frame.urlValue;
      this.frameMap.set(params.targetInfo.targetId, frame);
      // 그 안에 이미 있던 틀과, 또 다른 프로세스에서 도는 틀도 찾는다.
      void childSession.send("Page.enable")
        .then(() => childSession.send<{ frameTree: FrameTree }>("Page.getFrameTree"))
        .then(({ frameTree }) => {
          this.addChildFrames(frameTree, childSession);
          // 붙기 전에 이미 연 주소는 이동 알림이 오지 않는다.
          if (frame.urlValue !== frameTree.frame.url) { frame.urlValue = frameTree.frame.url; this.emit("framenavigated", frame); }
        }).catch(() => undefined);
      void childSession.send("DOM.enable").catch(() => undefined);
      void this.watchFrames(childSession);
      if (this.userAgent) void childSession.send("Emulation.setUserAgentOverride", this.userAgent).catch(() => undefined);
      // 멈춘 틀을 풀어 준다. 위의 명령은 보낸 차례대로 처리된다.
      void childSession.send("Runtime.runIfWaitingForDebugger").catch(() => undefined);
    });
    session.on("Target.detachedFromTarget", (params: { targetId?: string }) => {
      if (!params.targetId) return;
      const childSession = this.extraSessions.get(params.targetId);
      if (childSession) {
        this.extraSessions.delete(params.targetId);
        void childSession.detach();
      }
      this.oopifTargets.delete(params.targetId);
    });
  }

  private wrapRequest(record: { url: string; method: string; frameId: string; isNav: boolean }, errorText?: string): CdpRequest {
    return {
      url: () => record.url,
      method: () => record.method,
      frame: () => this.frameMap.get(record.frameId) ?? null,
      isNavigationRequest: () => record.isNav,
      failure: () => errorText ? { errorText } : null,
    };
  }

  url(): string { return this.mainFrame().url(); }
  // 넘겨주기로 옮겨 간 주소를 적어 둔다. 처음 주소만 보고 허락하면 금지된 곳의 내용을 줄 수 있다(#376).
  private noteRedirect(from: string, to: string): void {
    const known = this.redirects.get(from) ?? new Set<string>(); known.add(to); this.redirects.delete(from); this.redirects.set(from, known);
    if (this.redirects.size > MAX_REDIRECTS) this.redirects.delete(this.redirects.keys().next().value!);
  }

  // 이 주소에서 넘어간 적이 있는 주소를 끝까지 따라가 모두 준다.
  landed(url: string): string[] {
    const found = new Set([url]); for (const at of found) for (const next of this.redirects.get(at) ?? []) found.add(next);
    found.delete(url); return [...found];
  }

  // 다 받은 것을 적어 둔다. 크롬 안의 캐시에서 다시 쓴 요청에는 내용이 없을 수 있어 앞의 번호도 남긴다.
  private noteBody({ url, mime }: { url: string; mime: string }, requestId: string): void {
    const before = this.bodies.get(url); this.bodies.delete(url); this.bodies.set(url, { mime, ids: [requestId, ...before?.ids ?? []].slice(0, 4) });
    if (this.bodies.size > MAX_RECEIVED) this.bodies.delete(this.bodies.keys().next().value!);
  }

  // 페이지가 받은 글꼴이나 스타일. 새로 요청하지 않고 받은 응답에서 꺼낸다. 크롬은 글꼴을 Page.getResourceContent로 주지 않는다.
  async received(url: string): Promise<{ mime: string; data: Buffer } | null> {
    const noted = this.bodies.get(url); if (!noted) return null; const { mime, ids } = noted;
    for (const requestId of ids) {
      const found = await this.mainSession.send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId }).catch(() => null);
      if (found?.body) return { mime, data: Buffer.from(found.body, found.base64Encoded ? "base64" : "utf8") };
    }
    return null;
  }

  // 지금 문서를 가리키는 이름. 새 문서로 넘어가면 바뀐다.
  documentKey(): string { return `${this.targetId}:${this.documents}`; }
  mainFrame(): CdpFrame { return this.frameMap.get(this.mainFrameId)!; }
  frames(): CdpFrame[] { return [...this.frameMap.values()]; }
  frameById(id: string): CdpFrame | null { return this.frameMap.get(id) ?? null; }
  oopifTargetId(frame: CdpFrame): string | null { return this.oopifTargets.get(frame.id) ?? null; }
  resolveAriaRef(ref: string): { backendNodeId: number; frameId: string; session: CdpSession } | undefined { return this.ariaRefs.get(ref); }
  async opener(): Promise<CdpPage | null> { return this.openerTargetId ? this.context.pageByTargetId(this.openerTargetId) : null; }

  // 틀을 담은 요소. 부모 틀의 세션에서만 찾을 수 있다.
  private async frameOwner(frame: CdpFrame): Promise<{ parent: CdpFrame; backendNodeId: number }> {
    const parent = this.frameMap.get(frame.parentId ?? this.mainFrameId);
    if (!parent) throw new Error("안쪽 틀의 위치를 찾지 못했습니다. 화면을 다시 읽어 주세요.");
    const { backendNodeId } = await parent.session.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: frame.id });
    return { parent, backendNodeId };
  }

  // 입력을 받을 수 있을 만큼 그렸는지. 다른 프로세스의 틀은 따로 그리므로 그 틀도 본다.
  async waitForPaint(frame?: CdpFrame): Promise<void> {
    const main = this.frameMap.get(this.mainFrameId); const root = frame && this.sessionRoot(frame);
    await Promise.all([main?.waitForPaint(), root === main ? undefined : root?.waitForPaint()]);
  }

  // 이 틀을 그리는 세션의 맨 위 틀. 크롬은 좌표를 이 틀 기준으로 준다.
  private sessionRoot(frame: CdpFrame): CdpFrame {
    let at = frame;
    while (at.id !== this.mainFrameId && !this.oopifTargets.has(at.id)) {
      const parent = this.frameMap.get(at.parentId ?? this.mainFrameId);
      if (!parent) throw new Error("안쪽 틀의 위치를 찾지 못했습니다. 화면을 다시 읽어 주세요.");
      at = parent;
    }
    return at;
  }

  // 세션 기준의 점을 화면 전체 기준으로 옮긴다. 다른 프로세스의 틀이 확대·축소되거나 기울어 있어도 맞게, 틀의 네 꼭짓점에 맞춰 옮긴다.
  async toScreen(frame: CdpFrame, points: Point[], visit?: (root: CdpFrame, owner: number, point: Point) => Promise<void>): Promise<Point[]> {
    let result = points;
    for (let root = this.sessionRoot(frame); root.id !== this.mainFrameId;) {
      const { parent, backendNodeId } = await this.frameOwner(root);
      const { model } = await parent.session.send<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId });
      const size = await root.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      const [ax, ay, bx, by, , , dx, dy] = model.content;
      result = result.map(({ x, y }) => { const u = x / size.width; const v = y / size.height; return { x: ax + u * (bx - ax) + v * (dx - ax), y: ay + u * (by - ay) + v * (dy - ay) }; });
      root = this.sessionRoot(parent);
      await visit?.(root, backendNodeId, result[0]);
    }
    return result;
  }

  // 그 자리를 누르면 받는 요소. 같은 프로세스의 안쪽 틀까지 들어가 찾는다.
  private async nodeAt(root: CdpFrame, point: Point): Promise<number | null> {
    const view = await root.evaluate(() => ({ scale: window.visualViewport?.scale ?? 1, left: window.visualViewport?.pageLeft ?? window.scrollX, top: window.visualViewport?.pageTop ?? window.scrollY }));
    return root.session.send<{ backendNodeId: number }>("DOM.getNodeForLocation", { x: Math.round(point.x / view.scale + view.left), y: Math.round(point.y / view.scale + view.top) }).then((found) => found.backendNodeId, () => null);
  }

  // 창이 초점을 갖게 한다. 초점이 없는 창은 칸을 골라도 페이지에 알리지 않다가, 글을 넣는 순간 알려 알림 창 등이 초점을 가로챈다.
  // Shift를 떼는 신호는 아무것도 바꾸지 않는다.
  async wake(): Promise<void> {
    if (await this.evaluate(() => document.hasFocus())) return;
    await this.mainSession.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
    await this.settleFocus();
  }

  // 초점을 되찾는 창은 바뀐 것을 안 뒤에 조금 늦게 가져간다. 바깥 문서가 처리할 때까지 기다린다.
  private async settleFocus(): Promise<void> { await this.evaluate(() => new Promise((resolve) => setTimeout(resolve, 80))); }

  // 키를 누르면 실제로 받는 요소. 안쪽 틀까지 따라 들어간다. 고른 것이 없으면 null이다.
  async focused(): Promise<CdpElementHandle | null> {
    for (let frame = this.mainFrame(); ;) {
      const found = (await frame.evaluateHandle(() => {
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        return active === document.body || active === document.documentElement ? null : active;
      })).asElement();
      const inner = await found?.contentFrame();
      if (!found || !inner) return found;
      await found.dispose(); frame = inner;
    }
  }

  // 글을 넣으면 이 칸에 들어가는지. 바깥 문서가 초점을 가져갔을 수 있어 틀을 거슬러 올라가며 본다.
  async hasFocus(field: CdpElementHandle, frame: CdpFrame): Promise<boolean> {
    await this.settleFocus();
    if (!await field.evaluate(holdsFocus)) return false;
    for (let at = frame; at.id !== this.mainFrameId;) {
      const { parent, backendNodeId } = await this.frameOwner(at);
      const { object } = await parent.session.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId });
      const owner = new CdpElementHandle(parent, object.objectId, parent.session);
      try { if (!await owner.evaluate(holdsFocus)) return false; } finally { await owner.dispose(); }
      at = parent;
    }
    return true;
  }

  // 요소를 누를 자리와, 거기서 무엇이 눌리는지 read로 읽은 값을 준다. 보이지 않거나 다른 요소가 덮고 있으면 null이다.
  async clickTarget<T>(target: CdpElementHandle, frame: CdpFrame, read: PressReader<T>): Promise<ClickTarget<T> | null> {
    const session = frame.session;
    // 여러 줄로 꺾인 링크는 줄마다 네모가 따로 있다. 첫 줄의 가운데를 쓴다.
    const quad = (await quadsOf(target)).find((item) => areaOf(item) >= 1);
    if (!quad) return null;
    const center = { x: quad.reduce((sum, item) => sum + item.x, 0) / 4, y: quad.reduce((sum, item) => sum + item.y, 0) / 4 };
    const found = await this.nodeAt(this.sessionRoot(frame), center);
    if (!found) return null;
    const { node } = await session.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId: target.objectId });
    // 둘을 견주려면 같은 실행 환경에서 찾은 것이어야 한다.
    const [wanted, hit] = await Promise.all([node.backendNodeId, found].map((backendNodeId) => session.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId }).then(({ object }) => new CdpElementHandle(frame, object.objectId, session))));
    try {
      // 눌리는 요소가 맞는지와 그 이름을 한 번에 본다. 고른 요소 안의 틀에 있는 것이 눌리면 환경이 달라 견줄 수 없으므로, 그 요소는 번호로 직접 골라야 한다.
      const seen = await session.send<{ result?: { value?: { value: T } | null } }>("Runtime.callFunctionOn", { objectId: wanted.objectId, functionDeclaration: `function(found) { const hit = (${inPage(landedOn)})(this, found); return (${inPage(pressesTarget)})(this, hit) ? { value: (${inPage(read)})(this, hit) } : null; }`, arguments: [{ objectId: hit.objectId }], returnByValue: true }).then(({ result }) => result?.value, () => null);
      if (!seen) return null;
      let clear = true;
      const [point] = await this.toScreen(frame, [center], async (root, owner, at) => { if (await this.nodeAt(root, at) !== owner) clear = false; });
      return clear ? { point, value: seen.value } : null;
    } finally { await Promise.all([wanted.dispose(), hit.dispose()]); }
  }

  // 문서가 바뀐 틀의 요소 번호를 버린다.
  private forgetRefs(frameId: string): void {
    for (const [ref, item] of this.ariaRefs) if (item.frameId === frameId) { this.ariaRefs.delete(ref); this.refsByNode.delete(`${frameId} ${item.backendNodeId}`); }
  }

  // 요소의 번호를 준다. 앞에서 읽은 요소면 그때의 번호 그대로다.
  private refOf(frame: CdpFrame, backendNodeId: number): string {
    const key = `${frame.id} ${backendNodeId}`; const known = this.refsByNode.get(key);
    if (known) return known;
    const ref = `e${++this.refCounter}`;
    this.refsByNode.set(key, ref); this.ariaRefs.set(ref, { backendNodeId, frameId: frame.id, session: frame.session });
    return ref;
  }

  async title(): Promise<string> {
    return this.evaluate(() => document.title).catch(() => "");
  }

  // onAnswer는 사이트가 첫 답을 준 때에 부른다.
  async goto(url: string, options?: { timeout?: number; waitUntil?: "commit" | "domcontentloaded" | "load"; onAnswer?: () => void }): Promise<void> {
    const timeout = options?.timeout ?? DEFAULT_TIMEOUT_MS;
    const waitUntil = options?.waitUntil ?? "domcontentloaded";
    // 외부 사이트 이동 전에 Runtime.enable이 켜져 있었다면 즉시 끈다.
    await this.syncRuntimeMode(url);
    const move = this.startMove();
    const result = await this.command(move, this.mainSession.send<{ frameId?: string; loaderId?: string; errorText?: string }>("Page.navigate", { url }, timeout)); options?.onAnswer?.();
    // 내려받기나 # 뒤만 바뀐 이동은 새 문서가 오지 않는다.
    if (this.moving === move && (result.errorText || !result.loaderId)) this.endMove();
    if (result.errorText) throw new Error(result.errorText);
    if (waitUntil !== "commit" && result.loaderId) await this.waitForLoadState("domcontentloaded", { timeout });
    else if (result.frameId) this.mainFrame().urlValue = url;
  }

  async goBack(options?: { timeout?: number; waitUntil?: "commit" | "domcontentloaded" }): Promise<void> {
    const { currentIndex, entries } = await this.mainSession.send<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>("Page.getNavigationHistory");
    const target = entries[currentIndex - 1];
    if (!target) return;
    await this.syncRuntimeMode(target.url);
    await this.command(this.startMove(), this.mainSession.send("Page.navigateToHistoryEntry", { entryId: target.id }));
    if (options?.waitUntil !== "commit") await this.waitForLoadState("domcontentloaded", { timeout: options?.timeout ?? DEFAULT_TIMEOUT_MS });
  }

  async goForward(options?: { timeout?: number; waitUntil?: "commit" | "domcontentloaded" }): Promise<void> {
    const { currentIndex, entries } = await this.mainSession.send<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>("Page.getNavigationHistory");
    const target = entries[currentIndex + 1];
    if (!target) return;
    await this.syncRuntimeMode(target.url);
    await this.command(this.startMove(), this.mainSession.send("Page.navigateToHistoryEntry", { entryId: target.id }));
    if (options?.waitUntil !== "commit") await this.waitForLoadState("domcontentloaded", { timeout: options?.timeout ?? DEFAULT_TIMEOUT_MS });
  }

  async reload(options?: { timeout?: number; waitUntil?: "commit" | "domcontentloaded" }): Promise<void> {
    await this.command(this.startMove(), this.mainSession.send("Page.reload"));
    if (options?.waitUntil !== "commit") await this.waitForLoadState("domcontentloaded", { timeout: options?.timeout ?? DEFAULT_TIMEOUT_MS });
  }

  async waitForLoadState(_state?: "domcontentloaded" | "load", options?: { timeout?: number }): Promise<void> {
    if (this.domLoaded) return;
    const timeout = options?.timeout ?? 5_000;
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => { clearTimeout(timer); this.domLoadWaiters.delete(wake); resolve(); };
      const timer = setTimeout(() => { this.domLoadWaiters.delete(wake); reject(new Error("페이지 로딩 시간이 지났습니다.")); }, timeout);
      timer.unref();
      this.domLoadWaiters.add(wake);
    });
  }

  async bringToFront(): Promise<void> {
    await this.mainSession.send("Page.bringToFront");
  }

  async close(_options?: { runBeforeUnload?: boolean }): Promise<void> {
    if (this.closed) return;
    await this.connection.send("Target.closeTarget", { targetId: this.targetId }).catch(() => undefined);
  }

  // 타깃 종료 알림 시 내부 세션과 리스너를 정리한다.
  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const wake of [...this.domLoadWaiters]) { this.domLoadWaiters.delete(wake); wake(); }
    for (const session of this.extraSessions.values()) void session.detach();
    this.extraSessions.clear();
    void this.mainSession.detach();
    this.emit("close");
  }

  // 화면을 보내는 중이면 찍는 동안 멈췄다 다시 켜게 하는 것. 크롬은 찍느라 페이지의 크기를 잠깐 바꾸므로, 켜 두면 그때 그린 장면이 섞인다(#364). resume은 첫 장면이 온 뒤에 끝난다.
  cast: { pause: () => Promise<void>; resume: () => Promise<void> } | null = null;
  private sizing: Promise<void> = Promise.resolve();
  // 이 페이지의 크기와 기기 흉내를 정한 연결. 크롬은 찍은 뒤 찍은 연결이 정했던 값으로 되돌리므로, 다른 연결로 찍으면 휴대폰 흉내가 꺼진다(#364).
  sizer: CdpSession | null = null;

  // 페이지의 크기를 건드리는 일을 차례로 한다. 겹치면 앞의 것이 바꾼 크기로 되돌아간다.
  exclusive<T>(run: () => Promise<T>): Promise<T> {
    const turn = this.sizing.then(run);
    this.sizing = turn.then(() => undefined, () => undefined);
    return turn;
  }

  // 지금까지 들어온 크기 일이 모두 끝나면 true, 그 전에 ms가 지나면 false다.
  sized(ms = Infinity): Promise<boolean> {
    const done = this.sizing.then(() => true);
    return ms === Infinity ? done : within(done, ms).catch(() => false);
  }

  // 찍기의 답이 오면 true, 더 기다려도 소용없으면 false다. 다른 사이트로 넘어가면 답이 오지 않고(같은 사이트면 온다), 확인창이 떠 있으면 닫은 뒤에 온다.
  private async answered(shot: Promise<unknown>, alive: () => boolean): Promise<boolean> {
    const document = this.documents; let done = false; const reply = shot.then(() => { done = true; }, () => { done = true; });
    for (let left = SHOT_LIMIT_MS; !done && alive() && left > 0; left -= this.dialogOpen ? 0 : SHOT_CHECK_MS) {
      if (this.documents !== document) left = Math.min(left, SHOT_MOVED_MS);
      await Promise.race([reply, sleep(SHOT_CHECK_MS)]);
    }
    return done;
  }

  // clip은 지금 보이는 화면의 좌표다. density를 주면 화면 배율과 상관없이 보이는 크기의 그 배수로 그린다(1이면 크기 그대로).
  // timeout이 지나면 부른 쪽만 먼저 끝난다. 크롬이 크기를 되돌리거나 우리가 되돌릴 때까지는 다음 일을 시작하지 않는다.
  screenshot({ type: format = "png", quality, density, clip, timeout = DEFAULT_TIMEOUT_MS, ready = timeout, cancelled }: ScreenshotOptions = {}): Promise<Buffer> {
    let wanted = true;
    const turn = this.exclusive(async () => {
      if (!wanted || cancelled?.()) throw new Error("화면을 찍기 전에 그만두었습니다.");
      // 크롬은 자를 자리를 문서 처음부터 세고, 그림은 화면 배율만큼 크게 준다(#364). 페이지가 바쁘면 오래 걸리므로 장면을 멈추기 전에 잰다.
      const view = clip || density ? await within(this.evaluate(() => {
        const shown = window.visualViewport; const zoom = shown?.scale ?? 1;
        return { left: shown?.pageLeft ?? window.scrollX, top: shown?.pageTop ?? window.scrollY, width: zoom === 1 ? window.innerWidth : shown!.width, height: zoom === 1 ? window.innerHeight : shown!.height, zoom, ratio: window.devicePixelRatio };
      }), ready) : null;
      const area = clip ?? (view && { x: 0, y: 0, width: view.width, height: view.height });
      const { cast } = this; const sizer = this.sizer?.isAttached() ? this.sizer : this.mainSession; const alive = (session: CdpSession): boolean => !this.closed && session.isAttached();
      // 자르지 않고 흉내도 없는 연결로 찍으면 크롬이 크기를 건드리지 않는다. 사용자가 보고 있는 브라우저는 이렇게 찍어 깜박이지 않게 한다.
      const shooter = view ? sizer : this.mainSession;
      await cast?.pause();
      const shot = shooter.send<{ data: string }>("Page.captureScreenshot", {
        format, optimizeForSpeed: true, ...(format === "jpeg" && quality !== undefined ? { quality } : {}),
        ...(view && area ? { clip: { ...area, x: area.x + view.left, y: area.y + view.top, scale: density ? density * view.zoom / view.ratio : 1 } } : {}),
      }, DAY_MS);
      // 답이 왔으면 성공이든 실패든 크롬이 크기를 되돌린 뒤다.
      if (await this.answered(shot, () => alive(shooter))) await cast?.resume();
      else {
        // 답 없이 끝나면 찍느라 바꾼 배율이 새 페이지에 남는다. 직접 되돌리고, 장면은 크기를 다시 맞춘 뒤에 켜게 한다.
        // 페이지가 멈춰 있으면 풀릴 때까지 여기에서 기다려, 크기를 맞추는 일이 다른 탭까지 막지 않게 한다.
        // 탭을 옮기거나 닫아 연결을 끊었으면 크롬이 스스로 되돌린다.
        // 크롬은 두 번째 요청에는 페이지를 기다리지 않고 답하므로 한 번만 보낸다.
        let cleared = false; const reply = sizer.send("Emulation.clearDeviceMetricsOverride", undefined, DAY_MS).then(() => { cleared = true; }, () => { cleared = true; });
        while (!cleared && alive(sizer)) await Promise.race([reply, sleep(1_000)]);
        const lost = (): void => { if (alive(sizer)) this.emit("sizelost"); };
        lost();
        // 버린 찍기를 크롬이 몇 초 뒤에 끝내며, 그때 다시 찍기 전의 크기로 되돌린다. 휴대폰 크기가 풀리므로 또 맞춘다(#364).
        void shot.then(lost, lost);
        throw new Error("크롬이 화면을 찍지 못했습니다.");
      }
      return Buffer.from((await shot).data, "base64");
    });
    return within(turn, timeout).finally(() => { wanted = false; });
  }

  // CDP Accessibility.getFullAXTree를 AI 읽기용 YAML 스냅샷으로 변환한다.
  async ariaSnapshot(_options?: { mode?: "ai"; timeout?: number }): Promise<string> {
    return (await this.frameSnapshot(this.mainFrame(), 0)).join("\n");
  }

  // 틀 하나의 글. 안쪽 틀은 그 틀이 놓인 자리에 이어 적는다.
  private async frameSnapshot(frame: CdpFrame, base: number): Promise<string[]> {
    const { nodes } = await frame.session.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: frame.id });
    const inner = new Map<number, CdpFrame>();
    await Promise.all([...this.frameMap.values()].filter((item) => item.parentId === frame.id).map(async (item) => {
      await this.frameOwner(item).then(({ backendNodeId }) => inner.set(backendNodeId, item), () => undefined);
    }));
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const lines: Array<string | Promise<string[]>> = [];

    const visit = (node: AxNode, depth: number): void => {
      const role = normalizeAxRole(String(node.role?.value ?? ""));
      const name = String(node.name?.value ?? "").replace(/\s+/g, " ").trim();
      const value = node.value?.value !== undefined && node.value.value !== null ? String(node.value.value) : "";
      const children = (node.childIds ?? []).map((id) => byId.get(id)).filter((child): child is AxNode => Boolean(child));

      if (node.ignored || role === "generic" || role === "none" || role === "rootwebarea" || role === "inlinetextbox") {
        for (const child of children) visit(child, depth);
        return;
      }

      if (role === "statictext") {
        if (name) lines.push(`${"  ".repeat(depth)}- text: ${name}`);
        return;
      }

      let refPart = "";
      if (node.backendDOMNodeId) {
        refPart = ` [ref=${this.refOf(frame, node.backendDOMNodeId)}]`;
      }

      const levelProp = node.properties?.find((p) => p.name === "level")?.value?.value;
      const attrs = levelProp !== undefined ? ` [level=${levelProp}]` : "";
      const quotedName = name ? ` ${JSON.stringify(name)}` : "";
      const valueSuffix = value && ["textbox", "searchbox", "combobox", "spinbutton"].includes(role) ? `: ${value}` : "";
      lines.push(`${"  ".repeat(depth)}- ${role}${quotedName}${attrs}${refPart}${valueSuffix}`);
      const child = node.backendDOMNodeId ? inner.get(node.backendDOMNodeId) : undefined;
      if (child) lines.push(this.frameSnapshot(child, depth + 1).catch(() => []));

      // 버튼·링크·제목·입력칸의 이름이 이미 출력되었으면 중복되는 자식 StaticText는 생략한다.
      const leafRoles = new Set(["button", "link", "heading", "textbox", "searchbox", "combobox", "spinbutton", "menuitem", "checkbox", "radio"]);
      for (const child of children) {
        if (leafRoles.has(role) && normalizeAxRole(String(child.role?.value ?? "")) === "statictext" && String(child.name?.value ?? "").trim() === name) continue;
        visit(child, depth + 1);
      }
    };

    const root = nodes[0];
    if (root) visit(root, base);
    return (await Promise.all(lines)).flat();
  }

  evaluate<R, Arg = unknown>(fn: ((arg: Arg) => R) | string, arg?: Arg): Promise<R> { return this.mainFrame().evaluate(fn, arg); }
  evaluateHandle<Arg = unknown>(fn: (arg: Arg) => unknown, arg?: Arg): Promise<CdpElementHandle | { asElement(): null; dispose(): Promise<void> }> { return this.mainFrame().evaluateHandle(fn, arg); }
  locator(selector: string): CdpLocator { return this.mainFrame().locator(selector); }
  frameLocator(selector: string): CdpFrameLocator { return new CdpFrameLocator(this, selector); }
  async click(selector: string): Promise<void> { await this.locator(selector).click(); }
  async focus(selector: string): Promise<void> { await this.locator(selector).focus(); }
  async inputValue(selector: string): Promise<string> { return this.locator(selector).evaluate((el) => (el as HTMLInputElement).value ?? ""); }
  async textContent(selector: string): Promise<string> { return this.locator(selector).evaluate((el) => el.textContent ?? ""); }
}

// 브라우저 컨텍스트(탭 목록·쿠키·CDP 세션 관리).
export class CdpContext extends EventEmitter {
  private readonly pageList: CdpPage[] = [];
  private readonly pagesByTarget = new Map<string, CdpPage>();
  private readonly pendingTargets = new Map<string, Promise<CdpPage | null>>();
  private closed = false;
  // 워커에 알릴 이름과, 붙어 있는 워커(연결 번호로 찾는다). 죽은 워커는 명령에 답하지 않으므로 되살아날 때까지 보내지 않는다.
  private workerName: Record<string, unknown> | null = null; private readonly workers = new Map<string, { type: string; url: string; crashed: boolean }>();
  // 새로 생기는 탭이 따를 기기(#370)
  device: DeviceKind = null;
  // 사용자가 쓰던 브라우저에 연결한 것인지. 사용자가 만졌는지 알 수 없다.
  attached = false;
  private version = "";

  constructor(
    private readonly cdpBrowser: CdpBrowser,
    private readonly connection: CdpConnection,
    private readonly noDefaults: boolean,
  ) {
    super();
  }

  browser(): CdpBrowser { return this.cdpBrowser; }
  // PC로 볼 때 페이지에 알릴 이름. 브라우저가 스스로 알리는 것으로 충분하면 null이다.
  ownName: Record<string, unknown> | null = null;
  pages(): CdpPage[] { return [...this.pageList]; }

  // PC로 볼 때 쓸 이름을 정한다. 지금 열린 탭과 앞으로 열 탭에 모두 쓴다.
  async setName(name: Record<string, unknown>): Promise<void> { this.ownName = name; await Promise.all(this.pageList.map((page) => page.rename())); }

  // 페이지에 알린 이름을 여러 탭이 함께 쓰는 워커에도 알린다. 휴대폰으로 볼 때 알리지 않으면 서비스 워커를 거친 화면이 PC용으로 오고(#391), 창 없이 켠 브라우저는 워커의 상표나 운영체제가 비어 창으로 켠 것과 달라진다(#389).
  // 붙어 있는 동안에는 크롬이 서비스 워커를 쉬게 하지 못하므로, 알릴 이름이 없으면 붙지 않는다. 사용자가 쓰던 브라우저의 워커도 건드리지 않는다.
  async nameWorkers(name: Record<string, unknown> | null): Promise<void> {
    if (this.noDefaults || isDeepStrictEqual(this.workerName, name)) return;
    const before = this.workerName; this.workerName = name;
    if (name) await Promise.all([...this.workers].filter(([, { crashed }]) => !crashed).map(([id]) => this.connection.send("Emulation.setUserAgentOverride", name, id).catch(() => undefined)));
    if (Boolean(before) !== Boolean(name)) await this.connection.send("Target.setAutoAttach", { autoAttach: Boolean(name), waitForDebuggerOnStart: Boolean(name), flatten: true, ...(name ? { filter: [{ type: "service_worker" }, { type: "shared_worker" }] } : {}) }).catch(() => undefined);
  }

  // 붙은 워커에 이름을 알리고, 멈춰 있으면 풀어 준다. 이미 돌던 워커는 멈추지 않고 온다.
  handleAttached(sessionId: string, { type, url }: TargetInfo): void {
    if (type !== "service_worker" && type !== "shared_worker") return;
    // 붙어 있으면 크롬이 새 버전으로 바뀐 옛 서비스 워커를 끄지 못한다. 같은 주소의 새것이 오면 옛것에서 뗀다.
    if (type === "service_worker") for (const [id, old] of this.workers) if (old.type === type && old.url === url) void this.connection.send("Target.detachFromTarget", { sessionId: id }).catch(() => undefined);
    this.workers.set(sessionId, { type, url: url ?? "", crashed: false }); this.nameWorker(sessionId);
    void this.connection.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => undefined);
  }

  // 워커 하나에 지금 이름을 알린다.
  private nameWorker(sessionId: string): void { if (this.workerName) void this.connection.send("Emulation.setUserAgentOverride", this.workerName, sessionId).catch(() => undefined); }

  // 워커가 죽거나 되살아난 것을 적는다. 죽어 있는 동안 이름이 바뀌었을 수 있어 되살아나면 다시 알린다.
  handleCrashed(sessionId: string, crashed: boolean): void {
    const worker = this.workers.get(sessionId); if (!worker) return;
    worker.crashed = crashed; if (!crashed) this.nameWorker(sessionId);
  }

  handleDetached(sessionId: string): void { this.workers.delete(sessionId); }

  pageByTargetId(targetId: string): CdpPage | null { return this.pagesByTarget.get(targetId) ?? null; }

  // 이 브라우저와 같은 버전의 안드로이드 크롬 표기. 버전은 페이지가 아니라 브라우저에 물어, 확인창이 떠 있어도 답이 온다.
  async mobileUserAgent(device: "phone" | "tablet"): Promise<Record<string, unknown>> {
    this.version ||= /\/(\d+)/.exec((await this.connection.send<{ product: string }>("Browser.getVersion")).product)?.[1] ?? "140";
    return mobileUserAgent(this.version, device);
  }

  // 기존 또는 새로 생성된 페이지 타깃을 CdpPage로 attach한다.
  async attachTarget(target: TargetInfo, emitPageEvent: boolean): Promise<CdpPage | null> {
    if (this.pagesByTarget.has(target.targetId)) return this.pagesByTarget.get(target.targetId)!;
    const inflight = this.pendingTargets.get(target.targetId);
    if (inflight) return inflight;
    const task = (async (): Promise<CdpPage | null> => {
      try {
        const { sessionId } = await this.connection.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true });
        const session = new CdpSession(this.connection, sessionId, true);
        const page = new CdpPage(this, this.connection, target, session);
        await page.init();
        this.pageList.push(page);
        this.pagesByTarget.set(target.targetId, page);
        if (emitPageEvent) this.emit("page", page);
        return page;
      } catch {
        return null;
      } finally {
        this.pendingTargets.delete(target.targetId);
      }
    })();
    this.pendingTargets.set(target.targetId, task);
    return task;
  }

  // 타깃이 사라지면 목록에서 제거하고 마지막 탭이 닫혔을 때 close 이벤트를 알린다.
  handleTargetDestroyed(targetId: string): void {
    const page = this.pagesByTarget.get(targetId);
    if (!page) return;
    this.pagesByTarget.delete(targetId);
    const index = this.pageList.indexOf(page);
    if (index >= 0) this.pageList.splice(index, 1);
    page.markClosed();
  }

  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const page of [...this.pageList]) page.markClosed();
    this.pageList.length = 0;
    this.pagesByTarget.clear();
    this.emit("close");
  }

  // 새 탭을 연다. options는 Target.createTarget에 그대로 넘긴다.
  async newPage(options: Record<string, unknown> = {}): Promise<CdpPage> {
    const { targetId } = await this.connection.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", ...options });
    const existing = this.pagesByTarget.get(targetId);
    if (existing) return existing;
    const page = await this.attachTarget({ targetId, type: "page", url: "about:blank" }, !this.noDefaults);
    if (!page) throw new Error("새 탭을 열지 못했습니다.");
    return page;
  }

  // 페이지 또는 OOPIF 프레임에 대해 별도 CDP 세션을 연다.
  async newCDPSession(target: CdpPage | CdpFrame): Promise<CdpSession> {
    if (target instanceof CdpPage) {
      const { sessionId } = await this.connection.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      return new CdpSession(this.connection, sessionId, true);
    }
    const oopifId = target.page.oopifTargetId(target);
    if (!oopifId) throw new Error("같은 프로세스의 안쪽 프레임은 별도 CDP 세션이 없습니다.");
    const { sessionId } = await this.connection.send<{ sessionId: string }>("Target.attachToTarget", { targetId: oopifId, flatten: true });
    return new CdpSession(this.connection, sessionId, true);
  }

  async cookies(): Promise<BrowserCookie[]> {
    const { cookies } = await this.connection.send<{ cookies: Array<Record<string, unknown>> }>("Storage.getCookies");
    // 임시 틀이 심은 쿠키는 가리킬 이름이 없어 따로 지우거나 보관할 수 없고, 그 틀과 함께 없어진다. 크롬은 그런 쿠키에만 이 값을 적고, false일 때도 있다.
    return cookies.filter((item) => item.partitionKeyOpaque === undefined).map((item) => ({
      name: String(item.name ?? ""),
      value: String(item.value ?? ""),
      domain: String(item.domain ?? ""),
      path: String(item.path ?? "/"),
      expires: typeof item.expires === "number" ? item.expires : -1,
      httpOnly: item.httpOnly === true,
      secure: item.secure === true,
      ...(typeof item.sameSite === "string" ? { sameSite: item.sameSite as "Strict" | "Lax" | "None" } : {}),
      ...(item.partitionKey ? { partitionKey: { topLevelSite: String((item.partitionKey as CookiePartition).topLevelSite), hasCrossSiteAncestor: (item.partitionKey as CookiePartition).hasCrossSiteAncestor === true } } : {}),
    }));
  }

  async addCookies(cookies: CookieInput[]): Promise<void> {
    if (!cookies.length) return;
    const formatted = cookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      ...(cookie.domain ? { domain: cookie.domain } : {}),
      ...(cookie.url ? { url: cookie.url } : {}),
      path: cookie.path ?? "/",
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
      ...(cookie.expires !== undefined && cookie.expires > 0 ? { expires: cookie.expires } : {}),
      ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
      ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
    }));
    await this.connection.send("Storage.setCookies", { cookies: formatted });
  }

  async clearCookies(): Promise<void> { await this.connection.send("Storage.clearCookies"); }

  // 준 쿠키만 지운다. 지우지 못해도 알려 주지 않으므로, 꼭 없어져야 하면 다시 읽어 확인한다.
  async removeCookies(cookies: BrowserCookie[]): Promise<void> {
    const session = this.pageList[0]?.mainSession;
    for (const { name, domain, path, secure, partitionKey } of cookies) {
      const at = { name, domain, path, ...(partitionKey ? { partitionKey } : {}) };
      if (session) await session.send("Network.deleteCookies", at).catch(() => undefined);
      else await this.connection.send("Storage.setCookies", { cookies: [{ ...at, value: "", secure, expires: 1 }] }).catch(() => undefined);
    }
  }

  // attach 모드에서 WAM 탭의 팝업만 추적할지 판단한다.
  shouldAutoAttach(target: TargetInfo): boolean {
    if (target.type !== "page") return false;
    if (!this.noDefaults) return true;
    return Boolean(target.openerId && this.pagesByTarget.has(target.openerId));
  }
}

// 브라우저 루트 CDP 연결 객체.
export class CdpBrowser extends EventEmitter {
  private readonly context: CdpContext;

  private constructor(private readonly connection: CdpConnection, noDefaults: boolean) {
    super();
    this.context = new CdpContext(this, connection, noDefaults);
    connection.on("cdpEvent", ({ method, params, sessionId }: { method: string; params: Record<string, unknown>; sessionId?: string }) => {
      if (sessionId) {
        if (method === "Inspector.targetCrashed" || method === "Inspector.targetReloadedAfterCrash") this.context.handleCrashed(sessionId, method === "Inspector.targetCrashed");
        return;
      }
      if (method === "Target.targetCreated") {
        const info = params.targetInfo as TargetInfo | undefined;
        if (info && this.context.shouldAutoAttach(info)) void this.context.attachTarget(info, true);
      } else if (method === "Target.targetDestroyed") {
        if (typeof params.targetId === "string") this.context.handleTargetDestroyed(params.targetId);
      } else if (method === "Target.attachedToTarget") this.context.handleAttached(String(params.sessionId), params.targetInfo as TargetInfo);
      else if (method === "Target.detachedFromTarget") this.context.handleDetached(String(params.sessionId));
    });
    connection.on("close", () => {
      this.context.markClosed();
      this.emit("disconnected");
    });
  }

  // CDP 엔드포인트에 연결하고 기존 page 타깃을 준비한다.
  static async connect(endpoint: string, options?: { timeout?: number; noDefaults?: boolean }): Promise<CdpBrowser> {
    const noDefaults = options?.noDefaults === true;
    const connection = await CdpConnection.connect(endpoint, options?.timeout ?? DEFAULT_TIMEOUT_MS);
    const browser = new CdpBrowser(connection, noDefaults);
    await connection.send("Target.setDiscoverTargets", { discover: true });
    if (!noDefaults) {
      const { targetInfos } = await connection.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
      for (const info of targetInfos) {
        if (info.type === "page") await browser.context.attachTarget(info, false);
      }
    }
    return browser;
  }

  contexts(): CdpContext[] { return [this.context]; }
  isConnected(): boolean { return this.connection.isConnected(); }

  async newBrowserCDPSession(): Promise<CdpSession> {
    return new CdpSession(this.connection, undefined, false);
  }

  async close(): Promise<void> {
    this.connection.close();
  }
}

// 같은 버전의 안드로이드 크롬 표기를 만든다. 태블릿에는 Mobile이 붙지 않는다.
function mobileUserAgent(version: string, kind: "phone" | "tablet"): Record<string, unknown> {
  const mobile = kind === "phone";
  return {
    userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 ${mobile ? "Mobile " : ""}Safari/537.36`,
    platform: "Linux armv81",
    userAgentMetadata: {
      brands: [{ brand: "Chromium", version }, { brand: "Google Chrome", version }], fullVersionList: [{ brand: "Chromium", version: `${version}.0.0.0` }, { brand: "Google Chrome", version: `${version}.0.0.0` }],
      platform: "Android", platformVersion: "10.0.0", architecture: "", model: "", mobile, bitness: "", wow64: false,
    },
  };
}

// ── 내부 도우미 ──

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

// 요소가 차지하는 네모들. 확대·축소와 기울기가 반영돼 있다. 그려지지 않는 요소면 비어 있다.
async function quadsOf(handle: CdpElementHandle): Promise<Point[][]> {
  const { quads } = await handle.session.send<{ quads: number[][] }>("DOM.getContentQuads", { objectId: handle.objectId }).catch(() => ({ quads: [] }));
  return quads.map((quad) => [0, 2, 4, 6].map((index) => ({ x: quad[index], y: quad[index + 1] })));
}

const areaOf = (quad: Point[]): number => Math.abs(quad.reduce((sum, item, index) => { const next = quad[(index + 1) % quad.length]; return sum + item.x * next.y - next.x * item.y; }, 0)) / 2;

// 이 요소가 그 문서에서 초점을 가졌는지. 편집기는 안쪽 문단을 골라도 편집기 전체가 초점을 가진다. 페이지 안에서 실행한다.
function holdsFocus(el: Element): boolean {
  for (let at = el; ;) {
    const root = at.getRootNode() as Document | ShadowRoot; const active = root.activeElement as HTMLElement | null;
    if (active !== at && !((at as HTMLElement).isContentEditable && active?.isContentEditable && active.contains(at))) return false;
    if (!(root instanceof ShadowRoot)) return true;
    at = root.host;
  }
}

// 웹 컴포넌트에 바로 적은 글을 누르면 크롬은 바깥 요소를 알려 준다. 그 글이 실제로 놓인 안쪽 자리를 찾는다. 페이지 안에서 실행한다.
function landedOn(el: Element, found: Element): Element {
  const box = [...el.getClientRects()].find((item) => item.width * item.height >= 1);
  if (!found.shadowRoot || !box) return found;
  const x = box.left + box.width / 2; const y = box.top + box.height / 2;
  const text = [...found.childNodes].find((node): node is Text => {
    if (!(node instanceof Text) || !node.assignedSlot) return false;
    const range = document.createRange(); range.selectNodeContents(node);
    return [...range.getClientRects()].some((item) => x >= item.left - 1 && x <= item.right + 1 && y >= item.top - 1 && y <= item.bottom + 1);
  });
  return text?.assignedSlot ?? found;
}

// 이 자리를 누르면 고른 요소가 눌리는지. 그 안쪽이거나, 같은 단추·링크의 일부이거나, 이 입력칸에 딸린 이름표면 그렇다. 페이지 안에서 실행한다.
function pressesTarget(el: Element, hit: Element): boolean {
  if (/^(?:IFRAME|FRAME|OBJECT|EMBED)$/.test(hit.tagName)) return false;
  const up = (node: Element): Element | null => node.assignedSlot ?? node.parentElement ?? ((node.getRootNode() as ShadowRoot).host ?? null);
  const within = (node: Element | null, wanted: Element): boolean => { for (let at = node; at; at = up(at)) if (at === wanted) return true; return false; };
  if (within(hit, el)) return true;
  const label = hit.closest("label");
  if (label && (label as HTMLLabelElement).control === el) return true;
  const control = el.closest("a, button, label, summary, [role=button], [role=link]");
  return Boolean(control && control !== el && within(hit, control) && within(el, hit));
}

function normalizeAxRole(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower === "text" || lower === "statictext") return "statictext";
  if (lower === "textfield" || lower === "textarea") return "textbox";
  return lower;
}

async function evaluateInSession<R, Arg = unknown>(session: CdpSession, fn: ((arg: Arg) => R) | string, arg?: Arg, contextId?: number): Promise<R> {
  const expression = typeof fn === "string"
    ? fn
    : arg === undefined
      ? `(${inPage(fn)})()`
      : `(${inPage(fn)})(${JSON.stringify(arg)})`;
  const response = await session.send<{ result?: { value?: R; type?: string; description?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", {
    expression, ...(contextId !== undefined ? { contextId } : {}), returnByValue: true, awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || "스크립트 실행 오류");
  }
  return response.result?.value as R;
}

// 페이지에서 실행할 함수의 글. 개발 서버(tsx)는 안쪽 함수에 __name을 덧붙이므로 페이지에도 만들어 준다.
// 페이지 안에서 kindOf가 준 종류가 그대로일 때만 fn을 실행하는 함수의 글을 만든다. 둘을 한 번에 실행하므로 그 사이에 페이지가 끼어들 수 없다.
function joined<R, Arg>(kindOf: (element: Element) => string, fn: (element: Element, arg: Arg) => R): (element: Element, given: { kind: string; arg: Arg }) => { value: R } | null {
  const source = `(element, given) => ${inPage(kindOf)}(element) === given.kind ? { value: ${inPage(fn)}(element, given.arg) } : null`;
  return Object.assign(() => null, { toString: () => source });
}

export function inPage(fn: { toString(): string }): string { return `((__name) => (${fn.toString()}))((value) => value)`; }

async function callFunctionOnObject<R, Arg = unknown>(session: CdpSession, objectId: string, fn: (element: Element, arg: Arg) => R, arg?: Arg): Promise<R> {
  const response = await session.send<{ result?: { value?: R }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: `function(__arg) { return (${inPage(fn)})(this, __arg); }`,
    arguments: [arg === undefined ? { unserializableValue: "undefined" } : { value: arg }],
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || "요소 실행 오류");
  }
  return response.result?.value as R;
}

// 조합키("Control+A", "Enter", 단일 문자 등)를 CDP Input.dispatchKeyEvent로 전송한다.
async function dispatchKeyCombo(session: CdpSession, combo: string): Promise<void> {
  const parts = combo.split("+");
  const keyName = parts.pop() || "";
  let modifiers = 0;
  for (const mod of parts) modifiers |= MODIFIER_BITS[mod] ?? 0;
  const known = KEY_CODES[keyName];
  const key = keyName === "Space" ? " " : keyName;
  const code = known?.code ?? (key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key.length === 1 && /\d/.test(key) ? `Digit${key}` : key);
  const windowsVirtualKeyCode = known?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const text = known?.text ?? (key.length === 1 && !(modifiers & (2 | 4)) ? key : undefined);
  await session.send("Input.dispatchKeyEvent", {
    type: text ? "keyDown" : "rawKeyDown",
    modifiers,
    key,
    code,
    windowsVirtualKeyCode,
    ...(text ? { text, unmodifiedText: text } : {}),
    ...(MAC && MAC_COMMANDS[`${modifiers} ${key}`] ? { commands: [MAC_COMMANDS[`${modifiers} ${key}`]] } : {}),
  });
  await session.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    modifiers,
    key,
    code,
    windowsVirtualKeyCode,
  });
}
