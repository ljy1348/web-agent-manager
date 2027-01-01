import crypto from "node:crypto";
import { canManage } from "../../shared/computer-status";
import { NO_SEAT, SEAT_REQUEST_MS, type BrowserAllowance, type BrowserPlace } from "../../shared/browser-seat";
import type { BrowserState } from "../../shared/browser";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { KeyedQueue } from "../core/keyed-queue";
import { createLogger } from "../core/logger";
import { replyError, TextError } from "../core/text-error";
import type { AgentBrowserResult, ChatBrowserService } from "./chat-browser";
import type { ChatGrant } from "./chat-grants";
import type { FederationService } from "./federation";
import { APPROVAL_LIFE_MS, ToolApprovals, waitingText, type Ticket } from "./tool-approvals";
import { isUnreachable } from "./verification-tasks";
import { phrase } from "../../shared/i18n";

const log = createLogger("browser-computers");
const REQUEST_TIMEOUT_MS = 20_000;
// 자동 허용을 끈 화면이 답을 기다리는 시간. 그 컴퓨터가 이 안에 따르지 않으면 하고 있는 조작을 끊는다.
const TELL_TIMEOUT_MS = 4_000;
// 머무름을 떠날 때 원격 자리에 남은 승인 카드를 정리하는 한도. 꺼진 컴퓨터로 바꾸는 일을 오래 붙잡지 않는다.
const LEAVE_TIMEOUT_MS = 2_000;
// 설정 화면은 답이 늦으면 다시 묻는다. 꺼진 컴퓨터 때문에 이 컴퓨터에 허용한 것까지 늦게 보이지 않게 한다.
const GRANTS_TIMEOUT_MS = 2_500;
const WATCH_MS = 1_500;
// AI가 돌아간 뒤 그 컴퓨터에 사용자의 답이 왔는지 살피는 간격
const ANSWER_MS = 3_000;
const TIDY_MS = 5 * 60_000;
const MOVED = "브라우저를 여는 컴퓨터가 바뀌었습니다. 하던 조작은 끝났을 수도 있습니다. 먼저 화면을 읽고, 새로 받은 ref로 조작하세요.";
interface Computer { id: string; name: string }
interface ChatRow { id: number; title: string | null; projectId: number; project: string; node: string | null }

export interface BrowserComputersDependencies {
  database: AppDatabase;
  federation: Pick<FederationService, "request" | "get">;
  browser: Pick<ChatBrowserService, "allowance" | "assertCanAct" | "assertAddress" | "remoteOwnUrls" | "clearApproval">;
  findComputer: (value: unknown) => Computer;
  // 고른 컴퓨터가 바뀌면 열린 화면이 채팅을 다시 읽게 한다.
  changed: (chatId: number) => void;
  approvals?: ToolApprovals;
}

// 채팅이 지금 고른 컴퓨터에 머무는 동안. 컴퓨터를 바꾸거나 채팅을 지우면 끝나고, 같은 컴퓨터로 되돌아와도 새로 시작한다.
// AI의 요청은 시작할 때의 머무름에 묶인다. 끝난 머무름의 요청은 멈추고, 늦게 온 화면도 쓰지 않는다.
interface Stay {
  node: string | null;
  projectId: number;
  // 고른 컴퓨터에 만든 자리
  seat: BrowserPlace | null;
  // 이 머무름에서 화면을 받은 적이 있는지. 앞서 있던 컴퓨터의 ref로 누르지 않게 한다.
  read: boolean;
  running: number;
  // 그 컴퓨터에 마지막으로 보낸 자동 허용
  lent: BrowserAllowance | null;
  // 승인을 살피는 중인지와 마지막으로 알린 승인
  watching: boolean;
  notified: string;
  // AI가 답을 받지 못하고 돌아간 승인(#449). 카드는 그 컴퓨터에 떠 있다.
  card: Ticket | null;
  // 이 머무름에서 부탁한 수와, 카드를 마지막으로 살핀 뒤에 AI가 다시 부탁했는지. 그랬으면 없어진 카드는 AI가 답을 받아 간 것이다.
  asks: number;
  asked: boolean;
  cancel: AbortController;
}

// 채팅 옆 브라우저를 켤 컴퓨터(#396). 고른 곳은 채팅에 적고, 브라우저는 그 컴퓨터가 켠다. 고르지 않은 채팅은 다른 컴퓨터에 아무것도 묻지 않는다.
// 화면과 입력은 연결된 컴퓨터를 볼 때 쓰는 길로 바로 가고, 여기서는 자리를 정하고 AI의 조작을 전한다.
export class BrowserComputers {
  private readonly stays = new Map<number, Stay>();
  // 한 자리를 만드는 일과 지우는 일이 겹치지 않게 한다.
  private readonly seats = new KeyedQueue();
  // 같은 채팅의 컴퓨터를 바꾸는 일은 온 차례대로 해, 늦게 끝난 앞의 것이 뒤의 것을 덮지 않게 한다.
  private readonly choices = new KeyedQueue();
  // 지운 채팅의 카드를 거두라고 이미 알린 곳. 지운 기록이 남아 있는 동안 되풀이해 알리지 않는다.
  private readonly leftDeleted = new Set<string>();
  private readonly timer: NodeJS.Timeout;
  private readonly approvals: ToolApprovals;
  private turn = 0;

  constructor(private readonly dependencies: BrowserComputersDependencies) {
    this.approvals = dependencies.approvals ?? new ToolApprovals(dependencies.database);
    this.timer = setInterval(() => void this.tidy(), TIDY_MS); this.timer.unref();
  }

  close(): void { clearInterval(this.timer); for (const { cancel } of this.stays.values()) cancel.abort(new Error("WAM이 꺼지는 중입니다.")); }

  // 이 채팅의 브라우저가 있는 곳. 다른 컴퓨터면 그쪽에 자리를 만들어 그 번호를 준다. 이름이 바뀌었을 수 있어 부를 때마다 새로 받는다.
  async place(chatId: number): Promise<BrowserPlace> {
    const chat = this.chat(chatId); const computer = this.computerOf(chat);
    if (!computer) return { nodeId: null, name: null, chatId, projectId: chat.projectId };
    const stay = this.stay(chat); return stay.seat = await this.seat(chat, computer);
  }

  // 컴퓨터를 고른다. null이면 채팅이 도는 컴퓨터다. 그 컴퓨터에 자리를 만들지 못하면 고른 곳을 바꾸지 않는다.
  choose(chatId: number, value: unknown, userId: number | null, signal?: AbortSignal): Promise<BrowserPlace> {
    return this.choices.run(String(chatId), () => this.applyChoice(chatId, value, userId, signal));
  }

  // 차례가 온 전환을 한다. 떠나는 컴퓨터에 남은 승인 카드도 거둔다.
  private async applyChoice(chatId: number, value: unknown, userId: number | null, signal?: AbortSignal): Promise<BrowserPlace> {
    signal?.throwIfAborted();
    const chat = this.chat(chatId); const { database } = this.dependencies;
    const computer = value === null ? null : this.dependencies.findComputer(value);
    const seat = computer && await this.seat(chat, computer, signal); signal?.throwIfAborted();
    // 자리를 만드는 사이 채팅을 지웠으면 바꾸지 않는다.
    this.chat(chatId);
    const node = computer?.id ?? null;
    if (chat.node === node) this.stay(chat).seat = seat;
    else {
      database.prepare("UPDATE chats SET browser_node = ? WHERE id = ?").run(node, chatId);
      this.leave(chatId, new Error(MOVED)); this.enter(chatId, chat.projectId, node, false).seat = seat;
      writeAudit(database, userId, "chat.browser_computer", "chat", String(chatId), { computer: computer?.name ?? null });
      this.dependencies.changed(chatId);
      await this.clearCard(chat.node, chat.projectId, chatId);
    }
    return seat ?? { nodeId: null, name: null, chatId, projectId: chat.projectId };
  }

  // 지운 채팅이나 프로젝트에서 하던 조작을 멈추고 남은 승인 카드도 거둔다. 지우면 바로 부른다.
  dropDeleted(): void {
    const clear = (node: string | null, projectId: number, chatId: number): void => { if (node) this.leftDeleted.add(`${node} ${chatId}`); void this.clearCard(node, projectId, chatId); };
    for (const [chatId, { node, projectId }] of [...this.stays]) {
      if (this.find(chatId)) continue;
      this.leave(chatId, new TextError("채팅을 찾을 수 없습니다."));
      clear(node, projectId, chatId);
    }
    // 서버를 다시 켠 뒤에는 머무름이 없으므로, 적어 둔 컴퓨터에도 남은 카드를 거두라고 알린다.
    const rows = this.dependencies.database.prepare(`
      SELECT c.id AS chatId, c.project_id AS projectId, s.node_id AS node
      FROM (
        SELECT id AS chat_id, browser_node AS node_id FROM chats WHERE browser_node IS NOT NULL
        UNION
        SELECT chat_id, node_id FROM browser_seat_chats
      ) s
      JOIN chats c ON c.id = s.chat_id
      LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.delete_requested_at IS NOT NULL OR p.id IS NULL OR p.active != 1
    `).all() as Array<{ chatId: number; projectId: number; node: string }>;
    for (const { node, projectId, chatId } of rows) if (!this.leftDeleted.has(`${node} ${chatId}`)) clear(node, projectId, chatId);
  }

  // 고른 컴퓨터에서 AI의 조작을 한다. 고르지 않았으면 here로 이 컴퓨터에서 한다. 부탁한 도구가 끊기거나(gone) 머무름이 끝나면 아직 하지 않은 조작은 하지 않는다.
  async agent(chatId: number, method: "open" | "read" | "act", params: Record<string, unknown>, here: (signal: AbortSignal) => Promise<AgentBrowserResult>, gone?: AbortSignal): Promise<AgentBrowserResult> {
    // 컴퓨터를 고르는 것부터 조작까지 한 번의 마감을 함께 쓴다.
    const until = AbortSignal.any([AbortSignal.timeout(SEAT_REQUEST_MS), ...gone ? [gone] : []]);
    if (method === "open") {
      // 차단되거나 잘못된 주소로 호출했을 때 채팅의 브라우저 컴퓨터가 바뀌지 않도록 전환 전에 먼저 검사한다(#396).
      if (params.computer !== undefined) {
        this.dependencies.browser.assertCanAct(chatId);
        const target = this.resolveComputer(params.computer);
        this.dependencies.browser.assertAddress(params.url, target !== null);
        await this.chooseForAgent(chatId, target?.id ?? null, until);
      } else if (this.chat(chatId).node) {
        this.dependencies.browser.assertAddress(params.url, true);
      }
    }
    const chat = this.chat(chatId); const stay = this.stay(chat); const over = stay.cancel.signal; const signal = AbortSignal.any([over, until]);
    if (method === "act") {
      this.dependencies.browser.assertCanAct(chatId);
      if (!stay.read) throw new Error(MOVED);
    }
    let result: AgentBrowserResult;
    try { result = chat.node ? await this.ask(chat, stay, method, params, signal) : await here(signal); } catch (error) { throw over.aborted ? over.reason : error; }
    over.throwIfAborted();
    // 화면을 받지 못했으면(승인을 기다리는 중 등) 읽은 것이 아니다.
    if (!("status" in result) || result.status === "dialog") stay.read = true;
    return result;
  }

  // 에이전트가 지정한 컴퓨터 이름을 대상 컴퓨터로 해석한다. main은 채팅이 도는 컴퓨터다.
  private resolveComputer(value: unknown): Computer | null {
    const named = String(value).trim();
    return /^(?:main|메인)$/i.test(named) ? null : this.dependencies.findComputer(named);
  }

  // 에이전트가 고른 컴퓨터가 지금과 다르면 전환한다. 같은 채팅의 다른 전환과 직렬화한다.
  private async chooseForAgent(chatId: number, node: string | null, signal: AbortSignal): Promise<void> {
    await this.choices.run(String(chatId), async () => {
      signal.throwIfAborted();
      if (this.chat(chatId).node === node) return;
      await this.applyChoice(chatId, node, null, signal);
    });
  }

  // 고른 컴퓨터에 부탁하고 답을 받는다.
  private async ask(chat: ChatRow, stay: Stay, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<AgentBrowserResult> {
    const computer = this.computerOf(chat)!;
    const send = async (): Promise<{ result: AgentBrowserResult }> => {
      const { chatId: seat } = stay.seat ??= await this.seat(chat, computer, signal);
      // 자동 허용은 보내기 바로 앞에서 읽는다. 그 뒤에 바뀐 것은 allowanceChanged가 전한다.
      return this.call(computer, `/chats/${seat}/browser/agent`, "POST", { method, params, allowance: stay.lent = this.allowance(chat.id), ownUrls: this.ownUrls() }, SEAT_REQUEST_MS, signal);
    };
    const askedAt = Date.now(); stay.running += 1; stay.asks += 1; if (!stay.watching) void this.watch(chat.id, computer, stay);
    try {
      const { result: { approval, ...result } } = await send().catch((error: { statusCode?: number }) => { if (error.statusCode !== NO_SEAT) throw error; stay.seat = null; return send(); });
      // 그 컴퓨터에서 사용자가 답하면 여기에서 이 채팅에 알린다. 승인의 번호를 주지 않는 옛 버전이면 다시 부르라는 말만 전한다.
      if (result.status === "waiting_for_user" && typeof approval === "string" && !signal.aborted) {
        stay.card = this.approvals.adopt("browser", chat.id, approval, askedAt, stay.card); stay.asked = false;
        return { computer: computer.name, ...result, message: waitingText(computer.name) };
      }
      stay.asked = true;
      return { computer: computer.name, ...result };
    } finally { stay.running -= 1; }
  }

  // 다른 컴퓨터에 뜬 카드의 답을 이 채팅이 이어서 할 수 있는지 먼저 보고 그 컴퓨터에 전한다(#449). 할 수 없으면 까닭을 던지고 아무것도 허용하지 않는다.
  async answer(chatId: number, computerId: unknown, { id, allow, keep }: { id?: unknown; allow?: unknown; keep?: unknown }): Promise<BrowserState> {
    const computer = this.dependencies.findComputer(computerId); const chat = this.chat(chatId); const stay = this.stays.get(chatId);
    if (allow === true && stay?.card && stay.card.remoteId === id && !stay.running) this.approvals.assertCanContinue(stay.card);
    const { chatId: seat } = await this.seat(chat, computer);
    return (await this.call<{ browser: BrowserState }>(computer, `/chats/${seat}/browser/approval`, "POST", { id, allow, ...(keep === undefined ? {} : { keep }) })).browser;
  }

  // 자동 허용이 바뀌었다. 이 컴퓨터에 적용한 뒤에 부른다. chatId가 없으면 전체 설정이 바뀐 것이다.
  // 하고 있는 조작에 빌려준 것을 거뒀으면 그 컴퓨터가 따랐다는 답을 받거나 그 조작을 끊은 뒤에 끝난다. 아니면 남은 승인 카드를 정리하게 알리고 기다리지 않는다.
  async allowanceChanged(chatId?: number): Promise<void> {
    const ids = chatId === undefined
      ? [...new Set([
          ...this.stays.keys(),
          ...(this.dependencies.database.prepare("SELECT c.id FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.browser_node IS NOT NULL AND c.delete_requested_at IS NULL AND p.active = 1").pluck().all() as number[]),
        ])]
      : [chatId];
    await Promise.all(ids.map(async (id) => {
      const chat = this.find(id); if (!chat?.node) return;
      const stay = this.stay(chat); const waits = stay.running > 0;
      // 자리를 만드는 중인 조작은 아직 보내지 않았으므로 바뀐 값을 스스로 읽는다.
      if (waits && !stay.seat) return;
      const now = this.dependencies.browser.allowance(id);
      if (waits && (stay.lent?.auto && !now.auto || stay.lent?.sites && !now.sites)) {
        await this.tell(chat, stay).catch((error: unknown) => { if (stay.running) stay.cancel.abort(error); });
        return;
      }
      // 거둔 것이 없으면 알리지 못해도 조작을 끊지 않는다(#396).
      void this.tell(chat, stay).catch(() => undefined);
    }));
  }

  private async tell(chat: ChatRow, stay: Stay): Promise<void> {
    const computer = this.computerOf(chat)!; const { chatId: seat } = stay.seat ??= await this.seat(chat, computer);
    await this.call(computer, `/chats/${seat}/browser/allowance`, "PUT", stay.lent = this.allowance(chat.id), TELL_TIMEOUT_MS, stay.cancel.signal);
  }

  // 이 채팅이 쓴 다른 컴퓨터의 로그인에 허용한 사이트. 허용은 로그인이 있는 컴퓨터에만 적혀 있으며, 컴퓨터를 바꾼 뒤에도 함께 보고 거둘 수 있다(#396).
  // 읽지 못한 컴퓨터는 unread에 이름을 적는다. 연결을 해제해 이름을 모르면 빈 글이다.
  async grants(chatId: number): Promise<{ grants: Array<ChatGrant & { computer: string; computerId: string }>; unread?: string[] }> {
    const chat = this.find(chatId); if (!chat) return { grants: [] };
    const saved = this.dependencies.database.prepare("SELECT node_id FROM browser_seat_chats WHERE chat_id = ? ORDER BY node_id").pluck().all(chatId) as string[];
    const nodes = [...new Set([...(chat.node ? [chat.node] : []), ...saved])];
    if (!nodes.length) return { grants: [] };
    const results = await Promise.all(nodes.map(async (nodeId): Promise<{ grants: Array<ChatGrant & { computer: string; computerId: string }>; unread?: string }> => {
      const computer = this.dependencies.federation.get(nodeId);
      if (!computer) return { grants: [], unread: "" };
      if (!canManage(computer)) return { grants: [], unread: computer.name };
      try {
        const signal = AbortSignal.timeout(GRANTS_TIMEOUT_MS);
        // 자리는 늘 새로 묻는다. 하고 있는 조작이 쓰는 자리(stay.seat)는 읽지도 고치지도 않는다.
        const place = await this.seat(chat, computer, signal);
        const { grants } = await this.call<{ grants: ChatGrant[] }>(computer, `/chats/${place.chatId}/grants`, "GET", undefined, GRANTS_TIMEOUT_MS, signal);
        // 지금은 다른 컴퓨터를 쓰고 있고 이 컴퓨터에 남은 허용이 없으면, 나중에 꺼져 있어도 헛된 경고를 띄우지 않게 기록을 정리한다.
        if (!grants.length && chat.node !== nodeId) {
          this.dependencies.database.prepare("DELETE FROM browser_seat_chats WHERE node_id = ? AND chat_id = ? AND NOT EXISTS (SELECT 1 FROM chats WHERE id = ? AND browser_node = ?)").run(nodeId, chatId, chatId, nodeId);
        }
        return { grants: grants.map((grant) => ({ ...grant, computer: computer.name, computerId: computer.id })) };
      } catch { return { grants: [], unread: computer.name }; }
    }));
    const unread = results.flatMap((item) => item.unread ?? []);
    return { grants: results.flatMap((item) => item.grants), ...(unread.length ? { unread } : {}) };
  }

  // 그 컴퓨터에 허용한 사이트를 거둔다. 그사이 컴퓨터를 바꿨어도 화면에서 고른 것을 거둔다.
  async revoke(chatId: number, computerId: unknown, grant: { kind?: unknown; target?: unknown }): Promise<void> {
    const computer = this.dependencies.findComputer(computerId); const { chatId: seat } = await this.seat(this.chat(chatId), computer);
    await this.call(computer, `/chats/${seat}/grants/revoke`, "POST", { kind: grant.kind, target: grant.target });
  }

  // 지운 프로젝트의 로그인이 다른 컴퓨터에 남지 않게 한다. 그 컴퓨터가 꺼져 있으면 적어 둔 채로 두고 다시 한다.
  async tidy(): Promise<void> {
    const { database } = this.dependencies;
    const left = database.prepare("SELECT s.node_id AS node, s.project_id AS project, n.name FROM browser_seats s JOIN federation_nodes n ON n.id = s.node_id WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = s.project_id AND p.active = 1)").all() as Array<{ node: string; project: number; name: string }>;
    for (const { node, project, name } of left) {
      try {
        await this.seats.run(`${node} ${project}`, async () => {
          // 차례를 기다리는 사이 프로젝트를 다시 등록했으면 지우지 않는다.
          if (database.prepare("SELECT 1 FROM projects WHERE id = ? AND active = 1").get(project)) return;
          await this.call({ id: node, name }, "/chats/browser-seats/release", "POST", { owner: this.owner(), project });
          database.prepare("DELETE FROM browser_seats WHERE node_id = ? AND project_id = ?").run(node, project);
          database.prepare("DELETE FROM browser_seat_chats WHERE node_id = ? AND chat_id IN (SELECT id FROM chats WHERE project_id = ?)").run(node, project);
        });
      } catch (error) { log.warn("다른 컴퓨터에 남은 브라우저를 지우지 못했습니다", { computer: name, project, error: error instanceof Error ? error.message : String(error) }); }
    }
  }

  // 부탁한 조작이 승인을 기다리면 이 채팅의 알림으로 보내고, AI가 돌아간 뒤에는 답이 왔는지 살핀다. 그 컴퓨터는 어느 채팅인지 모르므로 알리지 않는다.
  private async watch(chatId: number, computer: Computer, stay: Stay): Promise<void> {
    stay.watching = true;
    // 그 컴퓨터에서 지금 답을 기다리는 승인.
    let open = "";
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, stay.running ? WATCH_MS : ANSWER_MS).unref());
      if (stay.card && stay.card.expiresAt <= Date.now()) stay.card = null;
      if (!stay.running && (!stay.card || stay.cancel.signal.aborted)) { stay.watching = false; return; }
      // 답을 이미 알렸으면 AI가 다시 부탁한 뒤에만 본다.
      if (!stay.running && stay.card?.decision && !stay.asked) continue;
      try {
        const { seat, asks } = stay; if (!seat) continue;
        const { browser } = await this.call<{ browser: BrowserState }>(computer, `/chats/${seat.chatId}/browser`, "GET", undefined, REQUEST_TIMEOUT_MS, stay.cancel.signal);
        const { approval } = browser; open = approval?.id ?? "";
        if (!stay.running && stay.asks === asks && !stay.cancel.signal.aborted) this.follow(chatId, stay, browser);
        const needed = (): boolean => open === approval?.id && (stay.running > 0 || stay.card?.remoteId === open);
        if (!needed() || !approval || approval.chatId !== seat.chatId || stay.notified === approval.id) continue;
        await this.approvals.notify(`browser-approval:${approval.id}`, `브라우저 승인 필요: ${approval.summary}`, { push: { title: "브라우저 승인 필요", body: approval.summary, chatId }, stillNeeded: needed });
        stay.notified = approval.id;
      } catch { /* 다음에 다시 본다. */ }
    }
  }

  // AI가 돌아간 사이 그 컴퓨터의 카드가 어떻게 됐는지 보고 채팅에 알린다.
  private follow(chatId: number, stay: Stay, browser: BrowserState): void {
    const { card, asked } = stay; if (!card) return;
    stay.asked = false;
    const answer = browser.answers?.find(({ id }) => id === card.remoteId);
    if (answer && !card.decision) {
      try { this.approvals.answer(card, answer.allow); } catch (error) {
        // 그 컴퓨터의 화면에서 눌렀는데 그사이 다른 말을 했거나 채팅을 멈췄다. 그 컴퓨터에 남은 허용도 거두고, 누른 사람에게 까닭을 알린다.
        this.approvals.tellUnused(card, error); stay.card = null; this.approvals.drop(card); void this.clearCard(stay.node, stay.projectId, chatId);
      }
      return;
    }
    if (answer || browser.approval?.id === card.remoteId) return;
    stay.card = null;
    // AI가 답을 받아 갔거나, 사용자가 브라우저를 직접 쓰기로 했다.
    if (card.decision || asked || browser.paused) this.approvals.drop(card);
    else if (Date.now() >= card.askedAt + APPROVAL_LIFE_MS) this.approvals.expire(card);
    else this.approvals.fail(card, browser.running ? "그사이 상태가 바뀌어 없어졌습니다." : "그 컴퓨터의 브라우저가 닫혀 없어졌습니다.");
  }

  private allowance(chatId: number): BrowserAllowance {
    // 서버를 다시 켠 뒤에도 앞서 보낸 것보다 큰 번호가 되게 시각에서 시작한다.
    this.turn = Math.max(Date.now(), this.turn + 1);
    return { turn: this.turn, ...this.dependencies.browser.allowance(chatId) };
  }

  // 원격 컴퓨터의 브라우저에 전할 이 메인 WAM의 비-로컬 주소.
  private ownUrls(): string[] { return this.dependencies.browser.remoteOwnUrls(); }

  // 떠나는 컴퓨터에 남은 이 채팅의 승인 카드를 거둔다. null이면 채팅이 도는 컴퓨터다. 꺼져 있거나 옛 버전이면 조용히 넘긴다.
  private async clearCard(nodeId: string | null, projectId: number, chatId: number): Promise<void> {
    if (!nodeId) { this.dependencies.browser.clearApproval(chatId); return; }
    const computer = this.dependencies.federation.get(nodeId);
    if (!computer || !canManage(computer)) return;
    await this.call(computer, "/chats/browser-seats/leave", "POST", { owner: this.owner(), project: projectId, chat: chatId }, LEAVE_TIMEOUT_MS).catch(() => undefined);
  }

  // 이 채팅의 지금 머무름. 서버를 다시 켰거나 앞의 것이 끊겼으면 새로 만든다.
  private stay({ id, projectId, node }: ChatRow): Stay {
    const now = this.stays.get(id);
    // 컴퓨터를 바꾼 적이 없으면 헷갈릴 앞 화면도 없다. 읽었는지는 이 컴퓨터의 브라우저가 따로 확인한다.
    return now && now.node === node && !now.cancel.signal.aborted ? now : this.enter(id, projectId, node, node === null);
  }

  private enter(chatId: number, projectId: number, node: string | null, read: boolean): Stay {
    const stay: Stay = { node, projectId, seat: null, read, running: 0, lent: null, watching: false, notified: "", card: null, asks: 0, asked: false, cancel: new AbortController() };
    this.stays.set(chatId, stay); return stay;
  }

  private leave(chatId: number, reason: Error): void {
    const stay = this.stays.get(chatId); stay?.cancel.abort(reason); this.stays.delete(chatId);
    if (stay?.card) this.approvals.drop(stay.card);
  }

  // 그 컴퓨터에 자리를 만들거나 찾는다. 만든 곳은 적어 두었다가 프로젝트를 지우면 그쪽의 로그인도 지운다.
  private seat(chat: ChatRow, computer: Computer, signal?: AbortSignal): Promise<BrowserPlace> {
    return this.seats.run(`${computer.id} ${chat.projectId}`, async () => {
      signal?.throwIfAborted();
      const { seat } = await this.call<{ seat: { projectId: number; chatId: number } }>(computer, "/chats/browser-seats", "POST", { owner: this.owner(), project: { id: chat.projectId, name: chat.project }, chat: { id: chat.id, title: chat.title ?? "" }, ownUrls: this.ownUrls() }, REQUEST_TIMEOUT_MS, signal);
      this.dependencies.database.prepare("INSERT OR IGNORE INTO browser_seats(node_id, project_id) VALUES (?, ?)").run(computer.id, chat.projectId);
      this.dependencies.database.prepare("INSERT OR IGNORE INTO browser_seat_chats(node_id, chat_id) VALUES (?, ?)").run(computer.id, chat.id);
      return { nodeId: computer.id, name: computer.name, ...seat };
    });
  }

  private find(chatId: number): ChatRow | undefined {
    return this.dependencies.database.prepare(`SELECT c.id, c.title, c.project_id AS projectId, p.name AS project, c.browser_node AS node FROM chats c JOIN projects p ON p.id = c.project_id
      WHERE c.id = ? AND c.delete_requested_at IS NULL AND p.active = 1`).get(chatId) as ChatRow | undefined;
  }

  private chat(chatId: number): ChatRow {
    const row = this.find(chatId); if (!row) throw new TextError("채팅을 찾을 수 없습니다.");
    return row;
  }

  // 고른 컴퓨터. 연결을 해제했거나 상태만 볼 수 있게 바뀌었으면 다른 곳에서 열지 않고 이유를 알린다.
  private computerOf({ node }: ChatRow): Computer | null {
    if (!node) return null;
    const computer = this.dependencies.federation.get(node);
    if (!computer) throw new TextError("브라우저를 열기로 한 컴퓨터의 연결이 해제됐습니다. 브라우저를 열 컴퓨터를 다시 골라 주세요.");
    if (!canManage(computer)) throw new TextError("{name}은(는) 상태만 볼 수 있게 연결돼 있어 브라우저를 열 수 없습니다.", { name: computer.name });
    return computer;
  }

  // 이 WAM의 번호. 연결을 해제했다 다시 이어도 그 컴퓨터에 남은 로그인을 이어서 쓴다.
  private owner(): string {
    const { database } = this.dependencies;
    database.prepare("INSERT OR IGNORE INTO browser_seat_owner(id, owner) VALUES (1, ?)").run(crypto.randomBytes(16).toString("hex"));
    return (database.prepare("SELECT owner FROM browser_seat_owner WHERE id = 1").get() as { owner: string }).owner;
  }

  // 그 컴퓨터의 API를 부른다. 꺼져 있거나 이 기능을 모르는 옛 버전이면 무엇을 해야 하는지 알려 준다.
  private async call<T>(computer: Computer, path: string, method = "GET", body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS, signal?: AbortSignal): Promise<T> {
    let reply: Awaited<ReturnType<FederationService["request"]>>;
    try { reply = await this.dependencies.federation.request(computer.id, path, method, body, timeoutMs, {}, signal); } catch (error) {
      if (isUnreachable(error)) throw new TextError("{name}이(가) 꺼져 있거나 연결이 끊겨 브라우저를 쓸 수 없습니다. 그 컴퓨터를 켜거나 다른 컴퓨터를 골라 주세요.", { name: computer.name }, 502);
      throw error;
    }
    let data: Record<string, unknown> | null = null;
    try { data = JSON.parse(Buffer.from(reply.body).toString("utf8")) as Record<string, unknown>; } catch { /* 옛 버전이나 중간 서버의 답 */ }
    if (reply.status === 404 || !data) throw new TextError("{name}의 WAM이 브라우저를 빌려주지 못하는 이전 버전입니다. 그 컴퓨터의 WAM을 업데이트해 주세요.", { name: computer.name });
    if (reply.status >= 300) throw replyError(data, { text: phrase("그 컴퓨터가 요청을 거절했습니다.") }, reply.status);
    return data as T;
  }
}
