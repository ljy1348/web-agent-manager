import { phrase, plainText } from "../../shared/i18n";
import type { PhoneAction, PhoneApproval, PhoneCommand, PhoneElement, PhoneScreen, PhoneTarget } from "../../shared/phones";
import { FIELD, fieldKind, figuresIn, hostOf, MONEY, paymentWords, readPayment, TOTAL } from "./browser-rules";

// 휴대폰 화면(#372)을 보고 무엇을 누르는지, 물어야 하는지, 가려야 하는지를 정하는 규칙. 승인, 화면의 글, 사진, 감사 기록이 모두 이것을 쓴다.
// 돈이 나가는지는 조작하는 AI가 밝힌다(pays). 화면의 글로 짐작하는 규칙은 끝없이 늘어나기만 해서, AI가 빠뜨렸을 때를 위해 이름이 분명한 결제 단추만 본다.
const TEXT_LIMIT = 2_000;
export type ActCommand = Extract<PhoneCommand, { type: "act" }>;
// 물어볼 것. key는 무엇을 누르는지, what은 카드에 적을 글, shown은 허용한 뒤에도 그대로여야 하는 화면의 글과 값, owner는 누를 것이 있는 앱이다.
export interface Press { kind: PhoneApproval["kind"]; key: string; what: string; owner: string; shown: string[] }

const isField = (element: PhoneElement): boolean => element.role === "edit";

const isWritten = (text: string | undefined): text is string => /\p{L}/u.test(text ?? "");

// 칸을 알아볼 글. 안드로이드 앱은 칸에 이름을 붙이지 않고 바로 앞에 글로 적어 두거나, 칸에는 `0000 0000`처럼 예시만 적는 일이 많다.
// 카드번호처럼 여러 칸으로 나뉜 것은 사이의 `-`를 건너뛰고 앞의 이름을 함께 쓴다. 무엇을 쓰는 칸인지 스스로 말하는 칸은 앞의 글을 빌리지 않는다.
function fieldLabels(elements: PhoneElement[], element: PhoneElement): string[] {
  const own = [element.name, element.hint].filter(isWritten);
  if (own.some((text) => isWritten(text.replace(FORMAT, "")))) return own;
  const before = elements.slice(0, elements.indexOf(element)).reverse().find((item) => !isField(item) && isWritten(item.name));
  return before ? [...own, before.name] : own;
}
// `6자리 숫자`, `번호 입력`, `MM/YY`처럼 쓰는 방법만 말하는 글
const FORMAT = /숫자|자리|글자|없이|입력|번호|코드|하세요|해\s*주세요|하십시오|여기에?|[만를을로월년]|digits?|numbers?|only|enter|code|the|your|mm|yy|数字|桁|入力|输入|请/gi;

const fieldName = (screen: PhoneScreen, element: PhoneElement): string => fieldLabels(screen.elements, element)[0] ?? "";

// 글로 칸의 종류를 본다. 브라우저와 같은 규칙이다. 이름표로 넘겨야 `인증번호 받을 휴대폰 번호`를 인증번호로 보지 않는다.
const kindNamed = (labels: string[], id = ""): "card" | "secret" | "" => fieldKind({ type: "text", name: id, id: "", placeholder: "", labels: labels.map((textContent) => ({ nodeType: 3, textContent })), getAttribute: () => null } as unknown as Element);

// 칸이 카드 정보나 비밀번호를 받는지. 이것이 비어 있지 않으면 값을 휴대폰 주인 말고는 보지 못하게 한다.
function kindOf(elements: PhoneElement[], element: PhoneElement): "card" | "secret" | "" {
  if (!isField(element)) return element.secret ? "secret" : "";
  const kind = kindNamed(fieldLabels(elements, element), element.id) || (element.secret ? "secret" : ""); if (kind) return kind;
  // 카드번호를 네 칸으로 나누고 첫 칸에만 이름을 붙이는 앱이 있다. 이름 없는 칸이 같은 줄에서 바로 이어지면 앞 칸과 같은 것이다.
  if ([element.name, element.hint].some((text) => isWritten(text?.replace(FORMAT, "")))) return "";
  const before = elements.slice(0, elements.indexOf(element)).reverse().find((item) => isField(item) || isWritten(item.name));
  return before && isField(before) && before.box[1] < element.box[3] && before.box[3] > element.box[1] ? kindOf(elements, before) : "";
}

// 사진에서 칠해 가릴 자리. 길어서 나뉜 목록은 이름이 앞쪽에 있을 수 있어 이어서 본다.
export const hiddenBoxes = (screen: PhoneScreen): Array<PhoneElement["box"]> => [...screen.elements, ...screen.behind ?? []].filter((item, _index, all) => kindOf(all, item) !== "").map((item) => item.box);

// 사진을 줘도 되는지. 가릴 칸을 모두 찾았고, 찍은 화면의 가릴 칸이 모두 칠하게 한 자리(hide)에 있어야 한다.
export const isCovered = (screen: PhoneScreen, hide: Array<PhoneElement["box"]>): boolean => !screen.unseen && hiddenBoxes(screen).every((box) => hide.some((item) => String(item) === String(box)));

// `2 ABC`처럼 숫자 하나를 넣는 단추
const DIGIT = /^(\d)(?:\s*[A-Z+]{1,5})?$/i;

// 숫자판으로 넣는 것이 비밀번호나 인증번호인지, 카드번호인지. 전화와 계산기에도 숫자판이 있으므로 화면에 적힌 말까지 본다.
function padKind({ elements }: PhoneScreen): "card" | "secret" | "" {
  const digits = new Set(elements.flatMap((item) => DIGIT.exec(item.name)?.[1] ?? [])); if (digits.size < 9) return "";
  const kinds = elements.map((item) => kindOf(elements, item) || kindNamed([item.name]));
  // 지금 쓰는 칸이 있으면 그 칸에 들어간다.
  const focused = elements.findIndex((item) => isField(item) && item.states?.includes("focused")); if (kinds[focused]) return kinds[focused];
  return kinds.includes("secret") ? "secret" : kinds.includes("card") ? "card" : "";
}

// 비밀번호나 카드 칸의 이름에 값이 섞여 있으면 가린다. `앞 6자리`는 둔다.
const withoutValue = (name: string): string => name.replace(/\d+(?!\d|\s*자리)(?:[\s/.-]*\d+)*/g, "[숫자]");

// 다른 컴퓨터에 넘길 화면. WAM이 보이는 화면은 내용을 빼고, 비밀번호와 카드 칸은 값을 가린다.
export function withheld(screen: PhoneScreen): PhoneScreen {
  const { elements, behind, ...rest } = screen;
  if (screen.wam) return { app: screen.app, package: screen.package, width: screen.width, height: screen.height, wam: true, elements: [{ role: "text", name: "WAM 화면은 연결된 컴퓨터에 보여 주지 않습니다. 다른 앱으로 가려면 back, home, recents를 쓰세요.", box: [0, 0, screen.width, screen.height], depth: 0 }] };
  const all = [...elements, ...behind ?? []];
  const [shown, back] = [elements, behind ?? []].map((items) => items.map((item) => kindOf(all, item) === "" ? item : { ...item, name: withoutValue(item.name), ...(item.hint ? { hint: withoutValue(item.hint) } : {}), ...(item.value ? { value: "[가림]" } : {}) }));
  return { ...rest, elements: shown, ...(behind ? { behind: back } : {}) };
}

// 주소창에 보이는 사이트. 브라우저가 아니거나 굴려서 숨었으면 비어 있다.
export function siteShown({ elements }: Pick<PhoneScreen, "elements">): string {
  const shown = elements.map((item) => /url|address|location|omni/i.test(item.id ?? "") ? (isField(item) ? item.value : item.name) ?? "" : "").find((text) => /^(?:https?:\/\/)?[^\s@/]+\.[^\s@/]{2,}(?:\/\S*)?$/i.test(text));
  return shown ? hostOf(/^https?:/i.test(shown) ? shown : `https://${shown}`) : "";
}

// `밀어서 결제`처럼 끄는 것의 양쪽 끝. 사진을 막은 앱에서도 어디까지 끌지 알게 한다.
const slides = ({ name, box: [left, , right], box }: PhoneElement): string => /밀어|끌어|\b(?:slide|swipe|drag)\b/i.test(name) ? ` (x ${Math.round(left)}~${Math.round(right)}, y ${middle(box)[1]})` : "";

// AI에게 줄 화면의 글. 비밀번호와 카드 칸의 값은 뺀다.
export function snapshot(screen: PhoneScreen): string {
  const lines = screen.elements.map((element) => {
    const hidden = kindOf(screen.elements, element) !== "";
    const parts = [element.role, element.name ? JSON.stringify(hidden ? withoutValue(element.name) : element.name) : "", element.ref ? `[ref=${element.ref}]` : "", ...(element.states ?? []).map((state) => `[${state}]`), element.hint ? `(${hidden ? withoutValue(element.hint) : element.hint})` : ""].filter(Boolean).join(" ");
    const value = element.value ? `: ${hidden ? "[가림]" : JSON.stringify(element.value)}` : "";
    return `${"  ".repeat(Math.min(element.depth, 12))}- ${parts}${value}${element.name ? "" : ` @${middle(element.box).join(",")}`}${slides(element)}`;
  });
  return [...lines, ...(screen.more ? ["(화면이 길어 뒤는 뺐습니다. 굴려서 더 보세요.)"] : [])].join("\n");
}

const middle = ([left, top, right, bottom]: PhoneElement["box"]): [number, number] => [Math.round((left + right) / 2), Math.round((top + bottom) / 2)];

// 번호나 좌표가 가리키는 자리를 정한다.
function targetOf(screen: PhoneScreen | null, ref: unknown, x: unknown, y: unknown): PhoneTarget | undefined {
  if (ref !== undefined && ref !== "") {
    const element = screen?.elements.find((item) => item.ref === String(ref));
    if (!element) throw new Error("화면에 그 번호가 없습니다. 먼저 화면을 읽고 지금 있는 ref를 쓰세요.");
    return { ref: element.ref, name: element.name };
  }
  if (x === undefined && y === undefined) return undefined;
  if (!screen) throw new Error("먼저 화면을 읽으세요.");
  const [left, top] = [Number(x), Number(y)];
  if (!(left >= 0 && top >= 0 && left < screen.width && top < screen.height)) throw new Error(`x, y는 화면(${screen.width}x${screen.height}) 안이어야 합니다.`);
  return { x: Math.round(left), y: Math.round(top) };
}

// AI가 준 값으로 휴대폰에 시킬 일을 만든다.
export function commandOf(action: PhoneAction, params: Record<string, unknown>, screen: PhoneScreen | null): ActCommand {
  const at = ["back", "home", "recents"].includes(action) ? undefined : targetOf(screen, params.ref, params.x, params.y);
  const command: ActCommand = { type: "act", action, ...(at ? { at } : {}) };
  // 자리를 주지 않고 튕기면 화면 가운데에서 한다.
  if (action === "swipe" && !screen) throw new Error("먼저 화면을 읽으세요.");
  if (action === "swipe" && !at && screen) command.at = { x: Math.round(screen.width / 2), y: Math.round(screen.height / 2) };
  if (["tap", "long_press", "drag", "type"].includes(action) && !at) throw new Error(`${action}에는 ref나 x, y가 필요합니다.`);
  if (action === "drag") { command.to = targetOf(screen, params.to_ref, params.to_x, params.to_y); if (!command.to) throw new Error("drag에는 to_ref나 to_x, to_y가 필요합니다."); }
  if (action === "type") {
    if (typeof params.text !== "string" || params.text.length > TEXT_LIMIT) throw new Error(`type에는 ${TEXT_LIMIT}자 안의 text가 필요합니다.`);
    // 칸이 아닌 것을 고르면 단추를 누르는 것과 같아진다.
    if (!under(screen!, at!).some(isField)) throw new Error("글을 쓰는 칸이 아닙니다. 먼저 tap으로 누르고 다시 읽어, 새로 열린 칸(edit)에 쓰세요.");
    command.text = params.text; command.submit = params.submit === true;
  }
  if (action === "swipe") {
    if (!["up", "down", "left", "right"].includes(String(params.direction))) throw new Error("swipe에는 direction(up, down, left, right)이 필요합니다.");
    command.direction = params.direction as ActCommand["direction"];
  }
  return command;
}

// 이 조작으로 글이 들어가는 칸. 좌표로 누른 자리에 읽히는 것이 없으면 화면에 뜬 키보드일 수 있으므로 지금 쓰는 칸으로 본다.
function fieldOf(command: ActCommand, screen: PhoneScreen): PhoneElement | undefined {
  const found = [command.at, command.to].flatMap((target) => target ? under(screen, target) : []);
  if (command.action === "type") return found.find(isField);
  return !command.at || command.at.ref || command.action === "swipe" || found.some((item) => item.name || isField(item)) ? undefined : screen.elements.find((item) => isField(item) && item.states?.includes("focused"));
}

// 이 조작이 돈이 나가는 것이거나 카드 정보를 넣는 것인지 본다. 끌어서 결제하는 단추도 있어 끄는 자리까지 본다. 아니면 null이다.
export function pressOf(command: ActCommand, screen: PhoneScreen | null, pays = false): Press | null {
  if (!screen) return null;
  return paymentOf(command, screen, pays) ?? cardOf(command, screen);
}

function cardOf(command: ActCommand, screen: PhoneScreen): Press | null {
  const { elements } = screen; const field = fieldOf(command, screen); const pad = padKind(screen) === "card" && touched(command, screen).some((item) => DIGIT.test(item.name));
  if (!pad && (!field || kindOf(elements, field) !== "card")) return null;
  const what = pad ? elements.find((item) => (kindOf(elements, item) || kindNamed([item.name])) === "card")! : field!; const owner = ownerOf(command, screen);
  return { kind: "card", key: owner, what: withoutValue(isField(what) ? fieldName(screen, what) : what.name), owner, shown: [] };
}

// 누를 것이 있는 앱. 화면을 나눠 쓰면 옆의 앱일 수 있다.
const ownerOf = (command: ActCommand, screen: PhoneScreen): string => touched(command, screen)[0]?.package ?? screen.package;

// `결제하기`, `28,000원 결제`, `Pay $12`, `购买`처럼 이름만으로 분명한 결제 단추인지. 낱말은 브라우저와 같은 것을 쓴다.
function isPayButton({ name, role }: PhoneElement): boolean {
  if (PICKERS.includes(role)) return false;
  const label = name.replace(/[₩￦$€£¥]|\d[\d,.]*\s*[만천억]*\s*(?:원|円|元)?/g, " ").replace(/[()[\]!>→·:|]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  if (label.length > 24) return false;
  return paymentWords([label]).some((word) => {
    if (/[가-힣]/.test(label)) return new RegExp(`${word} ?(?:완료|확정|진행|신청|요청)? ?하기$|^밀어서 ?${word}`).test(label) || label === word && /\d\s*[만천억]*\s*원/.test(name);
    return label.startsWith(word) || /[^\x20-\x7e]/.test(label) && label.endsWith(word);
  });
}
// 누르면 고르거나 옮겨 갈 뿐인 것
const PICKERS = ["radio", "checkbox", "tab", "edit"];

// 화면의 글. 금액이나 수량을 적은 칸은 값까지 본다. 카드의 글은 알림으로도 나가므로 계좌번호 같은 다른 칸의 값은 넣지 않는다.
function textsOf(elements: PhoneElement[], element: PhoneElement): string[] {
  const hidden = kindOf(elements, element) !== ""; const name = hidden ? withoutValue(element.name) : element.name; const value = element.value?.trim();
  if (hidden || !isField(element) || !value) return [name];
  const label = `${fieldLabels(elements, element).join(" ")} ${element.id ?? ""}`;
  const mark = /수량|qty|quantity|数量/i.test(label) ? FIELD : /금액|합계|총액|가격|얼마|amount|price|total|金額|金额|合計/i.test(label) || /^(?:\d{1,3}(?:,\d{3})+\s*원?|\d+\s*원)$/.test(value) ? MONEY : "";
  return mark ? [name, mark + value.slice(0, 40)] : [name];
}

function paymentOf(command: ActCommand, screen: PhoneScreen, pays: boolean): Press | null {
  // 글만 넣는 것으로는 돈이 나가지 않는다.
  if (!command.at || command.action === "type" && !command.submit) return null;
  // 위아래로 굴리는 것도 마찬가지다. 결제 단추가 줄마다 있는 목록도 묻지 않고 굴린다.
  if (!pays && command.action === "swipe" && ["up", "down"].includes(command.direction!)) return null;
  const { elements } = screen; const here = touched(command, screen).filter((item) => item.name); const button = here.find(isPayButton);
  if (!button && !pays) return null;
  const last = command.action === "type" ? undefined : button ?? here[0];
  // 단추 앞의 글에, 단추보다 뒤에 읽히는 합계를 앞세워 더한다. 앞에 금액이 없으면 뒤의 글을 모두 본다.
  const at = last ? elements.indexOf(last) + 1 : elements.length; const [before, after] = [elements.slice(0, at), elements.slice(at)].map((items) => items.flatMap((item) => textsOf(elements, item)).filter(Boolean));
  // `최종 결제금액`, `15,000`, `원`처럼 이름과 금액이 나뉘어 있을 수 있다.
  const totals = after.filter((text, index) => TOTAL.test(text) || /^[₩￦$€¥]?[\d,.\s만천억]*(?:원|円|元)?$/.test(text) && after.slice(Math.max(0, index - 2), index).some((name) => TOTAL.test(name)));
  const payment = readPayment([...hasMoney(before.join(" ")) ? totals : after, ...before].flatMap((text) => [{ text, shown: true }, { text: " ", shown: true }]));
  const label = last?.name ?? plainText(command.action === "type" ? phrase("키보드의 확인") : phrase("이름 없는 자리"));
  // 이름이 같은 결제 단추가 여럿이면 몇 번째인지, 이름 없는 자리는 어디인지까지 같아야 한다. 번호(ref)는 다른 앱에 다녀오면 새로 매겨지므로 넣지 않는다.
  const spot = command.at.ref ? overlapping(screen, command.at).own : undefined;
  return {
    kind: "payment", key: JSON.stringify([command.action, last ? [last.role, still(last.name), elements.filter((item) => item.name === last.name).indexOf(last)] : spot ? [spot.role, spot.box] : command.at]), owner: ownerOf(command, screen), shown: shownIn(elements),
    what: (label.slice(0, 60) + (payment.card && !label.includes(payment.card) ? ` (${payment.card})` : "")).slice(0, 300),
  };
}

const hasMoney = (text: string): boolean => figuresIn(text).some((item) => item.money);

// 허용한 결제와 견줄 것. 그냥 글, 금액이 적힌 것, 칸의 값, 고른 것이다. 저절로 바뀌는 광고는 대개 그림이나 단추라 금액이 없으면 뺀다. 비밀번호와 카드 칸의 값, 굴리면 숨는 브라우저의 주소 줄도 뺀다.
function shownIn(elements: PhoneElement[]): string[] {
  return elements.flatMap((item) => {
    if (siteShown({ elements: [item] })) return [];
    const chosen = item.states?.filter((state) => ["checked", "unchecked", "selected"].includes(state)) ?? []; const hidden = kindOf(elements, item) !== "";
    if (isField(item) || chosen.length) return [JSON.stringify([hidden ? withoutValue(item.name) : item.name, hidden ? "" : item.value ?? "", chosen])];
    return item.name && (!item.ref && item.role !== "image" || hasMoney(item.name)) ? [item.name] : [];
  });
}

// 남은 시간일 수 있는 글. `14:00`은 상영 시각일 수도 있다.
export const CLOCK = /\d+(?:\s?:\s?\d{2})+|\d+\s*(?:분|分钟?|min(?:ute)?s?\b)(?:\s*\d+\s*(?:초|秒|s(?:ec(?:ond)?s?)?\b))?|\d+\s*(?:초|秒|s(?:ec(?:ond)?s?)?\b)/g;
const still = (text: string): string => text.replace(CLOCK, "#");
// 같은 글인지. 시계는 줄어들기만 했으면 남은 시간이 흐른 것이다.
function sameText(was: string, is: string): boolean {
  const left = (text: string): number[] => (text.match(CLOCK) ?? []).map((clock) => Number(clock.replace(/\d+/g, (digits) => digits.padStart(2, "0")).replace(/\D/g, "")));
  const now = left(is); return still(was) === still(is) && left(was).every((time, index) => now[index] <= time);
}

// 허용한 결제가 지금 누를 그것인지. 묻고 나서 AI가 다른 조작을 했는지는 부르는 쪽이 본다.
export const samePress = (granted: Press, now: Press): boolean => granted.kind === now.kind && granted.key === now.key && granted.owner === now.owner && granted.shown.length === now.shown.length && granted.shown.every((text, index) => sameText(text, now.shown[index]));

// 글을 넣고 확인까지 누르라는데 그 확인이 결제인지. 넣은 뒤의 금액을 사용자가 보지 못하므로 글만 먼저 넣는다.
export function typesFirst(command: ActCommand, screen: PhoneScreen, pays: boolean): boolean {
  if (command.action !== "type" || !command.submit || !pays) return false;
  const plain = (text = ""): string => text.replace(/,(?=\d{3}(?!\d))|[\s원-]/g, ""); return plain(fieldOf(command, screen)?.value) !== plain(command.text);
}

// 비밀번호나 인증번호를 넣는 것인지. 칸에 쓰는 것과 숫자판을 누르는 것을 함께 본다.
export function isSecret(command: ActCommand, screen: PhoneScreen | null): boolean {
  if (!screen) return false;
  const field = fieldOf(command, screen);
  return Boolean(field && kindOf(screen.elements, field) === "secret") || touched(command, screen).some((item) => DIGIT.test(item.name)) && padKind(screen) === "secret";
}

// 무엇을 누르거나 어느 칸에 쓰는지 화면에서 알 수 있는지. 그 번호가 없거나, 자리가 화면 밖이거나, 눌릴 단추에 이름이 없으면 모르는 것이다.
export function isKnownAim(command: ActCommand, screen: PhoneScreen): boolean {
  const { at, to } = command;
  if (!at || command.action === "drag" && !to) return false;
  const exists = ({ ref, x = -1, y = -1 }: PhoneTarget): boolean => ref ? screen.elements.some((item) => item.ref === ref) : x >= 0 && y >= 0 && x < screen.width && y < screen.height;
  if (!exists(at) || to && !exists(to)) return false;
  if (command.action === "type") return Boolean(fieldOf(command, screen));
  if (command.action === "swipe") return true;
  // 여럿이면 눌릴 단추에 이름이 없어 그 자리에 겹친 것을 모두 받은 것이다.
  const found = under(screen, at); return found.some((item) => item.name || isField(item)) && (found.length === 1 || !found.some((item) => item.ref));
}

// 휴대폰이 보낸 화면이 규칙으로 볼 수 있는 모양인지
export function isScreen(value: unknown): value is PhoneScreen {
  const screen = value as PhoneScreen | null | undefined; const isBox = (box: unknown): boolean => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite);
  const isElements = (items: unknown): boolean => Array.isArray(items) && items.every((item: PhoneElement | null) => item !== null && typeof item === "object" && typeof item.name === "string" && typeof item.role === "string" && isBox(item.box));
  return Boolean(screen) && typeof screen === "object" && typeof screen!.package === "string" && Number.isFinite(screen!.width) && Number.isFinite(screen!.height) && isElements(screen!.elements) && (screen!.behind === undefined || isElements(screen!.behind));
}

// 감사 기록에 남길 누른 것의 이름. 비밀번호 숫자와 인증번호는 남기지 않는다.
export function labelOf(command: ActCommand, screen: PhoneScreen | null): string | undefined {
  const found = screen && command.at ? under(screen, command.at).find((item) => item.name) : undefined;
  if (!screen || !found) return undefined;
  const { name } = found;
  return /^[\dA-Z*#]$/i.test(name) || DIGIT.test(name) || isSecret(command, screen) ? "[가림]" : kindOf(screen.elements, found) ? withoutValue(name) : name.replace(/\d(?:[\s-]?\d){3,}/g, "[숫자]").slice(0, 200);
}

// 시세나 남은 시간처럼 저절로 바뀌는 숫자를 뺀 글
const blank = (name: string): string => name.replace(/[\d.,:%+\-−▲▼]+/g, "#");

// 앱의 검색창인지. 추천 검색어가 몇 초마다 바뀐다. 검색 결과의 줄은 같은 id가 여럿이다.
const isSearchBox = (screen: PhoneScreen, element: PhoneElement): boolean => /검색/.test(element.name) || /search/i.test(element.id ?? "") && screen.elements.filter((item) => item.id === element.id).length === 1;

// 이름이 같은 단추가 여럿이면 어느 줄인지 알려 주는 글이 같은지. 목록을 굴리면 안드로이드가 같은 단추를 다른 줄에 다시 쓴다.
// 두 화면 어디에도 거듭 나오지 않은 글 가운데 단추의 바로 앞의 것이고, 앞에 없으면 뒤의 것이다. `무료배송`처럼 줄마다 있는 글로는 알 수 없다.
function sameRow(seen: PhoneScreen, was: PhoneElement, now: PhoneScreen, is: PhoneElement): boolean {
  const textOf = (item: PhoneElement): string => isField(item) ? "" : still(item.name); const known = [seen, now].map(({ elements }) => elements.map(textOf));
  const mark = ({ elements }: PhoneScreen, target: PhoneElement): string | undefined => {
    const at = elements.indexOf(target); const tells = (text: string): boolean => Boolean(text) && known.every((texts) => texts.indexOf(text) === texts.lastIndexOf(text));
    return elements.slice(0, at).reverse().map(textOf).find(tells) ?? elements.slice(at + 1).map(textOf).find(tells);
  };
  return mark(seen, was) === mark(now, is);
}

// AI가 보고 고른 것이 지금 화면에서도 그것인지. 겨눈 것이 없어졌으면 아니다.
export function sameAim(command: ActCommand, seen: PhoneScreen, now: PhoneScreen): boolean {
  if (seen.package !== now.package) return false;
  return [command.at, command.to].every((target) => {
    if (!target || command.action === "swipe" && !target.ref) return true;
    const [was, is] = [seen, now].map((screen) => target.ref ? screen.elements.filter((item) => item.ref === target.ref) : under(screen, target));
    if (target.ref && !is.length || was.length !== is.length) return false;
    return was.every((item, index) => {
      const next = is[index]; if (item.role !== next.role) return false;
      if (blank(item.name) !== blank(next.name)) return Boolean(item.ref) && item.ref === next.ref && String(item.box) === String(next.box) && isSearchBox(seen, item) && isSearchBox(now, next);
      const twins = seen.elements.filter((other) => other.ref && other.role === item.role && blank(other.name) === blank(item.name));
      // `오후 2:00`과 `오후 3:00`처럼 비슷한 것이 여럿이면 숫자까지 같고 같은 줄이어야 한다. 하나뿐이면 남은 시간이나 시세가 흐른 것이다.
      if (command.action !== "swipe" && twins.length > 1) return item.name === next.name && sameRow(seen, item, now, next);
      return item.name === next.name || !now.elements.some((other) => other !== next && other.ref && other.name === item.name);
    });
  });
}

// WAM이 보이는 화면에서는 읽고 굴리고 나가기만 한다. AI가 자기 요청을 허용하거나, 사용자인 척 채팅과 터미널에 쓰지 못하게 한다.
export const isOwnScreen = (command: ActCommand, screen: PhoneScreen | null): boolean => Boolean(screen?.wam && command.at && command.action !== "swipe");

const inside = ([left, top, right, bottom]: PhoneElement["box"], [x, y]: [number, number]): boolean => x >= left && x < right && y >= top && y < bottom;

// 그 자리에 겹친 것. 굴리는 목록은 뺀다.
function overlapping(screen: PhoneScreen, target: PhoneTarget): { own?: PhoneElement; here: PhoneElement[] } {
  const own = target.ref ? screen.elements.find((item) => item.ref === target.ref) : undefined; const point: [number, number] = own ? middle(own.box) : [target.x!, target.y!];
  return { own, here: screen.elements.filter((item) => item === own || !item.states?.includes("scrollable") && inside(item.box, point)) };
}

// AI가 고른 것. 좌표면 그 자리의 가장 작은 단추로 본다. 이름이 없으면 그 자리에 겹친 것을 모두 준다.
function under(screen: PhoneScreen, target: PhoneTarget): PhoneElement[] {
  const { own, here } = overlapping(screen, target); const size = ({ box }: PhoneElement): number => (box[2] - box[0]) * (box[3] - box[1]);
  const pressed = own ?? here.filter((item) => item.ref).sort((left, right) => size(left) - size(right))[0];
  return pressed && (pressed.name || isField(pressed)) ? [pressed] : here;
}

// 옆으로 튕기거나 끌 때 손가락이 지나는 줄에 있는 것. `밀어서 결제`가 손잡이가 아니라 옆에 글로만 적힌 단추가 있다. 튕길 때는 그 자리의 옆에서 시작한다.
function crossedBy(command: ActCommand, screen: PhoneScreen): PhoneElement[] {
  if (!command.at || command.action !== "drag" && !(command.action === "swipe" && ["left", "right"].includes(command.direction!))) return [];
  const own = overlapping(screen, command.at).own; const [x, y] = own ? middle(own.box) : [command.at.x!, command.at.y!]; let [left, right] = own ? [Math.min(own.box[0], screen.width * 0.2), Math.max(own.box[2], screen.width * 0.8)] : [x - screen.width * 0.3, x + screen.width * 0.3];
  if (command.action === "drag") {
    const end = overlapping(screen, command.to!).own; const [toX, toY] = end ? middle(end.box) : [command.to!.x!, command.to!.y!]; if (Math.abs(toY - y) > screen.height * 0.1) return [];
    [left, right] = [Math.min(x, toX), Math.max(x, toX)];
  }
  return screen.elements.filter((item) => (item.ref || item.name) && item.box[0] <= right && item.box[2] >= left && y >= item.box[1] && y < item.box[3] && (item === own || !item.states?.includes("scrollable")));
}

// 실제로 눌릴 수 있는 것. 번호로 고른 단추는 그것만 눌리지만, 손가락으로 누르면 위에 겹친 다른 것이 눌릴 수 있어 그 자리의 단추를 모두 본다.
function touched(command: ActCommand, screen: PhoneScreen): PhoneElement[] {
  const crossed = crossedBy(command, screen); if (command.action === "swipe" && crossed.length) return crossed;
  return [command.at, command.to].flatMap((target) => {
    if (!target) return [];
    const chosen = under(screen, target); if (command.action === "type" || command.action === "tap" && target.ref && !chosen[0]?.gesture && chosen[0]?.name) return chosen;
    return [...chosen, ...overlapping(screen, target).here.filter((item) => item.ref)];
  }).concat(crossed).filter((item, index, all) => all.indexOf(item) === index);
}
