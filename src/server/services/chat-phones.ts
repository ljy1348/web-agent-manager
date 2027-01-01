import { phrase, plainText } from "../../shared/i18n";
import { PHONE_ACTIONS, untouched, type PhoneAction, type PhoneApproval, type PhoneCaller, type PhoneCheck, type PhoneCommand, type PhoneInfo, type PhoneReply, type PhoneScreen, type PhoneState, type PhoneVerdict } from "../../shared/phones";
import { auditedChange, writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";
import { readCliPromptSettings } from "./cli-prompt-automation";
import { PHONE_IDLE_MS, type PhoneHub } from "./phone-hub";
import { CLOCK, commandOf, hiddenBoxes, isOwnScreen, isSecret, labelOf, pressOf, sameAim, samePress, siteShown, snapshot, typesFirst, type ActCommand, type Press } from "./phone-screen";
import { isReadOnlyChat } from "./project-profile-launch";
import { APPROVAL_LIFE_MS, ToolApprovals, waitingText, type Ticket } from "./tool-approvals";

const STOPPED = { status: "stopped", message: "사용자가 휴대폰 조작을 멈췄습니다. 더 조작하지 말고 사용자의 다음 말을 기다리세요." };
const DENIED = { status: "denied", message: "사용자가 거절했습니다. 다른 방법으로 우회하지 말고 사용자에게 물어보세요." };
const OWN_SCREEN = { status: "refused", message: "WAM이 보이는 화면은 읽고 굴리기만 할 수 있습니다. 승인, 설정, 채팅에 쓰는 일은 사용자가 직접 해야 하니 사용자에게 알리세요. 다른 앱으로 가려면 back, home, recents를 쓰세요." };
const NO_PHONE = "쓸 수 있는 휴대폰이 없습니다. 안드로이드 WAM 앱을 관리자 계정으로 등록하고 앱 설정(톱니)의 '휴대폰 조작'을 켜야 합니다. 다른 컴퓨터의 채팅이면 메인 WAM에 연결돼 있어야 합니다. 아이폰은 다른 앱을 조작할 방법이 없어 쓸 수 없습니다.";

// 휴대폰이 붙은 곳. 이 서버에 등록한 휴대폰(PhoneHub)이거나, 이 컴퓨터를 관리하는 메인의 휴대폰(PhoneMains)이다.
export type PhoneSource = Pick<PhoneHub, "list" | "send" | "release" | "onStop">;
export type AgentPhoneResult = Record<string, unknown> & { image?: { data: string; mimeType: string } };
// moved는 묻고 나서 AI가 그 앱에서 다른 조작을 했는지다. Link의 given은 AI에게 준 마지막 화면이고, asked는 결제로 물은 단추와 그때다.
interface Approval extends Omit<PhoneApproval, "id" | "chatId">, Ticket { press: Press; packageName: string; place: string; moved?: boolean }
interface Link { chatId: number; by: PhoneCaller; phone: PhoneInfo | null; source: PhoneSource | null; screen: PhoneScreen | null; given: PhoneScreen | null; usedAt: number; approval: Approval | null; asked: Map<string, number>; cards: Set<string>; sites: Map<string, string>; running: AbortController | null; pressed: boolean; startedAt: number; halts: number; queue: Promise<unknown>; idle?: NodeJS.Timeout }

const askedKey = ({ owner, key }: Press): string => `${owner} ${key}`;

export interface ChatPhoneDependencies { database: AppDatabase; sources: PhoneSource[]; transport: { phoneState(state: PhoneState): void }; approvals?: ToolApprovals; approvalWaitMs?: number }

const BROWSER = /chrome|browser|firefox|fennec|opera|emmx|brave|whale|duckduckgo|vivaldi/i;
// 다른 페이지로 넘어갈 수 있는 조작인지. 굴리거나 글만 넣은 것으로는 넘어가지 않는다.
const leaves = (command: PhoneCommand): boolean => command.type === "act" && command.action !== "swipe" && !(command.action === "type" && !command.submit);

type Box = [number, number, number, number];
// all에 some이 모두 들어 있는지
const holds = (all: Box[], some: Box[]): boolean => some.every((box) => all.some((item) => String(item) === String(box)));

// 채팅의 AI가 휴대폰을 읽고 조작한다(#372). 결제와 카드 입력만 사용자에게 묻고, 멈추면 다시 시킬 때까지 하지 않는다.
export class ChatPhoneService {
  private readonly links = new Map<number, Link>();
  private readonly approvals: ToolApprovals;

  constructor(private readonly dependencies: ChatPhoneDependencies) {
    this.approvals = dependencies.approvals ?? new ToolApprovals(dependencies.database);
    for (const source of dependencies.sources) source.onStop((chatId, computer, at) => { if (computer === null) this.stoppedOnPhone(chatId, at); });
  }

  // 이 사람이 쓸 수 있는 휴대폰
  list(userId: number | null): PhoneInfo[] { return this.all(userId).map(({ phone }) => phone); }

  // 이름이 같은 휴대폰이 있으면 고를 수 있게 번호 앞자리를 붙인다.
  private all(userId: number | null): Array<{ source: PhoneSource; phone: PhoneInfo }> {
    const found = this.dependencies.sources.flatMap((source) => source.list(userId).map((phone) => ({ source, phone })));
    return found.map(({ source, phone }) => ({ source, phone: found.filter((item) => item.phone.name === phone.name).length > 1 ? { ...phone, name: `${phone.name} (${phone.id.slice(0, 4)})` } : phone }));
  }

  state(chatId: number): PhoneState {
    const link = this.links.get(chatId); const approval = link?.approval;
    return {
      chatId, phone: link?.phone?.name ?? null, stopped: this.isStopped(chatId),
      active: Boolean(link?.usedAt && (link.running || Date.now() - link.usedAt < PHONE_IDLE_MS)),
      approval: approval && this.approvals.isOpen(approval) ? { id: approval.id, chatId, kind: approval.kind, phone: approval.phone, app: approval.app, summary: approval.summary, summaryText: approval.summaryText } : null,
    };
  }

  agentList(chatId: number): AgentPhoneResult {
    const phones = this.list(this.speaker(chatId).userId);
    return { phones: phones.map(({ name, status }) => ({ name, status })), message: phones.length ? "status가 ready나 asleep이면 바로 쓸 수 있습니다. away는 사용자가 휴대폰에서 WAM 앱을 열어야 하고, off는 앱 설정의 '휴대폰 조작'을 켜야 하며, old는 새 앱을 설치해야 합니다." : NO_PHONE };
  }

  agentRead(chatId: number, params: Record<string, unknown>, signal?: AbortSignal): Promise<AgentPhoneResult> {
    return this.run(chatId, params, signal, async (link, stop) => {
      const reply = await this.send(link, { type: "read", screenshot: false }, stop);
      return this.answer(link, params.screenshot === true && reply.status === "ok" && reply.screen ? await this.picture(link, reply.screen, stop) : reply);
    });
  }

  // 화면 사진을 받는다. 글에서 가리는 칸은 사진에서도 칠해 오게 하고, 그사이 칸이 옮겨졌으면 다시 찍는다.
  private async picture(link: Link, screen: PhoneScreen, stop: AbortSignal): Promise<PhoneReply> {
    // 다 읽지 못한 화면에는 가릴 칸이 더 있을 수 있다.
    if (screen.unseen) return { status: "ok", screen, message: "화면이 너무 길어 가릴 칸을 모두 찾지 못해 사진을 주지 않습니다. 글로 읽으세요." };
    let seen = screen;
    for (let turn = 0; turn < 3; turn += 1) {
      const hide = hiddenBoxes(seen); const reply = await this.send(link, { type: "read", screenshot: true, hide }, stop);
      if (reply.status !== "ok" || !reply.screen || !reply.image) return reply;
      if (!reply.screen.unseen && holds(hide, hiddenBoxes(reply.screen))) return reply;
      seen = reply.screen;
    }
    return { status: "ok", screen: seen, message: "화면이 계속 움직여 가릴 칸을 정하지 못해 사진을 주지 않습니다. 멈춘 뒤 다시 읽으세요." };
  }

  async agentAct(chatId: number, params: Record<string, unknown>, signal?: AbortSignal): Promise<AgentPhoneResult> {
    if (isReadOnlyChat(this.dependencies.database, chatId)) throw new Error("읽기 전용 채팅은 휴대폰을 조작할 수 없습니다.");
    const action = params.action as PhoneAction;
    if (!PHONE_ACTIONS.includes(action)) throw new Error(`action은 ${PHONE_ACTIONS.join(", ")} 중 하나여야 합니다.`);
    // 여러 조작을 한꺼번에 시키면 뒤의 것은 앞 조작의 결과를 보지 못하고 고른 것이므로, 시킨 때에 AI가 받아 둔 화면만 본 것으로 친다.
    const known = this.links.get(chatId)?.given ?? null;
    return this.run(chatId, params, signal, async (link, stop) => {
      const seen = link.screen && known; let command = commandOf(action, params, seen); let split = false; const pays = params.pays === true || this.isAsked(link, command);
      for (let turn = 0; turn < 4; turn += 1) {
        if (!this.isAuto(chatId) && isSecret(command, link.screen)) throw new Error("비밀번호와 인증번호는 사용자가 휴대폰에서 직접 입력해야 합니다. 사용자에게 입력해 달라고 알리세요.");
        if (isOwnScreen(command, link.screen)) return OWN_SCREEN;
        // 고른 것이 이미 없어졌으면 묻지 않는다. 휴대폰이 바뀌었다고 답한다.
        const same = seen && link.screen && sameAim(command, seen, link.screen) ? link.screen : null;
        if (same && !this.isAuto(chatId) && typesFirst(command, same, pays)) { command = { ...command, submit: false }; split = true; }
        const press = pressOf(command, same, pays);
        // 처음에는 휴대폰에 바로 묻는다. 카드는 AI가 읽은 지난 화면이 아니라 누르기 바로 앞에 읽은 화면으로 만든다.
        if (turn && press && !this.isAllowed(link, press)) { const waiting = await this.ask(link, press, stop); if (waiting) return waiting; }
        const { reply, again } = await this.press(link, { ...command, label: labelOf(command, link.screen) }, seen, press, pays, stop);
        if (!again) return this.answer(link, split && reply.status === "ok" ? { ...reply, message: "글만 넣고 확인은 누르지 않았습니다. 결제하는 화면이라 넣은 뒤의 금액을 사용자가 봐야 합니다. 화면을 확인하고 결제 단추를 누르거나, 같은 글로 submit을 다시 시키세요." } : reply);
      }
      throw new Error("화면이 계속 바뀌어 하지 않았습니다. 다시 읽고 확인하세요.");
    });
  }

  // 휴대폰에 조작을 시킨다. 휴대폰은 누르기 바로 앞에 지금 화면을 보내 묻고, 여기서 AI가 고른 그것이고 사용자가 허용한 그대로일 때만 하게 한다.
  // 금액처럼 물어볼 것이 바뀌었으면 again을 준다. 허용은 실제로 눌렀을 때 쓴 것으로 본다.
  private async press(link: Link, command: ActCommand, seen: PhoneScreen | null, expected: Press | null, pays: boolean, stop: AbortSignal): Promise<{ reply: PhoneReply; again: boolean }> {
    let again = false; let done: Press | null = null; let place = ""; let asks = false;
    const check = (read: PhoneScreen | undefined): PhoneVerdict => {
      again = false; done = null;
      if (stop.aborted || this.isStopped(link.chatId)) return { go: false };
      if (!command.at) { this.moved(link); return { go: true }; }
      if (!read) return { go: false };
      const screen = this.see(link, read);
      if (!seen || !sameAim(command, seen, screen) || isOwnScreen(command, screen)) return { go: false };
      const press = pressOf(command, screen, pays); if (expected && !press) return { go: false };
      again = press ? !this.isAllowed(link, press) : false; if (!again && !this.isAuto(link.chatId)) again = isSecret(command, screen);
      if (again) return { go: false };
      if (!press) this.moved(link);
      done = press; place = this.place(link, press?.owner); asks = !this.isAuto(link.chatId);
      return { go: true, ...(press?.kind === "payment" && asks ? { clock: CLOCK.source } : {}) };
    };
    let reply: PhoneReply | null = null;
    try { reply = await this.send(link, command, stop, check); } finally {
      // 답을 받지 못했으면 눌렀을 수 있으므로 허용을 남기지 않는다.
      const pressed = done as Press | null; const did = !(reply && untouched(reply));
      if (!reply && leaves(command)) link.pressed = true;
      if (pressed && did) { if (pressed.kind === "card" && asks && !place.endsWith("?")) link.cards.add(place); if (pressed.kind === "payment") { if (reply) link.asked.delete(askedKey(pressed)); else link.asked.set(askedKey(pressed), Date.now()); } this.dropApproval(link); }
    }
    return { reply, again: again && reply.status === "changed" };
  }

  // 허용하느라 연 WAM에서 하던 앱으로 돌아가는 것은 세지 않는다.
  private moved(link: Link): void { if (link.approval && link.approval.packageName === link.screen?.package) link.approval.moved = true; }

  // 앞서 결제로 물은 그 단추인지. 기다리거나 거절당한 AI가 결제라고 밝히지 않고 다시 눌러도 결제로 본다. 허용받아 누른 것을 확인했거나, 마지막으로 묻거나 거절한 뒤에 사용자가 새로 시켰으면 잊는다.
  private isAsked({ chatId, asked, approval, screen }: Link, command: ActCommand): boolean {
    const press = pressOf(command, screen, true); if (press?.kind !== "payment") return false;
    const key = askedKey(press); const at = asked.get(key) ?? 0; const now = Date.now();
    return approval?.press.kind === "payment" && this.stands(approval) && askedKey(approval.press) === key || now - at < APPROVAL_LIFE_MS && this.wroteAt(chatId) < at;
  }

  // 아직 살아 있는 요청인지. 거절한 뒤에 사용자가 새로 시켰으면 다시 묻는다. 허용은 "허용했어"라고 쓰는 일이 있어 그대로 둔다.
  private stands({ chatId, decision, decidedAt, expiresAt }: Approval): boolean { return expiresAt > Date.now() && !(decision === "deny" && this.wroteAt(chatId) > decidedAt); }

  // 앞서 물은 그것인지. 묻고 나서 AI가 그 앱에서 다른 조작을 했으면 무엇이 바뀌었는지 따지지 않고 다시 묻는다.
  private isSame(approval: Approval, press: Press): boolean { return press.kind === "card" ? approval.press.kind === "card" : !approval.moved && samePress(approval.press, press); }

  // 묻지 않고 해도 되는지. 카드 정보는 앱이나 사이트마다 한 번, 결제는 허용한 그대로일 때 한 번이다.
  private isAllowed(link: Link, press: Press): boolean {
    const { approval } = link;
    return this.isAuto(link.chatId) || press.kind === "card" && link.cards.has(this.place(link, press.owner)) || Boolean(approval?.decision === "allow" && approval.place === this.place(link, press.owner) && approval.expiresAt > Date.now() && this.isSame(approval, press));
  }

  // 카드 정보를 넣는 곳. 브라우저 앱이면 마지막으로 주소가 보인 사이트까지 본다.
  // 브라우저인데 지금 어느 사이트인지 모르면 `?`로 끝나고, 그 허용은 남기지 않는다.
  private place(link: Link, name = link.screen!.package): string { const site = link.sites.get(name); return `${name} ${site || (site === "" || BROWSER.test(name) ? "?" : "")}`; }

  // 받은 화면을 적어 두고 돌려준다.
  private see(link: Link, screen: PhoneScreen): PhoneScreen {
    const site = siteShown(screen); if (site) link.sites.set(screen.package, site);
    // 무엇을 누른 뒤에 주소가 보이지 않으면 다른 사이트로 넘어갔을 수 있다.
    else if (link.pressed && link.sites.has(screen.package)) link.sites.set(screen.package, "");
    link.pressed = false;
    link.screen = screen; return screen;
  }

  // 사용자가 결제나 카드 입력을 허용하거나 거절한다.
  approve(chatId: number, approvalId: unknown, allow: unknown, userId: number): PhoneState {
    if (typeof allow !== "boolean") throw new TextError("승인 여부를 확인해 주세요.");
    const approval = this.links.get(chatId)?.approval;
    if (!approval || approval.id !== approvalId || !this.approvals.isOpen(approval)) return this.approvals.reject(chatId, approvalId, allow);
    if (allow) this.requireOwner(this.links.get(chatId)!.by.userId, userId);
    // 허용은 실제로 누를 때까지 남는다. 휴대폰에서 바로 허용하면 앞에 WAM 앱이 떠 있어, 하던 앱으로 돌아간 뒤에 누른다.
    this.approvals.answer(approval, allow, () => writeAudit(this.dependencies.database, userId, "phone.approval", "chat", chatId, { kind: approval.kind, phone: approval.phone, app: approval.app, allow }));
    return this.publish(this.links.get(chatId)!);
  }

  // 다른 관리자가 남의 휴대폰의 결제를 허용하지 못하게 한다. 누가 시켰는지 모르면 막지 않는다.
  private requireOwner(owner: number | null, userId: number): void {
    if (owner !== null && owner !== userId) throw new TextError("이 채팅에서 휴대폰을 쓰게 한 사람만 허용할 수 있습니다.", {}, 403);
  }

  // 하던 조작을 바로 그만두고, 사용자가 다시 말하거나 이어 하게 할 때까지 막는다.
  stop(chatId: number, userId: number): PhoneState {
    // 서버를 막 다시 켜 link가 없어도 멈춘 것은 남긴다.
    const link = this.links.get(chatId); this.halt(chatId, Date.now());
    writeAudit(this.dependencies.database, userId, "phone.stop", "chat", chatId, { phone: link?.phone?.name ?? null });
    return link ? this.publish(link) : this.state(chatId);
  }

  // 휴대폰에서 멈추기를 눌렀다. 그 뒤에 사용자가 다시 시켰거나 멈춤을 풀었으면 지난 일이다.
  private stoppedOnPhone(chatId: number, at: number): void {
    if (this.wroteAt(chatId) > at || this.isStopped(chatId)) return;
    const link = this.links.get(chatId); this.halt(chatId, at);
    writeAudit(this.dependencies.database, link?.by.userId ?? null, "phone.stop", "chat", chatId, { phone: link?.phone?.name ?? null, from: "phone" });
  }

  // 멈춘 것을 푼다. 사용자가 새로 시킨 것과 같으므로, 늦게 도착한 앞의 멈추기가 다시 막지 않게 지금 쓴 것으로 적는다.
  resume(chatId: number): PhoneState {
    this.dependencies.database.prepare("UPDATE chats SET phone_stopped_at = 0, user_wrote_at = MAX(user_wrote_at, ?) WHERE id = ?").run(Date.now(), chatId);
    const link = this.links.get(chatId); return link ? this.publish(link) : this.state(chatId);
  }

  // 이 채팅의 AI가 휴대폰에서 결제까지 묻지 않고 하게 하거나 다시 묻게 한다.
  setAuto(chatId: number, enabled: unknown, userId: number): { enabled: boolean } {
    if (typeof enabled !== "boolean") throw new TextError("허용 여부를 확인해 주세요.");
    const { database } = this.dependencies;
    if (!database.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId)) throw new TextError("채팅을 찾을 수 없습니다.", {}, 404);
    if (enabled) this.requireOwner(this.speaker(chatId).userId, userId);
    auditedChange(enabled, () => database.prepare("UPDATE chats SET phone_auto = ? WHERE id = ?").run(enabled ? 1 : 0, chatId), () => writeAudit(database, userId, "chat.phone_auto", "chat", chatId, { enabled }));
    this.releaseAuto();
    return { enabled };
  }

  // 자동 허용이 켜진 채팅의 승인 카드를 거두고 이어서 한다. 자동 허용을 다시 끄면 남지 않게 카드의 허용으로 적지는 않는다.
  releaseAuto(): void {
    for (const link of this.links.values()) if (link.approval && this.isAuto(link.chatId)) { const { approval } = link; link.approval = null; this.approvals.allowByRule(approval); this.publish(link); }
  }

  // 한 채팅의 요청을 차례로 한다. 멈추면 기다리던 것까지 끝낸다.
  private run(chatId: number, params: Record<string, unknown>, signal: AbortSignal | undefined, work: (link: Link, stop: AbortSignal) => Promise<AgentPhoneResult>): Promise<AgentPhoneResult> {
    const link = this.link(chatId); const { halts } = link; const startedAt = Date.now();
    const task = link.queue.then(async (): Promise<AgentPhoneResult> => {
      // 줄을 선 뒤에 멈췄으면, 그사이 다시 쓰게 했어도 하지 않는다.
      if (this.isStopped(chatId) || link.halts !== halts) return STOPPED;
      // 고르지 못했으면 앞서 뜬 카드는 앞사람의 것이다.
      const by = this.speaker(chatId); this.choose(link, params.phone, by.userId); Object.assign(link.by, by);
      const running = new AbortController(); const stop = signal ? AbortSignal.any([signal, running.signal]) : running.signal;
      if (stop.aborted) throw new Error("요청이 끊겼습니다.");
      link.running = running; link.startedAt = startedAt; link.usedAt = Date.now(); this.publish(link);
      try { return await work(link, stop); } catch (error) { if (this.isStopped(chatId)) return STOPPED; throw error; } finally {
        link.running = null; if (link.halts === halts) link.usedAt = Date.now(); this.rest(link); this.publish(link);
      }
    });
    link.queue = task.catch(() => undefined);
    return task;
  }

  private link(chatId: number): Link {
    const known = this.links.get(chatId); if (known) return known;
    const chat = this.dependencies.database.prepare("SELECT title FROM chats WHERE id = ?").get(chatId) as { title: string | null } | undefined;
    if (!chat) throw new Error("채팅을 찾을 수 없습니다.");
    const link: Link = { chatId, by: { chatId, title: chat.title?.slice(0, 80) ?? "", userId: null }, phone: null, source: null, screen: null, given: null, usedAt: 0, approval: null, asked: new Map(), cards: new Set(), sites: new Map(), running: null, pressed: false, startedAt: 0, halts: 0, queue: Promise.resolve() };
    this.links.set(chatId, link); return link;
  }

  // 이 채팅에 마지막으로 말한 사람이 시킨 것으로 본다. 맡긴 작업의 채팅처럼 말한 사람이 없으면 비운다.
  private speaker(chatId: number): Pick<PhoneCaller, "userId" | "user"> {
    const { database } = this.dependencies; const asker = this.family(chatId).at(-1)!;
    // 맡은 작업이면 그 채팅에 예전에 말한 사람이 아니라 맡긴 채팅의 사람이다. 다른 컴퓨터가 맡긴 것은 누구인지 모른다.
    if (database.prepare("SELECT 1 FROM delegations WHERE target_chat_id = ? AND source_chat_id IS NULL AND completed_at IS NULL AND status != 'failed'").get(asker)) return { userId: null, user: undefined };
    const user = database.prepare(`SELECT u.id, u.username FROM audit_logs a JOIN users u ON u.id = a.user_id
      WHERE a.action = 'chat.prompt' AND a.target_type = 'chat' AND a.target_id = ? ORDER BY a.id DESC LIMIT 1`).get(String(asker)) as { id: number; username: string } | undefined;
    return { userId: user?.id ?? null, user: user?.username };
  }

  // 이름을 대면 그 휴대폰을, 아니면 쓰던 것이나 하나뿐인 것을 고른다.
  private choose(link: Link, wanted: unknown, userId: number | null): void {
    const name = typeof wanted === "string" ? wanted.trim().toLowerCase() : "";
    const all = this.all(userId); const now = all.filter(({ phone }) => phone.id === link.phone?.id);
    if (!all.length) throw new Error(NO_PHONE);
    const usable = all.filter(({ phone }) => phone.status !== "old" && phone.status !== "off");
    const found = name ? all.filter(({ phone }) => phone.name.toLowerCase() === name || phone.id === wanted) : now.length ? now : usable.length ? usable : all;
    if (found.length !== 1) throw new Error(`${found.length ? "어느 휴대폰인지 정해 phone에 이름을 적으세요" : "그런 휴대폰이 없습니다"}. 등록된 휴대폰: ${all.map(({ phone }) => phone.name).join(", ")}`);
    if (link.phone?.id !== found[0].phone.id) { if (link.phone) link.source?.release(link.phone.id, link.by); link.screen = link.given = null; link.asked.clear(); link.cards.clear(); link.sites.clear(); this.dropApproval(link); }
    Object.assign(link, found[0]);
  }

  private async send(link: Link, command: PhoneCommand, stop: AbortSignal, check?: PhoneCheck): Promise<PhoneReply> {
    const { source, phone } = link; if (!source || !phone) throw new Error(NO_PHONE);
    // 눌러도 된다고 한 일은 이미 눌렀을 수 있으므로 다시 보내지 않는다.
    let went = false; const asked: PhoneCheck | undefined = check && (async (screen) => { const verdict = await check(screen); went ||= verdict.go; return verdict; });
    let reply = await source.send(phone.id, command, link.by, stop, asked);
    if (reply.status === "stopped") {
      // 휴대폰에서 멈춘 뒤에 사용자가 다시 시켰으면 이어서 한다.
      const at = Date.now() - Math.max(0, Number(reply.agoMs) || 0);
      const resumed = this.wroteAt(link.chatId) > at;
      if (resumed && went && !untouched(reply)) return { status: "failed", message: "누르는 사이에 멈췄다가 다시 시켰습니다. 이미 눌렸을 수 있으니 화면을 다시 읽고 확인하세요." };
      // 멈추기 전에 시킨 것은 멈춘 것이다. 그 뒤의 말은 새로 시킨 일이다.
      if (resumed && link.startedAt <= at) throw new Error("사용자가 멈추기 전에 시킨 조작이라 하지 않았습니다. 사용자의 새 말을 보고 다시 정하세요.");
      if (resumed) reply = await source.send(phone.id, command, link.by, stop, asked);
      if (reply.status === "stopped") { this.halt(link.chatId, at); throw new Error(STOPPED.message); }
    }
    if (leaves(command) && !untouched(reply)) link.pressed = true;
    if (reply.screen) this.see(link, reply.screen);
    return reply;
  }

  private answer(link: Link, reply: PhoneReply): AgentPhoneResult {
    if (reply.screen) link.given = reply.screen;
    const messages: Partial<Record<PhoneReply["status"], string>> = {
      locked: "휴대폰이 잠겨 있습니다. 잠금은 풀지 않습니다. 사용자에게 잠금을 풀어 달라고 알리세요.",
      changed: link.approval?.decision === "allow" ? "사용자가 허용한 화면이 아니어서 하지 않았습니다. 허용은 잠시 남아 있으니, 다른 앱이 떠 있으면 하던 앱으로 돌아가 화면을 읽고 같은 단추를 누르세요." : "그사이 화면이 바뀌어 하지 않았습니다. 새 화면을 보고 다시 정하세요.",
      user: "사용자가 휴대폰을 만지고 있어 하지 않았습니다. 잠시 뒤 다시 읽고 이어 하세요.",
      failed: "휴대폰이 그 조작을 하지 못했습니다.",
    };
    const notes = [reply.message ?? messages[reply.status], reply.imageBlocked ? "이 앱은 화면 찍기를 막아 사진을 볼 수 없습니다. 사용자에게 그렇다고 알리세요." : "", reply.screen && !reply.screen.elements.length ? "이 화면에서는 글을 읽을 수 없습니다. screenshot을 true로 읽고 x, y로 누르세요. 사진도 막혀 있으면 이 앱은 볼 수 없다고 사용자에게 알리세요." : ""].filter(Boolean);
    return {
      status: reply.status, phone: link.phone?.name, ...(notes.length ? { message: notes.join(" ") } : {}),
      ...(reply.screen ? { app: reply.screen.app, package: reply.screen.package, size: `${reply.screen.width}x${reply.screen.height}`, screen: snapshot(reply.screen) } : {}),
      ...(reply.image ? { image: reply.image } : {}),
    };
  }

  // 허용되면 null을, 아직이거나 거절되면 AI에게 줄 답을 준다. 같은 요청을 다시 부르면 앞서 띄운 카드를 이어 쓴다.
  private async ask(link: Link, press: Press, stop: AbortSignal): Promise<AgentPhoneResult | null> {
    let approval = link.approval;
    if (!approval || approval.place !== this.place(link, press.owner) || !this.isSame(approval, press) || !this.stands(approval)) {
      this.dropApproval(link);
      const { package: packageName, apps } = link.screen!; const appName = press.owner === packageName ? link.screen!.app : apps?.[press.owner] ?? press.owner; const phone = link.phone!.name; const site = link.sites.get(press.owner); const app = site ? `${appName} (${site})` : appName;
      const summaryText = press.kind === "card" ? phrase("{app}에 카드 정보 입력", { app }) : phrase("{app}에서 결제: {what}", { app, what: press.what });
      approval = this.approvals.open("phone", link.chatId, { kind: press.kind, phone, packageName, place: this.place(link, press.owner), app: app || press.owner, summary: plainText(summaryText), summaryText, press });
      link.approval = approval; this.publish(link);
      this.approvals.announce(approval, "phone-approval", `휴대폰 승인 필요: ${approval.summary}`, "휴대폰 승인 필요", approval.summary);
    }
    const current = approval; const remember = (): void => { if (press.kind === "payment") link.asked.set(askedKey(press), Date.now()); }; remember();
    await this.approvals.wait(current, stop, this.dependencies.approvalWaitMs);
    if (stop.aborted) throw new Error("요청이 끊겼습니다.");
    if (this.isAuto(link.chatId)) return null;
    if (!current.decision) return { status: "waiting_for_user", message: waitingText(current.summary) };
    if (current.decision === "allow") return null;
    remember(); this.dropApproval(link); this.publish(link); return DENIED;
  }

  // 카드를 거두고, 아직 채팅에 보내지 않은 답도 보내지 않는다. 눌렀거나, 거절을 전했거나, 다른 것을 물었거나, 멈췄을 때다.
  private dropApproval(link: Link): void {
    const { approval } = link; link.approval = null; if (approval) this.approvals.drop(approval);
    this.approvals.takenBy("phone", link.chatId);
  }

  // 채팅의 휴대폰 조작을 멈춘다. 맡긴 작업의 채팅이면 맡긴 채팅도, 맡긴 채팅이면 맡은 채팅도 함께 멈춘다. 멈춤은 서버를 다시 켜도 남게 저장한다.
  private halt(chatId: number, at: number): void {
    const { database, transport } = this.dependencies; const family = this.family(chatId);
    for (const id of family) database.prepare("UPDATE chats SET phone_stopped_at = MAX(phone_stopped_at, ?) WHERE id = ?").run(at, id);
    for (const link of this.links.values()) {
      if (!family.includes(link.chatId) && !this.isStopped(link.chatId)) continue;
      this.dropApproval(link); link.running?.abort(); link.halts += 1;
      if (link.phone) link.source?.release(link.phone.id, link.by);
      link.usedAt = 0; link.screen = link.given = null; if (!family.includes(link.chatId)) this.publish(link);
    }
    for (const id of family) transport.phoneState(this.state(id));
  }

  // 이 채팅과, 지금 이 일을 맡긴 채팅들
  private family(chatId: number): number[] {
    return (this.dependencies.database.prepare(`WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT d.source_chat_id FROM up JOIN delegations d ON d.target_chat_id = up.id
      WHERE d.source_chat_id IS NOT NULL AND d.completed_at IS NULL AND d.status != 'failed') SELECT id FROM up`).all(chatId) as Array<{ id: number }>).map(({ id }) => id);
  }

  // 한동안 쓰지 않으면 채팅의 표시를 거둔다. 휴대폰과 자리는 각자 같은 시간 뒤에 스스로 놓는다.
  private rest(link: Link): void {
    clearTimeout(link.idle);
    link.idle = setTimeout(() => {
      // 승인을 기다리는 동안은 그 화면이 있어야 이어서 누른다. 그 밖에는 읽은 화면을 메모리에 남기지 않는다.
      if (link.running || link.approval && link.approval.expiresAt > Date.now()) this.rest(link); else { link.screen = link.given = null; link.approval = null; for (const name of link.sites.keys()) link.sites.set(name, ""); }
      this.publish(link);
    }, PHONE_IDLE_MS + 100); link.idle.unref();
  }

  private isStopped(chatId: number): boolean { const { stopped, wrote } = this.will(chatId); return stopped > 0 && wrote <= stopped; }

  // 사용자의 글이 마지막으로 나간 때(쓴 때로 센다)
  private wroteAt(chatId: number): number { return this.will(chatId).wrote; }

  // 사용자가 마지막으로 멈춘 때와 말한 때. 맡은 작업이면 맡긴 채팅에서 한 것까지 본다.
  private will(chatId: number): { stopped: number; wrote: number } {
    const rows = this.family(chatId).map((id) => this.dependencies.database.prepare("SELECT phone_stopped_at AS stopped, user_wrote_at AS wrote FROM chats WHERE id = ?").get(id) as { stopped: number; wrote: number } | undefined);
    return { stopped: Math.max(0, ...rows.map((row) => row?.stopped ?? 0)), wrote: Math.max(0, ...rows.map((row) => row?.wrote ?? 0)) };
  }

  // 앱 설정에서 모든 채팅을 자동 허용했는지. 채팅 설정에도 알린다.
  isAutoForAll(): boolean { return readCliPromptSettings(this.dependencies.database).phoneAuto; }

  private isAuto(chatId: number): boolean {
    const chat = this.dependencies.database.prepare("SELECT phone_auto AS auto FROM chats WHERE id = ?").get(chatId) as { auto: number } | undefined;
    return Boolean(chat?.auto) || this.isAutoForAll();
  }

  private publish(link: Link): PhoneState {
    const state = this.state(link.chatId); this.dependencies.transport.phoneState(state); return state;
  }
}
