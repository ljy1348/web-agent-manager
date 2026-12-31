import type { CdpConsoleMessage, CdpPage, CdpRequest, CdpResponse, DeviceKind } from "./browser-cdp";
import { withoutQueries, withoutQuery, type BrowserDevice, type BrowserPick, type BrowserProblem, type BrowserViewport } from "../../shared/browser";
import { TextError } from "../core/text-error";

const MAX_PROBLEMS = 50;
const MAX_PROBLEM_CHARS = 500;
const PICK_MARGIN = 24;
const MAX_FRAME_DEPTH = 5;

// 화면 크기를 바꿔 볼 때 쓰는 값. fit은 보고 있는 칸의 크기를 따른다(#292).
const DEVICES: Record<Exclude<BrowserDevice, "fit">, { width: number; height: number; mobile: boolean }> = {
  phone: { width: 390, height: 844, mobile: true },
  tablet: { width: 820, height: 1_180, mobile: true },
  desktop: { width: 1_440, height: 900, mobile: false },
};

export function parseDevice(value: unknown): BrowserDevice {
  if (value === "fit" || (typeof value === "string" && Object.hasOwn(DEVICES, value))) return value as BrowserDevice;
  throw new TextError("화면 크기는 fit, phone, tablet, desktop 중 하나입니다.");
}

// 고른 크기에서 사이트에 알릴 기기
export function deviceKind(device: BrowserDevice): DeviceKind { return device === "phone" || device === "tablet" ? device : null; }

// 페이지 안에서, 지금 댄 손가락으로 크롬이 화면을 굴리기 시작하면 true, 굴리지 않고 떼면 false를 준다. 크롬은 굴리기 시작할 때 pointercancel을 보낸다.
export const untilScrolled = (): Promise<boolean> => new Promise((resolve) => {
  const stop = new AbortController();
  for (const type of ["pointercancel", "pointerup"]) window.addEventListener(type, (event) => { if (!event.isTrusted || (event as PointerEvent).pointerType !== "touch") return; stop.abort(); resolve(type === "pointercancel"); }, { capture: true, passive: true, signal: stop.signal });
});

// 페이지 안에서 돌며 줄어 보이는 비율과, 굴리면 고른 칸의 값이 바뀔 수 있는지 읽는다.
export function readZoom(): { scale: number; changes: boolean } {
  const focused = document.activeElement;
  return { scale: window.visualViewport?.scale ?? 1, changes: focused?.tagName === "IFRAME" || focused instanceof HTMLInputElement && focused.type === "number" };
}

// 고른 기기와 보고 있는 칸으로 페이지에 줄 크기를 정한다.
export function pageSize(device: BrowserDevice, viewport: BrowserViewport): BrowserViewport & { mobile: boolean } {
  // 고른 것과 같은 종류의 기기로 보고 있으면 정해 둔 크기로 줄여 보이지 않고 그 기기의 칸을 꽉 채운다. 가로로 돌리거나 펼쳐도 따라간다(#370).
  if (viewport.touch && viewport.touch === device) return { ...viewport, mobile: true };
  return device === "fit" ? { ...viewport, mobile: false } : { ...DEVICES[device], scale: viewport.scale };
}

// 탭마다 지금 문서에서 난 콘솔 오류와 실패한 요청을 모은다(#292).
export class BrowserProblems {
  private readonly pages = new WeakMap<CdpPage, BrowserProblem[]>();

  list(page: CdpPage): BrowserProblem[] { return this.pages.get(page) ?? []; }

  // 새로운 오류가 생기거나 비워질 때만 알린다. 같은 오류가 반복되면 횟수만 센다.
  watch(page: CdpPage, onChange: () => void): void {
    const opensDocument = (request: CdpRequest): boolean => { try { return request.isNavigationRequest() && request.frame() === page.mainFrame(); } catch { return false; } };
    const add = (kind: BrowserProblem["kind"], text: string, url: string): void => {
      const items = this.list(page);
      const problem = { kind, text: withoutQueries(text.trim()).slice(0, MAX_PROBLEM_CHARS), url: withoutQuery(url).slice(0, MAX_PROBLEM_CHARS), count: 1 };
      const same = items.find((item) => item.kind === kind && item.text === problem.text && item.url === problem.url);
      if (same) { same.count += 1; return; }
      if (!problem.text || items.length >= MAX_PROBLEMS) return;
      this.pages.set(page, [...items, problem]);
      onChange();
    };
    page.on("request", (request: CdpRequest) => {
      if (!opensDocument(request) || !this.list(page).length) return;
      this.pages.delete(page);
      onChange();
    });
    page.on("response", (response: CdpResponse) => { if (response.status() >= 400) add("request", `${response.request().method()} ${response.status()}`, response.url()); });
    page.on("requestfailed", (request: CdpRequest) => {
      const reason = request.failure()?.errorText ?? "";
      // 화면을 옮기거나 새로고침하면 받던 요청이 끊긴다. 오류가 아니다.
      if (!/ERR_ABORTED/.test(reason)) add("request", `${request.method()} ${reason.replace(/^net::/, "") || "실패"}`, request.url());
    });
    page.on("pageerror", (error: Error) => add("error", (error.stack || String(error)).split("\n").slice(0, 4).join("\n"), ""));
    // 실패한 요청은 위에서 이미 모은다.
    page.on("console", (entry: CdpConsoleMessage) => { if (entry.type() === "error" && !entry.text().startsWith("Failed to load resource:")) add("console", entry.text(), entry.location().url); });
  }
}

interface FoundElement { selector: string; html: string; text: string; rect: { x: number; y: number; width: number; height: number }; frame: boolean }

// 페이지 안에서 실행한다. 그 자리의 가장 안쪽 요소를 찾는다.
function elementAt(point: { x: number; y: number }): Element | null {
  let found = document.elementFromPoint(point.x, point.y);
  while (found?.shadowRoot) {
    const inner = found.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === found) break;
    found = inner;
  }
  return found;
}

// 페이지 안에서 실행한다. 요소를 코드에서 찾을 수 있게 설명한다. 입력한 값은 담지 않는다.
function describeElement(element: Element): FoundElement {
  const parts: string[] = [];
  for (let node: Element | null = element; node && node.tagName !== "HTML" && parts.length < 5; node = node.parentElement) {
    const tag = node.tagName.toLowerCase();
    const testId = node.getAttribute("data-testid");
    if (node.id) { parts.unshift(`${tag}#${CSS.escape(node.id)}`); break; }
    if (testId) { parts.unshift(`${tag}[data-testid="${testId}"]`); break; }
    const classes = [...node.classList].slice(0, 2).map((name) => `.${CSS.escape(name)}`).join("");
    const siblings = [...node.parentElement?.children ?? []].filter((item) => item.tagName === node!.tagName);
    parts.unshift(`${tag}${classes}${siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : ""}`);
  }
  const shell = element.cloneNode(false) as Element;
  shell.removeAttribute("value");
  // 주소를 담는 속성은 슬래시가 없는 상대 주소(?a, #b)여도 알 수 있는 여기서 정리한다.
  for (const name of ["href", "xlink:href", "src", "srcset", "action", "formaction", "poster", "data", "cite", "ping", "background"]) {
    const value = shell.getAttribute(name);
    if (value) shell.setAttribute(name, value.replace(/[?#][^\s,]*/g, ""));
  }
  const { x, y, width, height } = element.getBoundingClientRect();
  const editable = element.matches("input, textarea, select, [contenteditable]");
  return {
    selector: parts.join(" > "), html: shell.outerHTML.slice(0, 400), text: editable ? "" : ((element as HTMLElement).innerText ?? element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
    rect: { x, y, width, height }, frame: element.tagName === "IFRAME",
  };
}

// 보이는 화면에서 누른 자리의 요소와 그 주변 사진을 준다. 안쪽 틀에 있으면 그 안까지 들어간다(#292).
export async function pickElement(page: CdpPage, at: { x: number; y: number }): Promise<BrowserPick> {
  // 휴대폰 크기에서 작게 줄여 보여주는 페이지는 화면의 좌표와 페이지의 좌표가 다르다.
  const view = await page.evaluate(() => ({ scale: window.visualViewport?.scale ?? 1, left: window.visualViewport?.offsetLeft ?? 0, top: window.visualViewport?.offsetTop ?? 0 }));
  let frame = page.mainFrame();
  let origin = { x: 0, y: 0 };
  let point = { x: at.x / view.scale + view.left, y: at.y / view.scale + view.top };
  let found: FoundElement | null = null;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
    const element = (await frame.evaluateHandle(elementAt, point)).asElement();
    if (!element) break;
    const next = await element.evaluate(describeElement);
    found = { ...next, rect: { ...next.rect, x: next.rect.x + origin.x, y: next.rect.y + origin.y } };
    const inner = next.frame ? await element.contentFrame() : null;
    if (!inner) break;
    // 테두리 두께만큼 안쪽에서 시작한다.
    const border = await element.evaluate((item) => ({ x: item.clientLeft, y: item.clientTop }));
    const start = { x: next.rect.x + border.x, y: next.rect.y + border.y };
    origin = { x: origin.x + start.x, y: origin.y + start.y };
    point = { x: point.x - start.x, y: point.y - start.y };
    frame = inner;
  }
  if (!found) throw new TextError("그 자리에서 요소를 찾지 못했습니다. 다른 곳을 눌러 주세요.");
  const onScreen = { x: (found.rect.x - view.left) * view.scale, y: (found.rect.y - view.top) * view.scale, width: found.rect.width * view.scale, height: found.rect.height * view.scale };
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, height: window.innerHeight }));
  const left = Math.max(0, found.rect.x - PICK_MARGIN); const top = Math.max(0, found.rect.y - PICK_MARGIN);
  const clip = { x: left, y: top, width: Math.min(size.width, found.rect.x + found.rect.width + PICK_MARGIN) - left, height: Math.min(size.height, found.rect.y + found.rect.height + PICK_MARGIN) - top };
  const whole = view.scale !== 1 || clip.width < 1 || clip.height < 1;
  const image = await page.screenshot({ type: "jpeg", quality: 85, density: 1, timeout: 10_000, ...(whole ? {} : { clip }) });
  return { url: withoutQuery(page.url()), selector: found.selector, html: withoutQueries(found.html), text: withoutQueries(found.text), rect: onScreen, image: image.toString("base64") };
}
