import crypto from "node:crypto";
import { canManage } from "../../shared/computer-status";
import type { PhoneCaller, PhoneCheck, PhoneCommand, PhoneInfo, PhoneReply, PhoneScreen, PhoneStopListener, PhoneVerdict } from "../../shared/phones";
import type { FederationService } from "./federation";
import { Mailbox } from "./phone-mailbox";
import type { PhoneHub } from "./phone-hub";

const POLL_MS = 25_000;
const GRACE_MS = 10_000;
// 메인이 휴대폰을 깨우고 답을 받을 때까지. 메인의 제한보다 길게 둔다.
const ANSWER_MS = 75_000;
const CHECK_MS = 15_000;
// 휴대폰은 5초 안에 답이 없으면 누르지 않는다.
const VERDICT_MS = 5_000;
const RETRY_MS = 30_000;
// 이 기능이 없는 옛 버전이면 드물게만 다시 본다.
const OLD_RETRY_MS = 10 * 60_000;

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
    const answer = await this.hub.send(String(request.phone), request.command, by, undefined, (screen) => this.ask(node.id, request.id, screen)).then((reply): RelayAnswer => ({ reply }), (error: Error): RelayAnswer => ({ error: error.message }));
    await this.federation.request(node.id, "/phones/relay/answer", "POST", { main: this.id, id: request.id, answer }, 20_000);
  }

  // 시킨 컴퓨터에 해도 되는지 묻는다. 답이 없으면 하지 못하게 한다.
  private async ask(nodeId: string, id: string, screen: PhoneScreen | undefined): Promise<PhoneVerdict> {
    const reply = await this.federation.request(nodeId, "/phones/relay/check", "POST", { main: this.id, id, screen }, VERDICT_MS);
    return reply.status === 200 ? (JSON.parse(Buffer.from(reply.body).toString("utf8")) as { verdict: PhoneVerdict }).verdict : { go: false };
  }
}
