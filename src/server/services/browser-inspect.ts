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

// 태블릿 배치로 볼 만한 가장 좁은 폭
const TABLET_WIDTH_MIN = 600;
const PHONE_HEIGHT_MAX = 450;

// 고른 크기에서 사이트에 알릴 기기
export function deviceKind(device: BrowserDevice): DeviceKind { return device === "phone" || device === "tablet" ? device : null; }

// 페이지 안에서 돌며 지금 굴러간 위치를 화면의 픽셀로 읽는다(#369). wait면 방금 보낸 휠이 그려진 뒤에 읽는다.
// other는 그 자리의 안쪽 칸과 가로로 굴러간 양이고, inside는 안쪽 틀 위라 굴러갔는지 알 수 없다는 뜻이다. 페이지가 바빠 다시 그리지 못했으면 drawn이 false다.
export async function probeScroll({ x, y, wait }: { x: number; y: number; wait: boolean }): Promise<{ y: number; max: number; other: number; inside: boolean; scale: number; changes: boolean; drawn: boolean }> {
  const drawn = !wait || await Promise.race([new Promise<boolean>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))), new Promise<boolean>((done) => setTimeout(() => done(false), 150))]);
  const root = document.scrollingElement; const scale = window.visualViewport?.scale ?? 1; const focused = document.activeElement;
  let other = window.scrollX; let at = document.elementFromPoint(x / scale, y / scale);
  // 웹 컴포넌트 안에서 굴러가는 칸도 본다.
  while (at?.shadowRoot) {
    const inner: Element | null = at.shadowRoot.elementFromPoint(x / scale, y / scale);
    if (!inner || inner === at) break;
    at = inner;
  }
  for (let item = at; item && item !== root; item = item.assignedSlot ?? item.parentElement ?? (item.getRootNode() as ShadowRoot).host ?? null) other += item.scrollTop + item.scrollLeft;
  return {
    y: window.scrollY * scale, max: root ? (root.scrollHeight - root.clientHeight) * scale : 0, other, inside: at?.tagName === "IFRAME" || at?.tagName === "FRAME", scale, drawn,
    changes: focused?.tagName === "IFRAME" || focused instanceof HTMLInputElement && focused.type === "number",
  };
}

// 고른 기기와 보고 있는 칸으로 페이지에 줄 크기를 정한다.
export function pageSize(device: BrowserDevice, viewport: BrowserViewport): BrowserViewport & { mobile: boolean } {
  // 휴대폰이나 태블릿에서 보고 있으면 정해 둔 크기로 줄여 보이지 않고 그 기기의 칸을 꽉 채운다. 가로로 돌리거나 펼쳐도 따라간다(#370).
  // 태블릿에서 휴대폰을 고르면 휴대폰의 크기로 보여 준다. 가로로 든 휴대폰은 넓지만 낮다.
  const phone = viewport.width < TABLET_WIDTH_MIN || viewport.height < PHONE_HEIGHT_MAX;
  if (viewport.touch && (device === "phone" && phone || device === "tablet" && !phone)) return { ...viewport, mobile: true };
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
