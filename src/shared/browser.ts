import type { LocalizedText } from "./i18n";

// 채팅 옆 브라우저(#288)를 화면과 서버가 함께 쓰는 형식.
// touch는 휴대폰이나 태블릿에서 보고 있으면 그 종류다. 같은 종류를 고르면 정해 둔 크기 대신 그 기기의 크기를 쓴다(#370).
export interface BrowserViewport { width: number; height: number; scale: number; touch?: "phone" | "tablet" | null }

// 페이지를 어떤 화면 크기로 볼지. fit은 보고 있는 칸에 맞춘다(#292).
export type BrowserDevice = "fit" | "phone" | "tablet" | "desktop";

// 로그인을 옮기지 않고 직접 연결하는, 사용자가 쓰던 브라우저(#291).
export type BrowserChannel = "chrome" | "msedge";

// 채팅이 도는 컴퓨터의 전용 브라우저(#355). available은 아직 받지 않은 버전, job은 받는 중인 상황이다. error는 번역할 글이다.
export interface BrowserApp {
  supported: boolean;
  version: string | null;
  available: { version: string; bytes: number } | null;
  job: { received: number; checking: boolean } | null;
  error: LocalizedText | null;
  useInstalled: boolean;
  hasInstalled: boolean;
}

// 지금 문서에서 난 오류. request는 실패한 요청이다.
export interface BrowserProblem { kind: "error" | "console" | "request"; text: string; url: string; count: number }

// 화면에서 고른 요소. rect는 보이는 화면의 좌표이고 image는 요소와 그 주변의 JPEG다.
export interface BrowserPick { url: string; selector: string; html: string; text: string; rect: { x: number; y: number; width: number; height: number }; image: string }

// 주소의 물음표나 # 뒤에는 로그인 값이 들어 있을 수 있어 뺀다.
export function withoutQuery(url: string): string {
  return url.replace(/^data:.*/s, "data:…").replace(/[?#].*$/s, "");
}

// 오류 글이나 HTML 안에 든 주소에서도 뺀다. 띄어쓰기로 나뉜 조각마다, 앞부분이 주소처럼 보이면 물음표나 # 뒤를 모두 버린다.
// 어디까지가 비밀인지 알 수 없으므로 괄호나 따옴표가 섞여 있어도 자른다. 끝에 붙은 코드 위치(:줄:칸)와 닫는 문장 부호만 남긴다.
export function withoutQueries(text: string): string {
  return text.replace(/[^\s"<>`]+/g, (part) => {
    const cut = part.search(/[?#]/);
    if (cut < 0 || !part.slice(0, cut).includes("/") && !/[?#&][^=]+=./.test(part.slice(cut))) return part;
    return part.slice(0, cut) + /(?::\d+:\d+)?['),.;\]]*$/.exec(part)![0];
  });
}

export interface BrowserApproval {
  id: string;
  chatId: number;
  // 다른 컴퓨터의 채팅이 쓰는 브라우저면, 사용자가 아는 그 채팅의 번호(#396)
  sourceChatId?: number;
  // 같은 프로젝트의 다른 채팅에서도 누구의 요청인지 알 수 있게 보여준다(#308).
  chatTitle?: string;
  // site는 그 사이트를 이어서 허용하고, action은 이번 한 번만 허용한다.
  kind: "site" | "action";
  // 카드 정보 입력처럼 한 번 허용하면 브라우저를 끌 때까지 이어지는 동작이다. 옛 버전의 컴퓨터는 보내지 않는다(#346).
  lasting?: boolean;
  // 이 사이트 허용을 저장해 브라우저를 껐다 켜도 남길 수 있는지. 그렇게 보여 주고 받은 답에는 keep을 함께 보낸다. 옛 버전의 컴퓨터는 보내지 않고, 브라우저를 끌 때까지만 허용한다(#387).
  keep?: boolean;
  site: string;
  summary: string;
  // summary에 값이 끼었을 때의 틀과 값(#280).
  summaryText?: LocalizedText;
}

export interface BrowserState {
  projectId: number;
  running: boolean;
  url: string;
  // 지금 화면의 사이트. 개발 화면이나 빈 화면이면 비어 있다.
  site: string;
  // 에이전트가 읽기 전에 묻는, 로그인한 사이트인지
  signedIn: boolean;
  tabs: Array<{ index: number; label: string; active: boolean }>;
  paused: boolean;
  agentChatId: number | null;
  approval: BrowserApproval | null;
  // 다른 컴퓨터의 채팅이 부탁한 승인에 사용자가 답했고 AI가 아직 받아 가지 않은 것. 옛 버전의 컴퓨터는 보내지 않는다(#449).
  answers?: Array<{ id: string; allow: boolean }>;
  dialog: { id?: string; type: string; message: string } | null;
  notice: string | null;
  // 옛 버전의 컴퓨터는 아래 둘을 보내지 않는다(#292).
  device?: BrowserDevice;
  // AI가 확인하느라 잠깐 바꾼 크기인지, 고른 크기에 맞게 다시 여는 중이라 글자와 누르기를 받지 않는지(#370)
  deviceByAgent?: boolean;
  renewing?: boolean;
  // 새 페이지를 여는 중인지
  opening?: boolean;
  // 손가락의 움직임을 그대로 받을 수 있는지. 옛 버전의 컴퓨터에는 휠로 보낸다.
  touch?: boolean;
  problems?: number;
  // 쓰던 브라우저에 연결한 상태면 그 종류(#291)
  attached?: BrowserChannel | null;
}

// 직접 그린 화면(#376)에서 온 조작. 배치가 조금 달라도 같은 것이 눌리게 좌표 대신 요소의 번호를 쓴다. page는 그 화면의 문서다.
export type MirrorInput =
  // rect는 여러 줄로 꺾인 요소의 몇 번째 네모인지, fx와 fy는 그 네모 안의 비율이다. tap은 손가락으로 한 번 누른 것이다.
  | { kind: "node"; type: "move" | "down" | "up" | "tap"; page: string; node: number; rect: number; fx: number; fy: number; button: "left" | "right" | "middle"; clicks: number; held?: "left" | "right" | "middle" }
  // 입력칸의 start부터 end까지를 text로 바꿔 value가 되게 한다. edit는 이 고침이 들어간 뒤의 값을 알아볼, 기기마다 겹치지 않는 번호다. enter면 글 대신 그 자리에서 Enter를 누른다.
  | { kind: "edit"; page: string; node: number; start: number; end: number; text: string; value: string; edit: number; enter?: "plain" | "shift" }
  // 목록에서 고른 순서나, 날짜처럼 이 기기의 고르는 창에서 정한 값
  | { kind: "choose"; page: string; node: number; value: string | number[] }
  // 이 기기에서는 굴러갈 것이 없거나 페이지가 스스로 쓰는 휠(지도 확대). 원격의 같은 자리에서 돌린다.
  | { kind: "roll"; page: string; node: number; rect: number; fx: number; fy: number; dx: number; dy: number }
  // 굴러간 위치. node가 0이면 문서이고, anchor는 화면에 보이던 요소와 그 위쪽 자리다.
  | { kind: "scroll"; page: string; node: number; x: number; y: number; anchor: [node: number, top: number] | null };

export type BrowserInput =
  // held는 움직이는 동안 누르고 있는 단추다. 뗀 것을 놓쳐도 다음 움직임에서 바로잡히게 매번 보낸다.
  // page는 보고 있던 장면의 문서다. 다른 문서의 그림을 보고 한 조작을 가려낸다. 옛 화면은 보내지 않는다.
  | { kind: "mouse"; type: "move" | "down" | "up"; page?: string; x: number; y: number; button: "left" | "right" | "middle"; clicks: number; held?: "left" | "right" | "middle" }
  | { kind: "wheel"; page?: string; x: number; y: number; dx: number; dy: number }
  // 손가락 하나. 슬라이드와 지도도 휴대폰에서처럼 움직이게 그대로 전한다. id는 댈 때마다 새로 붙이는 이름, page는 보고 누른 장면의 문서, t는 댄 뒤로 지난 시간(ms)이다.
  | { kind: "touch"; type: "start" | "move" | "end" | "cancel"; id: string; page: string; x: number; y: number; t: number }
  | MirrorInput
  | { kind: "text"; text: string }
  | { kind: "key"; key: string; modifiers: string[] };

const KEYS = new Set(["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
const MODIFIERS = new Set(["Shift", "Alt", "ControlOrMeta"]);

// 화면에서 온 조작을 확인한다. 모르는 형식이면 null을 준다.
export function parseBrowserInput(value: unknown): BrowserInput | null {
  const input = value as Record<string, unknown> | null;
  if (!input || typeof input !== "object") return null;
  const number = (name: string, limit: number): number | null => { const item = input[name]; return typeof item === "number" && Number.isFinite(item) && Math.abs(item) <= limit ? item : null; };
  if (input.kind === "text") return typeof input.text === "string" && input.text.length > 0 && input.text.length <= 20_000 ? { kind: "text", text: input.text } : null;
  if (input.kind === "key") {
    const modifiers = Array.isArray(input.modifiers) ? input.modifiers.map(String) : [];
    const key = String(input.key ?? "");
    if (modifiers.some((modifier) => !MODIFIERS.has(modifier)) || !(KEYS.has(key) || (modifiers.includes("ControlOrMeta") && /^[a-z]$/.test(key)))) return null;
    return { kind: "key", key, modifiers };
  }
  if (["node", "roll", "edit", "choose", "scroll"].includes(String(input.kind))) return parseMirrorInput(input, number);
  const x = number("x", 10_000); const y = number("y", 10_000);
  if (x === null || y === null || x < 0 || y < 0) return null;
  const seen = typeof input.page === "string" && input.page && input.page.length <= 200 ? { page: input.page } : {};
  if (input.kind === "wheel") {
    const dx = number("dx", 10_000); const dy = number("dy", 10_000);
    return dx === null || dy === null ? null : { kind: "wheel", ...seen, x, y, dx, dy };
  }
  if (input.kind === "touch") {
    const t = number("t", 3_600_000);
    if (t === null || t < 0 || typeof input.id !== "string" || !input.id || input.id.length > 40 || typeof input.page !== "string" || input.page.length > 200) return null;
    return ["start", "move", "end", "cancel"].includes(String(input.type)) ? { kind: "touch", type: input.type as "move", id: input.id, page: input.page, x, y, t } : null;
  }
  if (input.kind !== "mouse" || !["move", "down", "up"].includes(String(input.type)) || !["left", "right", "middle"].includes(String(input.button))) return null;
  return { kind: "mouse", type: input.type as "move", ...seen, x, y, button: input.button as "left", clicks: Math.min(3, Math.max(1, Math.round(number("clicks", 1_000) ?? 1))), ...(["left", "right", "middle"].includes(String(input.held)) ? { held: input.held as "left" } : {}) };
}

const MAX_FIELD = 200_000;

function parseMirrorInput(input: Record<string, unknown>, number: (name: string, limit: number) => number | null): MirrorInput | null {
  const { page } = input; const node = number("node", Number.MAX_SAFE_INTEGER); const button = (value: unknown): value is "left" | "right" | "middle" => ["left", "right", "middle"].includes(String(value));
  const count = (name: string): number | null => { const item = number(name, Number.MAX_SAFE_INTEGER); return item !== null && Number.isInteger(item) && item >= 0 ? item : null; };
  if (typeof page !== "string" || page.length > 200 || node === null || !Number.isInteger(node) || node < 0 || !node && input.kind !== "scroll") return null;
  if (input.kind === "node" || input.kind === "roll") {
    const rect = count("rect"); const fx = number("fx", 1_000); const fy = number("fy", 1_000); if (rect === null || fx === null || fy === null) return null;
    if (input.kind === "roll") { const dx = number("dx", 10_000); const dy = number("dy", 10_000); return dx === null || dy === null ? null : { kind: "roll", page, node, rect, fx, fy, dx, dy }; }
    if (!["move", "down", "up", "tap"].includes(String(input.type)) || !button(input.button)) return null;
    return { kind: "node", type: input.type as "tap", page, node, rect, fx, fy, button: input.button, clicks: Math.min(3, Math.max(1, Math.round(number("clicks", 1_000) ?? 1))), ...(button(input.held) ? { held: input.held } : {}) };
  }
  if (input.kind === "edit") {
    const start = count("start"); const end = count("end"); const edit = count("edit"); const { text, value } = input;
    return start === null || end === null || edit === null || end < start || typeof text !== "string" || typeof value !== "string" || text.length > MAX_FIELD || value.length > MAX_FIELD ? null : { kind: "edit", page, node, start, end, text, value, edit, ...(input.enter === "plain" || input.enter === "shift" ? { enter: input.enter } : {}) };
  }
  if (input.kind === "choose") {
    const { value } = input;
    if (typeof value === "string") return value.length <= 1_000 ? { kind: "choose", page, node, value } : null;
    return Array.isArray(value) && value.length <= 10_000 && value.every((item) => Number.isInteger(item) && item >= 0) ? { kind: "choose", page, node, value } : null;
  }
  const x = number("x", 100_000_000); const y = number("y", 100_000_000); const anchor = Array.isArray(input.anchor) && input.anchor.length === 2 && input.anchor.every((item) => typeof item === "number" && Number.isFinite(item)) ? input.anchor as [number, number] : null;
  return x === null || y === null ? null : { kind: "scroll", page, node, x, y, anchor };
}
