import crypto from "node:crypto";
import type { WebSocket } from "ws";
import type { ShellApproval } from "../../shared/shells";
import { writeAudit } from "../core/audit";
import type { AppDatabase } from "../core/database";
import { ChatGrants } from "./chat-grants";
import type { FederationService } from "./federation";
import { isReadOnlyChat } from "./project-profile-launch";
import { RESULT_LIFE_MS, SentCommands } from "./sent-commands";
import { maskSecrets } from "./shared-memory";
import { TerminalScreen } from "./terminal-screen";
import { APPROVAL_LIFE_MS, ToolApprovals, type Ticket } from "./tool-approvals";
import { TextError } from "../core/text-error";

const REQUEST_TIMEOUT_MS = 20_000;
// 실행할 자리가 없으면 이 간격으로 다시 본다.
const SLOT_RETRY_MS = 5_000;
const MAX_DELIVERED = 100;
// 도구 호출 하나가 결과를 기다리는 시간. 더 걸리는 명령은 작업 번호로 다시 불러 받는다.
const RESULT_WAIT_MS = 45_000;
const DEFAULT_SECONDS = 60;
const MAX_SECONDS = 600;
const MAX_COMMAND = 4_000;
const MAX_CONTENT = 60_000;
// 다른 컴퓨터의 대화를 읽을 때의 한도. 글 하나가 길어도 나머지를 밀어내지 않게 따로 줄인다.
const MAX_MESSAGE = 4_000;
const MAX_MESSAGES = 200;
const DEFAULT_MESSAGES = 60;
const MAX_CHATS = 300;
// POSIX 명령의 결과로 돌려주는 양. 나눠 받으라고 안내하는 크기는 줄바꿈이 더해져도 넘지 않게 작게 둔다.
const TAIL_BYTES = 48_000;
const CHUNK_BYTES = 40_000;
const SCREEN = { cols: 400, rows: 200 };
const SCROLLBACK = 10_000;
// 새 터미널의 첫 출력이 이만큼 멈추면 명령을 받을 준비가 된 것으로 본다.
const QUIET_MS = 700;
const READY_MS = 15_000;

export const COMPUTER_VIEWS = ["status", "chats", "screen", "messages", "log", "activity"] as const;
type Result = Record<string, unknown>;
interface Computer { id: string; name: string }
// 다른 컴퓨터의 채팅에서 에이전트에게 알려 줄 값만 고른다.
const chatView = (chat: Result): Result => ({ id: chat.id, projectId: chat.project_id, provider: chat.provider, title: maskSecrets(String(chat.title ?? "")).slice(0, 200), status: chat.status, busy: Boolean(chat.busy), model: chat.model, updatedAt: chat.updated_at });
// 답이 부른 쪽으로 나간 뒤에 할 일을 맡긴다. 답을 보내지 못하면 하지 않는다.
export type WhenSent = (run: () => void) => void;
interface Job { approval: ShellApproval; ticket: Ticket | null; computer: Computer; command: string; chatId: number; chat: number; folder: string; seconds: number; signature: string; state: "waiting" | "queued" | "running" | "done"; expiresAt: number; grant: number | null; delivered: boolean; promised: boolean; callers: number; live: boolean; since: number; ranAt: number | null; output: () => { text: string; omitted?: number }; result: Result | null; finished: Promise<void>; finish: (result: Result) => void }
// ticket은 사용자에게 물은 요청(계속 허용해 둔 것이면 null), expiresAt은 결과를 두는 때, grant는 계속 허용한 것으로 실행할 때 그 허용의 번호(이번 한 번만 허용했으면 null), delivered는 결과를 받아 간 요청이 있는지, promised는 나중에 다시 부르라고 답한 적이 있는지, callers는 지금 기다리는 요청 수, live는 요청할 때 채팅이 살아 있었는지, since는 그때까지의 감사 기록 번호, ranAt은 실행을 시작한 때다.
// 명령을 받은 순간에 잡아 두고 실행하기 바로 앞에서 견주는 것
type Asked = Pick<Job, "chatId" | "computer" | "grant" | "live" | "since">;
// 컴퓨터마다 실행 중인 수와 차례를 기다리는 명령. 새 터미널이 어느 것인지 알 수 있게 여는 일은 하나씩 한다.
interface Lane { running: number; advancing: boolean; queue: Job[]; opening: Promise<unknown>; retry?: ReturnType<typeof setTimeout> }

export interface ComputerAccessDependencies {
  database: AppDatabase;
  federation: Pick<FederationService, "request" | "openSocket">;
  findComputer: (value: unknown) => Computer;
  // 승인 카드가 바뀌면 그 채팅의 화면에 알린다.
  changed: (chatId: number) => void;
  approvals?: ToolApprovals;
}

// 메인의 에이전트가 연결된 다른 컴퓨터를 직접 보고 명령한다(#338). 그쪽 AI를 거치지 않아 그쪽 CLI가 고장 나도 된다.
// 그 컴퓨터에 이미 있는 API만 써서, 그쪽 WAM을 업데이트하지 않아도 된다.
export class ComputerAccessService {
  private readonly jobs = new Map<string, Job>();
  private readonly lanes = new Map<string, Lane>();
  private readonly grants: ChatGrants;
  private readonly sent: SentCommands;
  private readonly approvals: ToolApprovals;

  constructor(private readonly dependencies: ComputerAccessDependencies) {
    this.grants = new ChatGrants(dependencies.database); this.sent = new SentCommands(dependencies.database);
    this.approvals = dependencies.approvals ?? new ToolApprovals(dependencies.database);
  }

  // 다른 컴퓨터의 프로젝트에 있는 채팅 목록. 닫힌 채팅도 준다(#407).
  async chats(params: Record<string, unknown>, hereProject?: string): Promise<Result> {
    const computer = this.dependencies.findComputer(params.computer);
    const { id, name, path } = await this.projectOn(computer, params, hereProject);
    return { computer: computer.name, project: { id, name, path }, chats: (await this.chatsOf(computer, id)).map(chatView) };
  }

  // 다른 컴퓨터의 채팅에서 최근 대화를 읽는다(#407). 번호가 없으면 그 프로젝트의 가장 최근 채팅이다.
  async context(params: Record<string, unknown>, hereProject?: string): Promise<Result> {
    const computer = this.dependencies.findComputer(params.computer);
    let id = Number(params.chatId);
    if (!(Number.isInteger(id) && id > 0)) {
      const chats = await this.chatsOf(computer, (await this.projectOn(computer, params, hereProject)).id);
      id = Number(chats.find((chat) => params.provider === undefined || chat.provider === params.provider)?.id);
      if (!id) throw new Error(`${computer.name}: 채팅을 찾을 수 없습니다.`);
    }
    const chat = await this.activeChat(computer, id);
    const { messages, hasMore } = await this.messagesOf(computer, id, Number(params.limit) || DEFAULT_MESSAGES);
    // 최근 글부터 담을 수 있는 만큼만 준다.
    let room = MAX_CONTENT; let from = messages.length;
    while (from > 0 && (room -= messages[from - 1].content.length) >= 0) from -= 1;
    return { computer: computer.name, chat: chatView(chat), messages: messages.slice(from), hasMore: hasMore || from > 0 };
  }

  // 그 컴퓨터의 프로젝트 목록. 목록에서 뺀 프로젝트와 시험용 프로젝트는 들어 있지 않다.
  private async activeProjects(computer: Computer): Promise<Array<{ id: number; name: string; path: string }>> {
    return (await this.call(computer, "/projects")).projects as Array<{ id: number; name: string; path: string }> ?? [];
  }

  // 대화나 화면을 읽을 채팅을 찾는다. 이 컴퓨터의 채팅처럼 목록에서 뺀 프로젝트의 것은 읽지 못한다(#407).
  private async activeChat(computer: Computer, id: number): Promise<Result> {
    const [found, projects] = await Promise.all([this.call(computer, `/chats/${id}`), this.activeProjects(computer)]);
    const chat = found.chat as Result | undefined;
    if (!chat || !projects.some((item) => item.id === Number(chat.project_id))) throw new Error(`${computer.name}: 채팅을 찾을 수 없습니다.`);
    return chat;
  }

  // 그 컴퓨터에서 볼 프로젝트를 고른다. 정하지 않으면 지금 일하는 프로젝트와 이름이 같은 것이다.
  private async projectOn(computer: Computer, params: Record<string, unknown>, hereProject?: string): Promise<{ id: number; name: string; path: string }> {
    const all = await this.activeProjects(computer);
    const found = params.projectPath ? all.filter((item) => item.path === params.projectPath) : params.projectId ? all.filter((item) => item.id === Number(params.projectId)) : all.filter((item) => item.name === hereProject);
    if (found.length === 1) return found[0];
    throw new Error(`${computer.name}에서 볼 프로젝트를 projectPath로 정해 주세요. 등록된 프로젝트: ${all.map((item) => `${item.name} (${item.path})`).join(", ").slice(0, 4_000) || "없음"}`);
  }

  private async chatsOf(computer: Computer, projectId: number): Promise<Result[]> {
    return ((await this.call(computer, `/chats?projectId=${projectId}`)).chats as Result[] ?? []).slice(0, MAX_CHATS);
  }

  // 채팅의 최근 글을 비밀값을 가리고 줄여서 준다.
  private async messagesOf(computer: Computer, chat: number, wanted: number): Promise<{ messages: Array<{ id: unknown; role: unknown; kind: unknown; content: string; createdAt: unknown }>; hasMore: boolean }> {
    const limit = Math.min(MAX_MESSAGES, Math.max(1, Math.trunc(wanted)));
    const body = await this.call(computer, `/chats/${chat}/messages?limit=${limit}`);
    const messages = (body.messages as Result[] ?? []).slice(-limit).map(({ id, role, kind, content, createdAt }) => {
      const text = maskSecrets(String(content ?? ""));
      return { id, role, kind, content: text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}\n…(${text.length - MAX_MESSAGE}자 생략)` : text, createdAt };
    });
    return { messages, hasMore: body.hasMore === true };
  }

  // 바꾸는 것 없이 읽기만 한다.
  async read(params: Record<string, unknown>): Promise<Result> {
    const computer = this.dependencies.findComputer(params.computer);
    const view = COMPUTER_VIEWS.find((item) => item === params.view);
    if (!view) throw new Error(`view는 ${COMPUTER_VIEWS.join(", ")} 중 하나입니다.`);
    const chat = Number(params.chatId);
    if ((view === "screen" || view === "messages") && !(Number.isInteger(chat) && chat > 0)) throw new Error("그 컴퓨터의 채팅 번호(chatId)를 넣어 주세요.");
    if (view === "screen" || view === "messages") await this.activeChat(computer, chat);
    if (view === "messages") {
      const { messages } = await this.messagesOf(computer, chat, Math.min(50, Number(params.lines) || 10));
      return { computer: computer.name, view, content: messages.map((item) => `[${item.createdAt}] ${item.role}/${item.kind}: ${item.content}`).join("\n\n").slice(-MAX_CONTENT) };
    }
    const query = new URLSearchParams();
    const pass = (from: string, to: string): void => { if (params[from] !== undefined) query.set(to, String(params[from])); };
    if (view === "log") { pass("search", "q"); pass("date", "date"); pass("level", "level"); query.set("limit", String(params.lines ?? 200)); }
    if (view === "activity") pass("search", "q");
    const path = { status: "/system/summary", chats: "/chats?scope=active", screen: `/chats/${chat}/terminal-screen`, log: `/logs/server?${query}`, activity: `/admin/audit-logs?${query}` }[view];
    const body = await this.call(computer, path);
    let text = "";
    if (view === "screen") text = String(body.screen ?? "");
    else if (view === "chats") text = (body.chats as Result[] ?? []).map((item) => JSON.stringify({ id: item.id, title: item.title, project: item.project_name, provider: item.provider, model: item.model, status: item.status, busy: Boolean(item.busy), error: item.last_error })).join("\n");
    else text = JSON.stringify(body, null, 1);
    return { computer: computer.name, view, content: maskSecrets(text).slice(-MAX_CONTENT) };
  }

  // 그 컴퓨터에서 명령을 실행하고 결과를 받는다. 처음에는 사용자가 허용해야 한다. 한 채팅의 여러 에이전트가 함께 쓸 수 있고, 결과를 전하지 못한 명령은 다시 실행하지 않는다(#363).
  // whenSent가 없으면 답을 돌려주는 것으로 전한 것이다.
  async command(chatId: number, params: Record<string, unknown>, signal?: AbortSignal, whenSent: WhenSent = (run) => run()): Promise<Result> {
    const { database } = this.dependencies;
    if (!Number.isInteger(chatId) || chatId < 1) throw new Error("요청한 채팅을 확인할 수 없습니다.");
    if (isReadOnlyChat(database, chatId)) throw new Error("읽기 전용 채팅은 다른 컴퓨터에 명령할 수 없습니다.");
    this.sweep();
    // 작업 번호를 주면 그 명령의 결과만 준다. 결과가 없어졌어도 새로 실행하지 않는다.
    if (params.job !== undefined) {
      const job = this.jobs.get(String(params.job));
      if (!job || job.chatId !== chatId) throw new Error("그 작업 번호의 결과가 없습니다. 오래되었거나 서버가 다시 켜졌습니다. 명령이 이미 실행되었을 수 있으니, 새로 실행하기 전에 그 컴퓨터의 상태를 먼저 확인하세요.");
      // 번호를 바꿔 적으면 다른 명령의 결과를 이 명령의 것으로 안다.
      if (typeof params.command === "string" && params.command.replace(/\r\n?/g, "\n").trim() !== job.command) throw new Error(`그 작업 번호의 명령은 다른 것입니다: ${maskSecrets(job.command).slice(0, 200)}`);
      // 실행한 뒤 이름을 바꾸거나 연결을 지웠어도 결과는 받게 한다.
      if (params.computer !== undefined && ![job.computer.id, job.computer.name].includes(String(params.computer)) && this.dependencies.findComputer(params.computer).id !== job.computer.id) throw new Error(`그 작업 번호의 명령은 ${job.computer.name}에서 실행한 것입니다.`);
      return this.deliver(job, signal, whenSent);
    }
    const command = typeof params.command === "string" ? params.command.replace(/\r\n?/g, "\n").trim() : "";
    // 보이지 않는 글자가 섞이면 사용자가 허용한 글과 실행되는 글이 달라진다.
    if (!command || command.length > MAX_COMMAND || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command.replace(/[\n\t]/g, ""))) throw new Error(`명령은 보이지 않는 글자가 없는 ${MAX_COMMAND}자 이하여야 합니다.`);
    const computer = this.dependencies.findComputer(params.computer);
    const chat = Number(params.chatId) || null;
    const seconds = Math.min(MAX_SECONDS, Math.max(1, Number(params.timeoutSeconds) || DEFAULT_SECONDS));
    const signature = JSON.stringify([computer.id, chat, command]);
    // 그 컴퓨터에 묻는 사이 바뀐 것을 처음부터 그랬던 것으로 보지 않게, 받은 순간의 허용과 채팅 상태를 먼저 잡는다(#387).
    const asked: Asked = { chatId, computer, grant: this.grants.find(chatId, "computer", computer.id), live: this.isLive(chatId), since: this.lastAudit() };
    if (signal?.aborted) throw new Error("도구의 연결이 끊겨 실행하지 않았습니다.");
    // 번호 없이 온 같은 요청은, 그 명령이 아직 끝나지 않았거나 결과를 아무도 받지 못했을 때만 앞의 것으로 본다.
    const find = (): Job | undefined => [...this.jobs.values()].find((job) => job.chatId === chatId && job.signature === signature && !job.delivered && !(job.ticket && this.approvals.overruled(job.ticket)));
    let job = find();
    if (job) {
      const { ranAt } = job; const done = job.state === "done"; const result = await this.deliver(job, signal, whenSent);
      // 이 요청이 오기 전에 끝나 있던 결과다. 새로 실행한 것으로 알지 않게 밝힌다.
      return done && ranAt ? { ...result, note: `${Math.round((Date.now() - ranAt) / 60_000)}분 전에 실행한 같은 명령의 결과이며 다시 실행하지 않았습니다. 새로 실행하려면 한 번 더 부르세요.` } : result;
    } else {
      // 서버가 다시 켜지기 전에 보냈는데 결과를 전하지 못한 명령이다. 이미 실행되었을 수 있어 바로 되풀이하지 않는다.
      // 들어온 때 바로 보므로, 이 말이 나가기 전에 들어온 같은 요청은 모두 이 답을 받고 알고 다시 보낸 것만 실행된다.
      const left = this.sent.unanswered(chatId, signature);
      if (left) {
        whenSent(() => this.sent.forget(left));
        return { status: "unknown", computer: computer.name, output: "", message: "서버가 다시 켜지기 전에 같은 명령을 보냈고 결과를 받지 못했습니다. 이미 실행되었을 수 있으니 그 컴퓨터의 상태를 먼저 확인하세요. 그래도 실행하려면 같은 요청을 한 번 더 부르세요." };
      }
      // 어디에서 실행할지 먼저 정해 카드에 보이고, 허용한 그 자리에서만 실행한다.
      const target = await this.target(computer, chat);
      if (signal?.aborted) throw new Error("도구의 연결이 끊겨 실행하지 않았습니다.");
      // 확인하는 사이 같은 채팅의 다른 요청이 먼저 들어왔으면 처음부터 다시 본다.
      if (find()) return this.command(chatId, params, signal, whenSent);
      this.assertWanted(asked);
      job = this.enqueue({ ...asked, command, chat: target.chat, folder: target.folder, seconds, signature }, target.place);
      // 받은 뒤에 처음 허용한 것은, 카드를 띄우고 기다리던 명령과 같이 이 명령에도 쓴다.
      const grant = asked.grant ?? this.grants.find(chatId, "computer", computer.id);
      if (grant !== null) this.run(job, grant);
      else {
        job.ticket = this.approvals.open("computer", chatId, {}, { id: job.approval.id });
        this.dependencies.changed(chatId);
        this.approvals.announce(job.ticket, "computer-command", `${computer.name}에서 명령 실행 승인 필요`, "다른 컴퓨터 명령 승인 필요", `${computer.name}: ${maskSecrets(command).slice(0, 100)}`);
      }
    }
    return this.deliver(job, signal, whenSent);
  }

  // 채팅에 띄울 승인 요청. 여럿이면 먼저 온 것부터 하나씩 보인다.
  approval(chatId: number): ShellApproval | null { return this.waiting(chatId)[0]?.approval ?? null; }

  private waiting(chatId: number): Array<Job & { ticket: Ticket }> { return [...this.jobs.values()].filter((job): job is Job & { ticket: Ticket } => job.chatId === chatId && job.state === "waiting" && job.ticket !== null && this.approvals.isOpen(job.ticket)); }

  // 답을 받지 못한 요청과 오래된 결과를 치운다.
  private sweep(): void {
    const now = Date.now();
    for (const [key, job] of this.jobs) {
      if (job.state === "waiting" && job.ticket && !this.approvals.isOpen(job.ticket)) {
        // 시간이 지난 카드를 눌러 채팅에 다시 묻게 했으면, 다시 온 요청은 새 요청이다.
        job.delivered = job.ticket.closed; this.end(job, { status: "stopped", message: "사용자의 허용을 기다리는 시간이 지나 실행하지 않았습니다. 필요하면 job 없이 다시 요청하세요." });
      } else if (job.state === "done" && job.expiresAt < now) this.jobs.delete(key);
    }
    // 받아 간 결과는 오래된 것부터 지워 메모리에 쌓이지 않게 한다. 번호로 다시 와도 새로 실행하지는 않는다.
    const delivered = [...this.jobs].filter(([, job]) => job.delivered);
    for (const [key] of delivered.slice(0, Math.max(0, delivered.length - MAX_DELIVERED))) this.jobs.delete(key);
  }

  // 이 요청이 여기의 것이면 답을 처리하고 true를 준다. 허용하면 바로 실행하고, AI가 이미 돌아갔으면 결과를 받으러 오게 알린다.
  decide(chatId: number, requestId: unknown, decision: "deny" | "once" | "always", userId: number): boolean {
    const all = this.waiting(chatId); const job = all.find((item) => item.ticket.id === requestId);
    if (!job) { const known = this.jobs.get(String(requestId)); return known?.chatId === chatId ? this.approvals.reject(chatId, requestId, decision !== "deny") : false; }
    const record = (): void => writeAudit(this.dependencies.database, userId, "computer.command_approval", "chat", String(chatId), { computer: job.computer.name, decision });
    if (decision === "deny") this.approvals.answer(job.ticket, false, () => { this.end(job, { status: "denied", message: "사용자가 거절했습니다. 다른 방법으로 우회하지 말고 사용자에게 물어보세요." }); record(); });
    else if (decision === "once") this.approvals.answer(job.ticket, true, () => { record(); this.run(job, null); });
    else {
      // 먼저 저장한다. 저장하지 못하면 실행하지 않는다.
      this.approvals.answer(job.ticket, true, () => { record(); this.grants.add(chatId, "computer", job.computer.id); this.run(job, this.grants.find(chatId, "computer", job.computer.id)); });
      // 같은 컴퓨터에서 함께 기다리던 명령도 다시 묻지 않는다. 이어서 할 수 없는 것은 카드를 그대로 둔다.
      for (const other of all.filter((item) => item !== job && item.computer.id === job.computer.id)) try { this.approvals.answer(other.ticket, true, () => this.run(other, job.grant)); } catch { /* 카드를 누르면 까닭이 보인다. */ }
    }
    return true;
  }

  private enqueue(request: Asked & Pick<Job, "command" | "chat" | "folder" | "seconds" | "signature">, place: string): Job {
    let settle!: () => void; const finished = new Promise<void>((resolve) => { settle = resolve; });
    const job: Job = {
      ...request, ticket: null, state: "waiting", expiresAt: 0, delivered: false, promised: false, callers: 0, ranAt: null, output: () => ({ text: "" }), result: null, finished,
      approval: { id: crypto.randomUUID(), chatId: request.chatId, number: 0, command: null, kind: "run", input: request.command, computer: request.computer.name, place },
      finish: (result) => { if (job.state === "done") return; job.state = "done"; job.expiresAt = Date.now() + (job.ranAt ? RESULT_LIFE_MS : APPROVAL_LIFE_MS); job.result = result; settle(); },
    };
    this.jobs.set(job.approval.id, job);
    return job;
  }

  private end(job: Job, result: Result): void { job.finish(result); this.dependencies.changed(job.chatId); }

  private laneOf(id: string): Lane {
    const lane = this.lanes.get(id) ?? { running: 0, advancing: false, queue: [], opening: Promise.resolve() };
    this.lanes.set(id, lane); return lane;
  }

  // 허용된 명령을 그 컴퓨터의 차례에 넣는다.
  private run(job: Job, grant: number | null): void {
    job.grant = grant; job.state = "queued"; this.laneOf(job.computer.id).queue.push(job); this.dependencies.changed(job.chatId);
    void this.advance(job.computer);
  }

  // 그 컴퓨터가 감당할 만큼만 실행하고, 하나가 끝날 때마다 다음 차례를 시작한다. 여러 요청이 겹쳐도 세는 곳은 하나다.
  private async advance(computer: Computer): Promise<void> {
    const lane = this.laneOf(computer.id);
    if (lane.advancing) return;
    lane.advancing = true; clearTimeout(lane.retry);
    try {
      while (lane.queue.length) {
        const slots = lane.running ? await this.slots(computer) : 1;
        if (lane.running >= slots) break;
        const job = lane.queue.shift()!;
        // 차례를 기다리다 그만둔 명령이다.
        if (job.state !== "queued") continue;
        lane.running += 1; job.state = "running";
        void this.perform(job).then((result) => this.end(job, result), (error: unknown) => this.end(job, { status: "failed", message: error instanceof Error ? error.message : String(error) }))
          .finally(() => { lane.running -= 1; void this.advance(computer); });
      }
    } finally { lane.advancing = false; }
    // 잠깐 바빠서 자리가 없던 것일 수 있다.
    if (lane.queue.length) { lane.retry = setTimeout(() => void this.advance(computer), SLOT_RETRY_MS); lane.retry.unref(); }
  }

  // 차례가 된 명령을 기록하고 실행한다. 기다리는 사이 사용자가 채팅을 멈추거나 지웠으면 실행하지 않는다.
  private async perform(job: Job): Promise<Result> {
    this.assertWanted(job);
    writeAudit(this.dependencies.database, null, "computer.command", "chat", String(job.chatId), { computer: job.computer.name, command: maskSecrets(job.command).slice(0, 1_000) });
    job.ranAt = Date.now();
    return this.execute(job);
  }

  // 요청한 뒤 사용자가 허용을 거두거나 채팅을 멈추거나 지웠으면 실행하지 않는다. 그 뒤 다시 허용했거나 다시 켰어도 멈추기 전의 명령이다.
  private assertWanted(job: Asked): void {
    if (job.grant !== null && this.grants.find(job.chatId, "computer", job.computer.id) !== job.grant) throw new Error("기다리는 동안 사용자가 이 컴퓨터의 허용을 거둬 실행하지 않았습니다. 필요하면 job 없이 다시 요청하세요.");
    const stopped = this.dependencies.database.prepare("SELECT 1 FROM audit_logs WHERE id > ? AND action = 'terminal.stop' AND target_type = 'chat' AND target_id = ?").get(job.since, String(job.chatId));
    if (stopped || (job.live && !this.isLive(job.chatId))) throw new Error("요청한 뒤 채팅이 멈춰 실행하지 않았습니다. 필요하면 job 없이 다시 요청하세요.");
  }

  private lastAudit(): number { return (this.dependencies.database.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM audit_logs").get() as { id: number }).id; }

  private isLive(chatId: number): boolean {
    return Boolean(this.dependencies.database.prepare("SELECT 1 FROM chats WHERE id = ? AND delete_requested_at IS NULL AND status NOT IN ('stopping', 'stopped')").get(chatId));
  }

  // 동시에 실행할 수. 코어의 절반까지 쓰되, 지금 비어 있는 코어와 메모리를 넘지 않는다. 사양을 모르면 하나씩 한다.
  private async slots(computer: Computer): Promise<number> {
    const { cpu, memory, limit } = await this.call(computer, "/system/summary").catch(() => ({})) as { cpu?: { cores?: number; percent?: number }; memory?: { available?: number }; limit?: { cores?: number; cpuPercent?: number | null; memoryAvailable?: number } };
    const fit = (cores: number, percent: number, available: number): number => Math.min(cores / 2, cores * (1 - percent / 100), available / 1024 ** 3);
    const whole = fit(Number(cpu?.cores) || 1, Number(cpu?.percent) || 0, Number(memory?.available) || 0);
    // 컨테이너의 몫이 따로 정해져 있으면 그것도 넘지 않는다.
    const share = limit ? fit(Number(limit.cores) || 1, Number(limit.cpuPercent) || 0, Number(limit.memoryAvailable) || 0) : Infinity;
    return Math.max(1, Math.floor(Math.min(whole, share)));
  }

  // 끝나기를 기다렸다가 결과를 준다. 아직이면 작업 번호를 주어, 다음에는 명령이 아니라 번호로 찾게 한다.
  private async deliver(job: Job, signal: AbortSignal | undefined, whenSent: WhenSent): Promise<Result> {
    job.callers += 1;
    const result = await this.collect(job, signal).finally(() => { job.callers -= 1; });
    if (!signal?.aborted) {
      // 사용자의 답을 이 호출이 전하므로 채팅에 따로 알리지 않는다.
      if (job.ticket) this.approvals.taken(job.ticket);
      // 답이 나간 뒤에야 전한 것으로 본다. 그 앞에서 서버가 꺼지면 기록이 남아 다시 실행하지 않는다.
      if (result === job.result) { whenSent(() => { this.sent.forget(job.approval.id); job.delivered = true; }); return result; }
      job.promised = true;
      return { ...result, job: job.approval.id };
    }
    // 도구의 연결이 끊겼다. 다시 오겠다는 요청도 기다리는 요청도 없고 아직 시작하지 않았으면 없던 일로 한다.
    if (job.state === "queued" && !job.callers && !job.promised) { this.end(job, { status: "stopped", message: "도구의 연결이 끊겨 실행하지 않았습니다." }); this.jobs.delete(job.approval.id); }
    return result;
  }

  private async collect(job: Job, signal?: AbortSignal): Promise<Result> {
    const wait = (ms: number): Promise<void> => new Promise((resolve) => {
      const done = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms); signal?.addEventListener("abort", done, { once: true }); void job.finished.then(done);
    });
    if (job.state === "waiting" && job.ticket) await this.approvals.wait(job.ticket, signal);
    if (job.state === "waiting") return { status: "waiting_for_user", message: `${job.computer.name}에서 명령을 실행하려면 사용자의 허용이 필요합니다. 사용자에게 채팅의 승인 카드를 확인해 달라고 알리고 차례를 마치세요. 사용자가 답하면 이 채팅에 새 메시지로 알립니다. 결과는 이 답의 job을 넣어 불러 받습니다.` };
    if (job.state !== "done") await wait(RESULT_WAIT_MS);
    if (job.state === "queued") return { status: "running", computer: job.computer.name, output: "", message: "그 컴퓨터에서 앞선 명령들이 끝나기를 기다리고 있습니다. 이 답의 job을 넣어 다시 부르면 이어서 기다립니다." };
    if (!job.result) { const { message: cut = "", ...output } = partial(job); return { status: "running", computer: job.computer.name, ...output, message: `아직 실행 중입니다. 이 답의 job을 넣어 다시 부르면 이어서 기다리며, 다시 실행하지 않습니다. ${cut}`.trim() }; }
    return job.result;
  }

  private async call(computer: Computer, path: string, method = "GET", data: object = {}): Promise<Result> {
    const reply = await this.dependencies.federation.request(computer.id, path, method, method === "GET" ? undefined : data, REQUEST_TIMEOUT_MS);
    let body: Result = {};
    try { body = JSON.parse(Buffer.from(reply.body).toString("utf8")) as Result; } catch { /* 옛 버전이나 중간 서버의 답 */ }
    if (reply.status >= 300 || !reply.contentType.includes("json")) throw new Error(`${computer.name}: ${String(body.error ?? `요청이 실패했습니다(${reply.status}). 그 컴퓨터의 WAM이 이 기능을 모르는 옛 버전일 수 있습니다.`)}`);
    return body;
  }

  // 터미널은 채팅에 딸려 있어, 명령을 실행할 폴더의 채팅을 고른다. 사용자가 알아볼 수 있게 프로젝트와 채팅의 이름도 준다.
  private async target(computer: Computer, wanted: number | null): Promise<{ chat: number; folder: string; place: string }> {
    const chat = wanted ?? await this.chatOf(computer);
    const [found, list] = await Promise.all([this.call(computer, `/chats/${chat}`), this.call(computer, "/projects")]);
    const info = found.chat as { project_id?: number; worktree_path?: string | null; title?: string } | undefined;
    const project = (list.projects as Array<{ id: number; name?: string; path?: string }> | undefined)?.find((item) => item.id === info?.project_id);
    const folder = info?.worktree_path || project?.path || "";
    return { chat, folder, place: [project?.name, folder, `#${chat} ${info?.title ?? ""}`.trim()].filter(Boolean).join(" · ").slice(0, 300) };
  }

  private async chatOf(computer: Computer): Promise<number> {
    const active = (await this.call(computer, "/chats?scope=active")).chats as Array<{ id: number; status?: string }> | undefined;
    // 오류로 멈춘 채팅의 폴더는 없어졌을 수 있다.
    const live = active?.find((chat) => chat.status !== "error"); if (live) return live.id;
    for (const project of (await this.call(computer, "/projects")).projects as Array<{ id: number }> ?? []) {
      const chats = (await this.call(computer, `/chats?projectId=${project.id}&limit=1`)).chats as Array<{ id: number }> | undefined;
      if (chats?.length) return chats[0].id;
    }
    throw new Error(`${computer.name}에 채팅이 하나도 없어 터미널을 열 수 없습니다.`);
  }

  // 새 터미널을 열어 명령 하나를 실행하고 닫는다. 사용자가 쓰는 터미널은 건드리지 않는다.
  private async execute(job: Job): Promise<Result> {
    const { computer, chat } = job;
    type Shell = { id: string; cwd: string }; type Shells = { shells: { shells: Shell[]; opened?: Shell } };
    const lane = this.laneOf(computer.id);
    const opening = lane.opening.then(async () => {
      const known = new Set((await this.call(computer, `/chats/${chat}/shells`) as Shells).shells.shells.map((item) => item.id));
      const { shells, opened: mine } = (await this.call(computer, `/chats/${chat}/shells`, "POST", { forCommand: true }) as Shells).shells;
      // TODO(#381): 옛 버전은 명령용인 줄 모르고 사용자의 목록에 넣으므로 거기서 새로 생긴 것을 찾는다. 연결된 컴퓨터가 모두 1.0.0-preview.76 이상이면 목록을 보지 않게 한다.
      return mine ? [mine] : shells.filter((item) => !known.has(item.id));
    });
    lane.opening = opening.catch(() => undefined);
    const opened = await opening;
    if (opened.length !== 1) throw new Error("그 컴퓨터에서 동시에 다른 터미널이 열려 어느 것인지 알 수 없습니다. 실행하지 않았습니다.");
    const [shell] = opened; const screen = new TerminalScreen({ ...SCREEN, scrollback: SCROLLBACK });
    let socket: WebSocket | null = null; let result: Result | null = null;
    try {
      // 승인을 기다리는 사이 채팅의 작업 폴더가 바뀌었으면 카드에 보인 곳이 아니다.
      if ((await this.target(computer, chat)).folder !== job.folder) throw new Error("승인한 뒤 그 채팅의 작업 폴더가 바뀌어 실행하지 않았습니다. 다시 요청해 주세요.");
      socket = await this.dependencies.federation.openSocket(computer.id);
      const marker = crypto.randomBytes(6).toString("hex"); const windows = /^[a-z]:[\\/]|^\\\\/i.test(shell.cwd);
      let last = 0; let closed = "";
      // 시작 줄이나 전송 표시가 화면 밖으로 밀려나도 셸 인사말·전송용 글자와 명령 출력을 구별한다.
      const begin = `WAM-BEGIN ${marker}`; const data = `WAM-DATA ${marker}`;
      let phase: OutputPhase = "idle"; let pending = "";
      // 표시가 두 조각으로 나뉘거나 터미널이 앞줄을 다시 그려도 이전 단계로 돌아가지 않는다.
      const observe = (text: string): void => {
        if (text.includes(data)) phase = "data";
        else if (phase === "idle" && text.includes(begin)) phase = "running";
      };
      socket.on("message", (raw) => {
        let type = ""; let payload: { shellId?: string; data?: unknown; cols?: unknown; rows?: unknown; message?: string } = {};
        // 옛 버전이나 고장 난 컴퓨터가 보낸 글 때문에 메인이 꺼지지 않게 한다.
        try { const message = JSON.parse(String(raw)) as { type?: unknown; payload?: typeof payload } | null; type = String(message?.type ?? ""); payload = message?.payload ?? {}; } catch { return; }
        if (type === "error") closed ||= payload.message ?? "그 컴퓨터가 거절했습니다.";
        if (type !== "shell_output" || payload.shellId !== shell.id) return;
        if (typeof payload.data !== "string") return;
        if (Number.isInteger(payload.cols) && Number.isInteger(payload.rows)) screen.resize(Number(payload.cols), Number(payload.rows));
        const chunk = payload.data;
        screen.write(chunk, () => {
          if (phase === "data") return;
          const received = pending + chunk;
          observe(received);
          pending = received.slice(-begin.length);
        });
        last = Date.now();
      });
      socket.on("close", () => { closed ||= "연결이 끊겼습니다."; }); socket.on("error", () => { closed ||= "연결이 끊겼습니다."; });
      const send = (message: object): void => socket!.send(JSON.stringify({ shellId: shell.id, ...message }));
      const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
      send({ type: "shell_view", ...SCREEN });
      const ready = async (): Promise<void> => { for (const until = Date.now() + READY_MS; !closed && Date.now() < until && !(last && Date.now() - last > QUIET_MS);) await pause(100); };
      await ready();
      // 명령이 사용자의 셸 기록에 남지 않게 이 터미널에서만 기록을 끈다. 켜자마자 적는 셸도 있어 명령보다 먼저 따로 보낸다(#350).
      if (!closed) { last = 0; send({ type: "shell_input", data: windows ? "Set-PSReadLineOption -HistorySaveStyle SaveNothing\r" : " export HISTFILE=/dev/null\r" }); await ready(); }
      if (closed) throw new Error(`${computer.name}: ${closed} 명령은 실행하지 않았습니다.`);
      this.assertWanted(job); this.sent.remember(job.chatId, job.signature, job.approval.id);
      // 셸 인사말이나 다시 그린 프롬프트는 시작 표시가 없으므로 결과에 넣지 않는다.
      const read = (): CommandOutput => {
        const text = screen.logicalText();
        observe(text);
        return between(text, marker, phase);
      };
      job.output = read;
      send({ type: "shell_input", data: `${windows ? "" : " "}${wrap(job.command, marker, windows)}\r` });
      const until = Date.now() + job.seconds * 1_000;
      while (!closed && Date.now() < until) {
        await pause(200);
        const { ended, code, text, omitted, issue } = read();
        if (ended) return result = { status: "done", computer: computer.name, exitCode: code, ...clean(text, omitted), ...(issue && { omitted: "unknown", message: issue }) };
      }
      const { message: cut = "", ...output } = partial(job);
      if (closed) return result = { status: "unknown", computer: computer.name, ...output, message: `${closed} 명령이 끝났는지는 확인하지 못했습니다. ${cut}`.trim() };
      return result = { status: "timeout", computer: computer.name, ...output, message: `${job.seconds}초 안에 끝나지 않아 멈췄습니다. 더 걸리는 명령이면 timeoutSeconds를 늘리세요. ${cut}`.trim() };
    } finally {
      socket?.close(); screen.dispose(); job.output = () => ({ text: "" });
      // 터미널을 닫지 못했으면 명령이 아직 돌고 있을 수 있다. 멈췄다고 답하지 않는다.
      const shut = await this.call(computer, `/chats/${chat}/shells/${shell.id}`, "DELETE").then(() => true, () => false);
      if (!shut && result && result.status !== "done") Object.assign(result, { status: "unknown", message: "터미널을 닫지 못해 명령이 아직 돌고 있을 수 있습니다. 상태를 다시 확인해 주세요." });
    }
  }
}

// 아직 끝나지 않은 명령의 지금까지의 결과.
function partial(job: Job): { output: string } & Result { const { text, omitted } = job.output(); return clean(text, omitted); }

// 비밀값을 가리고 뒤쪽만 남기며, 뺀 것이 있으면 함께 알린다.
function clean(text: string, omitted = 0): { output: string } & Result {
  const masked = maskSecrets(text);
  let start = Math.max(0, masked.length - MAX_CONTENT);
  if (start && /[\uDC00-\uDFFF]/.test(masked[start])) start++;
  return { output: masked.slice(start), ...shortened(omitted + Buffer.byteLength(masked.slice(0, start))) };
}

// 앞부분을 뺐으면 알린다. 말없이 빼면 나눠 받은 파일이 깨진 까닭을 알 수 없다(#375).
function shortened(omitted: number): Result {
  if (!Number.isFinite(omitted)) return { omitted: "unknown", message: "출력이 너무 길어 앞부분이 빠졌습니다. output에는 뒤쪽만 있습니다. 앞부분도 필요하면 파일에 적어 두고 나눠 받으세요." };
  return omitted ? { omitted, message: `출력이 길어 앞부분 약 ${omitted.toLocaleString("en-US")}바이트를 뺐습니다. output에는 뒤쪽만 있습니다. 앞부분도 필요하면 파일에 적어 두고 한 번에 ${CHUNK_BYTES.toLocaleString("en-US")}바이트 이하로 나눠 받으세요.` } : {};
}

// 명령을 한 줄로 감싼다. 표시를 둘로 나눠 적어, 입력한 줄이 화면에 보여도 결과로 읽지 않는다.
// tmux는 대체 화면 높이(200줄)를 넘는 앞 출력을 밀어내므로, POSIX 셸은 실행 중 화면 출력과 함께 끝난 뒤 뒤쪽 48KB를 base64(165줄 이내)로 한 번 더 찍는다.
export function wrap(command: string, marker: string, windows: boolean): string {
  const encoded = Buffer.from(command, "utf8").toString("base64");
  if (windows) return `[Console]::OutputEncoding=[Text.Encoding]::UTF8;('WAM-'+'BEGIN ${marker}');$global:LASTEXITCODE=0;try{& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))) 2>&1|Out-String -Width 390 -Stream}catch{$global:LASTEXITCODE=1;$_|Out-String -Stream};('WAM-'+'END ${marker} '+$LASTEXITCODE+' screen!')`;
  // 3번으로 화면에 쓰고 4번으로 명령의 종료값만 받는다. 별도 파일 없이 tee의 성공 여부도 따로 안다.
  const script = [
    'export PAGER=cat GIT_PAGER=cat',
    `finish() { printf "\\nWAM-%s %s %s!\\n" "END ${marker}" "$1" "$2"; exit; }`,
    `run() { "$(command -v bash || echo sh)" -c "$(printf %s ${encoded} | base64 -d)" </dev/null 3>&- 4>&- 2>&1; }`,
    `printf "WAM-%s\\n" "BEGIN ${marker}"`,
    // 임시 파일을 만들 수 없는 컴퓨터에서도 명령은 실행하고 화면에 남은 글을 준다.
    'f=$(mktemp "${TMPDIR:-/tmp}/wam-cmd-XXXXXX" 2>/dev/null) || { run; finish "$?" screen; }',
    'trap "rm -f \\"\\$f\\"" EXIT HUP INT TERM',
    'exec 3>&1',
    `rc=$( { { run; printf %s "$?" >&4; } | tee "$f" >&3; } 4>&1 ) || finish "\${rc:-1}" failed`,
    '[ -f "$f" ] || finish "$rc" screen',
    'n=$(wc -c <"$f") || finish "$rc" failed',
    `printf "\\nWAM-%s\\n" "DATA ${marker}"`,
    `tail -c ${TAIL_BYTES} "$f" 2>/dev/null | base64 | tr -d "\\r\\n" | fold -w 390`,
    'finish "$rc" "$((n + 0))"',
  ];
  return `/bin/sh -c '${script.join("; ")}'`;
}

type OutputPhase = "idle" | "running" | "data";
interface CommandOutput { text: string; ended: boolean; code: number | null; omitted?: number; issue?: string }

// 끝 표시에 적힌 원본 크기와 정확히 일치할 때만 전송용 글자를 명령 결과로 푼다.
function decodeOutput(encoded: string, total: number): Pick<CommandOutput, "text" | "omitted"> | null {
  const data = encoded.replace(/\s+/g, "");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length !== Math.min(total, TAIL_BYTES) || bytes.toString("base64") !== data) return null;
  let start = 0;
  if (total > TAIL_BYTES) while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return { text: bytes.subarray(start).toString("utf8").trim(), omitted: total - bytes.length + start };
}

// 시작 전, 실행 중, 화면으로 끝난 명령, 별도로 결과를 보낸 명령을 구분한다.
export function between(text: string, marker: string, phase: OutputPhase = "idle"): CommandOutput {
  const end = new RegExp(`^WAM-END ${marker} (-?\\d+) (screen|failed|\\d+)!`, "m").exec(text);
  const code = end ? Number(end[1]) : null;
  const before = text.slice(0, end?.index);
  const data = `WAM-DATA ${marker}`;
  const at = before.lastIndexOf(data);
  const mode = end?.[2];
  if (mode && mode !== "screen" && mode !== "failed") {
    const output = at < 0 ? null : decodeOutput(before.slice(at + data.length), Number(mode));
    if (output) return { ...output, ended: true, code };
    // 전송 중 앞줄이 밀려난 경우 남은 base64 조각을 명령의 출력으로 돌려주지 않는다.
    return { ended: true, code, text: "", issue: "터미널에서 명령 결과를 온전히 받지 못했습니다. 파일에 저장한 뒤 더 작게 나눠 받으세요." };
  }
  const shown = at < 0 ? before : before.slice(0, at);
  const begin = `WAM-BEGIN ${marker}`;
  const start = shown.lastIndexOf(begin);
  const issue = mode === "failed" ? "명령 결과를 임시 파일에 저장하지 못해 터미널에 남은 내용만 보여줍니다." : undefined;
  if (!end && at < 0) {
    if (phase === "data") return { text: "", ended: false, code: null, omitted: Infinity };
    if (phase === "idle" && start < 0) return { text: "", ended: false, code: null };
  }
  return {
    ended: Boolean(end), code, text: (start < 0 ? shown : shown.slice(start + begin.length)).trim(),
    ...(start < 0 && { omitted: Infinity }), ...(issue && { issue }),
  };
}
