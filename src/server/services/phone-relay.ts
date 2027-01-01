import crypto from "node:crypto";
import { canManage } from "../../shared/computer-status";
import { PHONE_ACTIONS, type PhoneCaller, type PhoneCheck, type PhoneCommand, type PhoneElement, type PhoneInfo, type PhoneReply, type PhoneScreen, type PhoneStopListener, type PhoneTarget, type PhoneVerdict } from "../../shared/phones";
import type { FederationService } from "./federation";
import { Mailbox } from "./phone-mailbox";
import type { PhoneHub } from "./phone-hub";
import { isCovered, isKnownAim, isOwnScreen, isScreen, isSecret, labelOf, pressOf, withheld, type ActCommand } from "./phone-screen";

const POLL_MS = 25_000;
const GRACE_MS = 10_000;
// 메인이 휴대폰을 깨우고 답을 받을 때까지. 메인의 제한보다 길게 둔다.
const ANSWER_MS = 75_000;
const CHECK_MS = 15_000;
// 휴대폰은 5초 안에 답이 없으면 누르지 않는다. 메인이 그 전에 까닭을 줄 수 있게 조금 짧게 기다린다.
const VERDICT_MS = 4_000;
const RETRY_MS = 30_000;
// 이 기능이 없는 옛 버전이면 드물게만 다시 본다.
const OLD_RETRY_MS = 10 * 60_000;

// 메인이 다른 컴퓨터의 조작을 하지 않은 까닭. 그 컴퓨터의 AI가 읽는다.
const REFUSED = {
  unknown: "메인 WAM이 모르는 조작이라 하지 않았습니다. 이 컴퓨터와 메인의 WAM을 같은 버전으로 업데이트해야 할 수 있습니다.",
  unread: "메인 WAM이 휴대폰의 지금 화면을 확인하지 못해 하지 않았습니다. 화면을 다시 읽고 시도하세요.",
  aim: "무엇을 누르는지 메인 WAM이 화면에서 알 수 없어 하지 않았습니다. 이름이 있는 단추나 칸을 번호(ref)로 고르고, 없으면 사용자에게 휴대폰에서 직접 눌러 달라고 알리세요.",
  own: "다른 컴퓨터의 채팅은 휴대폰의 WAM 화면을 누르거나 WAM에 글을 쓸 수 없습니다. 사용자에게 직접 해 달라고 알리세요. 다른 앱으로 가려면 back, home, recents를 쓰세요.",
  secret: "비밀번호와 인증번호는 사용자가 휴대폰에서 직접 입력해야 합니다. 사용자에게 입력해 달라고 알리세요.",
  payment: "다른 컴퓨터의 채팅은 휴대폰에서 결제할 수 없습니다. 다른 방법으로 우회하지 말고, 사용자에게 휴대폰에서 직접 눌러 달라고 알리세요.",
  card: "다른 컴퓨터의 채팅은 휴대폰에 카드 정보를 넣을 수 없습니다. 사용자에게 휴대폰에서 직접 입력해 달라고 알리세요.",
  silent: "이 컴퓨터의 WAM이 해도 되는지 제때 답하지 않아 하지 않았습니다. 계속되면 이 컴퓨터의 WAM을 메인과 같은 버전으로 업데이트해야 합니다.",
};
const NO_PICTURE = "가릴 칸을 모두 가렸는지 메인 WAM이 확인하지 못해 사진을 주지 않습니다. 화면을 다시 읽거나 글로 읽으세요.";

// 다른 컴퓨터가 보낸 겨눈 곳에서 번호나 좌표만 남긴다.
function targetFrom(value: unknown): PhoneTarget | undefined {
  const { ref, x, y } = (value ?? {}) as Record<string, unknown>;
  if (typeof ref === "string" && ref) return { ref };
  return Number.isFinite(x) && Number.isFinite(y) ? { x: x as number, y: y as number } : undefined;
}

// 다른 컴퓨터가 보낸 일에서 아는 것만 골라 새로 만든다. 모르는 일이거나 빠진 것이 있으면 null이다.
function commandFrom(value: unknown): PhoneCommand | null {
  const sent = (value ?? {}) as Record<string, unknown>;
  if (sent.type === "read") {
    const hide = Array.isArray(sent.hide) ? sent.hide.filter((box) => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)) as Array<PhoneElement["box"]> : [];
    return sent.screenshot === true ? { type: "read", screenshot: true, hide } : { type: "read", screenshot: false };
  }
  const action = PHONE_ACTIONS.find((item) => item === sent.action); if (sent.type !== "act" || !action) return null;
  const command: ActCommand = { type: "act", action }; if (["back", "home", "recents"].includes(action)) return command;
  command.at = targetFrom(sent.at); if (!command.at) return null;
  if (action === "drag") { command.to = targetFrom(sent.to); if (!command.to) return null; }
  if (action === "swipe") { command.direction = (["up", "down", "left", "right"] as const).find((item) => item === sent.direction); if (!command.direction) return null; }
  if (action === "type") { if (typeof sent.text !== "string") return null; command.text = sent.text; command.submit = sent.submit === true; }
  return command;
}

// 다른 컴퓨터가 시킨 조작을 지금 화면에서 해도 되는지 이 서버의 채팅과 같은 규칙으로 본다. 안 되면 까닭을 준다.
// 결제와 카드는 묻지 않고 거절한다. 그 컴퓨터가 띄운 카드로는 사용자가 바로 이 조작을 허용했는지 메인이 알 수 없다.
function refusalOf(command: ActCommand, screen: unknown, pays: boolean): string | null {
  // 나가는 단추는 화면을 보지 않는다.
  if (!command.at) return null;
  if (!isScreen(screen)) return REFUSED.unread;
  if (isOwnScreen(command, screen)) return REFUSED.own;
  if (!isKnownAim(command, screen)) return REFUSED.aim;
  if (isSecret(command, screen)) return REFUSED.secret;
  const press = pressOf(command, screen, pays); return press && REFUSED[press.kind];
}

// 휴대폰의 답에서 다른 컴퓨터에 보일 수 있는 것만 남긴다.
function replyFor(command: PhoneCommand, { screen, image, ...reply }: PhoneReply): PhoneReply {
  if (!isScreen(screen)) return reply;
  const shown = { ...reply, screen: withheld(screen) };
  if (!image || screen.wam) return shown;
  return command.type === "read" && command.screenshot && isCovered(screen, command.hide ?? []) ? { ...shown, image } : { ...shown, message: NO_PICTURE };
}

type RelayRequest = { phone: string; by: PhoneCaller } & ({ command: PhoneCommand } | { release: true });
type RelayAnswer = { reply: PhoneReply } | { error: string };
interface Main { phones: PhoneInfo[]; box: Mailbox<RelayRequest, RelayAnswer, PhoneScreen | undefined, PhoneVerdict> }

// 연결된 컴퓨터 쪽: 이 컴퓨터의 채팅이 메인에 등록된 휴대폰을 쓰게 한다(#372).
// 이 컴퓨터에서는 메인에 먼저 걸 수 없어, 자식의 질문을 메인이 가져가는 것처럼(#168) 메인이 물으러 오면 넘긴다.
export class PhoneMains {
  private readonly mains = new Map<string, Main>();
  private readonly stopListeners: PhoneStopListener[] = [];

  // 메인이 자기 휴대폰 목록을 알리고 시킬 일을 기다린다.
  async next(id: unknown, phones: unknown, signal: AbortSignal, waitMs = POLL_MS): Promise<({ id: string } & RelayRequest) | null> {
    const key = String(id).slice(0, 80); for (const [other, main] of this.mains) if (other !== key && !main.box.connected) this.mains.delete(other);
    const main: Main = this.mains.get(key) ?? { phones: [], box: new Mailbox(GRACE_MS) };
    main.phones = Array.isArray(phones) ? phones as PhoneInfo[] : []; this.mains.set(key, main);
    const found = await main.box.next(waitMs, signal);
    return found && { ...found.request, id: found.id };
  }

  answer(id: unknown, request: unknown, answer: RelayAnswer): void { this.mains.get(String(id))?.box.answer(request, answer); }

  // 메인의 휴대폰이 누르기 바로 앞에 해도 되는지 묻는다. 이 컴퓨터의 채팅이 그만두었으면 하지 못하게 한다.
  async check(id: unknown, request: unknown, screen: unknown): Promise<PhoneVerdict> {
    return await this.mains.get(String(id))?.box.check(request, screen && typeof screen === "object" ? screen as PhoneScreen : undefined) ?? { go: false };
  }

  onStop(listener: PhoneStopListener): void { this.stopListeners.push(listener); }

  // 메인의 휴대폰에서 이 컴퓨터의 채팅을 멈췄다.
  stopped(chatId: unknown, agoMs: unknown): void { for (const listener of this.stopListeners) listener(Number(chatId), null, Date.now() - Math.max(0, Number(agoMs) || 0)); }

  // 메인이 이 컴퓨터를 연결한 사람의 휴대폰만 알려 온다.
  list(): PhoneInfo[] { return [...this.mains.values()].flatMap((main) => main.box.connected ? main.phones : []); }

  async send(phone: string, command: PhoneCommand, by: PhoneCaller, signal?: AbortSignal, check?: PhoneCheck): Promise<PhoneReply> {
    const main = this.find(phone); if (!main) throw new Error("메인 WAM과 연결이 끊겨 휴대폰을 쓸 수 없습니다.");
    const answer = await main.box.ask({ phone, by, command }, ANSWER_MS, signal, check);
    if ("error" in answer) throw new Error(answer.error);
    return answer.reply;
  }

  // 연결이 끊겼으면 알릴 곳이 없다. 메인은 한동안 쓰지 않으면 스스로 놓는다.
  release(phone: string, by: PhoneCaller): void { void this.find(phone)?.box.ask({ phone, by, release: true }, GRACE_MS).catch(() => undefined); }

  private find(phone: string): Main | undefined {
    return [...this.mains.values()].find((item) => item.box.connected && item.phones.some(({ id }) => id === phone));
  }
}

// 메인 쪽: 등록된 휴대폰이 있는 동안 연결된 컴퓨터마다 하나씩 물으러 가서, 그쪽 채팅이 시킨 일을 휴대폰에 전한다.
export class PhoneRelay {
  private readonly id = crypto.randomUUID();
  private readonly visiting = new Map<string, number>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly federation: Pick<FederationService, "list" | "get" | "request">, private readonly hub: Pick<PhoneHub, "list" | "send" | "release" | "onStop">) {
    hub.onStop(async (chatId, computer, at) => {
      const node = computer && this.federation.list().find((item) => item.name === computer); if (!node) return;
      const reply = await this.federation.request(node.id, "/phones/relay/stopped", "POST", { chatId, agoMs: Date.now() - at }, 10_000);
      if (reply.status !== 200) throw new Error("그 컴퓨터에 멈춘 것을 알리지 못했습니다.");
    });
  }

  start(): void { this.timer = setInterval(() => this.check(), CHECK_MS); this.timer.unref(); this.check(); }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  // 아직 물으러 가지 않은 컴퓨터가 있으면 간다. 실패한 곳은 정한 시각까지 쉰다.
  check(): void {
    if (!this.ready()) return;
    for (const node of this.federation.list().filter(canManage)) {
      if (Date.now() < (this.visiting.get(node.id) ?? 0)) continue;
      this.visiting.set(node.id, Infinity);
      void this.visit(node).catch(() => RETRY_MS).then((rest) => this.visiting.set(node.id, Date.now() + rest));
    }
  }

  // 새 앱을 쓰는 휴대폰이 없으면 물으러 갈 까닭이 없다.
  private ready(): boolean { return this.hub.list().some((phone) => phone.status !== "old"); }

  // 끊길 때까지 되풀이해 묻고, 쉬었다 다시 갈 시간을 준다.
  private async visit(node: { id: string; name: string }): Promise<number> {
    while (this.timer) {
      if (!this.ready()) return 0;
      // 그 컴퓨터를 연결한 사람의 휴대폰만 쓰게 한다.
      const phones = this.hub.list(this.owner(node.id));
      const reply = await this.federation.request(node.id, "/phones/relay/next", "POST", { main: this.id, phones }, POLL_MS + 15_000);
      if (reply.status >= 500) return RETRY_MS;
      if (reply.status !== 200 || !reply.contentType.includes("json")) return OLD_RETRY_MS;
      const { request } = JSON.parse(Buffer.from(reply.body).toString("utf8")) as { request: ({ id: string } & RelayRequest) | null };
      if (request) void this.run(node, request).catch(() => undefined);
    }
    return RETRY_MS;
  }

  private owner(nodeId: string): number | null { return this.federation.get(nodeId)?.created_by ?? null; }

  private async run(node: { id: string; name: string }, request: { id: string } & RelayRequest): Promise<void> {
    // 어느 컴퓨터에서 왔는지는 그쪽이 적은 것이 아니라 물으러 간 곳으로 정한다.
    const by: PhoneCaller = { chatId: Number(request.by?.chatId) || 0, title: String(request.by?.title ?? "").slice(0, 80), userId: this.owner(node.id), ...(request.by?.user ? { user: String(request.by.user).slice(0, 80) } : {}), computer: { id: node.id, name: node.name } };
    if ("release" in request) return this.hub.release(String(request.phone), by);
    const answer = await this.perform(node.id, request, by).then((reply): RelayAnswer => ({ reply }), (error: Error): RelayAnswer => ({ error: error.message }));
    await this.federation.request(node.id, "/phones/relay/answer", "POST", { main: this.id, id: request.id, answer }, 20_000);
  }

  // 다른 컴퓨터가 시킨 일을 휴대폰에 시킨다. 누르기 바로 앞에 휴대폰이 보낸 화면으로 메인이 먼저 판단하고, 그 컴퓨터의 답은 더 막는 데만 쓴다.
  private async perform(nodeId: string, request: { id: string; phone: string; command: PhoneCommand }, by: PhoneCaller): Promise<PhoneReply> {
    const command = commandFrom(request.command); if (!command) throw new Error(REFUSED.unknown);
    const pays = request.command.type === "act" && request.command.pays === true; let refused: string | null = null;
    const reply = await this.hub.send(String(request.phone), command, by, undefined, async (screen) => {
      if (command.type !== "act") return { go: false };
      refused = refusalOf(command, screen, pays); if (refused) return { go: false };
      const seen = command.at ? screen : undefined;
      const verdict = await this.ask(nodeId, request.id, seen && withheld(seen));
      // clock은 그 컴퓨터가 결제로 보고 허용받았다는 뜻이다.
      refused = !verdict ? REFUSED.silent : verdict.clock === undefined ? null : REFUSED.payment;
      if (refused || !verdict?.go) return { go: false };
      // 감사 기록에는 그 컴퓨터가 적은 이름이 아니라 화면에 있는 이름을 남긴다.
      command.label = labelOf(command, seen ?? null);
      return { go: true };
    });
    return replyFor(command, refused && reply.status === "changed" ? { ...reply, status: "refused", message: refused, acted: false } : reply);
  }

  // 시킨 컴퓨터에 해도 되는지 묻는다. 제때 알아볼 수 있는 답이 없으면 null이다.
  private async ask(nodeId: string, id: string, screen: PhoneScreen | undefined): Promise<PhoneVerdict | null> {
    try {
      const reply = await this.federation.request(nodeId, "/phones/relay/check", "POST", { main: this.id, id, screen }, VERDICT_MS);
      const verdict = reply.status === 200 ? (JSON.parse(Buffer.from(reply.body).toString("utf8")) as { verdict?: PhoneVerdict } | null)?.verdict : undefined;
      return typeof verdict?.go === "boolean" ? verdict : null;
    } catch { return null; }
  }
}
